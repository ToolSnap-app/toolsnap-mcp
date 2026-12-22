/**
 * Money D1 owes a caller after failing at the wrong moment, kept in KV until
 * D1 takes it.
 *
 * Two things can be left undone when D1 goes down in the middle of a call paid
 * from a balance:
 *  - the tool failed and the refund could not be written;
 *  - the debit's answer was lost and D1 could not say afterwards whether it was
 *    applied (DebitFailedError with charged "unknown"). The tool never ran.
 *
 * Each one is a KV entry with no expiry. The 5-minute cron takes a few of them
 * once an hour: it settles the debit if needed, refunds it, and deletes the
 * entry when D1 confirms. Both steps are safe to repeat (x402/prepaid.ts), so a
 * refund written twice, or an entry KV still lists after deleting it, never
 * pays twice.
 *
 * KV and not D1, because D1 is what is down. It costs a put only when that
 * happens (X402_NONCES has 1,000 a day). If KV fails too, the refund goes to
 * Telegram for someone to do by hand.
 */
import { sendTelegram, type TelegramEnv } from "../alerts/telegram.js";
import { DebitFailedError } from "../d1-errors.js";
import { markMediaJobRefunded } from "../fal/media-jobs.js";
import { debitBalance, microToUsdc, refundDebit, settleDebit, type DebitResult } from "./prepaid.js";

export interface PendingRefundEnv extends TelegramEnv {
  PREPAID_DB: D1Database;
  X402_NONCES?: KVNamespace;
}

/** A debit to give back. */
export interface Refund {
  address: string;
  priceMicro: bigint;
  tool: string;
  /** Nonce of the debit. */
  nonce: string;
  /** The media job it paid for, marked as refunded once it is. */
  jobId?: string;
}

interface PendingRefund extends Omit<Refund, "priceMicro"> {
  priceMicro: string;
  /** Set when it is not known whether the debit was applied: its mark in spend_nonces. */
  debitMark?: string;
  /** When it was noted down, unix ms. */
  since: number;
}

const KEY_PREFIX = "refund_pending:";
/** D1's daily quota is back at 00:00 UTC: what is still here after this long is stuck. */
const STUCK_AFTER_MS = 25 * 60 * 60 * 1000;
/** D1 allows 50 queries per invocation (free plan), shared with the other cron tasks; an entry takes up to 6. */
const MAX_PER_RUN = 5;

/** Refunds this isolate already sent to Telegram: polling a failed media job asks for the same one again. */
const reported = new Set<string>();

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Notes a refund down. True if it will be retried on its own. Never throws. */
async function notePending(env: PendingRefundEnv, refund: Refund, debitMark?: string): Promise<boolean> {
  const { priceMicro, ...rest } = refund;
  const entry: PendingRefund = { ...rest, priceMicro: priceMicro.toString(), ...(debitMark ? { debitMark } : {}), since: Date.now() };
  // One key per attempt: a copy of the same authorization has its own.
  const key = `${KEY_PREFIX}${debitMark ?? refund.nonce}`;
  try {
    if (!env.X402_NONCES) throw new Error("no KV binding");
    // Asked again (a failed media job is polled): keep the first note and its date.
    if (!debitMark && (await env.X402_NONCES.get(key).catch(() => null)) !== null) return true;
    await env.X402_NONCES.put(key, JSON.stringify(entry));
    console.warn(`refund pending, will be retried: ${key} ${microToUsdc(priceMicro)} USDC`);
    return true;
  } catch (err) {
    console.error(`refund pending and not saved (${message(err)}): ${JSON.stringify(entry)}`);
    if (reported.has(key)) return false;
    reported.add(key);
    const sent = await sendTelegram(
      env,
      [
        "🔴 *reembolso pendiente sin guardar*",
        debitMark ? "D1 no confirmó si cobró una llamada que no se ejecutó, y KV no guardó el pendiente." : "Una llamada cobrada falló, D1 no aceptó el reembolso y KV no guardó el pendiente.",
        `cuenta: \`${refund.address}\``,
        `importe: ${microToUsdc(priceMicro)} USDC`,
        `tool: \`${refund.tool}\``,
        `nonce: \`${refund.nonce}\``,
        `Mirar en \`ledger\` ese nonce: si hay un cargo sin su \`${refund.tool}:refund\`, devolverlo a mano.`,
      ].join("\n")
    );
    if (!sent) reported.delete(key);
    return false;
  }
}

/** debitBalance, noting down a debit whose outcome D1 could not confirm. */
export async function debitOrQueue(
  env: PendingRefundEnv,
  address: string,
  priceMicro: bigint,
  nonce: string,
  tool: string
): Promise<DebitResult> {
  try {
    return await debitBalance(env.PREPAID_DB, address, priceMicro, nonce, tool);
  } catch (err) {
    if (err instanceof DebitFailedError && err.charged === "unknown") {
      err.refundQueued = await notePending(env, { address, priceMicro, tool, nonce }, err.attempt.mark);
    }
    throw err;
  }
}

export type RefundOutcome =
  | { refunded: true; balanceMicro: bigint }
  /** Still charged. `pending`: it will be retried until it is done. */
  | { refunded: false; pending: boolean };

/** refundDebit, noting down a refund D1 would not take. Never throws. */
export async function refundOrQueue(env: PendingRefundEnv, refund: Refund): Promise<RefundOutcome> {
  try {
    const balanceMicro = await refundDebit(env.PREPAID_DB, refund.address, refund.priceMicro, refund.tool, refund.nonce);
    return { refunded: true, balanceMicro };
  } catch (err) {
    console.error(`refund failed (${message(err)}): nonce ${refund.nonce}`);
    return { refunded: false, pending: await notePending(env, refund) };
  }
}

/**
 * What a failed call says about its charge: fields for its payment response,
 * and a sentence to add to the error when the money is not back yet.
 */
export function describeRefund(outcome: RefundOutcome, priceMicro: bigint): { fields: Record<string, unknown>; note: string } {
  if (outcome.refunded) return { fields: { refunded: true, balance_usdc: microToUsdc(outcome.balanceMicro) }, note: "" };
  const price = microToUsdc(priceMicro);
  return {
    fields: { refunded: false, refund_pending: outcome.pending, charged_usdc: price },
    note: outcome.pending
      ? ` The ${price} USDC charged for this call could not be refunded yet (temporary database problem); it is refunded automatically once the database is back.`
      : ` The ${price} USDC charged for this call could not be refunded (temporary database problem). If it is not back in your balance soon, write to support@toolsnap.app.`,
  };
}

/** Cron: try pending refunds again, MAX_PER_RUN at a time. Throws only when one is stuck, so the cron alert pages. */
export async function retryPendingRefunds(env: PendingRefundEnv, now = Date.now()): Promise<{ done: number; left: number }> {
  const kv = env.X402_NONCES;
  if (!kv) return { done: 0, left: 0 };
  const { keys } = await kv.list({ prefix: KEY_PREFIX });
  // In random order, so entries that keep failing do not hold back the rest.
  const names = keys.map((k) => k.name).sort(() => Math.random() - 0.5);
  let done = 0;
  const stuck: string[] = [];
  for (const name of names.slice(0, MAX_PER_RUN)) {
    const raw = await kv.get(name);
    if (raw === null) {
      done++; // deleted; the listing is behind
      continue;
    }
    let since = 0;
    try {
      const entry = JSON.parse(raw) as PendingRefund;
      since = entry.since;
      await settlePending(env, entry);
      await kv.delete(name);
      done++;
      console.log(`pending refund settled: ${name}`);
    } catch (err) {
      console.warn(`pending refund not settled yet (${message(err)}): ${name}`);
      if (!(now - since < STUCK_AFTER_MS)) stuck.push(`${name}: ${message(err)}`);
    }
  }
  if (stuck.length) throw new Error(`${stuck.length} refund(s) stuck for more than a day. ${stuck[0]}`);
  return { done, left: names.length - done };
}

async function settlePending(env: PendingRefundEnv, entry: PendingRefund): Promise<void> {
  const db = env.PREPAID_DB;
  if (entry.debitMark) {
    const debit = await settleDebit(db, { mark: entry.debitMark, address: entry.address.toLowerCase(), nonce: entry.nonce });
    if (!debit.charged) return;
  }
  await refundDebit(db, entry.address, BigInt(entry.priceMicro), entry.tool, entry.nonce);
  if (entry.jobId) await markMediaJobRefunded(db, entry.jobId);
}
