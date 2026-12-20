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
 * ToolSnap's public payment address: the payTo of the server's own payment
 * requests. A person may replace it with TOOLSNAP_PAY_TO; the server cannot.
 */
export const TOOLSNAP_PAY_TO = "0xd5F96b537A05f196091502bCde038C572f88efba";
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
export function rejectAccept(a: AcceptLike, payTo: string): string | null {
  if (a.scheme !== undefined && a.scheme !== "exact") return `scheme ${String(a.scheme)} instead of exact`;
  if (!same(a.network, PAY_NETWORK)) return `network ${String(a.network)} instead of Base (${PAY_NETWORK})`;
  if (!same(a.asset, PAY_ASSET)) return `token ${String(a.asset)} instead of USDC on Base`;
  if (!same(a.payTo, payTo)) return `recipient ${String(a.payTo)} instead of ToolSnap's ${payTo}`;
  const extra = (a.extra ?? {}) as { name?: unknown; version?: unknown };
  if (extra.name !== undefined && extra.name !== PAY_DOMAIN_NAME) return `signing domain ${String(extra.name)} instead of ${PAY_DOMAIN_NAME}`;
  if (extra.version !== undefined && extra.version !== PAY_DOMAIN_VERSION) return `signing domain version ${String(extra.version)}`;
  if (typeof a.amount !== "string" || !/^\d{1,18}$/.test(a.amount) || BigInt(a.amount) <= 0n) return `amount ${String(a.amount)}`;
  return null;
}
