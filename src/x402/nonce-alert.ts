/**
 * Pager for "payment settled, nonce not recorded in KV".
 *
 * settlePayment() writes the used nonce to X402_NONCES after the on-chain
 * transfer. If that write fails (free-tier quota of 1,000 puts/day, or an
 * outage) the payment still went through and the caller still gets credited;
 * only the KV replay pre-check is missing for that nonce, and the chain's
 * authorizationState keeps covering it. That is worth ONE page, not one per
 * payment: while the quota is exhausted every settlement would trip this, so
 * the alert is throttled per isolate. The throttle lives in memory on purpose,
 * because the usual KV-backed throttle is exactly what is broken here.
 */
import { sendTelegram, type TelegramEnv } from "../alerts/telegram.js";

const ALERT_MIN_INTERVAL_MS = 60 * 60 * 1000;
let lastAlertAt = 0;

export interface NonceAlertInfo {
  kind: "deposit" | "pay_per_call";
  payer: string;
  txHash: string;
  nonce: string;
}

/** Test hook: forget the last alert time so the next call pages again. */
export function resetNonceAlertThrottle(): void {
  lastAlertAt = 0;
}

/**
 * Page once per hour per isolate. Never throws and never blocks the response:
 * the send is handed to ctx.waitUntil.
 */
export function alertNonceNotRecorded(
  env: TelegramEnv,
  ctx: Pick<ExecutionContext, "waitUntil">,
  info: NonceAlertInfo,
  now: number = Date.now()
): boolean {
  if (now - lastAlertAt < ALERT_MIN_INTERVAL_MS) return false;
  lastAlertAt = now;
  const text = [
    "⚠️ *x402: pago liquidado sin nonce en KV*",
    `tipo: ${info.kind}`,
    `payer: \`${info.payer}\``,
    `tx: \`${info.txHash}\``,
    "La escritura en X402\\_NONCES ha fallado (¿cuota KV agotada?). El cobro y el abono son correctos; solo falta el pre-check de replay en KV. Avisos limitados a uno por hora.",
  ].join("\n");
  ctx.waitUntil(
    sendTelegram(env, text).catch((err) => {
      console.warn("nonce alert failed:", err instanceof Error ? err.message : String(err));
      return false;
    })
  );
  return true;
}

export interface PaymentUnresolvedInfo {
  kind: "deposit" | "pay_per_call";
  /** pay_per_call: the tool whose result was withheld. */
  tool?: string;
  payer: string;
  amountMicro: string;
  nonce: string;
  /** A transaction we (or CDP) submitted for this authorization, if any. */
  txHash: string | null;
  reason: string;
  /** Pay-per-call: the result went out anyway (CDP's transaction not mined yet). */
  delivered?: boolean;
}

const PAYMENT_ALERT_MIN_INTERVAL_MS = 10 * 60 * 1000;
let lastPayPerCallAlertAt = 0;
/** Deposit pages, per payer (decision 15). Bounded: oldest entries dropped past 500. */
const lastDepositAlertAt = new Map<string, number>();

/** Test hook. */
export function resetPaymentAlertThrottle(): void {
  lastPayPerCallAlertAt = 0;
  lastDepositAlertAt.clear();
}

/** Room for two hashes; one that does not fit is left out, since half a hash is of no use. */
function shortReason(reason: string): string {
  return reason.length <= 400 ? reason : `${reason.slice(0, 400).replace(/0x[0-9a-f]*$/i, "")}…`;
}

/**
 * Page for a payment the chain could not settle either way (review of PR
 * #181, decision 9): a deposit with a transaction sent and no credit, or a
 * paid call whose result was withheld because the payment is unresolved.
 * Someone has to look the nonce up on Basescan: if a transaction moved the
 * authorized amount from the payer to us, credit or refund by hand.
 *
 * Deposits page at most once per 10 min per payer, pay-per-call at most once
 * per 10 min per isolate (decision 15): a payer could otherwise flood the
 * pager for the cost of gas. An authorization canceled on-chain is final and
 * does not page at all (the caller skips it). Never throws.
 */
export function alertPaymentUnresolved(
  env: TelegramEnv,
  ctx: Pick<ExecutionContext, "waitUntil">,
  info: PaymentUnresolvedInfo,
  now: number = Date.now()
): boolean {
  if (info.kind === "pay_per_call") {
    if (now - lastPayPerCallAlertAt < PAYMENT_ALERT_MIN_INTERVAL_MS) return false;
    lastPayPerCallAlertAt = now;
  } else {
    const payer = info.payer.toLowerCase();
    if (now - (lastDepositAlertAt.get(payer) ?? 0) < PAYMENT_ALERT_MIN_INTERVAL_MS) return false;
    lastDepositAlertAt.delete(payer);
    lastDepositAlertAt.set(payer, now);
    if (lastDepositAlertAt.size > 500) lastDepositAlertAt.delete(lastDepositAlertAt.keys().next().value!);
  }
  const text = [
    info.kind === "deposit"
      ? "⚠️ *x402: depósito sin abonar*"
      : `⚠️ *x402: pago sin resolver, resultado ${info.delivered ? "entregado" : "retenido"}* (\`${info.tool ?? "?"}\`)`,
    `payer: \`${info.payer}\``,
    `importe: ${Number(info.amountMicro) / 1_000_000} USDC`,
    `tx: \`${info.txHash ?? "(ninguna enviada por nosotros)"}\``,
    `nonce: \`${info.nonce}\``,
    // As code: settlers' error codes (insufficient_funds) carry underscores too.
    `motivo: \`${shortReason(info.reason).replaceAll("`", "'")}\``,
    info.kind === "deposit"
      ? "Mirar en Basescan la transacción con AuthorizationUsed(payer, nonce): si lleva un Transfer del payer a nuestra dirección por el importe, abonar a mano (el nonce está reservado: no se abonará dos veces). Consulta de conciliación en la PR #181."
      : `Mirar en Basescan la transacción con AuthorizationUsed(payer, nonce): ${info.delivered ? "si no nos pagó, el cliente recibió el resultado gratis" : "si nos pagó, el cliente pagó sin recibir el resultado"}. Avisos de este tipo, como mucho uno cada 10 min.`,
  ].join("\n");
  ctx.waitUntil(
    sendTelegram(env, text).catch((err) => {
      console.warn("payment alert failed:", err instanceof Error ? err.message : String(err));
      return false;
    })
  );
  return true;
}
