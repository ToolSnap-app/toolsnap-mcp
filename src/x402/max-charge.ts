/**
 * Maximum charge sent by the client, enforced on the account rail (API key
 * and OAuth). The account rail has no per-call signature, so without this a
 * caller could not bound what one call costs; the crypto rails already carry
 * a signed maximum (maxAmount in the prepaid SpendAuthorization, the signed
 * amount in per-call x402) and keep using that one.
 *
 * It travels in tools/call `_meta["toolsnap/max-charge"]` as a string with an
 * integer in micro-USDC, the unit of maxAmount: "100000" is 0.10 USDC. The
 * format is strict on purpose: someone who writes dollars ("0.10") gets an
 * error, never a limit read in another unit. A malformed maximum is refused
 * on every tools/call, whatever the tool or the rail: it is never ignored.
 *
 * The server announces that it enforces it in `initialize`
 * (capabilities.experimental["toolsnap/max-charge"]) and echoes the maximum it
 * applied in the payment response of each call, so a client can tell a server
 * that enforces it from one that does not know the key.
 */

export const MAX_CHARGE_META_KEY = "toolsnap/max-charge";

/** What `initialize` announces under capabilities.experimental[MAX_CHARGE_META_KEY]. */
export const MAX_CHARGE_CAPABILITY = { version: 1, unit: "micro-USDC", rail: "account" } as const;

/** Up to 15 digits: far above any price, and exact as a JSON number too. */
const MAX_CHARGE_FORMAT = /^(?:0|[1-9][0-9]{0,14})$/;

export type MaxCharge =
  | { kind: "absent" }
  | { kind: "ok"; micro: bigint }
  | { kind: "invalid"; message: string };

/** Reads the maximum from a tools/call `_meta`. Present in any form but the right one is "invalid", null included. */
export function readMaxCharge(meta: unknown): MaxCharge {
  if (typeof meta !== "object" || meta === null || !Object.hasOwn(meta, MAX_CHARGE_META_KEY)) return { kind: "absent" };
  const raw = (meta as Record<string, unknown>)[MAX_CHARGE_META_KEY];
  if (typeof raw === "string" && MAX_CHARGE_FORMAT.test(raw)) return { kind: "ok", micro: BigInt(raw) };
  return {
    kind: "invalid",
    message: `Invalid _meta["${MAX_CHARGE_META_KEY}"]: it must be a string with a whole number of micro-USDC, no sign, decimals or leading zeros ("100000" is 0.10 USDC). Nothing was run or charged.`,
  };
}
