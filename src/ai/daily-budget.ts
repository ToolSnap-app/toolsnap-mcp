// Fase 4 (review of PR #180, decisions 3, 9 and 10) — daily spend circuit
// breaker and per-payer failure limit for the AI document tools, in D1
// (migrations/0021_ai_spend.sql). No KV write on this path: KV's 1,000 daily
// puts are shared with the x402 nonces of every paid tool.
//
// Spend: before any provider is called, the call's COGS bound is RESERVED
// with one atomic statement (INSERT ... ON CONFLICT DO UPDATE ... RETURNING),
// so N parallel calls see N reservations; a reservation that passes the
// limit is undone and the call refused. When the call ends, the reservation
// is replaced by the real cost (failures included: it is money spent).
//
// Failures: uncharged failures per payer and day; past MAX_FAILURES that
// payer is refused until 00:00 UTC, others are not affected.
//
// Fail closed: if D1 errors (for example the migration is not applied yet),
// the AI tools do not run. Nothing else uses these tables.

import { sendTelegram, type TelegramEnv } from "../alerts/telegram.js";
import { AiToolError } from "./config.js";

export interface AiBudgetEnv extends TelegramEnv {
  PREPAID_DB: D1Database;
  AI_DAILY_BUDGET_USD?: string;
}

/** Uncharged failures one payer may cause per UTC day (decision 10). */
export const MAX_FAILURES = 20;

const today = (): string => new Date().toISOString().slice(0, 10);
const now = (): number => Math.floor(Date.now() / 1000);
const toMicro = (usd: number): number => Math.max(0, Math.ceil(usd * 1_000_000));

function limitMicro(env: AiBudgetEnv): number {
  const usd = Number(env.AI_DAILY_BUDGET_USD ?? "5");
  return Math.round((Number.isFinite(usd) && usd > 0 ? usd : 5) * 1_000_000);
}

const unavailable = () =>
  new AiToolError("The AI document tools are not available right now (spend ledger unavailable); not charged.", "config");

async function addSpend(env: AiBudgetEnv, day: string, micro: number): Promise<number> {
  const row = await env.PREPAID_DB.prepare(
    "INSERT INTO ai_daily_spend (day, spent_micro, updated_at) VALUES (?, ?, ?) ON CONFLICT(day) DO UPDATE SET spent_micro = spent_micro + excluded.spent_micro, updated_at = excluded.updated_at RETURNING spent_micro"
  )
    .bind(day, micro, now())
    .first<{ spent_micro: number }>();
  if (!row || typeof row.spent_micro !== "number") throw new Error("no spend row returned");
  return row.spent_micro;
}

/** A reservation taken before calling providers; settle() it exactly once. */
export interface SpendReservation {
  settle(realCogsUsd: number, charged: boolean): Promise<void>;
}

async function addFailure(env: AiBudgetEnv, day: string, payer: string, n: number): Promise<number> {
  const row = await env.PREPAID_DB.prepare(
    "INSERT INTO ai_daily_failures (day, payer, failures, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(day, payer) DO UPDATE SET failures = failures + excluded.failures, updated_at = excluded.updated_at RETURNING failures"
  )
    .bind(day, payer, n, now())
    .first<{ failures: number }>();
  if (!row || typeof row.failures !== "number") throw new Error("no failures row returned");
  return row.failures;
}

/**
 * Reserves one possible failure for the payer and `boundUsd` of today's
 * budget, both atomically (review of PR #180, final pass): every call counts
 * as a failure until it settles, so a parallel burst cannot pass the limit.
 * Throws (no charge, no provider call) if the payer is over its failure
 * limit, the budget would be passed, or D1 is unavailable; whatever it
 * reserved is undone first.
 */
export async function reserveAiSpend(env: AiBudgetEnv, payer: string, boundUsd: number): Promise<SpendReservation> {
  const day = today();
  const limit = limitMicro(env);
  const reserved = toMicro(boundUsd);

  let failures: number;
  try {
    failures = await addFailure(env, day, payer, 1);
  } catch {
    throw unavailable();
  }
  if (failures > MAX_FAILURES) {
    await addFailure(env, day, payer, -1).catch(() => {});
    throw new AiToolError(`Too many failed calls from this account today (${MAX_FAILURES} uncharged failures); the AI document tools are paused for it until 00:00 UTC. Not charged.`, "budget");
  }

  let after: number;
  try {
    after = await addSpend(env, day, reserved);
  } catch {
    await addFailure(env, day, payer, -1).catch(() => {});
    throw unavailable();
  }
  if (after > limit) {
    await addSpend(env, day, -reserved).catch(() => {});
    await addFailure(env, day, payer, -1).catch(() => {});
    throw new AiToolError("The AI document tools are at capacity for today (daily budget reached); not charged. Try again after 00:00 UTC.", "budget");
  }

  let done = false;
  return {
    async settle(realCogsUsd: number, charged: boolean) {
      if (done) return;
      done = true;
      const real = toMicro(realCogsUsd);
      try {
        const total = await addSpend(env, day, real - reserved);
        const before = total - real; // the day's total before this call (its reservation replaced by its real cost)
        if (before < limit * 0.8 && total >= limit * 0.8) {
          // Exactly one call crosses 80 % (the update is atomic): no dedupe store needed.
          await sendTelegram(env, `AI document tools: daily budget at ${Math.floor((total * 100) / limit)}% ($${(total / 1e6).toFixed(3)} / $${(limit / 1e6).toFixed(2)}). They stop at 100% until 00:00 UTC.`).catch(() => false);
        }
        // The failure reserved up front stays only for an uncharged call that
        // cost us something (final pass, point 2): a charged call, or a failure
        // that never reached a provider (a 404, a document without text), releases it.
        if (charged || real === 0) await addFailure(env, day, payer, -1);
      } catch (err) {
        // On a D1 error the reservations stay counted (the safe side); never fail the caller's result.
        console.warn("ai spend settle failed:", err instanceof Error ? err.message : String(err));
      }
    },
  };
}
