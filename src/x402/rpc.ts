/**
 * Transport for every Base RPC call (payment checks, settlement, confirmation,
 * relayer balance).
 *
 * Public RPCs rate-limit by IP, and a Worker shares its egress IPs with other
 * people's Workers: on 2026-12-23 BASE_RPC_URL answered most of our payment
 * checks with 429 while it worked from elsewhere. So a request that fails goes
 * to the next URL of BASE_RPC_FALLBACK_URLS at once, each URL once, and a URL
 * that did not answer is tried last for a minute, which keeps the subrequest
 * count down.
 *
 * Not viem's fallback(): it takes "method not found" for a failure and waits
 * for the Retry-After of a URL we no longer need.
 *
 * Every URL must accept `blockOverrides` in eth_call (see verifyPayment).
 */
import { ExecutionRevertedError, http, type Transport } from "viem";

export interface BaseRpcEnv {
  BASE_RPC_URL: string;
  /** Comma-separated, tried in order after BASE_RPC_URL. */
  BASE_RPC_FALLBACK_URLS?: string;
}

const COOLDOWN_MS = 60_000;
/** JSON-RPC codes that providers use for "too many requests". */
const RATE_LIMIT_CODES = new Set([429, -32005, -32007, -32016]);
/** Method not found / not supported: viem has its own plan B for those. */
const NO_SUCH_METHOD_CODES = new Set([-32601, -32004]);
/** URL -> until when it goes last. Per isolate, best effort. */
const coolingUntil = new Map<string, number>();

/** Test hook. */
export function resetRpcCooldownForTest(): void {
  coolingUntil.clear();
}

export function baseTransport(env: BaseRpcEnv, opts: { batch?: boolean; retryCount?: number } = {}): Transport {
  // viem shares batches across the whole isolate, keyed by URL, and a Worker
  // request cannot wait on another request's fetch: it would hang. The
  // fragment (never sent) keeps each client's batch its own.
  const own = opts.batch ? `#${crypto.randomUUID()}` : "";
  const spare = (env.BASE_RPC_FALLBACK_URLS ?? "").split(",").map((u) => u.trim()).filter(Boolean);
  if (!spare.length) return http(env.BASE_RPC_URL + own, opts);

  return ((args) => {
    const rpcs = [env.BASE_RPC_URL, ...spare].map((url) => ({
      url,
      transport: http(url + own, { batch: opts.batch, retryCount: 0 })({ ...args, retryCount: 0 }),
    }));
    const request = async (...params: Parameters<(typeof rpcs)[0]["transport"]["request"]>) => {
      const now = Date.now();
      const cooling = (r: (typeof rpcs)[0]) => (coolingUntil.get(r.url) ?? 0) > now;
      let failure: unknown;
      for (const rpc of [...rpcs.filter((r) => !cooling(r)), ...rpcs.filter(cooling)]) {
        try {
          return await rpc.transport.request(...params);
        } catch (err) {
          const code = (err as { code?: unknown }).code;
          if (typeof code !== "number" || RATE_LIMIT_CODES.has(code)) {
            coolingUntil.set(rpc.url, Date.now() + COOLDOWN_MS);
          } else if (NO_SUCH_METHOD_CODES.has(code) || ExecutionRevertedError.nodeMessage.test((err as Error).message)) {
            throw err; // an answer, not a failure
          }
          failure = err;
        }
      }
      throw failure;
    };
    return { ...rpcs[0].transport, request };
  }) as Transport;
}
