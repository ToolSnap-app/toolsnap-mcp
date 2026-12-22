/**
 * Prepaid balance logic for toolsnap-mcp (Fase 8 — retention).
 *
 * Model (non-refundable credits):
 *  - An agent makes ONE x402 deposit (>= min) -> we settle on-chain once and
 *    credit its balance in D1, keyed by the depositing address.
 *  - Subsequent paid calls are DEBITED off-chain from that balance at a
 *    discounted price ($0.01 vs $0.02 pay-per-call) — no 402, no gas per call.
 *  - balance < price -> 402 recharge.
 *
 * Money-safety properties:
 *  1. No double-spend / no negative balance: the debit is ONE D1 batch (a
 *     transaction) whose writes all depend on the balance covering the price.
 *  2. All or nothing: balance, nonce and ledger row are written together or
 *     not at all, both in the debit and in the refund. A D1 failure never
 *     leaves a call charged and not run: see debitBalance and
 *     x402/pending-refunds.ts.
 *  3. No charge for failed tool runs: the debit is refunded if the tool throws.
 *  4. No replay of a spend authorization: the same transaction only charges if
 *     the nonce is not in spend_nonces (PRIMARY KEY), so N copies of one
 *     signed authorization charge once.
 *  5. The spend signature CANNOT move on-chain funds: it is an EIP-712 message
 *     over a ToolSnap-specific domain (no verifyingContract), NOT an EIP-3009
 *     token transfer authorization. Signing it only authorizes debiting the
 *     signer's own prepaid balance on this server.
 *
 * All monetary amounts are integers in micro-USDC (6 decimals). Never floats.
 */

import { recoverTypedDataAddress, getAddress, type Hex, type Address } from "viem";
import { DebitFailedError, isD1Rejection } from "../d1-errors.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Convert a "USDC" decimal string (e.g. "0.01") to integer micro-USDC. */
export function usdcToMicro(usdc: string): bigint {
  const [whole, frac = ""] = usdc.trim().split(".");
  const fracPadded = (frac + "000000").slice(0, 6);
  return BigInt(whole || "0") * 1_000_000n + BigInt(fracPadded || "0");
}

/** Format integer micro-USDC as a decimal USDC string (e.g. 10000n -> "0.010000"). */
export function microToUsdc(micro: bigint): string {
  const neg = micro < 0n;
  const a = neg ? -micro : micro;
  const whole = a / 1_000_000n;
  const frac = (a % 1_000_000n).toString().padStart(6, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

/** Max validity window for a spend authorization (seconds). */
const SPEND_AUTH_MAX_WINDOW_SEC = 600n;

/**
 * EIP-712 domain for prepaid spend authorizations.
 * Deliberately has NO verifyingContract and a ToolSnap-specific name, so the
 * USDC contract (or any token) can never honour a signature of this type —
 * signing it is safe and only proves control of the address for off-chain
 * balance debiting on this server.
 */
const SPEND_AUTH_DOMAIN = {
  name: "ToolSnap Prepaid",
  version: "1",
  chainId: 8453,
} as const;

const SPEND_AUTH_TYPES = {
  SpendAuthorization: [
    { name: "address", type: "address" },
    { name: "tool", type: "string" },
    { name: "maxAmount", type: "uint256" },
    { name: "nonce", type: "bytes32" },
    { name: "validBefore", type: "uint256" },
  ],
} as const;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** D1 + config bindings used by prepaid logic. */
export interface PrepaidEnv {
  PREPAID_DB: D1Database;
  X402_PREPAID_PRICE_USDC: string;
  X402_MIN_DEPOSIT_USDC: string;
}

/** A signed spend authorization carried in _meta["x402/prepaid-spend"]. */
export interface SpendAuthProof {
  authorization: {
    address: string;
    tool: string;
    maxAmount: string; // micro-USDC the agent authorizes for this call
    nonce: string; // 0x bytes32
    validBefore: string; // unix seconds
  };
  signature: string; // 0x 65-byte
}

export interface VerifySpendResult {
  ok: boolean;
  reason?: string;
  payer?: string; // lowercase address
  maxAmount?: bigint;
  nonce?: string;
}

// ---------------------------------------------------------------------------
// Spend-authorization verification (off-chain, no gas, cannot move funds)
// ---------------------------------------------------------------------------

/**
 * Verify a prepaid SpendAuthorization signature and fields.
 * Does NOT touch the balance or consume the nonce — the caller does that
 * atomically against D1.
 */
export async function verifySpendAuthorization(
  proof: unknown,
  toolName: string,
  priceMicro: bigint
): Promise<VerifySpendResult> {
  if (!proof || typeof proof !== "object") {
    return { ok: false, reason: "Missing or invalid prepaid spend authorization" };
  }
  const p = proof as Record<string, unknown>;
  const auth = p["authorization"] as Record<string, unknown> | undefined;
  const signature = p["signature"];
  if (!auth || typeof auth !== "object") {
    return { ok: false, reason: "Missing authorization object" };
  }
  if (typeof signature !== "string" || !signature.startsWith("0x")) {
    return { ok: false, reason: "Missing or malformed signature" };
  }

  const address = String(auth["address"] ?? "");
  const tool = String(auth["tool"] ?? "");
  const maxAmountStr = String(auth["maxAmount"] ?? "0");
  const nonce = String(auth["nonce"] ?? "");
  const validBeforeStr = String(auth["validBefore"] ?? "0");

  if (!address || !nonce) {
    return { ok: false, reason: "Incomplete authorization fields" };
  }
  // Exactly bytes32. A nonce ending in 0 recovers the same signer without that
  // last character, and spend_nonces would take it for a different one.
  if (!/^0x[0-9a-f]{64}$/i.test(nonce)) {
    return { ok: false, reason: "Invalid nonce: expected bytes32 (0x and 64 hex characters)" };
  }

  // Bind the auth to THIS tool — a signature for one tool can't be used for another.
  if (tool !== toolName) {
    return { ok: false, reason: `Authorization tool mismatch: signed for "${tool}", called "${toolName}"` };
  }

  let maxAmount: bigint;
  let validBefore: bigint;
  try {
    maxAmount = BigInt(maxAmountStr);
    validBefore = BigInt(validBeforeStr);
  } catch {
    return { ok: false, reason: "Invalid maxAmount/validBefore" };
  }

  // The agent must authorize at least the price (caps its per-call exposure).
  if (maxAmount < priceMicro) {
    return { ok: false, reason: `Authorized maxAmount ${maxAmount} below price ${priceMicro}` };
  }

  // Time window: must be in the future but not absurdly far (bounds replay window).
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (validBefore <= now) {
    return { ok: false, reason: "Spend authorization expired" };
  }
  if (validBefore > now + SPEND_AUTH_MAX_WINDOW_SEC) {
    return { ok: false, reason: `validBefore too far in the future (max ${SPEND_AUTH_MAX_WINDOW_SEC}s)` };
  }

  // Recover signer and assert it equals the claimed address.
  let recovered: string;
  try {
    recovered = await recoverTypedDataAddress({
      domain: SPEND_AUTH_DOMAIN,
      types: SPEND_AUTH_TYPES,
      primaryType: "SpendAuthorization",
      message: {
        address: getAddress(address) as Address,
        tool,
        maxAmount,
        nonce: nonce as Hex,
        validBefore,
      },
      signature: signature as Hex,
    });
  } catch (err) {
    return { ok: false, reason: `Spend signature recovery failed: ${err instanceof Error ? err.message : String(err)}` };
  }

  if (recovered.toLowerCase() !== address.toLowerCase()) {
    return { ok: false, reason: `Spend signer mismatch: recovered ${recovered}, expected ${address}` };
  }

  return { ok: true, payer: address.toLowerCase(), maxAmount, nonce: nonce.toLowerCase() };
}

// ---------------------------------------------------------------------------
// D1 balance operations
// ---------------------------------------------------------------------------

/** Read the current prepaid balance (micro-USDC) for an address. 0 if none. */
export async function getBalanceMicro(db: D1Database, address: string): Promise<bigint> {
  const row = await db
    .prepare("SELECT balance_micro FROM balances WHERE address = ?")
    .bind(address.toLowerCase())
    .first<{ balance_micro: number }>();
  return row ? BigInt(row.balance_micro) : 0n;
}

export interface DebitResult {
  ok: boolean;
  reason?: "insufficient" | "replay";
  balanceAfter?: bigint;
}

/** One attempt at a debit: enough to find out later whether D1 applied it. */
export interface DebitAttempt {
  /** Row in spend_nonces that only this attempt writes ("debit:<uuid>"). */
  mark: string;
  address: string;
  nonce: string;
}

/** Owner of the mark of an attempt that was called off: it never charged and never will. */
const VOID = "void";

/** Waits before trying again to settle a debit or a refund D1 did not answer for. */
const RETRY_DELAYS_MS = [100, 400];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Atomically debit `priceMicro` from `address`, consuming the single-use
 * `nonce`. Returns ok=false with reason "insufficient" if the balance can't
 * cover it, or "replay" if the nonce was already used (nothing changes in
 * either case).
 *
 * The mark, the nonce, the balance and the ledger row go in ONE D1 batch,
 * which D1 runs as a transaction. An UPDATE that matches no row does not roll
 * a batch back, so the condition is not left to the UPDATE: the first
 * statement writes this attempt's mark only if the balance covers the price
 * and the nonce is unused, and every other write requires the mark. No SQL
 * error is part of the normal flow: whatever D1 throws is a real failure.
 *
 * When the batch throws, D1 may still have applied it (the connection can be
 * lost after the commit). The mark settles it (settleDebit): applied, so the
 * call goes on as charged; or not, and then it is called off for good. Throws
 * DebitFailedError when nothing was charged, or when D1 cannot say.
 */
export async function debitBalance(
  db: D1Database,
  address: string,
  priceMicro: bigint,
  nonce: string,
  tool: string
): Promise<DebitResult> {
  const addr = address.toLowerCase();
  const now = Math.floor(Date.now() / 1000);
  const price = Number(priceMicro);
  const attempt: DebitAttempt = { mark: `debit:${crypto.randomUUID()}`, address: addr, nonce };

  // A read first. With D1 down it fails here, before anything can be charged,
  // and a replay or an empty balance costs no write. The batch checks again.
  let before: { seen: number; balance_micro: number | null } | null;
  try {
    before = await db
      .prepare(
        "SELECT EXISTS (SELECT 1 FROM spend_nonces WHERE nonce = ?) AS seen, (SELECT balance_micro FROM balances WHERE address = ?) AS balance_micro"
      )
      .bind(nonce, addr)
      .first<{ seen: number; balance_micro: number | null }>();
  } catch (err) {
    throw new DebitFailedError(false, attempt, err);
  }
  if (before?.seen) return { ok: false, reason: "replay" };
  if ((before?.balance_micro ?? 0) < price) return { ok: false, reason: "insufficient" };

  const marked = "EXISTS (SELECT 1 FROM spend_nonces WHERE nonce = ?)";
  let results: D1Result<{ balance_micro?: number; seen?: number }>[];
  try {
    results = await db.batch<{ balance_micro?: number; seen?: number }>([
      db
        .prepare(
          `INSERT INTO spend_nonces (nonce, address, created_at)
           SELECT ?, address, ? FROM balances
           WHERE address = ? AND balance_micro >= ? AND NOT EXISTS (SELECT 1 FROM spend_nonces WHERE nonce = ?)`
        )
        .bind(attempt.mark, now, addr, price, nonce),
      db
        .prepare(`INSERT INTO spend_nonces (nonce, address, created_at) SELECT ?, ?, ? WHERE ${marked}`)
        .bind(nonce, addr, now, attempt.mark),
      db
        .prepare(
          `UPDATE balances SET balance_micro = balance_micro - ?, total_spent_micro = total_spent_micro + ?, updated_at = ?
           WHERE address = ? AND ${marked}
           RETURNING balance_micro`
        )
        .bind(price, price, now, addr, attempt.mark),
      db
        .prepare(
          `INSERT INTO ledger (address, kind, amount_micro, balance_after, tool, nonce, created_at)
           SELECT address, 'debit', ?, balance_micro, ?, ?, ? FROM balances WHERE address = ? AND ${marked}`
        )
        .bind(-price, tool, nonce, now, addr, attempt.mark),
      db.prepare("SELECT EXISTS (SELECT 1 FROM spend_nonces WHERE nonce = ?) AS seen").bind(nonce),
    ]);
  } catch (err) {
    return recoverDebit(db, attempt, err);
  }

  const debited = results[2].results[0];
  if (debited) return { ok: true, balanceAfter: BigInt(debited.balance_micro!) };
  // Lost a race since the read above: to a copy of this authorization, or to
  // another call that spent the balance.
  return { ok: false, reason: results[4].results[0]?.seen ? "replay" : "insufficient" };
}

/** The debit batch threw: find out what D1 did with it, or say that nobody knows. */
async function recoverDebit(db: D1Database, attempt: DebitAttempt, cause: unknown): Promise<DebitResult> {
  // SQLite or the quota refused it, so it was rolled back. That is read from an
  // error text, so D1 is asked all the same, once; the text only decides when
  // D1 does not answer.
  const refused = isD1Rejection(cause);
  for (const wait of refused ? [0] : [0, ...RETRY_DELAYS_MS]) {
    if (wait) await sleep(wait);
    let state: Awaited<ReturnType<typeof settleDebit>>;
    try {
      state = await settleDebit(db, attempt);
    } catch {
      continue;
    }
    if (!state.charged) throw new DebitFailedError(false, attempt, cause);
    return { ok: true, balanceAfter: state.balanceAfter };
  }
  throw new DebitFailedError(refused ? false : "unknown", attempt, cause);
}

/**
 * Whether D1 applied a debit whose answer was lost, for good. If the attempt's
 * mark is not there, the debit was not applied, and this writes the mark as
 * void: a batch still on its way to D1 then hits the PRIMARY KEY and rolls
 * back, so "not charged" stays true. The caller's nonce is not spent by that.
 * Safe to repeat. Throws if D1 fails.
 */
export async function settleDebit(
  db: D1Database,
  attempt: DebitAttempt
): Promise<{ charged: false } | { charged: true; balanceAfter: bigint }> {
  const now = Math.floor(Date.now() / 1000);
  const [, state] = await db.batch<{ owner: string; balance_after: number | null }>([
    db
      .prepare("INSERT INTO spend_nonces (nonce, address, created_at) VALUES (?, ?, ?) ON CONFLICT (nonce) DO NOTHING")
      .bind(attempt.mark, VOID, now),
    db
      .prepare(
        `SELECT s.address AS owner, l.balance_after FROM spend_nonces s
         LEFT JOIN ledger l ON l.nonce = ? AND l.address = ? AND l.kind = 'debit' AND l.amount_micro < 0
         WHERE s.nonce = ? LIMIT 1`
      )
      .bind(attempt.nonce, attempt.address, attempt.mark),
  ]);
  const row = state.results[0];
  if (!row) throw new Error("debit mark not found after writing it");
  if (row.owner === VOID) return { charged: false };
  return { charged: true, balanceAfter: BigInt(row.balance_after ?? 0) };
}

/**
 * Refund a debit (the tool failed after it) and write its ledger entry, in one
 * D1 batch: both or neither. At most one refund per debit nonce: every write
 * requires that the ledger has none yet, so it is safe to repeat after an
 * error whose outcome is unknown, and it is repeated here a few times. Returns
 * the balance; throws if D1 keeps failing (see refundOrQueue).
 */
export async function refundDebit(
  db: D1Database,
  address: string,
  priceMicro: bigint,
  tool: string,
  nonce: string
): Promise<bigint> {
  const addr = address.toLowerCase();
  const now = Math.floor(Date.now() / 1000);
  const price = Number(priceMicro);
  const notRefunded = "NOT EXISTS (SELECT 1 FROM ledger WHERE nonce = ? AND kind = 'debit' AND amount_micro > 0)";
  for (let i = 0; ; i++) {
    try {
      const results = await db.batch<{ balance_micro: number }>([
        db
          .prepare(
            `UPDATE balances SET balance_micro = balance_micro + ?, total_spent_micro = total_spent_micro - ?, updated_at = ?
             WHERE address = ? AND ${notRefunded}`
          )
          .bind(price, price, now, addr, nonce),
        db
          .prepare(
            `INSERT INTO ledger (address, kind, amount_micro, balance_after, tool, nonce, created_at)
             SELECT address, 'debit', ?, balance_micro, ?, ?, ? FROM balances WHERE address = ? AND ${notRefunded}`
          )
          .bind(price, `${tool}:refund`, nonce, now, addr, nonce),
        db.prepare("SELECT balance_micro FROM balances WHERE address = ?").bind(addr),
      ]);
      const row = results[2].results[0];
      if (!row) throw new Error(`refund: no balance row for ${addr}`);
      return BigInt(row.balance_micro);
    } catch (err) {
      if (i >= RETRY_DELAYS_MS.length || isD1Rejection(err)) throw err;
      await sleep(RETRY_DELAYS_MS[i]);
    }
  }
}

/**
 * Credit a settled deposit to an address (upsert) and write a deposit ledger
 * entry. Called AFTER the on-chain settle succeeds.
 */
export async function creditDeposit(
  db: D1Database,
  address: string,
  amountMicro: bigint,
  txHash: string,
  nonce: string
): Promise<bigint> {
  const addr = address.toLowerCase();
  const now = Math.floor(Date.now() / 1000);
  const amount = Number(amountMicro);

  await db
    .prepare(
      `INSERT INTO balances (address, balance_micro, total_deposited_micro, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(address) DO UPDATE SET
         balance_micro = balance_micro + excluded.balance_micro,
         total_deposited_micro = total_deposited_micro + excluded.total_deposited_micro,
         updated_at = excluded.updated_at`
    )
    .bind(addr, amount, amount, now, now)
    .run();

  const balanceAfter = await getBalanceMicro(db, addr);

  await db
    .prepare(
      "INSERT INTO ledger (address, kind, amount_micro, balance_after, tx_hash, nonce, created_at) VALUES (?, 'deposit', ?, ?, ?, ?, ?)"
    )
    .bind(addr, amount, Number(balanceAfter), txHash, nonce, now)
    .run();

  return balanceAfter;
}

export type DepositCreditResult =
  | { kind: "credited"; balanceAfter: bigint }
  | { kind: "already_credited" }
  /** The transaction was already accepted as payment for another authorization. */
  | { kind: "tx_already_counted" };

/**
 * Credit an x402 deposit at most once per (payer, nonce), and a payment
 * transaction at most once overall (review of PR #181, decisions 10 and 14).
 * The claim of the tx hash on the reservation, the marker row in
 * x402_deposit_credits, the balance upsert and the ledger row go in ONE D1
 * batch, which D1 runs as a transaction: if the marker or the tx hash already
 * exists, the whole batch rolls back. Throws on other D1 errors (nothing
 * credited then either).
 */
export async function creditDepositOnce(
  db: D1Database,
  args: { payer: string; nonce: string; creditTo: string; amountMicro: bigint; txHash: string }
): Promise<DepositCreditResult> {
  const payer = args.payer.toLowerCase();
  const nonce = args.nonce.toLowerCase();
  const addr = args.creditTo.toLowerCase();
  const amount = Number(args.amountMicro);
  const now = Math.floor(Date.now() / 1000);
  try {
    await db.batch([
      // Claims the transaction for this (payer, nonce): the unique index on
      // x402_call_nonces.tx_hash rolls the whole batch back if it already paid
      // for another authorization (decision 14).
      db
        .prepare("UPDATE x402_call_nonces SET tx_hash = ?, resolved = 1 WHERE payer = ? AND nonce = ?")
        .bind(args.txHash.toLowerCase(), payer, nonce),
      db
        .prepare(
          "INSERT INTO x402_deposit_credits (payer, nonce, credited_to, amount_micro, tx_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)"
        )
        .bind(payer, nonce, addr, amount, args.txHash, now),
      db
        .prepare(
          `INSERT INTO balances (address, balance_micro, total_deposited_micro, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(address) DO UPDATE SET
             balance_micro = balance_micro + excluded.balance_micro,
             total_deposited_micro = total_deposited_micro + excluded.total_deposited_micro,
             updated_at = excluded.updated_at`
        )
        .bind(addr, amount, amount, now, now),
      db
        .prepare(
          "INSERT INTO ledger (address, kind, amount_micro, balance_after, tx_hash, nonce, created_at) VALUES (?, 'deposit', ?, (SELECT balance_micro FROM balances WHERE address = ?), ?, ?, ?)"
        )
        .bind(addr, amount, addr, args.txHash, nonce, now),
    ]);
  } catch (err) {
    const seen = await db
      .prepare("SELECT 1 AS hit FROM x402_deposit_credits WHERE payer = ? AND nonce = ?")
      .bind(payer, nonce)
      .first();
    if (seen) return { kind: "already_credited" };
    if (/UNIQUE constraint failed/i.test(err instanceof Error ? err.message : String(err))) return { kind: "tx_already_counted" };
    throw err;
  }
  return { kind: "credited", balanceAfter: await getBalanceMicro(db, addr) };
}
