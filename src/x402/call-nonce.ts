/**
 * Atomic reservation of x402 EIP-3009 nonces (security reviews 2026-12-20:
 * PR #180 finding 2, PR #181 findings 2, 4, 6 and 7).
 *
 * The EIP-3009 nonce used to be written (to KV) only after settlement, and the
 * pre-check in verifyPayment only sees settled nonces, so the same signed
 * authorization sent N times in parallel ran the tool N times (or credited a
 * deposit N times) and settled once. The pay-per-call gate and account_deposit
 * now reserve (payer, nonce) in D1 BEFORE doing anything: an INSERT on a
 * PRIMARY KEY is atomic, so exactly one of N concurrent calls gets the row.
 *
 * Why D1 and not KV: KV is eventually consistent with no compare-and-set (two
 * isolates can both read "absent" and both write) and X402_NONCES has a 1,000
 * puts/day quota shared with alerts and caches. D1 is a single SQLite writer
 * with real constraints, already holds the prepaid spend_nonces for the same
 * reason, and has no per-day write quota that matters here.
 *
 * Lifecycle (migrations/0020_x402_call_nonces.sql):
 *  - tool fails before settlement -> releaseCallNonce: nothing was charged and
 *    the signature is still valid, so the client may retry with it;
 *  - settlement attempted         -> the row stays (resolveCallNonce marks it
 *    done): the authorization is spent, or may be. It also blocks replays once
 *    the KV entry is gone (7-day TTL or quota);
 *  - account_deposit              -> the row stays, always.
 *
 * One call in flight per payer (tools with their own cost): the reservation is
 * refused while the same payer has an unresolved reservation younger than
 * IN_FLIGHT_WINDOW_SEC, in the same INSERT, so it is atomic too. Without it,
 * five different authorizations from a wallet holding the price of one ran
 * five fal.ai calls for one charge and could drain FAL_DAILY_BUDGET_USD.
 */

/** How long an unresolved reservation blocks its payer's next costly call. */
export const IN_FLIGHT_WINDOW_SEC = 120;

export type ReserveResult =
  | { kind: "reserved" }
  /** Another call holds (or already spent) this authorization. */
  | { kind: "in_use" }
  /** The payer has another costly call in flight (oneInFlightPerPayer). */
  | { kind: "payer_busy" }
  /** D1 failed: the caller must not run anything (fail closed). */
  | { kind: "unavailable"; reason: string };

export interface ReserveRequest {
  payer: string;
  nonce: string;
  tool: string;
  /** authorization.validBefore (unix seconds), kept so old rows can be purged safely. */
  validBefore: number;
  /** Refuse while this payer has another unresolved reservation (tools with their own cost). */
  oneInFlightPerPayer: boolean;
  now?: number;
}

export async function reserveCallNonce(db: D1Database, req: ReserveRequest): Promise<ReserveResult> {
  const payer = req.payer.toLowerCase();
  const nonce = req.nonce.toLowerCase();
  const now = req.now ?? Math.floor(Date.now() / 1000);
  try {
    const r = req.oneInFlightPerPayer
      ? await db
          .prepare(
            `INSERT INTO x402_call_nonces (payer, nonce, tool, valid_before, resolved, created_at)
             SELECT ?, ?, ?, ?, 0, ?
             WHERE NOT EXISTS (
               SELECT 1 FROM x402_call_nonces WHERE payer = ? AND resolved = 0 AND created_at > ?
             )
             ON CONFLICT (payer, nonce) DO NOTHING`
          )
          .bind(payer, nonce, req.tool, req.validBefore, now, payer, now - IN_FLIGHT_WINDOW_SEC)
          .run()
      : await db
          .prepare(
            `INSERT INTO x402_call_nonces (payer, nonce, tool, valid_before, resolved, created_at)
             VALUES (?, ?, ?, ?, 1, ?)
             ON CONFLICT (payer, nonce) DO NOTHING`
          )
          .bind(payer, nonce, req.tool, req.validBefore, now)
          .run();
    const changes = r?.meta?.changes;
    if (changes === 1) return { kind: "reserved" };
    if (changes !== 0) return { kind: "unavailable", reason: "D1 returned no change count for the nonce reservation" };
    if (!req.oneInFlightPerPayer) return { kind: "in_use" };
    // Refused: either this nonce exists, or the payer has a call in flight.
    const same = await db
      .prepare("SELECT 1 AS hit FROM x402_call_nonces WHERE payer = ? AND nonce = ?")
      .bind(payer, nonce)
      .first();
    return same ? { kind: "in_use" } : { kind: "payer_busy" };
  } catch (err) {
    return { kind: "unavailable", reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Mark a reservation as done (settlement attempted), so it stops blocking the
 * payer's next costly call. Never throws: if D1 refuses, the block simply
 * expires after IN_FLIGHT_WINDOW_SEC.
 */
export async function resolveCallNonce(db: D1Database, payer: string, nonce: string): Promise<void> {
  try {
    await db
      .prepare("UPDATE x402_call_nonces SET resolved = 1 WHERE payer = ? AND nonce = ? AND resolved = 0")
      .bind(payer.toLowerCase(), nonce.toLowerCase())
      .run();
  } catch (err) {
    console.warn("x402 call-nonce resolve failed (expires on its own):", err instanceof Error ? err.message : String(err));
  }
}

/**
 * Give a reserved authorization back after the tool failed (never settled).
 * Never throws: if D1 refuses, the authorization just stays spent and the
 * client signs a new one, which costs it nothing.
 */
export async function releaseCallNonce(db: D1Database, payer: string, nonce: string): Promise<void> {
  try {
    await db
      .prepare("DELETE FROM x402_call_nonces WHERE payer = ? AND nonce = ?")
      .bind(payer.toLowerCase(), nonce.toLowerCase())
      .run();
  } catch (err) {
    console.warn("x402 call-nonce release failed (authorization stays spent):", err instanceof Error ? err.message : String(err));
  }
}

export type AcceptTxResult =
  | { kind: "recorded" }
  /** This transaction was already accepted as payment for another authorization. */
  | { kind: "tx_already_counted" }
  | { kind: "error"; reason: string };

/**
 * Record the transaction accepted as payment for this reservation (review of
 * PR #181, decision 14), and resolve it in the same statement. The unique
 * index on tx_hash refuses a transaction already counted for another
 * authorization. Never throws.
 */
export async function recordAcceptedTx(db: D1Database, payer: string, nonce: string, txHash: string): Promise<AcceptTxResult> {
  try {
    await db
      .prepare("UPDATE x402_call_nonces SET tx_hash = ?, resolved = 1 WHERE payer = ? AND nonce = ?")
      .bind(txHash.toLowerCase(), payer.toLowerCase(), nonce.toLowerCase())
      .run();
    return { kind: "recorded" };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (/UNIQUE constraint failed/i.test(reason)) return { kind: "tx_already_counted" };
    return { kind: "error", reason };
  }
}
