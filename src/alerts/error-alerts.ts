import { sendTelegram } from "./telegram.js";
import { page, type AgentEnv } from "./agent.js";
import { isPagedToolError } from "./error-classification.js";
import { PAID_TYPES_SET } from "../analytics/payment-types.js";
import { CDP_DECLINED_LOG, CDP_REFUSED_LOG, WALLET_REFUSED_LOG, WALLET_UNCHECKED_LOG } from "../x402/screening.js";

/**
 * Real-time Telegram alerts for failed/rejected analytics events, called from
 * writeEvent() right after the event is persisted. Fire-and-forget: wrapped
 * in try/catch + ctx.waitUntil so an alert failure never affects the tool
 * call that originated it. Safe before configuration — sendTelegram no-ops
 * without bot token + chat id.
 *
 * Throttled per (type, tool) via KV so a burst of the same failure sends one
 * message, not one per call.
 */

/** AgentEnv = Telegram + the optional alert-agent settings (src/alerts/agent.ts). */
interface AlertEnv extends AgentEnv {
  X402_NONCES?: KVNamespace;
}

interface ErrorEventParams {
  toolName: string;
  paymentType: string;
  payer: string;
  client?: string | null;
  /** Normalized MCP surface (see src/analytics/surface.ts) — used to spot directory probes. */
  clientName?: string | null;
  detail?: string | null;
}

const HOUR_SEC = 60 * 60;
const MONEY_TYPES = new Set(["settle_failed", "deposit_failed", "fiat_deposit_failed"]);

/** Provider tools prefix their thrown errors with the provider name (see src/tools/*). */
const PROVIDER_PREFIXES = ["fal.ai", "ScreenshotOne", "Microlink", "DataForSEO"];

function classifyProvider(detail?: string | null): string | null {
  if (!detail) return null;
  return PROVIDER_PREFIXES.find((p) => detail.startsWith(p)) ?? null;
}

function truncatePayer(payer: string): string {
  if (payer.startsWith("0x") && payer.length > 12) {
    return `${payer.slice(0, 6)}…${payer.slice(-4)}`;
  }
  return payer;
}

/** Returns true (and marks the key) only the first time it's called within the TTL window. */
async function shouldAlert(kv: KVNamespace | undefined, key: string, ttlSec: number): Promise<boolean> {
  if (!kv) return true; // no dedupe store available — alert anyway (best effort)
  try {
    const existing = await kv.get(key);
    if (existing) return false;
    await kv.put(key, "1", { expirationTtl: ttlSec });
  } catch (err) {
    // Fase 25.14 — a KV failure (daily write quota, transient error) must not
    // throw out of a waitUntil; behave like the no-KV branch: alert anyway.
    console.warn("alert throttle KV failed:", err instanceof Error ? err.message : String(err));
  }
  return true;
}

const SCREENING_TTL_SEC = 24 * HOUR_SEC;

/**
 * CDP's screening does not say whether it turns down the payer or our own
 * address. The first wallet it stops pages; another one within 24 h pages again,
 * since it is then probably ours. Two pages per code at most, and one that
 * cannot tell (KV down) pages anyway.
 */
async function screeningPage(kv: KVNamespace | undefined, key: string, payer: string): Promise<"first" | "other" | null> {
  if (!kv) return "first";
  const wallet = payer.toLowerCase();
  try {
    const seen = await kv.get(key);
    if (!seen) {
      await kv.put(key, `${Date.now()} ${wallet}`, { expirationTtl: SCREENING_TTL_SEC });
      return "first";
    }
    const [since, firstWallet] = seen.split(" ");
    if (!firstWallet || firstWallet === wallet) return null;
    // Keyed by when the first page went out, so that it does not silence the next day's.
    return (await shouldAlert(kv, `${key}:other:${since}`, SCREENING_TTL_SEC)) ? "other" : null;
  } catch (err) {
    console.warn("alert throttle KV failed:", err instanceof Error ? err.message : String(err));
    return "first";
  }
}

export function maybeAlertError(env: AlertEnv, ctx: ExecutionContext, params: ErrorEventParams): void {
  ctx.waitUntil(
    (async () => {
      try {
        const { toolName, paymentType, payer, client, clientName, detail } = params;

        // User-side rejections already surfaced to the caller and visible in
        // the panel — not a red alert. oauth_insufficient/oauth_rejected
        // (Fase 24.7) are the OAuth-rail equivalent of prepaid/api_key
        // insufficient/rejected, same reasoning. Insufficient-balance events
        // still get a 🟠 business-signal alert — see maybeAlertBusinessSignal.
        if (
          paymentType === "prepaid_rejected" ||
          paymentType === "prepaid_insufficient" ||
          paymentType === "api_key_rejected" ||
          paymentType === "api_key_insufficient" ||
          paymentType === "oauth_rejected" ||
          paymentType === "oauth_insufficient"
        ) {
          return;
        }

        // Normal x402 discovery handshake (agent probing without a wallet yet), not an error.
        if (paymentType === "402_rejected" && detail === "no_payment_payload") return;

        // A wallet on a sanctions list (src/x402/screening.ts): refused before
        // anything ran, and there is nothing for us to do.
        if (paymentType === "402_rejected" && detail?.startsWith(WALLET_REFUSED_LOG)) return;

        // Our own admin-key testing/diagnostics, not a customer-facing failure.
        if (paymentType === "tool_error" && payer === "admin") return;

        // Fase 25.9 — LA regla. Un `tool_error` solo pagina si no es ni ruido
        // del llamante ni del destino (ver error-classification.ts). Antes se
        // paginaba por defecto y se iban anadiendo excepciones; la revision del
        // 2026-09-17 conto 14 alertas en 5 dias y CERO accionables.
        //
        // Fase 25.15 — la regla vive en isPagedToolError(), que es la MISMA
        // funcion con la que el panel decide que pinta en rojo
        // (error_rate_by_tool.our_errors). Durante un mes el panel clasifico
        // tambien los 402 sin wallet y pinto 59 "fallos nuestros" mientras
        // aqui sonaban 0: dos consumidores, un solo predicado, siempre.
        if (paymentType === "tool_error" && !isPagedToolError({ paymentType, payer, detail, clientName, client })) {
          return;
        }

        // A paid Polar order that could not be credited (fiat/order-paid.ts).
        // Throttled on its own, so that neither another order nor a forged
        // webhook hides it. 30 min: Polar retries for 27 to 54, so a failure
        // that lasts pages twice at most, the second time near the end.
        const polarOrder = paymentType === "fiat_deposit_failed" ? /^order (\S+) /.exec(detail ?? "")?.[1] : undefined;

        let icon = "🟠";
        let key: string;
        let ttlSec: number;
        if (MONEY_TYPES.has(paymentType)) {
          icon = "🔴";
          key = `alert:err:${paymentType}${polarOrder ? `:${polarOrder}` : ""}`;
          ttlSec = polarOrder ? 30 * 60 : 5 * 60;
        } else if (paymentType === "tool_error") {
          // Fase 25.9 — lo que sobrevive al filtro de arriba es un fallo real
          // de ToolSnap, no un aviso: mismo rojo que los fallos de dinero.
          icon = "🔴";
          key = `alert:err:tool_error:${toolName}`;
          ttlSec = HOUR_SEC;
        } else {
          // 402_rejected with a real payment-verification failure (not a bare handshake).
          // These three can be stopping every payment: one key per reason, for all
          // tools, so that one client's mistake does not hide it.
          const stopsAll = [WALLET_UNCHECKED_LOG, CDP_REFUSED_LOG, CDP_DECLINED_LOG].some((c) => detail?.startsWith(c));
          key = `alert:err:402v:${stopsAll ? detail : toolName}`;
          ttlSec = HOUR_SEC;
        }

        // CDP's screening usually stops one payer, who may keep trying: screeningPage
        // counts wallets instead of repeating by the hour.
        let otherWallet = false;
        if (paymentType === "402_rejected" && detail?.startsWith(CDP_DECLINED_LOG)) {
          const which = await screeningPage(env.X402_NONCES, key, payer);
          if (!which) return;
          otherWallet = which === "other";
        } else if (!(await shouldAlert(env.X402_NONCES, key, ttlSec))) return;

        const provider = classifyProvider(detail);
        const lines = [
          `${icon} *${paymentType}* · \`${toolName}\``,
          provider ? `proveedor: ${provider}` : null,
          detail ? `detail: ${detail}` : null,
          `payer: ${truncatePayer(payer)}${client ? ` · client: ${client}` : ""}`,
          detail?.includes(CDP_DECLINED_LOG)
            ? otherWallet
              ? "Es la segunda cartera distinta que CDP rechaza en 24 horas: probablemente es la nuestra de cobro, y entonces nadie puede pagar por llamada hasta que Coinbase la acepte. Confírmalo en el panel y reclámalo en el Discord de CDP."
              : "CDP rechaza por cumplimiento la cartera que paga o la nuestra de cobro. Mira en el panel si le pasa a varias carteras: entonces es la nuestra, y nadie puede pagar por llamada hasta que Coinbase la acepte. Se reclama en el Discord de CDP."
            : null,
          polarOrder
            ? "Pago cobrado que puede estar sin abonar. Polar lo reintenta solo durante una hora como mucho. Después, busca el evento en Polar → Settings → Webhooks → toolsnap-fiat-credits → Deliveries. Si su última entrega no es un 200 y no has devuelto el pago, pulsa Redeliver cuando el motivo esté resuelto y comprueba que sale un 200. No abona dos veces."
            : null,
        ].filter((l): l is string => l !== null);

        // What survives to this line is a page, so the alert agent gets it too
        // (shadow mode: it answers with a verdict under the alert, see agent.ts).
        // Its dedupe key doubles as the incident fingerprint; the second wallet
        // of CDP's screening is an incident of its own.
        await page(env, lines.join("\n"), {
          kind: paymentType,
          fingerprint: otherWallet ? `${key}:other` : key,
          facts: { tool: toolName, payment_type: paymentType, provider },
          untrusted: { detail, payer, client, client_name: clientName },
          tool: toolName,
          payer,
        });
      } catch {
        // Alerts must never break the caller.
      }
    })()
  );
}

/*
 * Fase 24.5 tenia aqui `maybeAlertPaywallHit`: un 🟡 por cada agente que
 * chocaba con el muro de pago sin wallet. Retirado en Fase 25.9.
 *
 * Por que: el throttle era por IP y 6h, y los escaneres llegan desde una IP
 * distinta cada vez — en los 5 dias del 2026-09-17, 13 de los 17 impactos
 * fueron `agentstatus-probe` tanteando `keyword_research` desde 13 IPs, o sea
 * 13 mensajes por algo que no se puede accionar en el momento y que nunca iba
 * a convertir. Ademas era redundante: el embudo completo (agentes que vieron
 * el 402 → agentes que pagaron) ya sale cada lunes en el digest semanal
 * (surface-digest.ts, "Muro de pago → conversión") y el desglose vive en el
 * panel. Una oportunidad de conversion es material de informe, no de pager.
 */

interface BusinessSignalParams {
  toolName: string;
  paymentType: string;
  payer: string;
  revenueUsdc: number;
  client?: string | null;
  detail?: string | null;
}

const NO_BALANCE_TYPES = new Set(["prepaid_insufficient", "api_key_insufficient", "oauth_insufficient"]);
const FIRST_PAID_TTL_SEC = 7 * 24 * HOUR_SEC;
const NO_BALANCE_ALERT_TTL_SEC = 6 * HOUR_SEC;
const BAZAAR_REJECT_TTL_SEC = 24 * HOUR_SEC;
const CDP_REFUSES_US_TTL_SEC = 24 * HOUR_SEC;

/**
 * Fase 24.7 — positive/actionable business signals that maybeAlertError
 * never surfaces (it only fires for failures): money coming in, a payer
 * converting for the first time, and a payer running dry mid-session. Called
 * from writeEvent() alongside maybeAlertError, for every event (not gated by
 * the error-type set) since these payment_types aren't failures.
 */
export function maybeAlertBusinessSignal(env: AlertEnv, ctx: ExecutionContext, params: BusinessSignalParams): void {
  ctx.waitUntil(
    (async () => {
      try {
        const { toolName, paymentType, payer, revenueUsdc, client, detail } = params;

        // 💰 Credit purchase (either rail). Replayed Polar webhook deliveries
        // (see fiat/order-paid.ts) log revenue 0 with detail starting
        // "replay" — already credited once, not a new sale.
        if (
          (paymentType === "deposit_success" || paymentType === "fiat_deposit_success") &&
          revenueUsdc > 0 &&
          !(detail ?? "").startsWith("replay")
        ) {
          const rail = paymentType === "fiat_deposit_success" ? "fiat" : "crypto";
          await sendTelegram(
            env,
            [
              `💰 compra de créditos (${rail})`,
              `importe: $${revenueUsdc.toFixed(4)}`,
              `payer: ${truncatePayer(payer)}`,
            ].join("\n")
          );
          return;
        }

        // 🟠 CDP settled the payment but its Bazaar crawler refused the listing
        // (settler=cdp bazaar=rejected (reason)): the tool will not enter the
        // catalog until fixed. Once per tool per day; processing/success are
        // the normal answers and stay silent.
        if (paymentType === "x402_paid" && /\bbazaar=rejected\b/.test(detail ?? "")) {
          if (await shouldAlert(env.X402_NONCES, `alert:bazaarreject:${toolName}`, BAZAAR_REJECT_TTL_SEC)) {
            await sendTelegram(
              env,
              [`🟠 Bazaar rechazó el listado de \`${toolName}\``, `detail: ${detail}`].join("\n")
            );
          }
        }

        // 🟠 CDP answers 401 (our key) or 402 (our account has no payment method):
        // our relayer collects meanwhile, paying the gas. Once a day.
        if (paymentType === "x402_paid" && /\bcdp \w+ refuses us\b/.test(detail ?? "")) {
          if (await shouldAlert(env.X402_NONCES, "alert:cdprefusesus", CDP_REFUSES_US_TTL_SEC)) {
            await sendTelegram(
              env,
              `🟠 CDP rechaza nuestra cuenta: ${/HTTP \d+/.exec(detail ?? "")?.[0]}. Con 401, revisar la clave de CDP; con 402, le falta un método de pago. Mientras tanto cobra nuestro relayer, y pagamos nosotros el gas.`
            );
          }
        }

        // 🟢 First paid call from this payer — the conversion the 🟡 paywall
        // alert (maybeAlertPaywallHit) is watching for. At most once/week per
        // payer so a payer's Nth call that week doesn't re-alert.
        if (PAID_TYPES_SET.has(paymentType) && payer && payer !== "anon") {
          if (!(await shouldAlert(env.X402_NONCES, `alert:firstpaid:${payer}`, FIRST_PAID_TTL_SEC))) return;
          await sendTelegram(
            env,
            [
              `🟢 primera llamada pagada de este agente`,
              `tool: \`${toolName}\` · rail: ${paymentType}`,
              `payer: ${truncatePayer(payer)}${client ? ` · client: ${client}` : ""}`,
              ...(detail ? [`detail: ${detail}`] : []),
            ].join("\n")
          );
          return;
        }

        // 🟠 Identified payer ran out of balance mid-session — churn risk or
        // a recharge opportunity, not a ToolSnap malfunction (maybeAlertError
        // deliberately skips these, see the early-return above).
        if (NO_BALANCE_TYPES.has(paymentType)) {
          if (!(await shouldAlert(env.X402_NONCES, `alert:nobalance:${payer}`, NO_BALANCE_ALERT_TTL_SEC))) return;
          await sendTelegram(
            env,
            [
              `🟠 cliente sin saldo`,
              `tool: \`${toolName}\` · rail: ${paymentType}`,
              `payer: ${truncatePayer(payer)}${client ? ` · client: ${client}` : ""}`,
            ].join("\n")
          );
        }
      } catch {
        // Alerts must never break the caller.
      }
    })()
  );
}
