-- Fase 4 — AI document tools (doc_find, doc_ask, doc_extract): daily spend
-- circuit breaker and per-payer failure limit (review of PR #180, second
-- pass, decisions 9 and 10). src/ai/daily-budget.ts.
--
-- ai_daily_spend: one row per UTC day. Every call RESERVES its COGS bound
-- with a single INSERT ... ON CONFLICT DO UPDATE ... RETURNING (atomic, so
-- parallel calls cannot all read the same old total), undoes the reservation
-- if it passes AI_DAILY_BUDGET_USD, and adjusts it to the real cost at the end.
--
-- ai_daily_failures: uncharged failures that cost us something, per payer
-- (account address or wallet) and day. Each call reserves one up front
-- (atomic, RETURNING) and releases it if it is charged or cost nothing; past
-- 20, that payer is refused until the next day.
--
-- Until this migration is applied the AI tools fail closed (they never run)
-- and nothing else is affected. Apply before turning AI_TOOLS_ENABLED on.
CREATE TABLE IF NOT EXISTS ai_daily_spend (
  day TEXT PRIMARY KEY,                    -- YYYY-MM-DD (UTC)
  spent_micro INTEGER NOT NULL DEFAULT 0,  -- reserved + real COGS, micro-USD
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_daily_failures (
  day TEXT NOT NULL,
  payer TEXT NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (day, payer)
);
