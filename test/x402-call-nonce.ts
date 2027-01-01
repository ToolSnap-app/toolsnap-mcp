/**
 * One x402 authorization buys one execution, and no paid result goes out
 * unpaid (security reviews 2026-12-20: PR #180 finding 2, PR #181 findings
 * 1 to 7).
 *
 * Before the fix, the nonce of a pay-per-call authorization was only written
 * (to KV) after settlement, and the pre-check only saw settled nonces: the
 * same authorization sent N times in parallel ran the tool N times and
 * settled once; three parallel deposits credited three times; a settlement
 * failure (provoked at will with a short validBefore) still handed the result
 * over.
 *
 * Everything goes through the real dispatch() gate (and use_tool and the HTTP
 * door) with real EIP-712 signatures. Only the network is simulated, as a
 * small chain: USDC authorizationState, AuthorizationUsed events, receipts,
 * relayer transactions decoded from their raw bytes, and a CDP facilitator
 * that settles on that same chain. D1 is a real in-memory SQLite with the
 * repo's migrations applied (test/_support/sqlite-d1.ts).
 *
 * Run:  npx tsx test/x402-call-nonce.ts
 */
import { webcrypto, generateKeyPairSync } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey, type PrivateKeyAccount } from "viem/accounts";
import {
  getAddress,
  keccak256,
  parseTransaction,
  decodeFunctionData,
  decodeAbiParameters,
  encodeFunctionData,
  toFunctionSelector,
  encodeEventTopics,
  recoverTypedDataAddress,
  type Address,
  type Hex,
} from "viem";
import { dispatch } from "../src/mcp/server.js";
import { handleX402HttpTool } from "../src/x402/http-door.js";
import { getToolPrice, USDC_ADDRESS, USDC_EIP712_NAME, USDC_EIP712_VERSION } from "../src/x402/middleware.js";
import { setChainPollDelaysForTest, AUTHORIZATION_USED_EVENT, AUTHORIZATION_CANCELED_EVENT, isExactAuthorizationCall } from "../src/x402/onchain.js";
import { parseAbiItem } from "viem";

const TRANSFER_EVENT = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
import { resetPaymentAlertThrottle } from "../src/x402/nonce-alert.js";
import { creditDepositOnce } from "../src/x402/prepaid.js";
import { resetRpcCooldownForTest } from "../src/x402/rpc.js";
import { resetRelayerBalanceThrottle } from "../src/alerts/relayer-balance.js";
import { resetAgentState } from "../src/alerts/agent.js";
import type { Env } from "../src/index.js";
import { makeSqliteD1, type SqliteD1 } from "./_support/sqlite-d1.js";
import { answerPayerRead, answerStateRead, isPayerRead, isStateRead, noLists, uint } from "./_support/multicall.js";

let failures = 0;
function assert(cond: boolean, msg: string, detail = ""): void {
  if (cond) console.log(`  OK   ${msg}`);
  else {
    console.error(`  FAIL ${msg}${detail ? ` — ${detail}` : ""}`);
    failures++;
  }
}

setChainPollDelaysForTest([0, 5, 5]);

// ---------------------------------------------------------------------------
// Constants and keys (generated, test-only)
// ---------------------------------------------------------------------------
const PAY_TO: Address = "0xd5F96b537A05f196091502bCde038C572f88efba";
const TOOL = "json_query_xl";
const DATA_URL = "https://example.com/data.json";
const BAD_DATA_URL = "https://example.com/broken.json";
/** Five redirects (all safe-fetch follows) before DATA_URL: six fetches. */
const FAR_DATA_URL = "https://example.com/hop/5";
const RPC_URL = "https://rpc.test.invalid/";
const SPARE_RPC_URLS = ["https://spare-rpc.test.invalid/", "https://spare2-rpc.test.invalid/"];
const CDP = "https://api.cdp.coinbase.com/platform/v2/x402";
const FAL_IMAGE = "https://v3.fal.media/files/test/out.png";
const R2_PUBLIC = "https://cdn.test.invalid";

const { privateKey: edPriv } = generateKeyPairSync("ed25519");
const jwk = edPriv.export({ format: "jwk" }) as { d: string; x: string };
const CDP_SECRET = Buffer.concat([Buffer.from(jwk.d, "base64url"), Buffer.from(jwk.x, "base64url")]).toString("base64");

// ---------------------------------------------------------------------------
// Simulated chain: transactions with their `to` and calldata, receipts, logs.
// ---------------------------------------------------------------------------
const TWA_ABI = [
  {
    name: "transferWithAuthorization",
    type: "function",
    stateMutability: "nonpayable",
    outputs: [],
    inputs: [
      { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
      { name: "v", type: "uint8" }, { name: "r", type: "bytes32" }, { name: "s", type: "bytes32" },
    ],
  },
] as const;
const USDC_DOMAIN = { name: USDC_EIP712_NAME, version: USDC_EIP712_VERSION, chainId: 8453, verifyingContract: USDC_ADDRESS } as const;
const TWA_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
  ],
} as const;
const SEL_BALANCE = toFunctionSelector("balanceOf(address)");
const SEL_AUTH_STATE = toFunctionSelector("authorizationState(address,bytes32)");
const SEL_TWA = toFunctionSelector("transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)");
const SEL_CANCEL = toFunctionSelector("cancelAuthorization(address,bytes32,uint8,bytes32,bytes32)");
const BLOCK = 0x100000n;
/** A batching contract the attacker controls (finding H1). */
const MULTICALL: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
/** What CDP appends to its settlement calldata: an ERC-8021 builder-code suffix. */
const CDP_SUFFIX = Buffer.from("aakbc_tyhmcm97awjcdp_facil1").toString("hex") + "0b" + "8021".repeat(8);

type Auth = { from: string; to: string; value: bigint; validAfter: bigint; validBefore: bigint; nonce: string };
type Log = { address: string; topics: Hex[]; data: Hex };
type ChainTx = { to: string; input: Hex; status: "0x1" | "0x0"; logs: Log[] };
const chain = {
  txs: new Map<string, ChainTx>(), // tx hash -> mined transaction
  spentBy: new Map<string, string>(), // payer:nonce -> tx hash that used it
  canceledBy: new Map<string, string>(), // payer:nonce -> tx hash that canceled it
  /** Accounts with code (EIP-7702): whether their isValidSignature accepts the payer's plain signature. */
  delegated: new Map<string, "accepts" | "rejects" | "accepts, for 5M gas">(),
  /** USDC's own blacklist, and Chainalysis' oracle. */
  ...noLists(),
  /** Payers that have moved their USDC elsewhere. */
  broke: new Set<string>(),
};
/** Base mines every 2 s: the timestamp of the latest block. */
const blockTime = () => BigInt(Math.floor(Date.now() / 2000) * 2);
/** Seconds the node answering eth_call is behind the chain (up to 23 s seen on the public RPC). */
let rpcBlocksBehindSec = 0n;
/** The simulated transfer gets this JSON-RPC error instead of an answer. */
let simulationRpcError: { code: number; message: string } | null = null;
/** JSON-RPC methods of each HTTP request to the RPC. */
const rpcRequests: string[][] = [];
/** The relayer's ETH: $6 at the mocked price, over its $5 floor. */
let relayerWei = 2n * 10n ** 15n;
/** What the relayer's raw transaction does once broadcast. */
let relayerTx: "mine" | "revert" | "stuck" = "mine";
/** A load-balanced RPC lagging behind: this many tx/receipt/log reads come back empty. */
let rpcLag = 0;
/** The RPC answers HTTP 503 to everything. */
let rpcDown = false;
/** RPC_URL (not the spares) answers 429, asking to wait 4 s. */
let rpcLimited = false;
let limitedAnswers = 0;
/** Per RPC (0 = RPC_URL, then the spares): "drop" does the work and answers 504; "unreachable" fails quoting its URL; "behind" answers without the last block; an error is the answer; undefined = normal. */
let rpcFault: ((rpc: number, method: string, params: any[]) => "drop" | "behind" | "loses" | "same block" | "unreachable" | { code: number; message: string } | undefined) | null = null;
const secondsFromNow = (s: number) => BigInt(Math.floor(Date.now() / 1000) + s);
/** The block that answers a state read: well after the settlement, unless a test says otherwise (tests do not wait). */
let stateBlock = { number: BLOCK + 1n, ahead: 5 };
/**
 * What a node that has not seen the last block says about what happened in it;
 * or, "same block", one that is still filling the last one.
 */
async function behindAnswer(method: string, params: any[], sameBlock = false): Promise<unknown> {
  if (isPayerRead(method, params)) return answerPayerRead(params, chain, (data) => (data.startsWith(SEL_AUTH_STATE) ? uint(0n) : uint(10n ** 12n)));
  if (isStateRead(method, params)) {
    const block = sameBlock ? { number: BLOCK, time: secondsFromNow(5) } : { number: BLOCK - 1n, time: secondsFromNow(-20) };
    return answerStateRead(params, block, (data) => (data.startsWith(SEL_AUTH_STATE) ? uint(0n) : uint(10n ** 12n)));
  }
  if (method === "eth_getTransactionByHash" || method === "eth_getTransactionReceipt") return null;
  if (method === "eth_getLogs") return [];
  if (method === "eth_estimateGas") return "0x186a0";
  return method === "eth_call" && String(params[0]?.data).startsWith(SEL_AUTH_STATE) ? uint(0n) : undefined;
}
/** Called when the relayer starts preparing its transaction (before broadcasting). */
let onRelayerPrepare: (() => void) | null = null;
/** Called when fal.ai or DATA_URL is hit (the tool is running, settlement not started). */
let onFal: (() => void) | null = null;
const key = (from: string, nonce: string) => `${from.toLowerCase()}:${nonce.toLowerCase()}`;
const spent = (from: string, nonce: string) => chain.spentBy.has(key(from, nonce)) || chain.canceledBy.has(key(from, nonce));
const txHashOf = (tag: string) => keccak256(("0x" + Buffer.from(tag).toString("hex")) as Hex);

/** USDC's ECRecover, checked against the real contract: v is 27 or 28 and s is in the lower half of the curve order. */
const HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
function ecrecoverError(v: number, s: Hex): string | null {
  if (BigInt(s) > HALF_ORDER) return "ECRecover: invalid signature 's' value";
  if (v !== 27 && v !== 28) return "ECRecover: invalid signature 'v' value";
  return null;
}
/**
 * Why USDC would revert this transferWithAuthorization in a block with that
 * timestamp, or null. Same conditions and messages as the real contract
 * (compared with eth_call on Base).
 */
async function twaRevert(input: Hex, time: bigint, gas = 30_000_000n): Promise<string | null> {
  const [from, to, value, validAfter, validBefore, nonce, v, r, s] = decodeFunctionData({ abi: TWA_ABI, data: input }).args;
  if ([from, to].some((a) => chain.blacklisted.has(a.toLowerCase()))) return "Blacklistable: account is blacklisted";
  if (time <= validAfter) return "FiatTokenV2: authorization is not yet valid";
  if (time >= validBefore) return "FiatTokenV2: authorization is expired";
  if (spent(from, nonce)) return "FiatTokenV2: authorization is used or canceled";
  const code = chain.delegated.get(from.toLowerCase());
  if (code) return code === "accepts" || (code !== "rejects" && gas > 5_000_000n) ? null : "FiatTokenV2: invalid signature";
  if (gas < 100_000n) return "out of gas"; // about what a regular account needs on Base
  const bad = ecrecoverError(v, s);
  if (bad) return bad;
  const signer = await recoverTypedDataAddress({
    domain: USDC_DOMAIN,
    types: TWA_TYPES,
    primaryType: "TransferWithAuthorization",
    message: { from, to, value, validAfter, validBefore, nonce },
    signature: `${r}${s.slice(2)}${v.toString(16)}` as Hex,
  });
  if (signer !== from) return "FiatTokenV2: invalid signature";
  return chain.broke.has(from.toLowerCase()) ? "ERC20: transfer amount exceeds balance" : null;
}
/** The calldata of a facilitator that forwards the signature as it came. */
function rawInput(a: Auth, sig: string): Hex | null {
  if (sig.length !== 132) return null;
  return encodeFunctionData({
    abi: TWA_ABI,
    functionName: "transferWithAuthorization",
    args: [getAddress(a.from), getAddress(a.to), a.value, a.validAfter, a.validBefore, a.nonce as Hex, parseInt(sig.slice(130), 16), sig.slice(0, 66) as Hex, `0x${sig.slice(66, 130)}`],
  });
}

function usedLog(a: Auth): Log {
  return { address: USDC_ADDRESS, topics: encodeEventTopics({ abi: [AUTHORIZATION_USED_EVENT], eventName: "AuthorizationUsed", args: { authorizer: getAddress(a.from), nonce: a.nonce as Hex } }) as Hex[], data: "0x" };
}
function transferLog(from: string, to: string, value: bigint): Log {
  return { address: USDC_ADDRESS, topics: encodeEventTopics({ abi: [TRANSFER_EVENT], eventName: "Transfer", args: { from: getAddress(from), to: getAddress(to) } }) as Hex[], data: ("0x" + value.toString(16).padStart(64, "0")) as Hex };
}
function twaInput(a: Auth, suffix = ""): Hex {
  return (encodeFunctionData({
    abi: TWA_ABI,
    functionName: "transferWithAuthorization",
    args: [getAddress(a.from), getAddress(a.to), a.value, a.validAfter, a.validBefore, a.nonce as Hex, 27, ("0x" + "11".repeat(32)) as Hex, ("0x" + "22".repeat(32)) as Hex],
  }) + suffix) as Hex;
}
/** Mine a direct USDC.transferWithAuthorization call. Reverts if the nonce is spent. */
function mineTwa(hash: string, a: Auth, suffix = ""): boolean {
  const ok = !spent(a.from, a.nonce);
  chain.txs.set(hash, { to: USDC_ADDRESS, input: twaInput(a, suffix), status: ok ? "0x1" : "0x0", logs: ok ? [usedLog(a), transferLog(a.from, a.to, a.value)] : [] });
  if (ok) chain.spentBy.set(key(a.from, a.nonce), hash);
  return ok;
}
const authOf = (p: Record<string, any>): Auth => {
  const a = p.payload.authorization;
  return { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce };
};
/** Finding N1: the payer spends the nonce on a transfer of 1 micro-USDC to itself. */
function selfTransfer(from: string, nonce: string): string {
  const hash = txHashOf(`self:${nonce}`);
  const now = BigInt(Math.floor(Date.now() / 1000));
  mineTwa(hash, { from, to: from, value: 1n, validAfter: now - 60n, validBefore: now + 300n, nonce });
  return hash;
}
/**
 * Finding H1: one multicall that spends k nonces on self-transfers and makes
 * a single real transfer of `paid` to us. Every nonce's AuthorizationUsed sits
 * in the same receipt as a Transfer(payer -> us, paid).
 */
function multicallAttack(from: string, nonces: string[], paid: bigint): string {
  const hash = txHashOf(`multi:${nonces.join(",")}`);
  const logs: Log[] = [];
  for (const nonce of nonces) {
    chain.spentBy.set(key(from, nonce), hash);
    logs.push(usedLog({ from, to: from, value: 1n, validAfter: 0n, validBefore: 0n, nonce }), transferLog(from, from, 1n));
  }
  logs.push(transferLog(from, PAY_TO, paid));
  chain.txs.set(hash, { to: MULTICALL, input: "0x252dba42", status: "0x1", logs });
  return hash;
}
/** The payer cancels its own authorization on-chain (USDC.cancelAuthorization). */
function cancelAuth(from: string, nonce: string): string {
  const hash = txHashOf(`cancel:${nonce}`);
  chain.canceledBy.set(key(from, nonce), hash);
  chain.txs.set(hash, {
    to: USDC_ADDRESS,
    input: SEL_CANCEL,
    status: "0x1",
    logs: [{ address: USDC_ADDRESS, topics: encodeEventTopics({ abi: [AUTHORIZATION_CANCELED_EVENT], eventName: "AuthorizationCanceled", args: { authorizer: getAddress(from), nonce: nonce as Hex } }) as Hex[], data: "0x" }],
  });
  return hash;
}

const blockHex = "0x" + BLOCK.toString(16);
const blockMeta = (hash: string, i = 0) => ({ blockNumber: blockHex, blockHash: "0x" + "22".repeat(32), transactionHash: hash, transactionIndex: "0x0", logIndex: "0x" + i.toString(16), removed: false });
function txJson(hash: string, t: ChainTx) {
  return {
    hash, ...blockMeta(hash), from: "0x" + "ab".repeat(20), to: t.to, input: t.input, value: "0x0", gas: "0x1", gasPrice: "0x1",
    maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1", nonce: "0x0", type: "0x2", chainId: "0x2105", v: "0x0", r: "0x1", s: "0x1", yParity: "0x0", accessList: [],
  };
}
function receiptJson(hash: string, t: ChainTx) {
  return {
    transactionHash: hash, transactionIndex: "0x0", blockHash: "0x" + "22".repeat(32), blockNumber: blockHex,
    from: "0x" + "ab".repeat(20), to: t.to, cumulativeGasUsed: "0x1", gasUsed: "0x1", effectiveGasPrice: "0x1", contractAddress: null,
    logsBloom: "0x" + "00".repeat(256), type: "0x2", status: t.status,
    logs: t.status === "0x1" ? t.logs.map((l, i) => ({ ...l, ...blockMeta(hash, i) })) : [],
  };
}

async function rpcResult(method: string, params: any[]): Promise<unknown> {
  switch (method) {
    case "eth_call": {
      const data = String(params[0]?.data ?? params[0]?.input ?? "");
      if (isPayerRead(method, params)) return answerPayerRead(params, chain, (d) => rpcResult("eth_call", [{ data: d }]));
      if (isStateRead(method, params)) return answerStateRead(params, { number: stateBlock.number, time: secondsFromNow(stateBlock.ahead) }, (d) => rpcResult("eth_call", [{ data: d }]));
      if (data.startsWith(SEL_BALANCE)) return uint(chain.broke.has("0x" + data.slice(-40).toLowerCase()) ? 0n : 10n ** 12n);
      if (data.startsWith(SEL_AUTH_STATE)) {
        const [from, nonce] = decodeAbiParameters([{ type: "address" }, { type: "bytes32" }], ("0x" + data.slice(10)) as Hex);
        return "0x" + (spent(from, nonce) ? "1" : "0").padStart(64, "0");
      }
      if (data.startsWith(SEL_TWA)) {
        if (simulationRpcError) throw Object.assign(new Error(simulationRpcError.message), { code: simulationRpcError.code });
        const time = params[3]?.time ? BigInt(params[3].time) : blockTime() - rpcBlocksBehindSec;
        const bad = await twaRevert(data as Hex, time, params[0].gas ? BigInt(params[0].gas) : undefined);
        if (bad) throw new Error(`execution reverted: ${bad}`);
        return "0x";
      }
      if (data.startsWith("0xfeaf968c")) { // latestRoundData(): ETH at $3,000, just now
        return "0x" + [1n, 3_000n * 10n ** 8n, blockTime(), blockTime(), 1n].map((n) => n.toString(16).padStart(64, "0")).join("");
      }
      throw new Error("unmocked eth_call");
    }
    case "eth_chainId": return "0x2105";
    case "eth_getBalance": return "0x" + relayerWei.toString(16);
    case "eth_blockNumber": return blockHex;
    case "eth_getTransactionCount":
      onRelayerPrepare?.();
      await sleep(20); // parallel copies reach the reservation before the first one is mined
      return "0x0";
    case "eth_estimateGas": {
      const bad = await twaRevert(params[0].data ?? params[0].input, blockTime());
      if (bad) throw new Error(`execution reverted: ${bad}`);
      return "0x186a0";
    }
    case "eth_maxPriorityFeePerGas": return "0x1";
    case "eth_gasPrice": return "0x2";
    case "eth_getBlockByNumber": return { number: blockHex, baseFeePerGas: "0x1", hash: "0x" + "11".repeat(32), timestamp: "0x1" };
    case "eth_sendRawTransaction": {
      rawTxSent++;
      const raw = params[0] as Hex;
      const hash = keccak256(raw);
      const { args } = decodeFunctionData({ abi: TWA_ABI, data: parseTransaction(raw).data! });
      const a: Auth = { from: args[0], to: args[1], value: args[2], validAfter: args[3], validBefore: args[4], nonce: args[5] };
      if (relayerTx === "mine") mineTwa(hash, a);
      else if (relayerTx === "revert") { // the payer moves its USDC just before
        chain.broke.add(a.from.toLowerCase());
        chain.txs.set(hash, { to: USDC_ADDRESS, input: twaInput(a), status: "0x0", logs: [] });
      }
      return hash;
    }
    case "eth_getTransactionByHash": {
      if (rpcLag > 0) { rpcLag--; return null; }
      const t = chain.txs.get(String(params[0]));
      return t ? txJson(String(params[0]), t) : null;
    }
    case "eth_getTransactionReceipt": {
      if (rpcLag > 0) { rpcLag--; return null; }
      const t = chain.txs.get(String(params[0]));
      return t ? receiptJson(String(params[0]), t) : null;
    }
    case "eth_getLogs": {
      if (rpcLag > 0) { rpcLag--; return []; }
      const want = params[0].topics as Array<string | string[] | null>;
      const eq = (x: string | string[] | null, y: string | undefined) =>
        x === null || (Array.isArray(x) ? x.some((v) => v.toLowerCase() === y?.toLowerCase()) : x.toLowerCase() === y?.toLowerCase());
      const out = [];
      for (const [hash, t] of chain.txs) {
        if (t.status !== "0x1") continue;
        for (const [i, l] of receiptJson(hash, t).logs.entries()) {
          if (l.address.toLowerCase() === USDC_ADDRESS.toLowerCase() && want.every((x, j) => eq(x, l.topics[j]))) out.push({ ...l, logIndex: "0x" + i.toString(16) });
        }
      }
      return out;
    }
    default: throw new Error(`unmocked RPC ${method}`);
  }
}

// ---------------------------------------------------------------------------
// Network mock
// ---------------------------------------------------------------------------
type SettleMode = "chain" | "invalid_payload" | "fail" | "fail_200" | "timed_out_after_submit" | "pending_then_nonce_used" | "pending_then_invalid_payload" | "pending_then_502" | "cdp_502_after_submit" | "pending_forever" | "two_sent" | "two_pending" | "502_in_flight" | "pending_mined" | "failed_onchain" | "502_with_hash" | "unreachable" | "unauthorized";
let settleMode: SettleMode = "chain";
/** What CDP answers to one of its two calls, instead of the usual. */
let cdpReply: { op: "verify" | "settle"; status: number; body: unknown } | null = null;
/** two_sent and two_pending: which of CDP's two transactions reverts. The other is never mined. */
let revertedSend = 1;
/** CDP's code for it. Its error reference says "invalid_payload" for the same. */
const NONCE_USED = "invalid_exact_evm_nonce_already_used";
let dataFetches = 0;
let falCalls = 0;
let cdpSettleCalls = 0;
let cdpSettleOk = 0;
let rawTxSent = 0;
/** Telegram messages sent (alerts). */
const pages: string[] = [];
const unresolvedPages = () => pages.filter((t) => /depósito sin abonar|pago sin resolver/.test(t));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * Worker subrequests, 50 per invocation on Workers Free: every outgoing fetch
 * and, while countCache() is on, every Cache API call.
 */
let subrequests = 0;
/** The alert agent's trigger (src/alerts/agent.ts): one more fetch after settle_failed. */
const AGENT_URL = "https://api.anthropic.com/v1/claude_code/routines/test/fire";
/**
 * Telegram refuses legacy Markdown with an entity left open, and the page is
 * then sent again as plain text: "(image_generate)" alone is enough, and so is
 * the client name in settle_failed.
 */
function closedMarkdown(t: string): boolean {
  for (let i = 0; i < t.length; i++) {
    if (!"_*`[".includes(t[i])) continue;
    i = t.indexOf(t[i] === "[" ? "]" : t[i], i + 1);
    if (i < 0) return false;
  }
  return true;
}
const cached = new Map<string, Response>();
/** Node has no Cache API: without this, src/ takes its "no cache" path. */
function countCache(on: boolean) {
  cached.clear();
  const cache = {
    match: async (k: Request) => { subrequests++; return cached.get(k.url)?.clone(); },
    put: async (k: Request, r: Response) => { subrequests++; cached.set(k.url, r); },
  };
  (globalThis as { caches?: unknown }).caches = on ? { default: cache } : undefined;
}
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  subrequests++;
  const req = new Request(input as RequestInfo, init);
  const url = req.url;
  const text = req.method === "GET" ? "" : await req.text();
  const body = text && (text.startsWith("{") || text.startsWith("[")) ? JSON.parse(text) : null;

  if ([RPC_URL, ...SPARE_RPC_URLS].includes(url.replace(/#.*/, ""))) {
    if (rpcLimited && url.startsWith(RPC_URL)) {
      limitedAnswers++;
      return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "4" } });
    }
    if (rpcDown) return new Response("<html>503 Service Unavailable</html>", { status: 503 });
    rpcRequests.push((Array.isArray(body) ? body : [body]).map((m: { method: string }) => m.method));
    const rpc = [RPC_URL, ...SPARE_RPC_URLS].indexOf(url.replace(/#.*/, ""));
    let dropped = false;
    const one = async (m: { id: number; method: string; params: any[] }) => {
      const fault = rpcFault?.(rpc, m.method, m.params ?? []);
      const old = fault === "behind" || fault === "same block" ? await behindAnswer(m.method, m.params ?? [], fault === "same block") : undefined;
      if (old !== undefined) return { jsonrpc: "2.0", id: m.id, result: old };
      if (typeof fault === "object") {
        await sleep(3); // two RPCs never fail in the same millisecond, which would tie their turn
        return { jsonrpc: "2.0", id: m.id, error: fault };
      }
      if (fault === "unreachable") throw new TypeError(`fetch failed for ${url}`);
      if (fault === "drop") dropped = true;
      if (fault === "loses") {
        await rpcResult(m.method, m.params ?? []);
        return { jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "Internal error" } };
      }
      try {
        return { jsonrpc: "2.0", id: m.id, result: await rpcResult(m.method, m.params ?? []) };
      } catch (e) {
        const msg = (e as Error).message;
        // Unknown methods answer "method not found" like a real node (viem then falls back).
        const code = (e as { code?: number }).code ?? (msg.startsWith("unmocked RPC") ? -32601 : 3);
        return { jsonrpc: "2.0", id: m.id, error: { code, message: msg } };
      }
    };
    const answer = Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body);
    return dropped ? new Response("<html>504 Gateway Timeout</html>", { status: 504 }) : json(answer);
  }
  if (cdpReply && url === `${CDP}/${cdpReply.op}`) return json(cdpReply.body, cdpReply.status);
  if (url === `${CDP}/verify`) {
    const a = body?.paymentPayload?.payload?.authorization;
    if (spent(a.from, a.nonce)) return json({ isValid: false, invalidReason: "invalid_exact_evm_payload_authorization_nonce_used" }, 400);
    return json({ isValid: true, payer: a.from });
  }
  if (url === `${CDP}/settle`) {
    cdpSettleCalls++;
    const a = body?.paymentPayload?.payload?.authorization;
    const auth: Auth = { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce };
    await sleep(5);
    const cdpTx = txHashOf(`cdp:${a.nonce}:${cdpSettleCalls}`);
    if (settleMode === "unreachable") throw new TypeError("fetch failed");
    if (settleMode === "unauthorized") return json({ errorType: "unauthorized", errorMessage: "bad jwt" }, 401);
    if (settleMode === "two_sent" || settleMode === "two_pending") { // a second transaction, and the payer is out of USDC
      chain.broke.add(a.from.toLowerCase());
      if (cdpSettleCalls === revertedSend) chain.txs.set(cdpTx, { to: USDC_ADDRESS, input: twaInput(auth, CDP_SUFFIX), status: "0x0", logs: [] });
      const failed = settleMode === "two_sent" && cdpSettleCalls > 1;
      return json({ success: false, errorReason: failed ? "settle_exact_node_failure" : "settlement_pending", transaction: cdpTx, network: "eip155:8453" }, failed ? 400 : 500);
    }
    if (settleMode === "502_in_flight") return json({ errorReason: "settle_exact_node_failure", transaction: cdpTx }, 502); // never mined
    const input = rawInput(auth, body.paymentPayload.payload.signature);
    const bad = input ? await twaRevert(input, blockTime()) : "FiatTokenV2: invalid signature";
    // A nonce already spent keeps the answers of each settle mode below.
    const alreadySpent = spent(a.from, a.nonce);
    if (bad && !alreadySpent) return json({ success: false, errorReason: "invalid_exact_evm_transaction_failed", errorMessage: bad, transaction: "", network: "eip155:8453" }, 400);
    if (settleMode === "fail" || settleMode === "fail_200") return json({ success: false, errorReason: "insufficient_funds", transaction: "", network: "eip155:8453" }, settleMode === "fail" ? 400 : 200);
    if (settleMode === "timed_out_after_submit") {
      mineTwa(cdpTx, auth, CDP_SUFFIX);
      return json({ success: false, errorReason: "settle_exact_evm_transaction_confirmation_timed_out", transaction: "", network: "eip155:8453" }, 400);
    }
    if (settleMode.startsWith("pending_then_")) {
      if (!spent(a.from, a.nonce) && mineTwa(cdpTx, auth, CDP_SUFFIX)) {
        return json({ success: false, errorReason: "settlement_pending", transaction: cdpTx, network: "eip155:8453" }, 500);
      }
      if (settleMode === "pending_then_502") return new Response("<html>502 Bad Gateway</html>", { status: 502 });
      // What CDP's error reference says a reused nonce gets.
      if (settleMode === "pending_then_invalid_payload") return json({ success: false, errorReason: "invalid_payload", transaction: "", network: "eip155:8453" }, 400);
      return json({ success: false, errorReason: NONCE_USED, transaction: "", network: "eip155:8453" }, 400);
    }
    if (settleMode === "pending_forever") {
      // Submitted, never mined within our polling: no receipt, state unused.
      return json({ success: false, errorReason: "settlement_pending", transaction: "0x" + "ee".repeat(32), network: "eip155:8453" }, 500);
    }
    if (settleMode === "pending_mined") {
      if (!alreadySpent) mineTwa(cdpTx, auth, CDP_SUFFIX);
      return json({ success: false, errorReason: "settlement_pending", transaction: chain.spentBy.get(key(a.from, a.nonce)), network: "eip155:8453" }, 500);
    }
    if (settleMode === "failed_onchain") { // the payer moves its USDC just before
      chain.broke.add(a.from.toLowerCase());
      chain.txs.set(cdpTx, { to: USDC_ADDRESS, input: twaInput(auth, CDP_SUFFIX), status: "0x0", logs: [] });
      return json({ success: false, errorReason: "settle_exact_failed_onchain", transaction: cdpTx, network: "eip155:8453" }, 400);
    }
    if (settleMode === "502_with_hash") { // no "success" in it: no verdict, so ours is sent too
      mineTwa(cdpTx, auth, CDP_SUFFIX);
      return json({ errorReason: "settle_exact_node_failure", transaction: cdpTx }, 502);
    }
    if (settleMode === "cdp_502_after_submit") {
      mineTwa(cdpTx, auth, CDP_SUFFIX);
      return new Response("<html>502 Bad Gateway</html>", { status: 502 });
    }
    if (!mineTwa(cdpTx, auth, CDP_SUFFIX)) {
      return json({ success: false, errorReason: settleMode === "invalid_payload" ? settleMode : NONCE_USED, transaction: "", network: "eip155:8453" }, 400);
    }
    cdpSettleOk++;
    return json({ success: true, transaction: cdpTx, network: "eip155:8453" });
  }
  const hop = /\/hop\/(\d)$/.exec(url)?.[1];
  if (hop) return new Response(null, { status: 302, headers: { location: hop === "1" ? DATA_URL : url.replace(/\d$/, String(+hop - 1)) } });
  if (url === DATA_URL) {
    dataFetches++;
    onFal?.();
    await sleep(30); // keep every parallel call inside the tool at the same time
    return json({ items: [{ name: "a" }, { name: "b" }] });
  }
  if (url === BAD_DATA_URL) {
    dataFetches++;
    return json({ error: "boom" }, 500);
  }
  if (url.startsWith("https://fal.run/")) {
    falCalls++;
    onFal?.();
    await sleep(30);
    return json({ images: Array.from({ length: body?.num_images ?? 1 }, () => ({ url: FAL_IMAGE, width: 1024, height: 768, content_type: "image/png" })), seed: 1 });
  }
  if (url === FAL_IMAGE) return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } });
  if (url === AGENT_URL) return json({ ok: true });
  if (url.startsWith("https://api.telegram.org/")) {
    if (body?.parse_mode === "Markdown" && !closedMarkdown(String(body.text))) return json({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" }, 400);
    pages.push(String(body?.text ?? ""));
    return json({ ok: true, result: { message_id: 1 } });
  }
  throw new Error(`unmocked fetch ${url}`);
}) as typeof fetch;

// ---------------------------------------------------------------------------
// Env
// ---------------------------------------------------------------------------
interface Harness {
  env: Env;
  d1: SqliteD1;
  kv: Map<string, string>;
  kvPuts: string[];
  /** expirationTtl of each key. */
  kvTtl: Map<string, number | undefined>;
}
function makeHarness(opts: { kvWritesFail?: boolean; kvGetThrowsFor?: string; kvGetAlwaysNull?: boolean; settler?: "cdp" | "relayer"; spareRpc?: boolean } = {}): Harness {
  const kv = new Map<string, string>();
  const kvPuts: string[] = [];
  const kvTtl = new Map<string, number | undefined>();
  const d1 = makeSqliteD1();
  const env = {
    X402_PAY_TO_ADDRESS: PAY_TO,
    X402_NETWORK: "base",
    X402_PRICE_USDC: "0.02",
    X402_PREPAID_PRICE_USDC: "0.01",
    X402_MIN_DEPOSIT_USDC: "0.50",
    BASE_RPC_URL: RPC_URL,
    BASE_RPC_FALLBACK_URLS: opts.spareRpc ? SPARE_RPC_URLS.join(", ") : undefined,
    RELAYER_PRIVATE_KEY: generatePrivateKey(),
    ANALYTICS_HASH_SALT: "salt",
    X402_SETTLER: opts.settler === "relayer" ? undefined : "cdp",
    CDP_API_KEY_ID: "00000000-1111-2222-3333-444444444444",
    CDP_API_KEY_SECRET: CDP_SECRET,
    FAL_API_KEY: "test-fal-key",
    TELEGRAM_BOT_TOKEN: "test-token",
    TELEGRAM_CHAT_ID: "1",
    FAL_DAILY_BUDGET_USD: "5",
    R2_PUBLIC_URL: R2_PUBLIC,
    SCREENSHOTS_BUCKET: { put: async () => ({}) },
    X402_NONCES: {
      get: async (k: string) => {
        if (opts.kvGetThrowsFor && k.startsWith(opts.kvGetThrowsFor)) throw new Error("KV get() failed");
        if (opts.kvGetAlwaysNull) return null; // a colo that has not seen the write yet
        return kv.get(k) ?? null;
      },
      put: async (k: string, v: string, o?: { expirationTtl?: number }) => {
        kvPuts.push(k);
        kvTtl.set(k, o?.expirationTtl);
        if (opts.kvWritesFail) throw new Error("KV put() limit exceeded for the day.");
        kv.set(k, v);
      },
      delete: async (k: string) => void kv.delete(k),
      list: async () => ({ keys: [], list_complete: true, cursor: "" }),
    },
    ABUSE_RL: { limit: async () => ({ success: true }) },
    FREE_FETCH_RL: { limit: async () => ({ success: true }) },
    PREPAID_DB: d1.db,
  } as unknown as Env;
  return { env, d1, kv, kvPuts, kvTtl };
}
const background: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => void background.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
const flushBackground = async () => {
  while (background.length) await Promise.allSettled(background.splice(0));
};

function reset(mode: SettleMode = "chain") {
  settleMode = mode;
  relayerTx = "mine";
  relayerWei = 2n * 10n ** 15n;
  chain.delegated.clear();
  Object.assign(chain, noLists());
  cdpReply = null;
  chain.broke.clear();
  stateBlock = { number: BLOCK + 1n, ahead: 5 };
  rpcBlocksBehindSec = 0n;
  simulationRpcError = null;
  rpcRequests.length = 0;
  rpcLag = 0;
  rpcDown = false;
  rpcLimited = false;
  limitedAnswers = 0;
  rpcFault = null;
  resetRpcCooldownForTest();
  onRelayerPrepare = null;
  onFal = null;
  pages.length = 0;
  resetPaymentAlertThrottle();
  dataFetches = 0;
  falCalls = 0;
  cdpSettleCalls = 0;
  cdpSettleOk = 0;
  rawTxSent = 0;
}

const randomNonce = () => ("0x" + Buffer.from(webcrypto.getRandomValues(new Uint8Array(32))).toString("hex")) as Hex;
async function signedPayload(value: bigint, account: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey()), validFor = 300, nonce: Hex = randomNonce(), validSince = 60): Promise<Record<string, any>> {
  const now = Math.floor(Date.now() / 1000);
  const authorization = { from: account.address, to: getAddress(PAY_TO), value, validAfter: BigInt(now - validSince), validBefore: BigInt(now + validFor), nonce };
  const signature = await account.signTypedData({
    domain: USDC_DOMAIN,
    types: TWA_TYPES,
    primaryType: "TransferWithAuthorization",
    message: authorization,
  });
  return {
    x402Version: 2,
    accepted: { scheme: "exact", network: "eip155:8453", amount: value.toString(), asset: USDC_ADDRESS, payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: USDC_EIP712_NAME, version: USDC_EIP712_VERSION } },
    payload: { signature, authorization: Object.fromEntries(Object.entries(authorization).map(([k, v]) => [k, String(v)])) },
  };
}

/** Signatures are made before measuring (signing makes no request); see S. */
const presigned = new Map<bigint, Record<string, any>[]>();
async function presign(value: bigint, n: number) {
  presigned.set(value, [...(presigned.get(value) ?? []), ...(await Promise.all(Array.from({ length: n }, () => signedPayload(value))))]);
}
function signedPayloadSync(value: bigint): Record<string, any> {
  const p = presigned.get(value)?.shift();
  if (!p) throw new Error("presign more payloads");
  return p;
}

async function call(env: Env, name: string, args: Record<string, unknown>, payload: Record<string, unknown>, viaUseTool = false, sessionId = "", client = "test"): Promise<Record<string, any>> {
  const params = viaUseTool
    ? { name: "use_tool", arguments: { name, args }, _meta: { "x402/payment": payload } }
    : { name, arguments: args, _meta: { "x402/payment": payload } };
  return (await dispatch({ jsonrpc: "2.0", id: 1, method: "tools/call", params }, env, false, ctx, client, sessionId, false, null, null, "127.0.0.1")) as Record<string, any>;
}
const QUERY_ARGS = { url: DATA_URL, query: "$.items[*].name" };
const queryCall = (env: Env, payload: Record<string, unknown>, url = DATA_URL) => call(env, TOOL, { ...QUERY_ARGS, url }, payload);

const text = (r: Record<string, any>) => String(r.result?.content?.map((c: { text: string }) => c.text).join("\n") ?? "");
const hasData = (r: Record<string, any>) => !r.result?.isError && /"a"/.test(text(r));
const hasImage = (r: Record<string, any>) => !r.result?.isError && text(r).includes(R2_PUBLIC);
const meta = (r: Record<string, any>) => r.result?._meta?.["x402/payment-response"];
/** The whole answer without its 0x values: the payer is random, and its address can hold any three digits, "401" included. */
const withoutHex = (r: Record<string, any>) => JSON.stringify(r).replace(/0x[0-9a-f]+/gi, "0x");
/** A refusal before the reservation speaks of that attempt only: the authorization may have paid in an earlier one. */
const thisAttemptOnly = (r: Record<string, any>) => {
  const said = JSON.stringify(r);
  return /nothing was charged on this attempt\. If you already sent this same authorization before, check whether/.test(said) && !/charged(?! on this attempt)|was not used/.test(said);
};
const isPaymentRequired = (r: Record<string, any>) => r.result?.isError && r.result?.structuredContent?.x402Version === 2;

const QUERY_PRICE = getToolPrice(TOOL, {}).payPerCallMicro;
const IMAGE_ARGS = { prompt: "a lighthouse at dusk" };
const IMAGE_PRICE = getToolPrice("image_generate", {}, IMAGE_ARGS).payPerCallMicro;
const imageCall = (env: Env, payload: Record<string, unknown>) => call(env, "image_generate", IMAGE_ARGS, payload);

// ---------------------------------------------------------------------------
console.log("A. Same authorization x5 in parallel -> one execution, one settlement");
{
  reset();
  const h = makeHarness();
  const p = await signedPayload(QUERY_PRICE);
  const rs = await Promise.all(Array.from({ length: 5 }, () => queryCall(h.env, p)));
  assert(dataFetches === 1, "the tool runs once", `ran ${dataFetches} times`);
  assert(cdpSettleOk === 1, "settles once", `settled ${cdpSettleOk}`);
  assert(rs.filter(hasData).length === 1, "exactly one caller gets the result", `${rs.filter(hasData).length} results handed out`);
  assert(meta(rs.find(hasData) ?? {})?.success === true, "the result that goes out is a paid one");
  const losers = rs.filter((r) => !hasData(r));
  assert(losers.length === 4 && losers.every(isPaymentRequired), "the other four get a payment-required answer (re-sign and retry), not a result");
}

console.log("A2. Same authorization x5 in parallel through the relayer");
{
  reset();
  const h = makeHarness({ settler: "relayer" });
  const p = await signedPayload(QUERY_PRICE);
  const rs = await Promise.all(Array.from({ length: 5 }, () => queryCall(h.env, p)));
  assert(dataFetches === 1 && rawTxSent === 1, "one execution, one transaction", `ran ${dataFetches}, sent ${rawTxSent}`);
  assert(rs.filter(hasData).length === 1 && meta(rs.find(hasData)!)?.success === true && !meta(rs.find(hasData)!)?.pending, "one result, confirmed on-chain by its receipt");
}

console.log("A3. Same authorization x5 through use_tool, and x5 through the HTTP door");
{
  reset();
  const h = makeHarness();
  const p = await signedPayload(QUERY_PRICE);
  await Promise.all(Array.from({ length: 5 }, () => call(h.env, TOOL, QUERY_ARGS, p, true)));
  assert(dataFetches === 1 && cdpSettleOk === 1, "use_tool: one execution, one settlement", `ran ${dataFetches}, settled ${cdpSettleOk}`);
  reset();
  const p2 = await signedPayload(QUERY_PRICE);
  const hdr = Buffer.from(JSON.stringify(p2)).toString("base64");
  const rs = await Promise.all(
    Array.from({ length: 5 }, () =>
      handleX402HttpTool(
        new Request(`https://mcp.toolsnap.app/x402/tools/${TOOL}`, { method: "POST", headers: { "PAYMENT-SIGNATURE": hdr, "content-type": "application/json" }, body: JSON.stringify(QUERY_ARGS) }),
        h.env,
        ctx
      )
    )
  );
  const statuses = rs.map((r) => r.status).sort().join(",");
  assert(dataFetches === 1 && cdpSettleOk === 1 && statuses === "200,402,402,402,402", "HTTP door: one execution, one 200 and four 402", `ran ${dataFetches}, statuses ${statuses}`);
}

console.log("A4. Same authorization with the nonce and the payer in different case");
{
  reset();
  const h = makeHarness();
  const p = await signedPayload(QUERY_PRICE);
  const q = JSON.parse(JSON.stringify(p));
  q.payload.authorization.nonce = "0x" + q.payload.authorization.nonce.slice(2).toUpperCase();
  q.payload.authorization.from = q.payload.authorization.from.toLowerCase();
  await Promise.all([p, q, p, q].map((x) => queryCall(h.env, x)));
  assert(dataFetches === 1 && cdpSettleOk === 1, "one row, one execution", `ran ${dataFetches}`);
}

for (const missing of ["first", "final"] as const) {
  console.log(`A4b. Same authorization with the nonce written without its ${missing} 0`);
  // viem pads the missing character back when hashing (in front since 2.58, at the
  // end before), so both spellings carry a valid signature and are one nonce
  // on-chain, but two different rows in D1.
  const pair = async (value: bigint) => {
    const full = await signedPayload(value, undefined, 300, `0x0${randomNonce().slice(3, 65)}0` as Hex);
    const cut = JSON.parse(JSON.stringify(full));
    cut.payload.authorization.nonce = missing === "first" ? `0x${cut.payload.authorization.nonce.slice(3)}` : cut.payload.authorization.nonce.slice(0, 65);
    return { full, cut };
  };
  const rejected = (r: Record<string, any>) => isPaymentRequired(r) && /Invalid nonce/.test(JSON.stringify(r.result.structuredContent));
  for (const settler of ["relayer", "cdp"] as const) {
    reset();
    const h = makeHarness({ settler });
    const { full, cut } = await pair(QUERY_PRICE);
    const [a, b] = await Promise.all([queryCall(h.env, cut), queryCall(h.env, full)]);
    assert(dataFetches === 1, `${settler}: both at once, the tool runs once`, `ran ${dataFetches} times`);
    assert(rejected(a) && hasData(b) && meta(b)?.success === true, `${settler}: the short one is refused, the exact one is paid and delivered`, text(a).slice(0, 160));
    assert(h.d1.sqlite.prepare("SELECT nonce FROM x402_call_nonces").all().length === 1, `${settler}: one row`);
  }

  reset();
  let h = makeHarness({ settler: "relayer" });
  let { full, cut } = await pair(QUERY_PRICE);
  const viaTool = await call(h.env, TOOL, QUERY_ARGS, cut, true);
  const viaHttp = await handleX402HttpTool(
    new Request(`https://mcp.toolsnap.app/x402/tools/${TOOL}`, {
      method: "POST",
      headers: { "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(cut)).toString("base64"), "content-type": "application/json" },
      body: JSON.stringify(QUERY_ARGS),
    }),
    h.env,
    ctx
  );
  assert(rejected(viaTool) && viaHttp.status === 402 && dataFetches === 0 && rawTxSent === 0, "refused through use_tool and the HTTP door too, nothing runs", `status ${viaHttp.status}, ran ${dataFetches}`);
  assert(hasData(await queryCall(h.env, full)), "and the authorization is still good for its exact nonce");

  reset();
  h = makeHarness({ settler: "relayer" });
  ({ full, cut } = await pair(500_000n));
  const deposits = await Promise.all([cut, full].map((p) => call(h.env, "account_deposit", {}, p)));
  const balance = Number((h.d1.sqlite.prepare("SELECT COALESCE(SUM(balance_micro), 0) AS n FROM balances").get() as { n: number }).n);
  assert(/Invalid nonce/.test(String(deposits[0].error?.message)) && balance === 500_000 && rawTxSent === 1, "two deposits at once: one transaction, credited once", `sent ${rawTxSent}, balance ${balance}`);
}

console.log("A4c. A signature USDC does not accept is refused before anything runs");
{
  // This mock of CDP's verify never looks at the signature: the check is ours.
  const ORDER = 2n * HALF_ORDER + 1n;
  const withSignature = (p: Record<string, any>, change: (sig: string) => string) => ({ ...p, payload: { ...p.payload, signature: change(p.payload.signature) } });
  const highS = (sig: string) => `${sig.slice(0, 66)}${(ORDER - BigInt(`0x${sig.slice(66, 130)}`)).toString(16).padStart(64, "0")}${sig.slice(130) === "1b" ? "1c" : "1b"}`;
  const shortV = (sig: string) => sig.slice(0, 130) + (sig.slice(130) === "1b" ? "0" : "1");
  const refusal = /Invalid signature/;
  const rejected = (r: Record<string, any>) => isPaymentRequired(r) && refusal.test(JSON.stringify(r.result.structuredContent));
  const rows = (h: Harness) => h.d1.sqlite.prepare("SELECT nonce FROM x402_call_nonces").all().length;

  for (const settler of ["relayer", "cdp"] as const) {
    for (const [label, change] of [["high s", highS], ["one-character v", shortV]] as const) {
      reset();
      let h = makeHarness({ settler });
      const p = await signedPayload(IMAGE_PRICE);
      const r = await imageCall(h.env, withSignature(p, change));
      assert(rejected(r) && falCalls === 0, `${settler}, ${label}: image_generate does not run`, `fal ${falCalls}: ${text(r).slice(0, 160)}`);
      assert(cdpSettleCalls === 0 && rawTxSent === 0 && rows(h) === 0, `${settler}, ${label}: nothing settles and the nonce is not taken`);
      assert(hasImage(await imageCall(h.env, p)), `${settler}, ${label}: the same authorization, signed properly, still pays`);

      reset();
      h = makeHarness({ settler });
      const q = withSignature(await signedPayload(QUERY_PRICE), change);
      const viaTool = await call(h.env, TOOL, QUERY_ARGS, q, true);
      const viaHttp = await handleX402HttpTool(
        new Request(`https://mcp.toolsnap.app/x402/tools/${TOOL}`, {
          method: "POST",
          headers: { "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(q)).toString("base64"), "content-type": "application/json" },
          body: JSON.stringify(QUERY_ARGS),
        }),
        h.env,
        ctx
      );
      assert(rejected(viaTool) && viaHttp.status === 402 && dataFetches === 0, `${settler}, ${label}: nor through use_tool or the HTTP door`, `status ${viaHttp.status}, ran ${dataFetches}`);

      reset();
      h = makeHarness({ settler });
      let relayerAsked = false;
      onRelayerPrepare = () => { relayerAsked = true; };
      const d = await call(h.env, "account_deposit", {}, withSignature(await signedPayload(500_000n), change));
      assert(refusal.test(String(d.error?.message)) && !relayerAsked && rows(h) === 0, `${settler}, ${label}: a deposit is refused before settling`, JSON.stringify(d).slice(0, 160));
    }

    // Signers that write v as 0 or 1 are legitimate: USDC gets 27 or 28.
    reset();
    const h = makeHarness({ settler });
    const zeroOne = (sig: string) => sig.slice(0, 130) + (sig.slice(130) === "1b" ? "00" : "01");
    const r = await imageCall(h.env, withSignature(await signedPayload(IMAGE_PRICE), zeroOne));
    assert(hasImage(r) && meta(r)?.success === true, `${settler}, v as 0 or 1: paid and delivered`, text(r).slice(0, 200));
    const d = await call(h.env, "account_deposit", {}, withSignature(await signedPayload(500_000n), zeroOne));
    assert(d.result && !d.result.isError, `${settler}, v as 0 or 1: a deposit is credited`, JSON.stringify(d).slice(0, 200));
  }
}

console.log("A4d. The transfer is simulated before anything runs");
{
  const rows = (h: Harness) => h.d1.sqlite.prepare("SELECT nonce FROM x402_call_nonces").all().length;
  const newAccount = () => privateKeyToAccount(generatePrivateKey());
  // httpStatus: 503 when the payment could not be checked, not turned down.
  const refuses = async (settler: "relayer" | "cdp", label: string, setup: (payer: string) => void, reason: RegExp, httpStatus = 402) => {
    const rejected = (r: Record<string, any>) => isPaymentRequired(r) && reason.test(JSON.stringify(r.result.structuredContent));
    const start = async (value: bigint) => {
      reset();
      const account = newAccount();
      setup(account.address.toLowerCase());
      return { h: makeHarness({ settler }), p: await signedPayload(value, account) };
    };
    let { h, p } = await start(IMAGE_PRICE);
    const r = await imageCall(h.env, p);
    assert(rejected(r) && falCalls === 0, `${settler}, ${label}: image_generate does not run`, `fal ${falCalls}: ${text(r).slice(0, 200)}`);
    assert(cdpSettleCalls === 0 && rawTxSent === 0 && rows(h) === 0, `${settler}, ${label}: nothing settles and the nonce is not taken`);

    ({ h, p } = await start(QUERY_PRICE));
    const viaTool = await call(h.env, TOOL, QUERY_ARGS, p, true);
    const viaHttp = await handleX402HttpTool(
      new Request(`https://mcp.toolsnap.app/x402/tools/${TOOL}`, {
        method: "POST",
        headers: { "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(p)).toString("base64"), "content-type": "application/json" },
        body: JSON.stringify(QUERY_ARGS),
      }),
      h.env,
      ctx
    );
    assert(rejected(viaTool) && viaHttp.status === httpStatus && dataFetches === 0, `${settler}, ${label}: nor through use_tool or the HTTP door`, `status ${viaHttp.status}, ran ${dataFetches}`);

    ({ h, p } = await start(500_000n));
    let relayerAsked = false;
    onRelayerPrepare = () => { relayerAsked = true; };
    const d = await call(h.env, "account_deposit", {}, p);
    assert(reason.test(String(d.error?.message)) && !relayerAsked && rows(h) === 0, `${settler}, ${label}: a deposit is refused before settling`, JSON.stringify(d).slice(0, 200));
  };

  for (const settler of ["relayer", "cdp"] as const) {
    await refuses(settler, "account whose code rejects the signature", (a) => chain.delegated.set(a, "rejects"), /cannot be settled.*invalid signature/);
    await refuses(settler, "payer on the sanctions oracle", (a) => chain.sanctioned.add(a), /This wallet cannot be used to pay here\. Nothing ran and nothing was charged on this attempt/);
    await refuses(settler, "payer on USDC's blacklist", (a) => chain.blacklisted.add(a), /This wallet cannot be used to pay here\. Nothing ran and nothing was charged on this attempt/);
    // Our own address on it is no fault of the payer's.
    await refuses(settler, "payee on USDC's blacklist", () => chain.blacklisted.add(PAY_TO.toLowerCase()), /cannot be settled.*blacklisted/);
    await refuses(settler, "account whose code takes 5M gas", (a) => chain.delegated.set(a, "accepts, for 5M gas"), /cannot be settled.*invalid signature/);
    // Not a revert: the node could not answer. Fail closed, and do not blame the payment.
    await refuses(settler, "simulation without an answer", () => { simulationRpcError = { code: -32000, message: "header not found" }; }, /RPC error: header not found/, 503);
    await refuses(settler, "node with an internal error", () => { simulationRpcError = { code: -32603, message: "internal error" }; }, /RPC error: internal error/, 503);

    const pays = async (label: string, setup: (payer: string) => void, validSince = 600) => {
      reset();
      const account = newAccount();
      setup(account.address.toLowerCase());
      const h = makeHarness({ settler });
      const r = await imageCall(h.env, await signedPayload(IMAGE_PRICE, account, 300, randomNonce(), validSince));
      assert(hasImage(r) && meta(r)?.success === true, `${settler}, ${label}: paid and delivered`, text(r).slice(0, 200));
      const d = await call(h.env, "account_deposit", {}, await signedPayload(500_000n, account, 300, randomNonce(), validSince));
      assert(d.result && !d.result.isError, `${settler}, ${label}: a deposit is credited`, JSON.stringify(d).slice(0, 200));
    };
    await pays("regular account", () => {});
    await pays("account whose code accepts the signature", (a) => chain.delegated.set(a, "accepts"));
    // The simulation must not depend on how fresh the answering node is.
    await pays("validAfter = now - 10, node 23 s behind", () => { rpcBlocksBehindSec = 23n; }, 10);
  }

  // USDC wants a block strictly after validAfter: wait for it, then run.
  reset();
  const fresh = await Promise.all(
    (["relayer", "cdp"] as const).flatMap((settler) =>
      [0, 1].map(async (validSince) => {
        const h = makeHarness({ settler });
        const [r, d] = await Promise.all([
          imageCall(h.env, await signedPayload(IMAGE_PRICE, newAccount(), 300, randomNonce(), validSince)),
          call(h.env, "account_deposit", {}, await signedPayload(500_000n, newAccount(), 300, randomNonce(), validSince)),
        ]);
        return { label: `${settler}, validAfter = now - ${validSince}`, r, d };
      })
    )
  );
  for (const { label, r, d } of fresh) {
    assert(hasImage(r) && meta(r)?.success === true, `${label}: paid and delivered`, text(r).slice(0, 200));
    assert(d.result && !d.result.isError, `${label}: a deposit is credited`, JSON.stringify(d).slice(0, 200));
  }

  reset();
  const h = makeHarness();
  await queryCall(h.env, await signedPayload(QUERY_PRICE));
  assert(rpcRequests[0]?.join() === "eth_call,eth_call", "the read of the payer and the simulation travel in one HTTP request", JSON.stringify(rpcRequests));

  // On Workers a request that waits on another request's fetch hangs.
  reset();
  const pair = await Promise.all([signedPayload(QUERY_PRICE), signedPayload(QUERY_PRICE)]);
  await Promise.all(pair.map((p) => queryCall(h.env, p)));
  assert(rpcRequests.filter((m) => m.join() === "eth_call,eth_call").length === 2, "two payments at once never share an HTTP request", JSON.stringify(rpcRequests));

  // The error a client reads carries neither the RPC URL nor the calldata.
  reset();
  rpcDown = true;
  const down = JSON.stringify(await queryCall(h.env, await signedPayload(QUERY_PRICE)));
  assert(/RPC error/.test(down) && !down.includes(RPC_URL) && !down.includes("0xe3ee160e"), "an RPC failure does not leak the RPC URL or the calldata", down.slice(0, 300));

  for (const down of [true, false]) {
    // Past the check, settlement fails: the RPC goes down, or USDC reverts.
    reset();
    onFal = () => { rpcDown = down; };
    const account = newAccount();
    if (!down) onFal = () => void chain.delegated.set(account.address.toLowerCase(), "rejects");
    const p = await signedPayload(IMAGE_PRICE, account);
    const out = JSON.stringify(await imageCall(makeHarness({ settler: "relayer" }).env, p));
    const sig = p.payload.signature.slice(2, 66);
    assert(/withheld/.test(out) && !out.includes(RPC_URL) && !out.includes(sig), `nor does a failed settlement (${down ? "RPC down" : "revert"})`, out.slice(0, 400));
    // viem asks for the nonce, the block and the fees at once: when one fails, the
    // gas price is still being retried (150, 300, 600 ms) and the next case would count it.
    if (down) await sleep(1_500);
  }

  // The wait counts against validBefore, and the simulated time is not ahead of ours.
  reset();
  const deposit = async (validFor: number, validSince: number) =>
    call(makeHarness({ settler: "relayer" }).env, "account_deposit", {}, await signedPayload(500_000n, newAccount(), validFor, randomNonce(), validSince));
  const [tight, enough] = await Promise.all([deposit(8, 0), deposit(20, 60)]);
  assert(/expiring too soon/.test(String(tight.error?.message)), "a deposit that would expire while waiting is refused", JSON.stringify(tight).slice(0, 200));
  assert(enough.result && !enough.result.isError, "a deposit with 20 s left is credited", JSON.stringify(enough).slice(0, 200));
}

console.log("R. The RPC rate-limits us: the spare one answers");
for (const settler of ["cdp", "relayer"] as const) {
  reset();
  rpcLimited = true;
  const h = makeHarness({ settler, spareRpc: true });
  const t0 = Date.now();
  const r = await imageCall(h.env, await signedPayload(IMAGE_PRICE));
  assert(hasImage(r) && meta(r)?.success === true && !meta(r)?.pending, `${settler}: a call is paid, confirmed and delivered`, text(r).slice(0, 200));
  const d = await call(h.env, "account_deposit", {}, await signedPayload(500_000n));
  assert(d.result && !d.result.isError, `${settler}: a deposit is credited`, JSON.stringify(d).slice(0, 200));
  assert(Date.now() - t0 < 3_000, `${settler}: without waiting for the first one's Retry-After`, `${Date.now() - t0} ms`);
  assert(limitedAnswers === 1, `${settler}: the first one is not asked again for a while`, `asked ${limitedAnswers} times`);

  // A revert is an answer: it neither goes to the spare RPC nor puts the first one last.
  reset();
  const account = privateKeyToAccount(generatePrivateKey());
  chain.delegated.set(account.address.toLowerCase(), "rejects");
  const refused = await imageCall(h.env, await signedPayload(IMAGE_PRICE, account));
  assert(/cannot be settled/.test(text(refused)) && rpcRequests.length === 1, `${settler}: a revert is final on the first RPC`, JSON.stringify(rpcRequests));

  reset();
  rpcLimited = rpcDown = true;
  const none = await imageCall(h.env, await signedPayload(IMAGE_PRICE));
  assert(/RPC error/.test(text(none)) && falCalls === 0, `${settler}: with no RPC at all, nothing runs`, text(none).slice(0, 200));
}

console.log("R2. A broadcast is judged once");
{
  const h = makeHarness({ settler: "relayer", spareRpc: true });
  const deposit = async () => call(h.env, "account_deposit", {}, await signedPayload(500_000n));

  // Rejected by the first RPC. A second one would take it, and it would never be mined.
  reset();
  relayerTx = "stuck";
  rpcFault = (rpc, m) => (rpc === 0 && m === "eth_sendRawTransaction" ? { code: -32000, message: "replacement transaction underpriced" } : undefined);
  let r = await imageCall(h.env, await signedPayload(IMAGE_PRICE));
  assert(!hasImage(r) && rawTxSent === 0, "rejected by one RPC: not offered to another, result withheld", `sent ${rawTxSent}; ${text(r).slice(0, 150)}`);

  // Mined, but the answer got lost; the next RPC says it knows it and is behind on logs.
  for (const what of ["call", "deposit"] as const) {
    reset();
    rpcFault = (rpc, m) => {
      if (m === "eth_sendRawTransaction") return rpc === 0 ? "drop" : { code: -32000, message: "already known" };
      if (m === "eth_getLogs") return { code: 35, message: "ranges over 100 blocks are not supported on free plan" };
    };
    const before = rawTxSent;
    const res = what === "call" ? await imageCall(h.env, await signedPayload(IMAGE_PRICE)) : await deposit();
    assert(res.result && !res.result.isError && rawTxSent - before === 1 && unresolvedPages().length === 0, `${what}: answer lost, "already known" by the next: sent once and paid`, JSON.stringify(res).slice(0, 200));
  }

  // Same, but the next RPC says "nonce too low" (it is mined). The reads lag.
  for (const mined of [true, false]) {
    reset();
    relayerTx = mined ? "mine" : "stuck"; // stuck: another transaction took the nonce, ours never lands
    rpcFault = (rpc, m) => (m !== "eth_sendRawTransaction" ? undefined : rpc === 0 ? "drop" : { code: -32000, message: "nonce too low: next nonce 9, tx nonce 8" });
    r = await imageCall(h.env, await signedPayload(IMAGE_PRICE));
    await flushBackground();
    assert(hasImage(r) === mined && unresolvedPages().length === (mined ? 0 : 1), `answer lost, then "nonce too low", ${mined ? "mined: paid" : "never mined: withheld and paged"}`, text(r).slice(0, 200));
  }
  // The first one mined it and its answer got lost, the others are limited, and
  // afterwards a spare that is behind answers the reads.
  for (const what of ["call", "deposit"] as const) {
    reset();
    let sent = false;
    rpcFault = (rpc, m) => {
      if (m === "eth_sendRawTransaction") sent = true;
      if (!sent) return undefined;
      if (rpc === 0) return "drop";
      if (m === "eth_sendRawTransaction") return { code: -32005, message: "rate limit exceeded" };
      return "behind";
    };
    r = what === "call" ? await imageCall(h.env, await signedPayload(IMAGE_PRICE)) : await deposit();
    await flushBackground();
    assert(r.result?.isError === true && rawTxSent > 0 && unresolvedPages().length === 1 && !/not charged/.test(text(r)) && /0x[0-9a-f]{64}/.test(text(r)), `${what}: nobody confirms the broadcast: paged with its hash, never "not charged"`, text(r).slice(0, 250));
  }

  // The RPC takes it and says "internal error"; the others know nothing better,
  // and everyone is behind for the reads, or not.
  for (const what of ["call", "deposit"] as const) {
    for (const behind of [true, false]) {
      reset();
      rpcFault = (rpc, m) => {
        if (m === "eth_sendRawTransaction") return rpc === 0 ? "loses" : { code: -32005, message: "rate limit exceeded" };
        return behind && rawTxSent > 0 ? "behind" : undefined;
      };
      const p = await signedPayload(what === "call" ? IMAGE_PRICE : 500_000n);
      r = what === "call" ? await imageCall(h.env, p) : await call(h.env, "account_deposit", {}, p);
      await flushBackground();
      const tx = chain.spentBy.get(key(p.payload.authorization.from, p.payload.authorization.nonce))!;
      if (behind) assert(r.result?.isError === true && rawTxSent === 1 && unresolvedPages().length === 1 && !/not charged/.test(text(r)) && text(r).includes(tx), `${what}: broadcast taken but answered "internal error", RPCs behind: paged with its hash, never "not charged"`, text(r).slice(0, 250));
      else assert(r.result && !r.result.isError && JSON.stringify(r).includes(tx) && unresolvedPages().length === 0, `${what}: broadcast taken but answered "internal error": found on-chain and paid`, text(r).slice(0, 250));
    }
  }

  // Without a lost answer, "nonce too low" is a plain rejection (a rate limit is an answer).
  reset();
  rpcFault = (rpc, m) => (m !== "eth_sendRawTransaction" ? undefined : rpc === 0 ? { code: -32005, message: "rate limit exceeded" } : { code: -32000, message: "nonce too low" });
  r = await imageCall(h.env, await signedPayload(IMAGE_PRICE));
  await flushBackground();
  assert(!hasImage(r) && /not charged/.test(text(r)) && unresolvedPages().length === 0, "nonce too low with no lost answer: withheld, not charged, nobody paged", text(r).slice(0, 200));

  // Not judged: rate-limited, whatever the wording, the method is missing, or
  // the RPC itself failed.
  for (const e of [
    { code: -32005, message: "x" }, { code: -32603, message: "Rate limit exceeded" }, { code: -32601, message: "method not found" },
    { code: -32603, message: "Internal error" }, { code: 19, message: "Temporary internal error. Please retry" }, { code: -32000, message: "failed to forward tx to sequencer, please try again. Error message: 'context deadline exceeded'" },
  ]) {
    reset();
    rpcFault = (rpc, m) => (rpc === 0 && m === "eth_sendRawTransaction" ? e : undefined);
    r = await imageCall(h.env, await signedPayload(IMAGE_PRICE));
    assert(hasImage(r) && meta(r)?.success === true && !meta(r)?.pending, `broadcast refused with ${e.code} "${e.message}": the next RPC sends it`, text(r).slice(0, 150));
  }

  // Who is asked first after a failure: any failing RPC goes last, except when
  // the "failure" is PublicNode's way of saying it has not seen a transaction.
  for (const [code, message, first] of [[-32603, "Internal error", 1], [-32602, "Archive requests require a personal token", 0], [35, "ranges over 100 blocks are not supported on free plan", 0], [-32601, "method not found", 0]] as const) {
    reset();
    rpcFault = (rpc, m) => (rpc === 0 && m === "eth_getTransactionByHash" ? { code, message } : undefined);
    await deposit();
    const asked: number[] = [];
    rpcFault = (rpc) => void asked.push(rpc);
    await deposit();
    assert(asked[0] === first, `after ${code} from the first RPC, the next payment starts with ${first ? "a spare" : "the first one"}`, `asked ${asked}`);
  }

  // With every RPC failing, the one that failed longest ago is asked first.
  reset();
  rpcFault = (rpc) => (rpc === 0 ? { code: -32603, message: "Internal error" } : undefined);
  await deposit();
  await sleep(5);
  rpcFault = () => ({ code: -32603, message: "Internal error" });
  await deposit(); // spare 1 first, then spare 2, then the first one again
  const order: number[] = [];
  rpcFault = (rpc) => void order.push(rpc);
  await deposit();
  assert(order[0] === 1, "all of them failing: oldest failure first", `asked ${order}`);

  // Our transaction reverted; the last attempts ask an RPC without its receipt.
  // The first answer about the nonce comes from a block too old to count.
  for (const early of ["behind", "same block"] as const) {
    reset();
    relayerTx = "revert";
    let receipts = 0;
    let reads = 0;
    rpcFault = (_rpc, m, params) => {
      if (m === "eth_getTransactionReceipt") return ++receipts > 1 ? "behind" : undefined;
      return isStateRead(m, params) && ++reads === 1 ? early : undefined;
    };
    r = await imageCall(h.env, await signedPayload(IMAGE_PRICE));
    await flushBackground();
    assert(reads === 2 && !hasImage(r) && /You were not charged/.test(text(r)) && unresolvedPages().length === 0, `a reverted payment stays reverted when a later RPC has not seen it (first read: ${early})`, `${reads} reads; ${text(r).slice(0, 150)}`);
  }
}

console.log("A5. Five different authorizations from one wallet in parallel");
{
  reset();
  const h = makeHarness();
  const acct = privateKeyToAccount(generatePrivateKey());
  let ps = await Promise.all(Array.from({ length: 5 }, () => signedPayload(QUERY_PRICE, acct)));
  let rs = await Promise.all(ps.map((p) => queryCall(h.env, p)));
  assert(dataFetches === 5 && cdpSettleOk === 5 && rs.every(hasData), "json_query_xl (near-zero cost): all five run and settle (no false positives)");

  reset();
  ps = await Promise.all(Array.from({ length: 5 }, () => signedPayload(IMAGE_PRICE, acct)));
  rs = await Promise.all(ps.map((p) => imageCall(h.env, p)));
  const busy = rs.filter((r) => r.result?.isError && /Payment in progress/.test(text(r)));
  assert(falCalls === 1 && cdpSettleOk === 1 && rs.filter(hasImage).length === 1, "image_generate (own cost): one fal.ai call, one settlement", `fal ${falCalls}, settled ${cdpSettleOk}`);
  assert(busy.length === 4, "the other four are told a payment is in progress, without running", `${busy.length}`);
  const again = await imageCall(h.env, ps[busy.length ? rs.indexOf(busy[0]) : 1]);
  assert(hasImage(again) && falCalls === 2, "once the first is settled, the same wallet's next call (with an unused authorization) runs");
}

console.log("B. Serial: a failing tool does not spend the authorization (relayer, KV lost)");
{
  reset();
  // KV lost and the relayer settling (no facilitator re-checking the chain at
  // verify time): the D1 reservation alone must hold the line.
  const h = makeHarness({ kvWritesFail: true, settler: "relayer" });
  const p = await signedPayload(QUERY_PRICE);
  const r1 = await queryCall(h.env, p, BAD_DATA_URL);
  assert(r1.result?.isError === true && rawTxSent === 0, "tool error -> nothing settled");
  const r2 = await queryCall(h.env, p);
  assert(hasData(r2) && meta(r2)?.success === true && rawTxSent === 1, "the same authorization then pays for one good call");
  const before = dataFetches;
  const r3 = await queryCall(h.env, p);
  assert(!hasData(r3) && dataFetches === before, "a replay after settlement is refused and does not run the tool, even with the KV nonce lost", `ran ${dataFetches - before}`);
}

console.log("C. Settlement fails and nothing landed -> result withheld, for every paid tool");
{
  reset("fail");
  const h = makeHarness();
  let r = await imageCall(h.env, await signedPayload(IMAGE_PRICE));
  assert(falCalls === 1 && r.result?.isError === true && !text(r).includes(R2_PUBLIC) && meta(r)?.result_withheld === true, "image_generate: no image URL, result_withheld", text(r).slice(0, 160));
  r = await queryCall(h.env, await signedPayload(QUERY_PRICE));
  assert(!hasData(r) && meta(r)?.success === false && meta(r)?.result_withheld === true, "json_query_xl (flat price): withheld too (was delivered before)");
}

console.log("C2. CDP says pending, its resend says nonce used (its own tx landed) -> delivered");
{
  reset("pending_then_nonce_used");
  const h = makeHarness();
  const r = await imageCall(h.env, await signedPayload(IMAGE_PRICE));
  assert(hasImage(r) && meta(r)?.success === true && !!meta(r)?.transaction, "the payer paid: image delivered, with the tx found on-chain", text(r).slice(0, 160));
}

console.log("C3. CDP 502 after submitting, relayer then reverts at estimateGas -> delivered");
{
  reset("cdp_502_after_submit");
  const h = makeHarness();
  const r = await imageCall(h.env, await signedPayload(IMAGE_PRICE));
  assert(hasImage(r) && meta(r)?.success === true, "the chain shows the authorization used: image delivered", text(r).slice(0, 160));
  assert(rawTxSent === 0, "the relayer never broadcast a second transfer");
}

console.log("C4. Payer cancels the authorization on-chain while the tool runs -> withheld, no page");
{
  reset("chain");
  const h = makeHarness({ settler: "relayer" });
  const p = await signedPayload(IMAGE_PRICE);
  const a = p.payload.authorization;
  const orig = globalThis.fetch;
  // Cancel as soon as fal.ai starts (the tool is running, settlement not yet).
  globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
    if (String(i instanceof Request ? i.url : i).startsWith("https://fal.run/") && !spent(a.from, a.nonce)) cancelAuth(a.from, a.nonce);
    return orig(i, init);
  }) as typeof fetch;
  const r = await imageCall(h.env, p);
  globalThis.fetch = orig;
  await flushBackground();
  assert(!hasImage(r) && meta(r)?.result_withheld === true && /canceled/.test(text(r)), "AuthorizationCanceled: unpaid for good, withheld", text(r).slice(0, 200));
  assert(unresolvedPages().length === 0, "and nobody is paged (decision 15)", `${unresolvedPages().length} pages`);
}

console.log("C5. Relayer transfer reverts (payer moved its USDC) -> withheld");
{
  reset();
  relayerTx = "revert";
  const h = makeHarness({ settler: "relayer" });
  const r = await queryCall(h.env, await signedPayload(QUERY_PRICE));
  assert(!hasData(r) && meta(r)?.result_withheld === true, "reverted receipt, authorization unused: withheld");
}

console.log("C6. A transaction we know of is not mined yet: CDP's is delivered as pending (as before), our relayer's is withheld");
{
  reset("pending_forever");
  const h = makeHarness();
  let r = await queryCall(h.env, await signedPayload(QUERY_PRICE));
  assert(hasData(r) && meta(r)?.success === true && meta(r)?.pending === true, "CDP pending, no receipt yet: result + pending: true");
  await flushBackground();
  assert(unresolvedPages().length === 1 && /resultado entregado/.test(unresolvedPages()[0]), "and it is paged as delivered", unresolvedPages()[0]);
  reset();
  relayerTx = "stuck";
  const h2 = makeHarness({ settler: "relayer" });
  r = await queryCall(h2.env, await signedPayload(QUERY_PRICE));
  await flushBackground();
  assert(!hasData(r) && meta(r)?.result_withheld === true && unresolvedPages().length === 1, "relayer tx not mined yet: withheld and paged", text(r).slice(0, 200));
  assert(/may still go through/.test(text(r)) && !/not charged/.test(text(r)) && /0x[0-9a-f]{64}/.test(text(r)), "and the payer is not told it was not charged, but which tx to check", text(r).slice(0, 300));
}

console.log("F. validBefore window");
{
  reset();
  const h = makeHarness();
  let r = await queryCall(h.env, await signedPayload(QUERY_PRICE, undefined, 7));
  assert(isPaymentRequired(r) && /need at least 120s/.test(r.result.structuredContent.error) && dataFetches === 0, "now + 7 s: refused before running (no more expiring-on-purpose)");
  r = await queryCall(h.env, await signedPayload(QUERY_PRICE, undefined, 7_200));
  assert(isPaymentRequired(r) && /at most 3600s/.test(r.result.structuredContent.error) && dataFetches === 0, "now + 2 h: refused (validity capped at one hour)");
  r = await queryCall(h.env, await signedPayload(QUERY_PRICE, undefined, 299));
  assert(hasData(r), "now + 299 s (a standard x402 client a second later): accepted");
}

console.log("D. D1 unavailable, or the table missing -> nothing runs, nothing settles");
{
  reset();
  const h = makeHarness();
  h.d1.failWith = "D1_ERROR: D1 DB reached its daily read limit: SQLITE_ERROR (code 7500)";
  let r = await queryCall(h.env, await signedPayload(QUERY_PRICE));
  assert(r.result?.isError === true && dataFetches === 0 && cdpSettleCalls === 0 && thisAttemptOnly(r), "D1 down: fails closed with a readable error, about this attempt", text(r).slice(0, 300));
  r = await call(h.env, "account_deposit", {}, await signedPayload(500_000n));
  assert(r.result?.isError === true && rawTxSent === 0 && thisAttemptOnly(r), "a deposit: the same", text(r).slice(0, 300));
  const h2 = makeHarness();
  h2.d1.sqlite.exec("DROP TABLE x402_call_nonces");
  r = await queryCall(h2.env, await signedPayload(QUERY_PRICE));
  assert(r.result?.isError === true && dataFetches === 0 && cdpSettleCalls === 0 && thisAttemptOnly(r), "migration not applied: fails closed");
}

console.log("G. first_free read failing in KV after the reservation");
{
  reset();
  const h = makeHarness({ kvGetThrowsFor: "first_free:" });
  let threw = "";
  let r: Record<string, any> = {};
  try {
    r = await queryCall(h.env, await signedPayload(QUERY_PRICE));
  } catch (e) {
    threw = (e as Error).message;
  }
  assert(!threw && hasData(r), "no 500: the read is skipped for tools without a free first call", threw);
}

console.log("H. account_deposit");
{
  reset();
  let h = makeHarness({ settler: "relayer", kvGetAlwaysNull: true }); // KV not yet visible from this colo
  const acct = privateKeyToAccount(generatePrivateKey());
  const addr = acct.address.toLowerCase();
  const p = await signedPayload(500_000n, acct);
  const rs = await Promise.all([0, 1, 2].map(() => call(h.env, "account_deposit", {}, p)));
  const bal = h.d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(addr) as { b: number } | undefined;
  const ok = rs.filter((r) => r.result && !r.result.isError);
  const refused = rs.filter((r) => r.error?.code === 402 && /already in use/.test(r.error.message));
  assert(rawTxSent === 1 && ok.length === 1 && refused.length === 2, "same authorization x3 in parallel: one transfer, one success, two 402", `tx ${rawTxSent}: ${JSON.stringify(rs.map((r) => r.error?.message ?? "ok"))}`);
  assert(bal?.b === 500_000, "credited once", `balance ${bal?.b}`);
  const again = await call(h.env, "account_deposit", {}, p);
  const bal2 = h.d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(addr) as { b: number };
  assert(again.error?.code === 402 && bal2.b === 500_000, "a later replay credits nothing");

  reset();
  relayerTx = "revert";
  h = makeHarness({ settler: "relayer" });
  const acct2 = privateKeyToAccount(generatePrivateKey());
  let r = await call(h.env, "account_deposit", {}, await signedPayload(500_000n, acct2));
  let row = h.d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(acct2.address.toLowerCase());
  assert(r.result?.isError === true && !row && /nothing was credited/.test(text(r)), "transfer reverted: nothing credited", text(r).slice(0, 160));

  reset();
  relayerTx = "stuck";
  h = makeHarness({ settler: "relayer" });
  const acct3 = privateKeyToAccount(generatePrivateKey());
  r = await call(h.env, "account_deposit", {}, await signedPayload(500_000n, acct3));
  row = h.d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(acct3.address.toLowerCase());
  assert(r.result?.isError === true && !row && meta(r)?.errorReason === "deposit_unconfirmed", "transfer not mined yet: nothing credited blind, flagged for a manual check", text(r).slice(0, 160));
}

console.log("N1. Same nonce spent first on a transfer to the payer itself");
{
  // Before the call: verifyPayment sees authorizationState = true and refuses.
  reset();
  let h = makeHarness({ settler: "relayer" });
  let acct = privateKeyToAccount(generatePrivateKey());
  let p = await signedPayload(100_000_000n, acct);
  selfTransfer(acct.address, p.payload.authorization.nonce);
  let r = await call(h.env, "account_deposit", {}, p);
  let row = h.d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(acct.address.toLowerCase());
  assert(r.error?.code === 402 && /already used or canceled on-chain/.test(r.error.message) && !row && rawTxSent === 0, "deposit of 100 USDC, nonce pre-spent: refused at verification, nothing credited", JSON.stringify(r).slice(0, 200));

  reset();
  p = await signedPayload(QUERY_PRICE, acct);
  selfTransfer(acct.address, p.payload.authorization.nonce);
  r = await queryCall(h.env, p);
  assert(isPaymentRequired(r) && dataFetches === 0, "pay-per-call, nonce pre-spent: refused at verification, the tool does not run");

  // During the deposit: the payer mines its self-transfer while our relayer
  // prepares the transfer. Ours reverts; the nonce is used, with an
  // AuthorizationUsed event, but the Transfer went to the payer.
  reset();
  h = makeHarness({ settler: "relayer" });
  acct = privateKeyToAccount(generatePrivateKey());
  p = await signedPayload(100_000_000n, acct);
  onRelayerPrepare = () => { selfTransfer(acct.address, p.payload.authorization.nonce); onRelayerPrepare = null; };
  r = await call(h.env, "account_deposit", {}, p);
  await flushBackground();
  row = h.d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(acct.address.toLowerCase());
  assert(!row && r.result?.isError === true && meta(r)?.errorReason === "deposit_not_paid", "deposit, nonce spent mid-way on a self-transfer: nothing credited", text(r).slice(0, 200));

  // During a paid call (CDP settler): the payer spends the nonce while fal.ai runs.
  reset();
  h = makeHarness();
  acct = privateKeyToAccount(generatePrivateKey());
  p = await signedPayload(IMAGE_PRICE, acct);
  onFal = () => { selfTransfer(acct.address, p.payload.authorization.nonce); onFal = null; };
  r = await imageCall(h.env, p);
  assert(falCalls === 1 && !hasImage(r) && meta(r)?.result_withheld === true, "image_generate, nonce spent mid-way on a self-transfer: image withheld", text(r).slice(0, 200));

  // Same, relayer settler.
  reset();
  h = makeHarness({ settler: "relayer" });
  acct = privateKeyToAccount(generatePrivateKey());
  p = await signedPayload(IMAGE_PRICE, acct);
  onFal = () => { selfTransfer(acct.address, p.payload.authorization.nonce); onFal = null; };
  r = await imageCall(h.env, p);
  assert(!hasImage(r) && meta(r)?.result_withheld === true && rawTxSent === 0, "same through the relayer: withheld, no transfer of ours broadcast");
}

console.log("N2. Honest deposit, our tx mined, RPC lagging on receipts and logs");
{
  reset();
  rpcLag = 1_000; // never catches up within our polling
  let h = makeHarness({ settler: "relayer" });
  let acct = privateKeyToAccount(generatePrivateKey());
  let r = await call(h.env, "account_deposit", {}, await signedPayload(500_000n, acct));
  await flushBackground();
  let row = h.d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(acct.address.toLowerCase());
  assert(!row && meta(r)?.errorReason === "deposit_unconfirmed", "not credited blind, and not told 'not charged' either", text(r).slice(0, 200));
  assert(unresolvedPages().length === 1 && /depósito sin abonar/.test(unresolvedPages()[0]), "a human is paged with payer, amount, tx and nonce");

  reset();
  rpcLag = 2; // catches up on the second poll
  h = makeHarness({ settler: "relayer" });
  acct = privateKeyToAccount(generatePrivateKey());
  r = await call(h.env, "account_deposit", {}, await signedPayload(500_000n, acct));
  row = h.d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(acct.address.toLowerCase()) as { b: number } | undefined;
  assert(row?.b === 500_000 && r.result && !r.result.isError, "lag that clears within the polling: credited");

  reset();
  rpcLag = 1_000;
  h = makeHarness({ settler: "relayer" });
  r = await queryCall(h.env, await signedPayload(QUERY_PRICE));
  await flushBackground();
  assert(!hasData(r) && meta(r)?.result_withheld === true && unresolvedPages().length === 1, "pay-per-call with a lagging RPC: withheld and paged (never delivered unpaid)");
}

const pay = async (what: "call" | "deposit", h: Harness, p?: Record<string, any>) => {
  p ??= await signedPayload(what === "call" ? IMAGE_PRICE : 500_000n);
  const r = what === "call" ? await imageCall(h.env, p) : await call(h.env, "account_deposit", {}, p);
  await flushBackground();
  const row = h.d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(p.payload.authorization.from.toLowerCase()) as { b: number } | undefined;
  return { r, credited: row?.b ?? 0, tx: chain.spentBy.get(key(p.payload.authorization.from, p.payload.authorization.nonce)) };
};
const inDoubt = (what: "call" | "deposit", { r, credited }: Awaited<ReturnType<typeof pay>>) =>
  r.result?.isError === true && credited === 0 && !/not charged/.test(text(r)) && unresolvedPages().length === 1 &&
  (what === "call" ? meta(r)?.result_withheld === true && /may still go through/.test(text(r)) : meta(r)?.errorReason === "deposit_unconfirmed");
const harness = (what: "call" | "deposit") => makeHarness({ spareRpc: true, settler: what === "call" ? "cdp" : "relayer" });

console.log("N3. The RPCs disagree: the nonce already shows as spent, our transaction not yet (or the reverse)");
{
  // Our relayer's transaction, not seen by the first read of it, or by any.
  for (const what of ["call", "deposit"] as const) {
    for (const unseen of [1, Infinity]) {
      reset("unreachable");
      let reads = 0;
      rpcFault = (_rpc, m) => (m === "eth_getTransactionByHash" && ++reads <= unseen ? "behind" : undefined);
      const out = await pay(what, harness(what));
      if (unseen === 1) {
        assert(reads === 2 && meta(out.r)?.success === true && meta(out.r)?.transaction === out.tx && (what === "call" ? hasImage(out.r) : out.credited === 500_000), `${what}: our tx seen at the second attempt: paid, ${what === "call" ? "delivered" : "credited"}`, text(out.r).slice(0, 250));
        assert(unresolvedPages().length === 0, `${what}: and nobody is paged`, unresolvedPages()[0]);
      } else {
        assert(inDoubt(what, out) && text(out.r).includes(out.tx!), `${what}: our tx never seen: in doubt with its hash and paged, never "not charged"`, text(out.r).slice(0, 250));
      }
    }
  }

  // The hash CDP gave us, unseen at first: ours is paid; one that spent the
  // nonce on something else is unpaid for good as soon as it is seen.
  const CDP_PENDING = "0x" + "ee".repeat(32);
  for (const [unseen, ours] of [[1, true], [0, false], [1, false]] as const) {
    reset("pending_forever");
    const p = await signedPayload(IMAGE_PRICE);
    const a = authOf(p);
    onFal = () => { mineTwa(CDP_PENDING, ours ? a : { ...a, to: a.from, value: 1n }); onFal = null; };
    let reads = 0;
    rpcFault = (_rpc, m) => (m === "eth_getTransactionByHash" && ++reads <= unseen ? "behind" : undefined);
    const { r } = await pay("call", harness("call"), p);
    const label = `CDP's hash, ${unseen ? "unseen at first" : "seen at once"}, ${ours ? "our payment" : "another transfer"}`;
    if (ours) assert(hasImage(r) && meta(r)?.transaction === CDP_PENDING && !meta(r)?.pending, `${label}: paid and delivered`, text(r).slice(0, 250));
    else assert(!hasImage(r) && /You were not charged/.test(text(r)) && /not a direct transferWithAuthorization/.test(text(r)) && reads === unseen + 1 && unresolvedPages().length === 0, `${label}: unpaid for good, nobody paged`, `${reads} reads; ${text(r).slice(0, 250)}`);
  }
  chain.txs.delete(CDP_PENDING);

  // We have no hash (CDP answered 502; someone else sent the deposit's
  // transfer). The nonce shows as spent, and then a node behind says it is not.
  for (const what of ["call", "deposit"] as const) {
    reset("cdp_502_after_submit");
    const p = await signedPayload(what === "call" ? IMAGE_PRICE : 500_000n);
    if (what === "deposit") onRelayerPrepare = () => { mineTwa(txHashOf(`other:${p.payload.authorization.nonce}`), authOf(p)); onRelayerPrepare = null; };
    rpcLag = 1_000;
    let behind = false;
    rpcFault = (_rpc, m) => {
      behind ||= m === "eth_getLogs";
      return behind && m === "eth_call" ? "behind" : undefined;
    };
    const out = await pay(what, harness(what), p);
    assert(rawTxSent === 0 && !!out.tx && inDoubt(what, out), `${what}: a nonce seen as spent stays spent: in doubt and paged, never "not charged"`, `${unresolvedPages().length} pages; ${text(out.r).slice(0, 250)}`);
  }
}

console.log("N4. What the settler said counts, and an RPC that is behind cannot turn it into \"not charged\"");
{
  const IMAGE = "call", DEPOSIT = "deposit";
  type What = typeof IMAGE | typeof DEPOSIT;
  const price = (what: What) => (what === IMAGE ? IMAGE_PRICE : 500_000n);
  const notCharged = (what: What, { r, credited }: Awaited<ReturnType<typeof pay>>) =>
    r.result?.isError === true && credited === 0 && unresolvedPages().length === 0 && /not charged/.test(text(r)) && (what === IMAGE ? meta(r)?.result_withheld === true : meta(r)?.errorReason === "deposit_not_paid");
  /** Someone other than our relayer sends the same authorization, just before it does. */
  const sentByOther = (p: Record<string, any>) => { onRelayerPrepare = () => { mineTwa(txHashOf(`other:${p.payload.authorization.nonce}`), authOf(p)); onRelayerPrepare = null; }; };
  // Case 1. The settler says the nonce is spent, and no RPC shows it.
  for (const [mode, what, label] of [
    ["cdp_502_after_submit", IMAGE, "CDP 502 after sending, USDC tells the relayer that the nonce is used"],
    ["chain", DEPOSIT, "someone else sent the deposit's transfer, USDC tells the relayer so"],
    ["pending_then_nonce_used", IMAGE, "CDP pending, then nonce_used"],
    ["pending_then_invalid_payload", IMAGE, "CDP pending, then invalid_payload"],
    ["pending_then_502", IMAGE, "CDP pending, then 502"],
    ["chain", IMAGE, "someone else sent it, CDP says nonce_already_used"],
    ["invalid_payload", IMAGE, "someone else sent it, CDP says invalid_payload"],
    ["timed_out_after_submit", IMAGE, "CDP sent it and its confirmation timed out"],
  ] as const) {
    reset(mode);
    const p = await signedPayload(price(what));
    if (what === DEPOSIT) sentByOther(p);
    if (label.startsWith("someone") && what === IMAGE) onFal = () => { mineTwa(txHashOf(`other:${p.payload.authorization.nonce}`), authOf(p)); onFal = null; };
    rpcFault = (_rpc, m) => ((what === IMAGE ? cdpSettleCalls > 0 : onRelayerPrepare === null) && m !== "eth_estimateGas" ? "behind" : undefined);
    const out = await pay(what, harness(what), p);
    assert(rawTxSent === 0 && !!out.tx && inDoubt(what, out), `${label}: in doubt and paged, never "not charged"`, `${unresolvedPages().length} pages; ${text(out.r).slice(0, 250)}`);
    if (mode.startsWith("pending_then")) assert(text(out.r).includes(out.tx!) && meta(out.r)?.transaction === out.tx && unresolvedPages()[0]?.includes(out.tx!), `${label}: the client and the page get the hash CDP gave`, JSON.stringify(meta(out.r)));
  }
  // The settler's word is not proof: with the chain readable, the chain decides.
  for (const [who, spend, label] of [
    [IMAGE, "transfer", "our payment"], [DEPOSIT, "transfer", "our payment"],
    [IMAGE, "self", "a transfer to itself"], [DEPOSIT, "self", "a transfer to itself"],
    [IMAGE, "cancel", "a cancellation"], [DEPOSIT, "cancel", "a cancellation"],
  ] as const) {
    reset("unreachable");
    const p = await signedPayload(price(who));
    const { from, nonce } = p.payload.authorization;
    if (spend === "transfer") sentByOther(p);
    else onRelayerPrepare = () => { (spend === "self" ? selfTransfer : cancelAuth)(from, nonce); onRelayerPrepare = null; };
    let state = 0;
    // Only the state of the nonce comes from a node that is behind.
    let told = false;
    rpcFault = (_rpc, m, params) => { told ||= m === "eth_estimateGas"; return told && isStateRead(m, params) ? (state++, "behind") : undefined; };
    const out = await pay(who, harness(who), p);
    const name = `${who}, the relayer is told the nonce is used, by ${label}`;
    if (spend === "transfer") assert(meta(out.r)?.success === true && meta(out.r)?.transaction === out.tx && (who === IMAGE ? hasImage(out.r) : out.credited === 500_000) && unresolvedPages().length === 0, `${name}: paid, with that transaction`, text(out.r).slice(0, 250));
    else assert(notCharged(who, out), `${name}: not charged, nobody paged`, `${unresolvedPages().length} pages; ${text(out.r).slice(0, 250)}`);
    assert(state === 0, `${name}: and the state of the nonce is not asked again`, `${state} reads`);
  }

  // Case 2. Ours reverted because the other one had collected, and the nodes that
  // let it through say that the nonce is not used.
  for (const what of [IMAGE, DEPOSIT] as const) {
    for (const oneCatchesUp of [false, true]) {
      reset(what === IMAGE ? "cdp_502_after_submit" : "chain");
      const p = await signedPayload(price(what));
      if (what === DEPOSIT) sentByOther(p);
      const asked: number[] = [];
      rpcFault = (rpc, m, params) => {
        if (m === "eth_estimateGas") return "behind";
        if (!isStateRead(m, params)) return undefined;
        asked.push(rpc);
        return oneCatchesUp && rpc === 2 ? undefined : asked.length === 1 ? "same block" : "behind";
      };
      const out = await pay(what, harness(what), p);
      const label = `${what}: ours reverts because another transaction had paid`;
      assert(rawTxSent === 1 && !!out.tx && asked.join() === "0,1,2", `${label} (sent once, and each attempt asks another RPC)`, `sent ${rawTxSent}, asked ${asked}`);
      if (oneCatchesUp) assert(meta(out.r)?.success === true && meta(out.r)?.transaction === out.tx && (what === IMAGE ? hasImage(out.r) : out.credited === 500_000) && unresolvedPages().length === 0, `${label}, one RPC has seen it: paid, with that transaction`, text(out.r).slice(0, 250));
      else {
        assert(inDoubt(what, out), `${label}, no RPC has seen it: in doubt and paged, never "not charged"`, `${unresolvedPages().length} pages; ${text(out.r).slice(0, 250)}`);
        const reverted = [...chain.txs].find(([, t]) => t.status === "0x0" && t.input.includes(p.payload.authorization.nonce.slice(2)))![0];
        assert(meta(out.r)?.transaction === "" && meta(out.r)?.errorReason === (what === IMAGE ? "settlement_unconfirmed" : "deposit_unconfirmed") && text(out.r).includes(`authorization nonce (${p.payload.authorization.nonce})`) && unresolvedPages()[0].includes(reverted), `${label}: the client gets the nonce to look for, not the hash that reverted; the page, that hash`, JSON.stringify(meta(out.r)));
      }
    }
  }
  // Ours never lands because CDP's took the nonce, and no RPC has CDP's yet.
  {
    reset("cdp_502_after_submit");
    relayerTx = "stuck";
    rpcFault = (_rpc, m) => (m === "eth_estimateGas" || m === "eth_getTransactionByHash" ? "behind" : undefined);
    const out = await pay(IMAGE, harness(IMAGE));
    assert(rawTxSent === 1 && out.tx && inDoubt(IMAGE, out) && meta(out.r)?.transaction === "" && meta(out.r)?.errorReason === "settlement_unconfirmed", "CDP's spent the nonce and ours cannot land: in doubt, and the client is not given ours", JSON.stringify(meta(out.r)));
  }
  // The same, but CDP did give a hash. Nobody has looked it up, so it is only
  // for the page, which also names the one that spent the nonce, whole.
  {
    reset("502_with_hash");
    relayerTx = "stuck";
    rpcFault = (_rpc, m) => (m === "eth_estimateGas" || m === "eth_getTransactionByHash" ? "behind" : undefined);
    const out = await pay(IMAGE, harness(IMAGE));
    assert(rawTxSent === 1 && inDoubt(IMAGE, out) && meta(out.r)?.errorReason === "settlement_unconfirmed" && meta(out.r)?.transaction === "" && unresolvedPages()[0].includes(`CDP gave ${out.tx}`) && unresolvedPages()[0].includes(`nonce spent by ${out.tx}`), "CDP failed with its hash and ours cannot land: the client gets the nonce, the page both hashes", `${JSON.stringify(meta(out.r))} ${unresolvedPages()[0]}`);
  }
  // CDP gave two transactions. One reverted for lack of balance; the other can
  // still land, so an empty balance does not mean "not charged".
  for (const [mode, reverts, look, label] of [
    ["two_sent", 1, null, "the first of CDP's two transactions reverts"],
    ["two_sent", 2, 1, "the second reverts, and the first is still pending"],
    ["two_pending", 2, null, "the second reverts after two answers of pending"],
  ] as const) {
    reset(mode);
    revertedSend = reverts;
    const p = await signedPayload(IMAGE_PRICE);
    const sent = (n: number) => txHashOf(`cdp:${p.payload.authorization.nonce}:${n}`);
    const out = await pay(IMAGE, harness(IMAGE), p);
    const told = meta(out.r);
    assert(cdpSettleCalls === 2 && inDoubt(IMAGE, out) && told?.transaction === (look ? sent(look) : "") && told?.errorReason === (look ? "settlement_pending" : "settlement_unconfirmed"), `${label}: in doubt, and the client gets ${look ? "that hash" : "the nonce"}`, `${unresolvedPages().length} pages; ${text(out.r).slice(0, 250)}`);
    assert([1, 2].every((n) => unresolvedPages()[0]?.includes(sent(n))), "and the page names both", unresolvedPages()[0]);
  }
  // The same with one of CDP's in flight and ours, sent after it, reverted.
  {
    reset("502_in_flight");
    relayerTx = "revert";
    const p = await signedPayload(IMAGE_PRICE);
    const out = await pay(IMAGE, harness(IMAGE), p);
    const cdps = txHashOf(`cdp:${p.payload.authorization.nonce}:1`);
    assert(rawTxSent === 1 && inDoubt(IMAGE, out) && meta(out.r)?.errorReason === "settlement_unconfirmed" && unresolvedPages()[0].includes(`CDP gave ${cdps}`), "CDP 502 with a transaction in flight, and ours reverts: in doubt, and the page names CDP's", `${unresolvedPages().length} pages; ${text(out.r).slice(0, 250)}`);
  }
  // Pending twice, and the second not mined: delivered as pending, as before.
  {
    reset("two_pending");
    revertedSend = 1;
    const p = await signedPayload(IMAGE_PRICE);
    const out = await pay(IMAGE, harness(IMAGE), p);
    assert(hasImage(out.r) && unresolvedPages().length === 1 && [1, 2].every((n) => unresolvedPages()[0].includes(txHashOf(`cdp:${p.payload.authorization.nonce}:${n}`))), "CDP pending twice with two transactions: delivered, and the page names both", unresolvedPages()[0]);
  }
  // Only the first RPC is behind, for everything: the others are asked too.
  for (const [mode, what, end, label] of [
    ["pending_mined", IMAGE, "paid", "CDP pending twice and mined"],
    ["timed_out_after_submit", IMAGE, "paid", "CDP collected and answered 4xx"],
    ["failed_onchain", IMAGE, "not charged", "CDP reverted because the payer had moved its USDC"],
    ["unreachable", IMAGE, "paid", "ours paid"],
    ["chain", DEPOSIT, "paid", "ours paid"],
  ] as const) {
    reset(mode);
    rpcFault = (rpc, m) => (rpc === 0 && cdpSettleCalls + rawTxSent > 0 && m !== "eth_estimateGas" ? "behind" : undefined);
    const out = await pay(what, harness(what));
    const paid = meta(out.r)?.success === true && !meta(out.r)?.pending && meta(out.r)?.transaction === out.tx && (what === IMAGE ? hasImage(out.r) : out.credited === 500_000) && unresolvedPages().length === 0;
    assert(end === "paid" ? paid : notCharged(what, out), `${what}: ${label}, only the first RPC behind: ${end}, nobody paged`, `${unresolvedPages().length} pages; ${JSON.stringify(meta(out.r))}`);
  }
  // An ordinary revert (the payer moved its USDC) is not in doubt, CDP down or
  // not, and even if the first RPC asked is behind.
  for (const settler of ["cdp", "relayer"] as const) {
    for (const late of [0, 1]) {
      reset("unreachable");
      relayerTx = "revert";
      let asked = 0;
      rpcFault = (_rpc, m, params) => (isStateRead(m, params) && ++asked <= late ? "behind" : undefined);
      const out = await pay(IMAGE, makeHarness({ spareRpc: true, settler }));
      // With CDP down it looks to the end: CDP may still get it through.
      assert(rawTxSent === 1 && asked === (settler === "cdp" ? 3 : late + 1) && notCharged(IMAGE, out), `ordinary revert, ${settler === "cdp" ? "CDP down" : "relayer"}, first RPC ${late ? "behind" : "up to date"}: not charged, nobody paged`, `${asked} reads, ${unresolvedPages().length} pages; ${text(out.r).slice(0, 250)}`);
    }
  }
  // CDP did not answer but was still at it: ours reverts for lack of balance,
  // the payer tops up, and CDP's goes through while we look.
  for (const [lands, label] of [[1, "at the first read"], [2, "at the second"], [3, "at the last"], [Infinity, "after the last"]] as const) {
    reset("unreachable");
    relayerTx = "revert";
    const p = await signedPayload(IMAGE_PRICE);
    let reads = 0;
    rpcFault = (_rpc, m, params) => {
      if (isStateRead(m, params) && ++reads >= Math.min(lands, 3)) {
        chain.broke.clear();
        if (reads === lands) mineTwa(txHashOf(`late:${p.payload.authorization.nonce}`), authOf(p), CDP_SUFFIX);
      }
      return undefined;
    };
    const out = await pay(IMAGE, harness(IMAGE), p);
    if (lands === Infinity) assert(inDoubt(IMAGE, out), "ours reverted, the payer can pay again and CDP never answered: in doubt and paged", `${unresolvedPages().length} pages; ${text(out.r).slice(0, 250)}`);
    else assert(hasImage(out.r) && meta(out.r)?.transaction === out.tx && unresolvedPages().length === 0, `CDP's transfer lands ${label}, after ours reverted: paid, with that transaction`, text(out.r).slice(0, 250));
  }

  // The same top-up, then an RPC that is behind, from before it. Its block is
  // after the revert, but older than the one that showed the balance.
  {
    reset("unreachable");
    relayerTx = "revert";
    const p = await signedPayload(IMAGE_PRICE);
    let reads = 0;
    rpcFault = (_rpc, m, params) => {
      if (!isStateRead(m, params)) return undefined;
      if (++reads === 2) { chain.broke.clear(); stateBlock.number += 10n; }
      if (reads === 3) { chain.broke.add(p.payload.authorization.from.toLowerCase()); stateBlock.number -= 5n; }
      return undefined;
    };
    const out = await pay(IMAGE, harness(IMAGE), p);
    assert(reads === 3 && inDoubt(IMAGE, out), "the last read is older than one that showed the balance back: in doubt and paged", `${reads} reads, ${unresolvedPages().length} pages; ${text(out.r).slice(0, 250)}`);
  }

  // CDP is silent and the first read says why USDC would refuse the transfer.
  // Expired is for good. An empty balance is not: the payer tops up, CDP's lands
  // and no later read is any good.
  for (const [expired, bad] of [[true, "fail"], [true, "come from an old block"], [false, "fail"], [false, "come from an old block"]] as const) {
    reset("unreachable");
    relayerTx = "revert";
    if (expired) stateBlock.ahead = 1_000;
    const p = await signedPayload(IMAGE_PRICE);
    let reads = 0;
    rpcFault = (_rpc, m, params) => {
      if (!isStateRead(m, params) || ++reads === 1) return undefined;
      if (reads === 2 && !expired) {
        chain.broke.clear();
        mineTwa(txHashOf(`late:${p.payload.authorization.nonce}`), authOf(p), CDP_SUFFIX);
      }
      return bad === "fail" ? { code: -32005, message: "rate limit exceeded" } : "behind";
    };
    const out = await pay(IMAGE, harness(IMAGE), p);
    assert(expired ? reads === 1 && notCharged(IMAGE, out) : out.tx !== undefined && inDoubt(IMAGE, out), `the first read says ${expired ? "expired" : "no balance"}, and later ones ${bad}: ${expired ? "not charged, nobody paged" : "in doubt and paged"}`, `${reads} reads, ${unresolvedPages().length} pages; ${text(out.r).slice(0, 300)}`);
  }

  // An RPC's URL may carry its key, and a network error may quote it.
  for (const [what, from] of [[IMAGE, "the start"], [IMAGE, "settlement"], [DEPOSIT, "the start"], [DEPOSIT, "settlement"]] as const) {
    reset("unreachable");
    let down = from === "the start";
    if (what === IMAGE) onFal = () => { down = true; onFal = null; };
    else onRelayerPrepare = () => { down = true; onRelayerPrepare = null; };
    rpcFault = () => (down ? "unreachable" : undefined);
    const out = await pay(what, harness(what));
    const said = JSON.stringify(out.r) + pages.join("\n");
    assert(!/rpc\.test\.invalid/.test(said) && /\[url\]/.test(said), `${what}, RPCs unreachable from ${from}: neither the client nor the page gets their URL`, said.slice(0, 500));
  }

  // CDP did not settle and the relayer could not send. In doubt if CDP may have
  // sent it, unless USDC would refuse it now; and whenever every RPC answers
  // from a block before that.
  const NO_GAS = { code: -32000, message: "insufficient funds for gas * price + value: have 0 want 1" };
  const NO_USDC = { code: 3, message: "execution reverted: ERC20: transfer amount exceeds balance" };
  const AT_ONCE = 0, WITHIN_MARGIN = 1, LATE = 5, EXPIRED = 1_000;
  for (const [mode, refusal, rpcs, doubt, label] of [
    ["cdp_502_after_submit", NO_GAS, "behind", true, "CDP 502 after sending, relayer out of gas, RPCs behind"],
    ["cdp_502_after_submit", NO_USDC, "behind", true, "CDP 502 after sending, an RPC from before the payer's top-up says it has no balance"],
    ["unreachable", NO_GAS, LATE, true, "CDP unreachable, relayer out of gas"],
    ["unreachable", NO_GAS, EXPIRED, false, "CDP unreachable, relayer out of gas, authorization expired since"],
    ["unreachable", null, LATE, false, "CDP unreachable, the payer has moved its USDC"],
    ["unauthorized", NO_GAS, LATE, false, "CDP refuses the request (401), relayer out of gas"],
    ["unauthorized", NO_GAS, AT_ONCE, true, "the same, seen only at a block that may be from before"],
    ["unauthorized", NO_GAS, WITHIN_MARGIN, true, "the same, at a block a second ahead of our clock"],
    ["unauthorized", NO_GAS, "behind", true, "the same, RPCs behind"],
    ["fail", null, LATE, false, "CDP says insufficient_funds"],
    ["fail_200", null, LATE, false, "CDP says insufficient_funds with HTTP 200"],
    ["fail", null, "behind", true, "CDP says insufficient_funds, RPCs behind"],
  ] as const) {
    reset(mode);
    const p = await signedPayload(IMAGE_PRICE);
    if (refusal === null && mode === "unreachable") onFal = () => { chain.broke.add(p.payload.authorization.from.toLowerCase()); onFal = null; };
    if (typeof rpcs === "number") stateBlock.ahead = rpcs;
    rpcFault = (_rpc, m, params) => (m === "eth_estimateGas" ? refusal ?? undefined : rpcs === "behind" && (isStateRead(m, params) || (cdpSettleCalls > 0 && m === "eth_getLogs")) ? "behind" : undefined);
    const out = await pay(IMAGE, harness(IMAGE), p);
    assert(rawTxSent === 0 && (doubt ? inDoubt : notCharged)(IMAGE, out), `${label}: ${doubt ? "in doubt and paged" : "not charged, nobody paged"}`, `${unresolvedPages().length} pages; ${text(out.r).slice(0, 250)}`);
  }
  // CDP says "pending" and gives the hash of another transaction: not
  // delivered as pending, and not "not charged" either.
  reset("pending_forever");
  const other = await signedPayload(IMAGE_PRICE);
  mineTwa("0x" + "ee".repeat(32), authOf(other));
  const out = await pay(IMAGE, harness(IMAGE));
  assert(!hasImage(out.r) && inDoubt(IMAGE, out), "CDP pending with the hash of another payment: withheld, in doubt and paged", `${unresolvedPages().length} pages; ${text(out.r).slice(0, 250)}`);
  assert(meta(out.r)?.transaction === "" && meta(out.r)?.errorReason === "settlement_unconfirmed" && !text(out.r).includes("ee".repeat(32)), "and the client is not sent to look at someone else's transaction", JSON.stringify(meta(out.r)));
  chain.txs.delete("0x" + "ee".repeat(32));
}

console.log("H3. An authorization sent again: check the first payment before paying again");
{
  const asksToCheck = (said: string) =>
    /nothing was charged on this attempt\. If you already sent this same authorization before, check whether that payment went through before paying again\. A new payment needs a new nonce\./.test(said) && !/Sign a new authorization/.test(said);
  const reason = (r: Record<string, any>) => String(r.error?.message ?? r.result?.structuredContent?.error ?? text(r));
  for (const what of ["call", "deposit"] as const) {
    const price = what === "call" ? IMAGE_PRICE : 500_000n;
    // It paid. Sent again from where KV does not show it yet, the chain says that the nonce is spent.
    reset();
    let h = makeHarness({ settler: what === "call" ? "cdp" : "relayer", kvGetAlwaysNull: true });
    let p = await signedPayload(price);
    const first = await pay(what, h, p);
    const again = await pay(what, h, p);
    assert(first.tx !== undefined && /already used or canceled on-chain/.test(reason(again.r)) && asksToCheck(reason(again.r)), `${what}, sent again after it paid: told to check that payment first`, reason(again.r));
    // Two at once: the second finds it taken.
    reset();
    h = makeHarness({ settler: what === "call" ? "cdp" : "relayer", kvGetAlwaysNull: true });
    p = await signedPayload(price);
    const taken = (await Promise.all([pay(what, h, p), pay(what, h, p)])).map((o) => reason(o.r)).filter((s) => /already in use/.test(s));
    assert(taken.length === 1 && asksToCheck(taken[0]), `${what}, sent twice at once: the one refused is told to check the other's payment first`, JSON.stringify(taken));
  }
}

console.log("K. Wallets we neither charge nor serve");
{
  type What = "call" | "deposit";
  type Settler = "cdp" | "relayer";
  const LISTED = "This wallet cannot be used to pay here. Nothing ran and nothing was charged on this attempt. If you already sent this same authorization before, check whether that payment went through before paying again.";
  const ACCUSES = /sanction|blacklist|chainalysis|oracle|kyt|risk/i;
  const price = (what: What) => (what === "call" ? IMAGE_PRICE : 500_000n);
  const rows = (h: Harness) => h.d1.sqlite.prepare("SELECT nonce FROM x402_call_nonces").all().length;
  const events = (h: Harness, like: string) => h.d1.sqlite.prepare("SELECT tool_name AS tool, payment_type AS type, payer, detail FROM analytics_events WHERE detail LIKE ?").all(like) as { tool: string; type: string; payer: string; detail: string }[];
  const reason = (r: Record<string, any>) => String(r.error?.message ?? r.result?.structuredContent?.error ?? text(r));
  const PATHS: [What, Settler][] = [["deposit", "cdp"], ["call", "cdp"], ["call", "relayer"]];

  for (const [what, settler] of PATHS) {
    for (const list of ["sanctioned", "blacklisted"] as const) {
      const label = `${what}, ${settler}, payer in "${list}"`;
      reset();
      const h = makeHarness({ settler });
      const p = await signedPayload(price(what));
      const { from } = p.payload.authorization;
      chain[list].add(from.toLowerCase());
      const out = await pay(what, h, p);
      assert(reason(out.r) === LISTED && !ACCUSES.test(JSON.stringify(out.r)), `${label}: told that it cannot pay here and was not charged, and nothing about why`, JSON.stringify(out.r).slice(0, 300));
      if (what === "call") assert(!/account_deposit/.test(JSON.stringify(out.r)), `${label}: a deposit is not suggested`, JSON.stringify(out.r).slice(0, 1500));
      assert(falCalls === 0 && cdpSettleCalls === 0 && rawTxSent === 0 && out.credited === 0 && rows(h) === 0, `${label}: nothing runs, nothing is charged`);
      const [e, ...more] = events(h, "wallet_refused%");
      assert(e?.payer === from && e.type === "402_rejected" && !more.length && pages.length === 0, `${label}: logged with its wallet, and nobody is paged`, JSON.stringify([e, more, pages]));
    }
  }

  // The oracle does not answer. Nothing else fails.
  const broke = signedPayload(IMAGE_PRICE);
  for (const oracle of ["reverts", "empty"] as const) {
    for (const [what, settler, down] of [["deposit", "relayer", null], ["call", "relayer", null], ["call", "cdp", "verify"]] as const) {
      const label = `oracle ${oracle}, ${what}, ${down ? "CDP down" : settler}`;
      reset();
      const h = makeHarness({ settler });
      const p = await signedPayload(price(what));
      chain.oracle = oracle;
      if (down) cdpReply = { op: down, status: 503, body: { errorType: "service_unavailable" } };
      const out = await pay(what, h, p);
      assert(out.r.result?.isError === true && /Retry in a few minutes/.test(text(out.r)) && thisAttemptOnly(out.r) && !ACCUSES.test(JSON.stringify(out.r)), `${label}: told to retry later, not charged`, JSON.stringify(out.r).slice(0, 300));
      assert(falCalls === 0 && cdpSettleCalls === 0 && rawTxSent === 0 && out.credited === 0 && rows(h) === 0, `${label}: nothing runs, nothing is charged, and the authorization is not taken`);
      await pay(what, h);
      assert(pages.length === 1 && /wallet_unchecked/.test(pages[0]) && [...h.kvTtl].some(([k, ttl]) => /402v:wallet_unchecked/.test(k) && ttl === 3_600), `${label}: we are paged, once an hour`, JSON.stringify([pages, [...h.kvTtl]]));
      chain.oracle = "answers";
      const again = await pay(what, h, p);
      assert(what === "call" ? hasImage(again.r) : again.credited === 500_000, `${label}: the same authorization pays once it answers`, text(again.r).slice(0, 200));
    }

    reset();
    chain.oracle = oracle;
    let out = await pay("call", makeHarness());
    assert(hasImage(out.r) && meta(out.r)?.success === true && rawTxSent === 0 && !pages.some((t) => /wallet_/.test(t)), `oracle ${oracle}, CDP takes the payer: paid and delivered`, text(out.r).slice(0, 200));

    // One client's mistake a moment before does not hide it.
    reset();
    const h = makeHarness({ settler: "relayer" });
    chain.broke.add((await broke).payload.authorization.from.toLowerCase());
    await pay("call", h, await broke);
    chain.oracle = oracle;
    await pay("call", h);
    assert(pages.length === 2 && /Insufficient USDC balance/.test(pages[0]) && /wallet_unchecked/.test(pages[1]), `oracle ${oracle}, after a payer without USDC: both are paged`, JSON.stringify(pages));

    // CDP took the payer, the tool ran, and then CDP is not there to collect.
    reset("unreachable");
    chain.oracle = oracle;
    out = await pay("call", makeHarness());
    assert(rawTxSent === 0 && inDoubt("call", out) && !ACCUSES.test(text(out.r)), `oracle ${oracle}, CDP goes silent when settling: our relayer does not collect, the result is withheld`, `sent ${rawTxSent}; ${text(out.r).slice(0, 300)}`);
    reset("unauthorized");
    chain.oracle = oracle;
    out = await pay("call", makeHarness());
    assert(rawTxSent === 0 && !hasImage(out.r) && /You were not charged/.test(text(out.r)) && !/401|unauthorized/.test(withoutHex(out.r)) && unresolvedPages().length === 0, `oracle ${oracle}, CDP answers 401 when settling: the same, and not charged`, `sent ${rawTxSent}; ${text(out.r).slice(0, 300)}`);
    assert(pages.length === 1 && /settle_failed/.test(pages[0]) && /HTTP 401/.test(pages[0]), `oracle ${oracle}, CDP answers 401 when settling: the page says so`, JSON.stringify(pages));
  }

  // No RPC at all: the payer is not checked either.
  for (const [what, settler] of PATHS) {
    reset();
    rpcDown = true;
    const { r } = await pay(what, makeHarness({ settler }));
    assert(/RPC error.*Try again in a few minutes/.test(reason(r)) && thisAttemptOnly(r) && falCalls === 0 && rawTxSent === 0 && cdpSettleCalls === 0, `${what}, ${settler}, no RPC: refused, not charged, try again later`, reason(r));
    assert(what === "call" ? isPaymentRequired(r) : r.error?.code === 402, `${what}, ${settler}, no RPC: over MCP, a payment-required answer as before`, JSON.stringify(r).slice(0, 200));
  }

  // Only the read of the payer fails, whole, and the simulation says yes:
  // nothing has been looked at, not even with CDP there to collect.
  for (const [what, settler] of PATHS) {
    reset();
    rpcFault = (_rpc, m, params) => (isPayerRead(m, params) ? { code: -32005, message: "rate limit exceeded" } : undefined);
    const out = await pay(what, makeHarness({ settler }));
    assert(/RPC error.*rate limit exceeded/.test(reason(out.r)) && thisAttemptOnly(out.r) && falCalls === 0 && rawTxSent === 0 && cdpSettleCalls === 0 && out.credited === 0, `${what}, ${settler}, the lists, balance and nonce cannot be read: refused, nothing runs`, `ran ${falCalls}, sent ${rawTxSent}, CDP ${cdpSettleCalls}; ${reason(out.r)}`);
  }

  // CDP collects and answers 502, no RPC can tell, and the payer sends the same
  // authorization again. Whatever refuses it then does not know that it paid.
  for (const [again, why] of [
    [() => { rpcDown = true; }, /RPC error/],
    // An RPC from before the payment, and the transfer simulated in one that is not.
    [() => { rpcFault = (_rpc, m, params) => (isPayerRead(m, params) ? "behind" : undefined); }, /cannot be settled on-chain.*used or canceled/],
    [(from: string) => { chain.blacklisted.add(from); }, /cannot be used to pay here/],
  ] as const) {
    reset("cdp_502_after_submit");
    const h = makeHarness();
    const p = await signedPayload(IMAGE_PRICE);
    onFal = () => { rpcDown = true; onFal = null; };
    const first = await pay("call", h, p);
    assert(first.tx !== undefined && inDoubt("call", first) && /Before paying again/.test(text(first.r)), "paid, and nobody can tell: in doubt", text(first.r).slice(0, 300));
    rpcDown = false;
    resetRpcCooldownForTest();
    again(p.payload.authorization.from.toLowerCase());
    const { r } = await pay("call", h, p);
    assert(why.test(reason(r)) && thisAttemptOnly(r) && falCalls === 1, `the same authorization again, ${why}: not told that it was not charged`, reason(r));
  }

  // A payment that CDP does not understand does not hide that our key lost its permissions.
  {
    reset();
    const h = makeHarness();
    for (const [status, errorType] of [[400, "invalid_request"], [403, "forbidden"], [403, "forbidden"]] as const) {
      cdpReply = { op: "verify", status, body: { errorType } };
      await pay("call", h);
    }
    assert(pages.length === 2 && /HTTP 400, invalid_request/.test(pages[0]) && /HTTP 403, forbidden/.test(pages[1]), "two reasons for CDP to say no, three calls: one page each", JSON.stringify(pages));
  }

  // Who gets paged for what CDP answers.
  const KYT = { errorType: "kyt_risk_detected", errorMessage: "risk" };
  for (const [op, status, body, page, label] of [
    // The payer or our own address: CDP does not say which.
    ["verify", 403, KYT, /402_rejected.*cdp_screening: kyt_risk_detected.*la nuestra de cobro/s, "CDP's screening"],
    ["verify", 403, { isValid: false, invalidReason: "invalid_exact_evm_payload_authorization_to_address_kyt" }, /402_rejected.*cdp_screening: \w+_to_address_kyt.*la nuestra de cobro/s, "CDP's screening, our address"],
    // The tool has run by then, at our expense.
    ["settle", 403, KYT, /settle_failed.*cdp_screening: kyt_risk_detected.*la nuestra de cobro/s, "CDP's screening"],
    ["settle", 403, { success: false, errorReason: "kyt_risk_detected", errorMessage: "risk", transaction: "" }, /settle_failed.*cdp_screening: kyt_risk_detected.*la nuestra de cobro/s, "CDP's screening"],
    ["verify", 403, { errorType: "forbidden" }, /402_rejected.*HTTP 403, forbidden/s, "403 that does not say who it is about"],
    ["settle", 403, { errorType: "forbidden" }, /settle_failed.*HTTP 403, forbidden/s, "403 that does not say who it is about"],
    ["verify", 401, { errorType: "unauthorized" }, /CDP rechaza nuestra cuenta: HTTP 401/, "our key"],
    ["settle", 401, { errorType: "unauthorized" }, /CDP rechaza nuestra cuenta: HTTP 401/, "our key"],
    ["settle", 402, { errorType: "payment_method_required" }, /CDP rechaza nuestra cuenta: HTTP 402/, "our account"],
    ["verify", 503, { errorType: "service_unavailable" }, null, "CDP is down"],
  ] as const) {
    reset();
    const h = makeHarness();
    cdpReply = { op, status, body };
    // One wallet: CDP's screening pages again for another one (K2).
    const wallet = privateKeyToAccount(generatePrivateKey());
    const paid = [await pay("call", h, await signedPayload(IMAGE_PRICE, wallet)), await pay("call", h, await signedPayload(IMAGE_PRICE, wallet))];
    const seen = pages.filter((t) => !/primera llamada pagada/.test(t));
    assert(page ? seen.length === 1 && page.test(seen[0]) : seen.length === 0, `CDP ${op} ${status} (${label}): ${page ? "one page for two calls" : "nobody is paged"}`, JSON.stringify(seen));
    const refused = status === 403;
    assert(paid.every(({ r }) => hasImage(r) === !refused) && rawTxSent === (refused ? 0 : 2), `CDP ${op} ${status} (${label}): ${refused ? "refused, and our relayer does not collect" : "our relayer collects"}`, `sent ${rawTxSent}; ${text(paid[0].r).slice(0, 200)}`);
    if (refused) assert(falCalls === (op === "verify" ? 0 : 2) && paid.every(({ r }) => (op === "verify" ? thisAttemptOnly(r) : /You were not charged/.test(JSON.stringify(r))) && !ACCUSES.test(JSON.stringify(r)) && !/forbidden/.test(JSON.stringify(r))), `CDP ${op} ${status} (${label}): the payer reads that it was not charged, and not what CDP said`, JSON.stringify(paid[0].r).slice(0, 400));
  }
}

console.log("K2. CDP turns our own address down: every payer is refused, and we hear of it");
{
  const KYT_REPLY = { op: "verify", status: 403, body: { errorType: "kyt_risk_detected", errorMessage: "risk" } } as const;
  const KEY = "alert:err:402v:cdp_screening: kyt_risk_detected";
  const screened = () => pages.filter((t) => /cdp_screening/.test(t));
  const ttls = (h: Harness) => [...h.kvTtl].filter(([k]) => k.startsWith(KEY)).map(([, ttl]) => ttl);
  reset();
  const h = makeHarness();
  // A client's own mistake, a moment before, does not hide it.
  const broke = await signedPayload(IMAGE_PRICE);
  chain.broke.add(broke.payload.authorization.from.toLowerCase());
  await pay("call", h, broke);
  cdpReply = KYT_REPLY;
  // One wallet, however it writes its address, is one wallet.
  const account = privateKeyToAccount(generatePrivateKey());
  await pay("call", h, await signedPayload(IMAGE_PRICE, account));
  const lower = await signedPayload(IMAGE_PRICE, account);
  lower.payload.authorization.from = lower.payload.authorization.from.toLowerCase();
  await pay("call", h, lower);
  assert(screened().length === 1 && /la cartera que paga o la nuestra de cobro/.test(screened()[0]), "one wallet refused twice: one page", JSON.stringify(pages));
  await pay("call", h);
  assert(screened().length === 2 && /segunda cartera distinta.*probablemente es la nuestra/s.test(screened()[1]), "a second wallet refused: one more page, saying that it is probably our address", JSON.stringify(pages));
  for (let i = 0; i < 3; i++) await pay("call", h);
  assert(falCalls === 0 && pages.length === 3 && /Insufficient USDC balance/.test(pages[0]), "five wallets refused: two pages", JSON.stringify(pages));
  assert(ttls(h).length === 2 && ttls(h).every((ttl) => ttl === 86_400), "and no other for a day", JSON.stringify([...h.kvTtl]));
  const payers = h.d1.sqlite.prepare("SELECT count(DISTINCT lower(payer)) AS n FROM analytics_events WHERE detail = 'cdp_screening: kyt_risk_detected'").get() as { n: number };
  assert(payers.n === 5, "the panel has the five wallets", `${payers.n}`);

  // The first key has expired, the other has not: the next day pages twice again.
  h.kv.delete(KEY);
  pages.length = 0;
  for (let i = 0; i < 3; i++) await pay("call", h);
  assert(screened().length === 2 && /segunda cartera distinta/.test(screened()[1]), "the next day: two pages again", JSON.stringify(pages));

  // KV fails: it pages all the same, and the call is answered as usual.
  for (const [opts, label] of [[{ kvGetThrowsFor: KEY }, "KV cannot be read"], [{ kvWritesFail: true }, "KV cannot be written"]] as const) {
    reset();
    const h = makeHarness(opts);
    cdpReply = KYT_REPLY;
    const paid = [await pay("call", h), await pay("call", h)];
    assert(screened().length >= 2 && paid.every(({ r }) => isPaymentRequired(r) && thisAttemptOnly(r)), `${label}: paged all the same, and the payer is answered as usual`, `${screened().length} pages; ${text(paid[1].r).slice(0, 200)}`);
  }
}

console.log("N5. The HTTP door says how the payment ended");
{
  const door = async (h: Harness, args: Record<string, unknown> = QUERY_ARGS, payload?: Record<string, any>) => {
    const res = await handleX402HttpTool(
      new Request(`https://mcp.toolsnap.app/x402/tools/${TOOL}`, { method: "POST", headers: { "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(payload ?? await signedPayload(QUERY_PRICE))).toString("base64"), "content-type": "application/json" }, body: JSON.stringify(args) }),
      h.env,
      ctx
    );
    await flushBackground();
    const header = res.headers.get("PAYMENT-RESPONSE");
    return { status: res.status, challenge: res.headers.has("PAYMENT-REQUIRED"), payment: header ? JSON.parse(Buffer.from(header, "base64").toString()) : null, error: String(((await res.json()) as { error?: string }).error) };
  };

  // In doubt, with a transaction: the spec's non-terminal answer, with its hash,
  // and no new challenge (paying it could be paying twice).
  reset();
  relayerTx = "stuck";
  let d = await door(makeHarness({ settler: "relayer" }));
  assert(d.status === 402 && !d.challenge && d.payment?.success === false && d.payment.errorReason === "settlement_pending" && /^0x[0-9a-f]{64}$/.test(d.payment.transaction) && d.payment.network === "eip155:8453", "in doubt, transaction sent: 402, settlement_pending and its hash, no new challenge", JSON.stringify(d));
  assert(d.error.includes(d.payment?.transaction) && /Before paying again/.test(d.error), "and the body says what to check before paying again", d.error);
  // In doubt with no hash: not settlement_pending, which must carry one.
  reset("unreachable");
  onFal = () => { rpcDown = true; onFal = null; };
  d = await door(makeHarness());
  assert(d.status === 402 && !d.challenge && d.payment?.success === false && d.payment.errorReason === "settlement_unconfirmed" && d.payment.transaction === "" && /Before paying again/.test(d.error), "in doubt, no hash: 402 and settlement_unconfirmed", JSON.stringify(d));
  // Not paid: 402 too, with the reason.
  reset("fail");
  d = await door(makeHarness());
  assert(d.status === 402 && !d.challenge && d.payment?.success === false && /insufficient_funds/.test(d.payment.errorReason) && d.payment.transaction === "" && /You were not charged/.test(d.error), "not paid: 402 and the reason", JSON.stringify(d));
  // A wallet we do not serve, and one that nobody could check.
  reset();
  cdpReply = { op: "settle", status: 403, body: { errorType: "kyt_risk_detected" } };
  d = await door(makeHarness());
  assert(d.status === 402 && !d.challenge && d.payment?.success === false && d.payment.transaction === "" && /does not take payments from this wallet to ToolSnap.*You were not charged/.test(d.error) && !/kyt|risk/i.test(JSON.stringify(d)), "CDP will not take the wallet: 402, not charged, and nothing about why", JSON.stringify(d));
  reset();
  chain.oracle = "reverts";
  d = await door(makeHarness({ settler: "relayer" }));
  assert(d.status === 503 && d.payment === null && !d.challenge && /Retry in a few minutes/.test(d.error) && thisAttemptOnly(d), "nobody could check the wallet: 503, try later, not charged", JSON.stringify(d));
  reset();
  const down = makeHarness();
  down.d1.failWith = "D1_ERROR: D1 DB reached its daily read limit: SQLITE_ERROR (code 7500)";
  d = await door(down);
  assert(d.status === 503 && d.payment === null && !d.challenge && /database problem.*Retry in a few minutes/.test(d.error) && thisAttemptOnly(d), "D1 down: 503, try later, not charged", JSON.stringify(d));
  // The chain cannot be read: no verdict on the payment, so 503 and no new challenge.
  for (const [fault, label] of [
    [() => { rpcDown = true; }, "no RPC"],
    [() => { rpcFault = (_rpc, m, params) => (isPayerRead(m, params) ? { code: -32005, message: "rate limit exceeded" } : undefined); }, "the payer cannot be read"],
  ] as const) {
    reset();
    fault();
    d = await door(makeHarness());
    assert(d.status === 503 && d.payment === null && !d.challenge && /^On-chain payment check RPC error.*Try again in a few minutes/.test(d.error) && thisAttemptOnly(d) && falCalls === 0 && cdpSettleCalls === 0 && rawTxSent === 0, `${label}: 503, try later, not charged, and no other payment is asked for`, JSON.stringify(d));
  }
  // A payment that is turned down is still asked for again, with a 402.
  for (const [refuse, label] of [
    [(from: string) => { chain.broke.add(from.toLowerCase()); }, "no balance"],
    [(from: string) => { chain.blacklisted.add(from.toLowerCase()); }, "a listed wallet"],
    [(from: string, nonce: string) => { selfTransfer(from, nonce); }, "a spent nonce"],
    [() => { cdpReply = { op: "verify", status: 200, body: { isValid: false, invalidReason: "insufficient_funds" } }; }, "CDP says no"],
    [(_from: string, _nonce: string, p: Record<string, any>) => { p.payload.authorization.validBefore = String(Number(p.payload.authorization.validBefore) - 1); }, "a bad signature"],
  ] as const) {
    reset();
    const p = await signedPayload(QUERY_PRICE);
    refuse(p.payload.authorization.from, p.payload.authorization.nonce, p);
    d = await door(makeHarness(), QUERY_ARGS, p);
    assert(d.status === 402 && d.challenge && d.payment === null && falCalls === 0 && dataFetches === 0, `${label}: 402 and a new challenge, as before`, JSON.stringify(d));
  }
  // The tool failed: nothing was settled, so there is no payment to report.
  reset();
  d = await door(makeHarness(), { ...QUERY_ARGS, url: BAD_DATA_URL });
  assert(d.status === 422 && d.payment === null && !d.challenge && cdpSettleCalls === 0, "the tool fails: 422, nothing settled, no PAYMENT-RESPONSE", JSON.stringify(d));
}

console.log("H2. Every deposit with a transaction sent and no credit pages someone");
{
  reset();
  relayerTx = "revert";
  const h = makeHarness({ settler: "relayer" });
  await call(h.env, "account_deposit", {}, await signedPayload(500_000n));
  await flushBackground();
  assert(unresolvedPages().length === 1, "reverted transfer: paged", `${unresolvedPages().length}`);
}

console.log("H3. Deposit request cancelled mid-way: confirmation and credit keep going");
{
  reset();
  const h = makeHarness({ settler: "relayer" });
  const acct = privateKeyToAccount(generatePrivateKey());
  let registered = -1;
  onRelayerPrepare = () => { registered = background.length; onRelayerPrepare = null; };
  // The client goes away: nobody awaits the response; only ctx.waitUntil work survives.
  const response = call(h.env, "account_deposit", {}, await signedPayload(500_000n, acct));
  for (let i = 0; i < 400 && registered < 0; i++) await sleep(5);
  await flushBackground(); // what the runtime keeps alive after a cancelled request
  const row = h.d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(acct.address.toLowerCase()) as { b: number } | undefined;
  assert(registered >= 1, "the work is handed to ctx.waitUntil before the transfer is sent", `registered=${registered}`);
  assert(row?.b === 500_000, "awaiting only the waitUntil work credits the deposit", `balance ${row?.b}`);
  await response;
}

console.log("H4. A deposit credit is unique per (payer, nonce)");
{
  const d1 = makeSqliteD1();
  d1.sqlite.exec(`INSERT INTO x402_call_nonces (payer, nonce, tool, valid_before, resolved, created_at) VALUES ('0xabc','0x01','account_deposit',1,1,1)`);
  const args = { payer: "0xAbC", nonce: "0x01", creditTo: "0xabc", amountMicro: 500_000n, txHash: "0xtx" };
  const first = await creditDepositOnce(d1.db, args);
  const again = await creditDepositOnce(d1.db, { ...args, payer: "0xabc", nonce: "0X01".toLowerCase() });
  const bal = d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = '0xabc'").get() as { b: number };
  const ledger = d1.sqlite.prepare("SELECT count(*) AS n FROM ledger WHERE kind = 'deposit'").get() as { n: number };
  assert(first.kind === "credited" && again.kind === "already_credited" && bal.b === 500_000 && ledger.n === 1, "second credit (a later reconciliation) rolls back: balance and ledger once");
}

console.log("H1. One transfer to us paying several authorizations (multicall)");
{
  // Deposits: three authorizations of 100 USDC, all spent in ONE multicall
  // that sends 100 USDC to us once and 1 micro-USDC to the payer three times.
  reset();
  const h = makeHarness({ settler: "relayer" });
  const acct = privateKeyToAccount(generatePrivateKey());
  const ps = await Promise.all([0, 1, 2].map(() => signedPayload(100_000_000n, acct)));
  onRelayerPrepare = () => { multicallAttack(acct.address, ps.map((p) => p.payload.authorization.nonce), 100_000_000n); onRelayerPrepare = null; };
  const rs = [];
  for (const p of ps) rs.push(await call(h.env, "account_deposit", {}, p));
  await flushBackground();
  const row = h.d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(acct.address.toLowerCase());
  assert(!row, "nothing credited: the multicall is not a direct transferWithAuthorization of any of them", JSON.stringify(row));
  assert(rs.every((r) => r.result?.isError || r.error), "every deposit is refused");

  // Pay-per-call: k nonces spent in one multicall during the tool run.
  reset();
  const h2 = makeHarness();
  const acct2 = privateKeyToAccount(generatePrivateKey());
  const p1 = await signedPayload(IMAGE_PRICE, acct2);
  const p2 = await signedPayload(IMAGE_PRICE, acct2);
  onFal = () => { multicallAttack(acct2.address, [p1.payload.authorization.nonce, p2.payload.authorization.nonce], IMAGE_PRICE * 2n); onFal = null; };
  const r1 = await imageCall(h2.env, p1);
  assert(!hasImage(r1) && meta(r1)?.result_withheld === true, "image_generate: withheld (even though we received a transfer in that tx)", text(r1).slice(0, 200));

  // The transfer of another, legitimate payment in the same transaction does not count either.
  reset();
  const h3 = makeHarness({ settler: "relayer" });
  const acct3 = privateKeyToAccount(generatePrivateKey());
  const p3 = await signedPayload(QUERY_PRICE, acct3);
  onRelayerPrepare = () => { multicallAttack(acct3.address, [p3.payload.authorization.nonce], 5_000_000n); onRelayerPrepare = null; };
  const r3 = await queryCall(h3.env, p3);
  assert(!hasData(r3) && meta(r3)?.result_withheld === true, "json_query_xl: withheld");
}

console.log("H5. Deposit whose authorization the payer cancels mid-way");
{
  reset();
  const h = makeHarness({ settler: "relayer" });
  const acct = privateKeyToAccount(generatePrivateKey());
  const p = await signedPayload(500_000n, acct);
  onRelayerPrepare = () => { cancelAuth(acct.address, p.payload.authorization.nonce); onRelayerPrepare = null; };
  const r = await call(h.env, "account_deposit", {}, p);
  await flushBackground();
  const row = h.d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(acct.address.toLowerCase());
  assert(!row && meta(r)?.errorReason === "deposit_not_paid", "not credited, answered as not paid (final)", text(r).slice(0, 200));
  assert(unresolvedPages().length === 0, "no page for a cancellation (decision 15)");
}

console.log("H6. Deposit pages: at most one per payer every 10 min");
{
  reset();
  relayerTx = "revert";
  const h = makeHarness({ settler: "relayer" });
  const acct = privateKeyToAccount(generatePrivateKey());
  for (let i = 0; i < 3; i++) await call(h.env, "account_deposit", {}, await signedPayload(500_000n, acct));
  await call(h.env, "account_deposit", {}, await signedPayload(500_000n)); // another payer
  await flushBackground();
  assert(unresolvedPages().length === 2, "three reverted deposits from one payer page once; another payer pages too", `${unresolvedPages().length}`);
}

console.log("H7. The exact-call rule");
{
  const now = BigInt(Math.floor(Date.now() / 1000));
  const a: Auth = { from: "0x" + "12".repeat(20), to: PAY_TO, value: 20_000n, validAfter: now - 60n, validBefore: now + 300n, nonce: "0x" + "34".repeat(32) };
  const want = { ...a, payTo: PAY_TO };
  assert(isExactAuthorizationCall({ to: USDC_ADDRESS, input: twaInput(a) }, want), "direct call with this authorization: accepted");
  assert(isExactAuthorizationCall({ to: USDC_ADDRESS, input: twaInput(a, CDP_SUFFIX) }, want), "same with CDP's ERC-8021 suffix: accepted");
  const bytesSig = encodeFunctionData({
    abi: [parseAbiItem("function transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)")],
    args: [getAddress(a.from), getAddress(a.to), a.value, a.validAfter, a.validBefore, a.nonce as Hex, ("0x" + "aa".repeat(65)) as Hex],
  });
  assert(isExactAuthorizationCall({ to: USDC_ADDRESS, input: bytesSig }, want), "bytes-signature overload (smart-wallet payers): accepted");
  assert(!isExactAuthorizationCall({ to: MULTICALL, input: twaInput(a) }, want), "same calldata sent to another contract: refused");
  assert(!isExactAuthorizationCall({ to: USDC_ADDRESS, input: twaInput({ ...a, to: a.from }) }, want), "transfer to someone else: refused");
  assert(!isExactAuthorizationCall({ to: USDC_ADDRESS, input: twaInput({ ...a, value: 19_999n }) }, want), "another amount: refused");
  assert(!isExactAuthorizationCall({ to: USDC_ADDRESS, input: twaInput({ ...a, validBefore: a.validBefore + 1n }) }, want), "another validBefore: refused");
  assert(!isExactAuthorizationCall({ to: USDC_ADDRESS, input: ("0x095ea7b3" + twaInput(a).slice(10)) as Hex }, want), "another function: refused");
}

console.log("H8. A transaction already counted never pays again (unique tx hash)");
{
  const d1 = makeSqliteD1();
  const now = Math.floor(Date.now() / 1000);
  d1.sqlite.exec(`INSERT INTO x402_call_nonces (payer, nonce, tool, valid_before, resolved, created_at) VALUES ('0xa','0x1','account_deposit',${now + 300},1,${now}),('0xa','0x2','account_deposit',${now + 300},1,${now})`);
  const first = await creditDepositOnce(d1.db, { payer: "0xa", nonce: "0x1", creditTo: "0xa", amountMicro: 500_000n, txHash: "0xTX" });
  const second = await creditDepositOnce(d1.db, { payer: "0xa", nonce: "0x2", creditTo: "0xa", amountMicro: 500_000n, txHash: "0xtx" });
  const bal = d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = '0xa'").get() as { b: number };
  assert(first.kind === "credited" && second.kind === "tx_already_counted" && bal.b === 500_000, "the same tx for a second nonce: rolled back, credited once", `${second.kind} ${bal.b}`);
}

console.log("AI. doc_find / doc_ask / doc_extract never enter the per-call x402 rail (PR #180)");
{
  for (const enabled of ["true", undefined]) {
    reset();
    const h = makeHarness();
    (h.env as unknown as Record<string, unknown>).AI_TOOLS_ENABLED = enabled;
    const p = await signedPayload(QUERY_PRICE);
    const args: Record<string, Record<string, unknown>> = {
      doc_find: { url: DATA_URL, about: "x" },
      doc_ask: { url: DATA_URL, question: "x" },
      doc_extract: { url: DATA_URL, schema: { total: "number" } },
    };
    subrequests = 0;
    const rs = [];
    for (const tool of ["doc_find", "doc_ask", "doc_extract"]) {
      rs.push(await call(h.env, tool, args[tool], p));
      rs.push(await call(h.env, tool, args[tool], p, true)); // through use_tool
    }
    const rows = (h.d1.sqlite.prepare("SELECT count(*) AS n FROM x402_call_nonces").get() as { n: number }).n;
    const label = enabled ? "switch on" : "switch off";
    assert(rs.every((r) => r.result?.isError === true && !meta(r)), `${label}: every call refused, no payment response`, text(rs[0]).slice(0, 120));
    // The only requests allowed are Telegram pages: the alert module pages
    // 402_rejected (detail ai_balance_only) once per tool, as in PR #180.
    const railRequests = subrequests - pages.length;
    assert(rows === 0 && railRequests === 0 && cdpSettleCalls === 0 && rawTxSent === 0 && dataFetches === 0, `${label}: no reservation, no RPC or CDP request, nothing run or settled`, `rows=${rows} requests=${railRequests}`);
    if (enabled) assert(rs.every((r) => /balance only/.test(text(r))), "switch on: told to pay from a balance");
    const door = await handleX402HttpTool(
      new Request("https://mcp.toolsnap.app/x402/tools/doc_ask", { method: "POST", headers: { "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(p)).toString("base64"), "content-type": "application/json" }, body: JSON.stringify(args.doc_ask) }),
      h.env,
      ctx
    );
    assert(door.status === 404, `${label}: the HTTP x402 door answers 404`);
  }
}

console.log("N2b. Recording the accepted tx fails: the payer is not left blocked (review 4)");
{
  reset();
  const h = makeHarness();
  const acct = privateKeyToAccount(generatePrivateKey());
  // Only the UPDATE that records the accepted tx fails (a D1 hiccup).
  h.d1.failMatching = { sql: /SET tx_hash = \?/, message: "D1_ERROR: Network connection lost." };
  const r1 = await imageCall(h.env, await signedPayload(IMAGE_PRICE, acct));
  h.d1.failMatching = null;
  const row = h.d1.sqlite.prepare("SELECT resolved, tx_hash FROM x402_call_nonces WHERE payer = ?").get(acct.address.toLowerCase()) as { resolved: number; tx_hash: string | null };
  assert(hasImage(r1) && meta(r1)?.success === true, "paid call still delivered (payment proven)");
  assert(row.resolved === 1 && row.tx_hash === null, "the finally resolved the reservation although the record failed", JSON.stringify(row));
  const r2 = await imageCall(h.env, await signedPayload(IMAGE_PRICE, acct));
  assert(hasImage(r2) && !/Payment in progress/.test(text(r2)), "the same wallet's next call runs right away", text(r2).slice(0, 120));
}

console.log("H9. Odd calldata encodings (review 4)");
{
  const now = BigInt(Math.floor(Date.now() / 1000));
  const a: Auth = { from: "0x" + "12".repeat(20), to: PAY_TO, value: 20_000n, validAfter: now - 60n, validBefore: now + 300n, nonce: "0x" + "34".repeat(32) };
  const want = { ...a, payTo: PAY_TO };
  const base = twaInput(a).toLowerCase();
  const sel = toFunctionSelector("transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)");
  const head = base.slice(10, 10 + 64 * 6); // the six authorization words
  const w = (n: bigint) => n.toString(16).padStart(64, "0");
  const sigA = "aa".repeat(65).padEnd(64 * 3, "0");
  const sigB = "bb".repeat(65).padEnd(64 * 3, "0");
  const normal = (sel + head + w(0xe0n) + w(65n) + sigA) as Hex;
  // The signature offset skips the first copy and points into appended data.
  // The six parameters are static words at fixed positions, so what we decode
  // is what USDC executes: accepted (and only paid if the receipt succeeds).
  const shifted = (sel + head + w(0xe0n + 0x80n) + w(65n) + sigA + w(65n) + sigB) as Hex;
  assert(isExactAuthorizationCall({ to: USDC_ADDRESS, input: normal }, want), "bytes variant, normal encoding: accepted");
  assert(isExactAuthorizationCall({ to: USDC_ADDRESS, input: shifted }, want), "bytes variant, signature offset into appended data: accepted (same six parameters)");
  assert(!isExactAuthorizationCall({ to: USDC_ADDRESS, input: (sel + head + w(0xfffffn)) as Hex }, want), "bytes variant, signature offset out of range: refused");
  assert(!isExactAuthorizationCall({ to: USDC_ADDRESS, input: base.slice(0, base.length - 64 * 4) as Hex }, want), "truncated calldata (nonce cut): refused");
  // Dirty upper 12 bytes in the `from` word: the decoder keeps the low 20
  // bytes, as USDC's ABI v1 decoder (Solidity 0.6.12) does, so both read the
  // same payer. A decoder that reverted instead would leave no success receipt.
  const dirty = (base.slice(0, 10) + "ff".repeat(12) + base.slice(10 + 24)) as Hex;
  assert(isExactAuthorizationCall({ to: USDC_ADDRESS, input: dirty }, want), "dirty upper bits in the from word: read as the same payer, as USDC does");
  const otherPayer = (base.slice(0, 10) + "00".repeat(12) + "56".repeat(20) + base.slice(10 + 64)) as Hex;
  assert(!isExactAuthorizationCall({ to: USDC_ADDRESS, input: otherPayer }, want), "another payer in the from word: refused");
  assert(isExactAuthorizationCall({ to: USDC_ADDRESS.toUpperCase().replace("0X", "0x"), input: base }, want), "tx.to in another letter case: accepted");
  assert(!isExactAuthorizationCall({ to: null, input: base }, want), "contract creation (tx.to null): refused");
}

console.log("S. Subrequests per invocation, worst cases, production polling (4 attempts)");
{
  // Two paid calls that fetch a lot before settling: 4 images (fal.ai and 4
  // downloads) and a JSON file behind 5 redirects. Through an MCP session, so
  // that the Cache API is asked for its client, and from a client whose name
  // breaks the Markdown of the page.
  const FOUR = { ...IMAGE_ARGS, num_images: 4 };
  const FOUR_PRICE = getToolPrice("image_generate", {}, FOUR).payPerCallMicro;
  await presign(FOUR_PRICE, 93);
  await presign(QUERY_PRICE, 55);
  await presign(500_000n, 1);
  const images = (env: Env) => call(env, "image_generate", FOUR, signedPayloadSync(FOUR_PRICE), false, "session-1", "my_agent/1.0");
  const farFile = (env: Env) => call(env, TOOL, { ...QUERY_ARGS, url: FAR_DATA_URL }, signedPayloadSync(QUERY_PRICE), false, "session-1", "my_agent/1.0");
  setChainPollDelaysForTest([0, 1, 1, 1]);
  const worst: Array<[string, number]> = [];
  const count = async (run: () => Promise<unknown>) => {
    countCache(true);
    subrequests = 0;
    await run();
    await flushBackground();
    countCache(false);
    return subrequests;
  };
  const measure = async (label: string, run: () => Promise<unknown>) => void worst.push([label, await count(run)]);
  reset("unreachable");
  rpcLag = 1_000;
  let h = makeHarness();
  await measure("4 images: CDP settle down -> relayer, RPC lagging (unresolved, paged)", () => images(h.env));
  reset("unreachable");
  relayerTx = "stuck";
  h = makeHarness();
  await measure("4 images: CDP settle down -> relayer, tx not mined (withheld, paged)", () => images(h.env));
  reset("fail");
  h = makeHarness();
  await measure("4 images: CDP settle fails, nothing landed (withheld)", () => images(h.env));
  reset();
  rpcLag = 1_000;
  h = makeHarness({ settler: "relayer" });
  await measure("account_deposit: relayer, RPC lagging (unresolved, paged)", () => call(h.env, "account_deposit", {}, signedPayloadSync(500_000n), false, "session-1"));
  reset();
  h = makeHarness();
  await measure("4 images: happy path via CDP", () => images(h.env));
  reset();
  h = makeHarness();
  await measure("far file: happy path via CDP", () => farFile(h.env));
  // The same with a spare RPC, the first one rate-limiting from the start or
  // from the moment the tool runs.
  for (const when of ["from the start", "after verification"]) {
    const limit = () => { rpcLimited = when === "from the start"; if (!rpcLimited) onFal = () => { rpcLimited = true; onFal = null; }; };
    reset("unreachable");
    rpcLag = 1_000;
    limit();
    h = makeHarness({ spareRpc: true });
    await measure(`4 images: CDP down -> relayer, RPC lagging, first RPC limited ${when}`, () => images(h.env));
  }
  // CDP answers 401, which adds a page of its own to a paid call.
  reset("unauthorized");
  h = makeHarness({ spareRpc: true });
  onFal = () => { rpcLimited = true; onFal = null; };
  await measure("4 images: CDP settle 401 -> relayer, first RPC limited after verification (paid, paged)", () => images(h.env));
  // RPCs that fail with a code we do not list.
  for (const failing of [1, 2]) {
    reset("unreachable");
    rpcLag = 1_000;
    rpcFault = (rpc) => (rpc < failing ? { code: -32603, message: "Internal error" } : undefined);
    h = makeHarness({ spareRpc: true });
    await measure(`4 images: CDP down -> relayer, RPC lagging, ${failing} RPC(s) answering -32603`, () => images(h.env));
  }
  // The two that serve logs limited, and dRPC refusing the log range (and, in
  // one round, the priority fee). When each limit starts decides the cost:
  // reads asked at once each meet the limited RPCs. Counted in RPC requests
  // since the tool ran. On top, the hourly check of the relayer balance, which
  // finds it low and pages, and the alert agent.
  const LIMIT = { code: -32005, message: "rate limit exceeded" };
  const STARTS = Array.from({ length: 12 }, (_, i) => i + 1);
  for (const [name, run] of [["4 images", images], ["far file", farFile]] as const) {
    for (const priorityFee of [true, false]) {
      let most = { n: 0, at: "" };
      let wrong = "";
      for (const [first, second] of STARTS.flatMap((k) => [[k, k], [k, k + 2]])) {
        resetRelayerBalanceThrottle();
        resetAgentState();
        reset("unreachable");
        h = makeHarness({ spareRpc: true });
        Object.assign(h.env, { RELAYER_ADDRESS: "0x" + "9".repeat(40), ALERT_AGENT_FIRE_URL: AGENT_URL, ALERT_AGENT_FIRE_TOKEN: "test" });
        relayerWei = 10n ** 15n;
        rpcLag = 1_000;
        let before = Infinity;
        onFal = () => { before = rpcRequests.length; onFal = null; };
        rpcFault = (rpc, m) => {
          const asked = rpcRequests.length - before;
          if ((rpc === 0 && asked >= first) || (rpc === 1 && asked >= second)) return LIMIT;
          // PublicNode, about a transaction it has not seen.
          if (rpc === 0 && /^eth_getTransaction(ByHash|Receipt)$/.test(m)) return { code: -32602, message: "Archive requests require a personal token" };
          if (rpc === 2 && m === "eth_getLogs") return { code: 35, message: "ranges over 100 blocks are not supported on free plan" };
          return rpc === 2 && !priorityFee && m === "eth_maxPriorityFeePerGas" ? { code: -32000, message: "not supported" } : undefined;
        };
        const n = await count(() => run(h.env));
        if (n > most.n) most = { n, at: `${first} and ${second}` };
        // Payment unresolved, settle_failed and low gas.
        if (rawTxSent !== 1 || pages.length !== 3 || unresolvedPages().length !== 1) wrong += ` ${first}/${second}: sent ${rawTxSent}, pages ${pages.length};`;
      }
      const label = `${name}, only dRPC left${priorityFee ? "" : ", without priority fee"}`;
      worst.push([`${label}, RPC lagging: worst with the limits starting at RPC requests ${most.at}`, most.n]);
      assert(!wrong, `${label}, from any moment: sent once and the three pages go out`, wrong);
    }
  }
  // PublicNode's 403 for a transaction it has not seen.
  reset("unreachable");
  relayerTx = "stuck";
  rpcFault = (rpc, m) => (rpc === 0 && /^eth_getTransaction(ByHash|Receipt)$/.test(m) ? { code: -32602, message: "Archive requests require a personal token" } : undefined);
  h = makeHarness({ spareRpc: true });
  await measure("4 images: CDP down -> relayer, tx not seen by the first RPC (-32602)", () => images(h.env));
  // The logs say our transaction spent the nonce, and no RPC shows it.
  await presign(FOUR_PRICE, 1);
  reset("unreachable");
  rpcFault = (rpc, m) => (m !== "eth_getTransactionByHash" ? undefined : rpc === 0 ? { code: -32602, message: "Archive requests require a personal token" } : "behind");
  h = makeHarness({ spareRpc: true });
  await measure("4 images: CDP down -> relayer, tx in the logs but never seen", () => images(h.env));
  // Ours reverts and every RPC answers from before that, with the two limits of
  // above starting at any moment.
  for (const limits of [false, true]) {
    let most = { n: 0, at: "" };
    let wrong = "";
    for (const [first, second] of limits ? STARTS.flatMap((k) => [[k, k], [k, k + 2]]) : [[Infinity, Infinity]]) {
      resetRelayerBalanceThrottle();
      resetAgentState();
      reset("unreachable");
      relayerTx = "revert";
      h = makeHarness({ spareRpc: true });
      Object.assign(h.env, { RELAYER_ADDRESS: "0x" + "9".repeat(40), ALERT_AGENT_FIRE_URL: AGENT_URL, ALERT_AGENT_FIRE_TOKEN: "test" });
      relayerWei = 10n ** 15n;
      let before = Infinity;
      onFal = () => { before = rpcRequests.length; onFal = null; };
      rpcFault = (rpc, m, params) => {
        const asked = rpcRequests.length - before;
        if ((rpc === 0 && asked >= first) || (rpc === 1 && asked >= second)) return LIMIT;
        return isStateRead(m, params) ? "behind" : undefined;
      };
      const n = await count(() => images(h.env));
      if (n > most.n) most = { n, at: `${first} and ${second}` };
      if (rawTxSent !== 1 || pages.length !== 3 || unresolvedPages().length !== 1) wrong += ` ${first}/${second}: sent ${rawTxSent}, pages ${pages.length};`;
    }
    const label = `4 images: CDP down -> relayer, reverted, RPCs behind${limits ? `, limits starting at RPC requests ${most.at}` : ""}`;
    worst.push([label, most.n]);
    assert(!wrong, `${label}: sent once and the three pages go out`, wrong);
  }
  // CDP pending, then no answer, and its transaction is never seen.
  reset("pending_then_502");
  rpcLag = 1_000;
  h = makeHarness({ spareRpc: true });
  await measure("4 images: CDP pending and then 502, RPC lagging", () => images(h.env));
  reset("unreachable");
  h = makeHarness({ spareRpc: true });
  onFal = () => { rpcDown = true; onFal = null; };
  await measure("4 images: CDP down -> relayer, all three RPCs answering 503", () => images(h.env));
  rpcDown = false;
  // Last: with no spare RPC, viem is still retrying the gas price a second after
  // the call ends, and that request would be counted in the next case.
  reset("unreachable");
  h = makeHarness();
  onFal = () => { rpcDown = true; onFal = null; }; // fine at verification, then 503 for everything
  await measure("4 images: CDP settle down -> relayer, RPC answering 503", () => images(h.env));
  rpcDown = false;
  for (const [label, n] of worst) console.log(`       ${String(n).padStart(2)}  ${label}`);
  // Trying the 225 pairs of moments up to 15 gives the same 45 (2026-12-24).
  // One sequence measured apart gives 47: only dRPC left, it takes the broadcast
  // but answers with an error, and CDP's transfer had already spent the nonce.
  // RPCs that fail on and off can still go over 50: the transaction is sent by
  // then, what may be lost are the pages.
  const max = Math.max(...worst.map(([, n]) => n));
  assert(max <= 45, `worst case ${max}: at least 5 left of the 50 of Workers Free`);
  setChainPollDelaysForTest([0, 5, 5]);
}

console.log("E. Normal paid call: storage writes per payment");
{
  reset();
  const h = makeHarness();
  let r = await queryCall(h.env, await signedPayload(QUERY_PRICE));
  assert(hasData(r) && meta(r)?.success === true, "result + settled");
  // alert:* keys are the alert throttles (first-paid-payer page), not payment state.
  const paymentPuts = h.kvPuts.filter((k) => !k.startsWith("alert:"));
  assert(paymentPuts.length === 1, "one KV write per payment (the settled nonce), same as before", `writes: ${JSON.stringify(h.kvPuts)}`);
  const writes = () => h.d1.log.filter((s) => /x402_call_nonces/.test(s) && /^\s*(INSERT|UPDATE|DELETE)/i.test(s)).length;
  assert(writes() === 2, "json_query_xl: two D1 statements on x402_call_nonces (INSERT, UPDATE recording the accepted tx)", `${writes()}`);
  h.d1.log.length = 0;
  r = await imageCall(h.env, await signedPayload(IMAGE_PRICE));
  assert(hasImage(r) && writes() === 2, "image_generate (own cost): INSERT + one UPDATE (records the tx and ends the in-flight block)", `${writes()}`);
}

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nAll x402 call-nonce tests passed.");
