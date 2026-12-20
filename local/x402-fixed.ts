// What the companion's wallet is willing to sign, fixed in code (review of
// PR #179, decision 1). The server only says how much; network, token,
// signing domain and recipient never come from it. No crypto here, so the
// main bundle can check a payment request without loading the wallet.

/** Base mainnet. */
export const PAY_NETWORK = "eip155:8453";
export const PAY_CHAIN_ID = 8453;
/** USDC on Base. */
export const PAY_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
/** The USDC contract's EIP-712 domain. */
export const PAY_DOMAIN_NAME = "USD Coin";
export const PAY_DOMAIN_VERSION = "2";
/**
 * The payment addresses this companion version recognises (compared without
 * case). A 402 whose payTo is not here is never signed. A person may replace
 * the list with TOOLSNAP_PAY_TO (comma-separated); the server cannot.
 *
 * ToolSnap LLC's Vultisig vault on Base (decided 2026-12-20). The relayer
 * address 0xd5F9…efba is deliberately NOT here: its key lives in the Worker.
 * If payTo ever moves again, ship a companion version with both addresses
 * before changing X402_PAY_TO_ADDRESS, then drop the old one.
 */
export const ALLOWED_PAY_TO: readonly string[] = ["0x249fF845319484B8ab454817E2d7394b04AE479f"];

/** The message for a payTo outside the list. */
export const UNKNOWN_PAY_TO = "this companion version does not recognise the payment address; update with npx -y toolsnap@latest";

/** Parses TOOLSNAP_PAY_TO: comma-separated 0x addresses. Throws on anything else. */
export function parsePayToList(raw: string): string[] {
  const list = raw.split(",").map((x) => x.trim()).filter(Boolean);
  for (const a of list) if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error(`TOOLSNAP_PAY_TO: not an address: ${a}`);
  if (!list.length) throw new Error("TOOLSNAP_PAY_TO is empty.");
  return list;
}
/** Longest validity of a payment authorization. */
export const PAY_MAX_VALID_SECONDS = 600;

export interface AcceptLike {
  scheme?: unknown;
  network?: unknown;
  amount?: unknown;
  asset?: unknown;
  payTo?: unknown;
  maxTimeoutSeconds?: unknown;
  extra?: { name?: unknown; version?: unknown } | unknown;
}

const same = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

/** Null when the request is one the wallet may sign; otherwise why not. */
export function rejectAccept(a: AcceptLike, allowedPayTo: readonly string[]): string | null {
  if (typeof a.payTo !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(a.payTo) || !allowedPayTo.some((x) => same(a.payTo, x))) {
    return `${UNKNOWN_PAY_TO} (payTo ${String(a.payTo)})`;
  }
  if (a.scheme !== undefined && a.scheme !== "exact") return `scheme ${String(a.scheme)} instead of exact`;
  if (!same(a.network, PAY_NETWORK)) return `network ${String(a.network)} instead of Base (${PAY_NETWORK})`;
  if (!same(a.asset, PAY_ASSET)) return `token ${String(a.asset)} instead of USDC on Base`;
  const extra = (a.extra ?? {}) as { name?: unknown; version?: unknown };
  if (extra.name !== undefined && extra.name !== PAY_DOMAIN_NAME) return `signing domain ${String(extra.name)} instead of ${PAY_DOMAIN_NAME}`;
  if (extra.version !== undefined && extra.version !== PAY_DOMAIN_VERSION) return `signing domain version ${String(extra.version)}`;
  if (typeof a.amount !== "string" || !/^\d{1,18}$/.test(a.amount) || BigInt(a.amount) <= 0n) return `amount ${String(a.amount)}`;
  return null;
}
