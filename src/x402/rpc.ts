/**
 * Transport for every Base RPC call (payment checks, settlement, confirmation,
 * relayer balance).
 *
 * Public RPCs rate-limit by IP, and a Worker shares its egress IPs with other
 * people's Workers: on 2026-12-23 BASE_RPC_URL answered most of our payment
 * checks with 429 while it worked from elsewhere. So a request that fails goes
 * to the next URL of BASE_RPC_FALLBACK_URLS at once, each URL once, and a URL
 * that fails is tried last for a minute (the one that failed longest ago first),
 * which keeps the subrequest count down.
 *
 * A broadcast is different: once an RPC has judged our transaction, asking
 * another could get a rejected one accepted and never mined. Only an RPC that
 * did not judge it (no answer, rate limit, or an error of its own: it may have
 * passed it on to the sequencer before failing) passes it on, always the same
 * signed bytes; and "already known" means it is out there, so it is a success. So
 * may "nonce too low" after an RPC that did not answer, or no answer from any:
 * the hash is returned too. If it never shows up on-chain, the callers
 * withhold and page.
 *
 * Not viem's fallback(): it takes "method not found" for a failure, waits for
 * the Retry-After of a URL we no longer need, and has no rule for broadcasts.
 *
 * Every URL must accept `blockOverrides` in eth_call (see verifyPayment). The
 * log lookup in onchain.ts needs 1,800 blocks: dRPC's free plan refuses it, so
 * if only dRPC is left that check ends "unresolved" and pages someone.
 */
import { ExecutionRevertedError, http, keccak256, type Hex, type HttpTransportConfig, type Transport } from "viem";

export interface BaseRpcEnv {
  BASE_RPC_URL: string;
  /** Comma-separated, tried in order after BASE_RPC_URL. */
  BASE_RPC_FALLBACK_URLS?: string;
}

const BROADCAST = "eth_sendRawTransaction";
/** dRPC's free plan refuses a batch of more than 3 (code 31, seen 2026-12-23). */
const BATCH_SIZE = 3;
const COOLDOWN_MS = 60_000;
/** Per RPC, when there are spares: three hanging in a row must not take 30 s. */
const TIMEOUT_MS = 4_000;
/** Rate limit, as each provider words it. */
const LIMITED_CODES = new Set([429, -32001, -32005, -32007, -32011, -32016]);
const LIMITED_TEXT = /too many requests|rate.?limit|(request|usage) limit/i;
/** Method not found / not supported. */
const NO_SUCH_METHOD_CODES = new Set([-32601, -32004]);
/** viem has its own plan B when these are missing. */
const OPTIONAL_METHODS = new Set(["eth_fillTransaction", "eth_maxPriorityFeePerGas"]);
/**
 * Refusals of one kind of query by an RPC that works, so it keeps its place:
 * PublicNode for a transaction it has not seen, dRPC for our log range.
 */
const KEEPS_PLACE_CODES = new Set([-32602, 35]);
const ALREADY_KNOWN = /\balready known\b|\bknown transaction\b|already imported|already in (the )?mempool/i;
const NONCE_TOO_LOW = /nonce too low/i;
/** The RPC failed, whatever it did with the transaction: "internal error" (19 is dRPC's), or no answer from the sequencer. */
const INTERNAL_ERROR_CODES = new Set([-32603, 19]);
const SEQUENCER_SILENT = /timed? ?out|deadline exceeded|connection re(set|fused)|\bEOF\b/i;
/** URL -> until when it goes last. Per isolate, best effort. */
const coolingUntil = new Map<string, number>();

/** Test hook. */
export function resetRpcCooldownForTest(): void {
  coolingUntil.clear();
}

/**
 * http() with a batch for everything but the broadcast. That one has nothing to
 * share a request with, and an RPC that refuses a batch as such would read as
 * one that refused the transaction. In a batch, viem takes a reply with neither
 * result nor error for a result; here it is no answer, as it is outside one.
 */
function batchedHttp(url: string, config: HttpTransportConfig): Transport {
  return ((args) => {
    const batched = http(url, { ...config, batch: { batchSize: BATCH_SIZE } })(args);
    const alone = http(url, config)(args);
    const request = async (...params: Parameters<typeof batched.request>) => {
      if ((params[0] as { method: string }).method === BROADCAST) return alone.request(...params);
      const result = await batched.request(...params);
      if (result === undefined) throw new Error("The RPC answered with neither a result nor an error");
      return result;
    };
    return { ...batched, request };
  }) as Transport;
}

/** `first`: which RPC to start with, counting from BASE_RPC_URL and around, for a second opinion. */
export function baseTransport(env: BaseRpcEnv, opts: { batch?: boolean; retryCount?: number; first?: number } = {}): Transport {
  // A batch must stay within its request: a Worker request cannot wait on
  // another request's fetch, it would hang. viem shared batches across the whole
  // isolate, keyed by URL, until 2.58 made them per http(). The fragment (never
  // sent) keeps each client's batch its own either way.
  const own = opts.batch ? `#${crypto.randomUUID()}` : "";
  const rpcHttp = opts.batch ? batchedHttp : http;
  const spare = (env.BASE_RPC_FALLBACK_URLS ?? "").split(",").map((u) => u.trim()).filter(Boolean);
  if (!spare.length) return rpcHttp(env.BASE_RPC_URL + own, { retryCount: opts.retryCount });

  return ((args) => {
    const urls = [env.BASE_RPC_URL, ...spare];
    const first = (opts.first ?? 0) % urls.length;
    const rpcs = [...urls.slice(first), ...urls.slice(0, first)].map((url) => ({
      url,
      transport: rpcHttp(url + own, { retryCount: 0, timeout: TIMEOUT_MS })({ ...args, retryCount: 0 }),
    }));
    const request = async (...params: Parameters<(typeof rpcs)[0]["transport"]["request"]>) => {
      const { method, params: rpcParams } = params[0] as { method: string; params?: unknown[] };
      const now = Date.now();
      const until = (r: (typeof rpcs)[0]) => Math.max((coolingUntil.get(r.url) ?? 0) - now, 0);
      let failure: unknown;
      let unanswered = false;
      for (const rpc of [...rpcs].sort((a, b) => until(a) - until(b))) {
        try {
          return await rpc.transport.request(...params);
        } catch (err) {
          const { code, details, message } = err as { code?: unknown; details?: string; message: string };
          const said = details || message;
          const noSuchMethod = NO_SUCH_METHOD_CODES.has(code as number);
          const limited = LIMITED_CODES.has(code as number) || LIMITED_TEXT.test(said);
          const itsOwnFault = method === BROADCAST && (INTERNAL_ERROR_CODES.has(code as number) || SEQUENCER_SILENT.test(said));
          const judged = typeof code === "number" && !noSuchMethod && !limited && !itsOwnFault;
          // Answers, not failures: another RPC must not be asked.
          if (method === BROADCAST && judged) {
            if (ALREADY_KNOWN.test(said) || (unanswered && NONCE_TOO_LOW.test(said))) return keccak256(rpcParams![0] as Hex);
            throw err;
          }
          if (judged && ExecutionRevertedError.nodeMessage.test(message)) throw err;
          if (noSuchMethod && OPTIONAL_METHODS.has(method)) throw err;

          unanswered ||= !judged && !limited && !noSuchMethod;
          if (!noSuchMethod && !KEEPS_PLACE_CODES.has(code as number)) coolingUntil.set(rpc.url, Date.now() + COOLDOWN_MS);
          failure = err;
        }
      }
      // Nobody could tell, and one of them may have taken it: let the chain decide.
      if (method === BROADCAST && unanswered) return keccak256(rpcParams![0] as Hex);
      throw failure;
    };
    return { ...rpcs[0].transport, request };
  }) as Transport;
}
