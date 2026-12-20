/**
 * Atomic reservation of pay-per-call x402 nonces (security review 2026-12-20,
 * finding 2).
 *
 * The EIP-3009 nonce used to be written (to KV) only after settlement, and the
 * pre-check in verifyPayment only sees settled nonces, so the same signed
 * authorization sent N times in parallel ran the tool N times and settled
 * once. The pay-per-call gate now reserves (payer, nonce) in D1 BEFORE running
 * the tool: an INSERT on a PRIMARY KEY is atomic, so exactly one of N
 * concurrent calls gets the row and runs; the others are told the
 * authorization is already in use.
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
 *  - settlement attempted         -> the row stays: the authorization is spent
 *    (or may be, if a tx is in flight). It also blocks replays once the KV
 *    entry is gone (7-day TTL or quota).
 */

export type ReserveResult =
  | { kind: "reserved" }
  /** Another call holds (or already spent) this authorization. */
  | { kind: "in_use" }
  /** D1 failed: the caller must not run the tool (fail closed). */
  | { kind: "unavailable"; reason: string };

export async function reserveCallNonce(
  db: D1Database,
  payer: string,
  nonce: string,
  tool: string
): Promise<ReserveResult> {
  try {
    const r = await db
      .prepare(
        "INSERT INTO x402_call_nonces (payer, nonce, tool, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (payer, nonce) DO NOTHING"
      )
      .bind(payer.toLowerCase(), nonce.toLowerCase(), tool, Math.floor(Date.now() / 1000))
      .run();
    const changes = r?.meta?.changes;
    if (changes === 1) return { kind: "reserved" };
    if (changes === 0) return { kind: "in_use" };
    return { kind: "unavailable", reason: "D1 returned no change count for the nonce reservation" };
  } catch (err) {
    return { kind: "unavailable", reason: err instanceof Error ? err.message : String(err) };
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
