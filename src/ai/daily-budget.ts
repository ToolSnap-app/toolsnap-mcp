// Fase 4 (review of PR #180, decision 3) — daily spend circuit breaker for
// the AI document tools, the same shape as fal's (src/fal/budget.ts): one KV
// counter of estimated COGS per UTC day, checked BEFORE any provider is
// called (a call over the limit throws, so it is not charged) and increased
// with the real cost after the providers were used, failures included.
//
// Not atomic (KV has no increment): a soft backstop bounding a bad day, not a
// financial guarantee. Correct per-call pricing and the balance-only rails are
// the primary defence. KV writes are best-effort (Fase 25.14).

import { sendTelegram, type TelegramEnv } from "../alerts/telegram.js";
import { AiToolError } from "./config.js";

export interface AiBudgetEnv extends TelegramEnv {
  X402_NONCES: KVNamespace;
  AI_DAILY_BUDGET_USD?: string;
}

function todayKey(): string {
  return `ai-cogs:${new Date().toISOString().slice(0, 10)}`;
}

function limitMicro(env: AiBudgetEnv): bigint {
  const usd = Number(env.AI_DAILY_BUDGET_USD ?? "5");
  return BigInt(Math.round((Number.isFinite(usd) && usd > 0 ? usd : 5) * 1_000_000));
}

async function spentToday(env: AiBudgetEnv): Promise<bigint> {
  try {
    const raw = await env.X402_NONCES.get(todayKey());
    return raw ? BigInt(raw) : 0n;
  } catch {
    return 0n; // KV read failure: do not block the call (soft breaker)
  }
}

/** Throws (no charge, no provider call) if today's COGS plus this call's bound would pass the limit. */
export async function checkAiBudget(env: AiBudgetEnv, estimatedCogsUsd: number): Promise<void> {
  const est = BigInt(Math.ceil(estimatedCogsUsd * 1_000_000));
  if ((await spentToday(env)) + est > limitMicro(env)) {
    throw new AiToolError("The AI document tools are at capacity for today (daily budget reached); not charged. Try again after 00:00 UTC.", "budget");
  }
}

/** Adds the real COGS of a call to today's counter; alerts once at 80 %. */
export async function recordAiCost(env: AiBudgetEnv, cogsUsd: number): Promise<void> {
  const add = BigInt(Math.ceil(cogsUsd * 1_000_000));
  if (add <= 0n) return;
  const key = todayKey();
  const current = await spentToday(env);
  const next = current + add;
  await env.X402_NONCES.put(key, next.toString(), { expirationTtl: 172_800 }).catch((err: unknown) => {
    console.warn("ai budget KV write failed:", err instanceof Error ? err.message : String(err));
  });
  const limit = limitMicro(env);
  const before = Number((current * 100n) / limit);
  const after = Number((next * 100n) / limit);
  if (before < 80 && after >= 80) {
    const alertKey = `ai-budget-alert:${key}`;
    try {
      if (await env.X402_NONCES.get(alertKey)) return;
      await env.X402_NONCES.put(alertKey, "1", { expirationTtl: 172_800 });
      await sendTelegram(env, `AI document tools: daily budget at ${after}% ($${(Number(next) / 1e6).toFixed(3)} / $${(Number(limit) / 1e6).toFixed(2)}). They stop at 100% until 00:00 UTC.`);
    } catch {
      // Alerts must never break the caller.
    }
  }
}
