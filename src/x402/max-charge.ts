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
 * So is one sent in the wrong place (inside `arguments`, most likely) or with
 * the key misspelled: the caller believes it has a limit.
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

/** Analytics detail of a refused maximum. "must be" is what makes it a caller mistake in alerts/error-classification.ts. */
export const INVALID_MAX_CHARGE_DETAIL = "invalid_max_charge: it must be a whole number of micro-USDC in params._meta";

export type MaxCharge =
  | { kind: "absent" }
  | { kind: "ok"; micro: bigint }
  | { kind: "invalid"; message: string };

/**
 * The key, a misspelling of it (toolsnap/max_charge, toolsnap/maxAmount…) or
 * the same name without the prefix (max-charge, maxCharge, and
 * max_charge_micro_usdc, which our own answers use). Another vendor's prefix
 * (x/max-charge) is somebody else's key.
 */
const KEY_LIKE = /^\s*(?:toolsnap[^a-z0-9]*max|max(?:imum)?[^a-z0-9]*charge)/i;
const KEY_LIKE_IN_TEXT = /toolsnap[^a-z0-9]*max|(?<![a-z0-9/.:])max(?:imum)?[^a-z0-9]*charge/i;

type Obj = Record<string, unknown>;
const asObject = (v: unknown): Obj | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : null);

/** Whether a value that should not carry the maximum does: as a key of an object, or anywhere in a string or an array sent instead of one. */
function carries(v: unknown): boolean {
  const o = asObject(v);
  if (o) return Object.keys(o).some((k) => KEY_LIKE.test(k)) || Object.keys(asObject(o.toolsnap) ?? {}).some((k) => KEY_LIKE.test(k));
  if (typeof v !== "string" && !Array.isArray(v)) return false;
  try {
    return KEY_LIKE_IN_TEXT.test(JSON.stringify(v));
  } catch {
    return true; // too deep to read: refused, nothing is charged
  }
}

/** Everywhere a tools/call could carry the maximum by mistake. `args` is the inner arguments of use_tool. */
function isMisplaced(request: Obj): boolean {
  const params = asObject(request.params);
  const args = asObject(params?.arguments);
  const inner = asObject(args?.args);
  const meta = params?._meta;
  const { [MAX_CHARGE_META_KEY]: _right, ...rest } = asObject(meta) ?? {};
  const misspelled = carries(asObject(meta) ? rest : meta);
  return misspelled || [request, request._meta, params, params?.arguments, args?._meta, args?.args, inner?._meta].some(carries);
}

/** Reads the maximum of a tools/call request, from `params._meta`. Present in any form or place but the right one is "invalid", null included. */
export function readMaxCharge(request: object): MaxCharge {
  if (isMisplaced(request as Obj)) {
    return {
      kind: "invalid",
      message: `Invalid maximum charge: it must be sent as params._meta["${MAX_CHARGE_META_KEY}"] of tools/call, spelled exactly like that and beside "arguments", not inside them. Nothing was run or charged.`,
    };
  }
  const meta = asObject(asObject((request as Obj).params)?._meta);
  if (!meta || !Object.hasOwn(meta, MAX_CHARGE_META_KEY)) return { kind: "absent" };
  const raw = meta[MAX_CHARGE_META_KEY];
  if (typeof raw === "string" && MAX_CHARGE_FORMAT.test(raw)) return { kind: "ok", micro: BigInt(raw) };
  return {
    kind: "invalid",
    message: `Invalid _meta["${MAX_CHARGE_META_KEY}"]: it must be a string with a whole number of micro-USDC, no sign, decimals or leading zeros ("100000" is 0.10 USDC). Nothing was run or charged.`,
  };
}
