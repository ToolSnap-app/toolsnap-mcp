/**
 * Tests for CDP facilitator settlement (src/x402/cdp.ts + the pay-per-call
 * path in src/mcp/server.ts). Everything runs through the real dispatch()
 * gate with real EIP-712 signatures; only the network is mocked (global
 * fetch): the Base RPC, the CDP facilitator and the data file the paid tool
 * reads. No funds, no real keys: the relayer and CDP keys are generated here.
 *
 * Run:  npx tsx test/x402-cdp.ts
 */
import { generateKeyPairSync, webcrypto } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { getAddress, parseTransaction, type Address, type Hex } from "viem";
import { dispatch } from "../src/mcp/server.js";
import { handleX402HttpTool } from "../src/x402/http-door.js";
import { buildCdpRequest, cdpJwt, cdpEnabled, cdpSettle } from "../src/x402/cdp.js";
import { getToolPrice, USDC_ADDRESS, USDC_EIP712_NAME, USDC_EIP712_VERSION } from "../src/x402/middleware.js";
import type { Env } from "../src/index.js";
import { makeSqliteD1 } from "./_support/sqlite-d1.js";
import { setChainPollDelaysForTest } from "../src/x402/onchain.js";
import { answerPayerRead, answerStateRead, isPayerRead, isStateRead, noLists, uint } from "./_support/multicall.js";

// Settlement outcomes are now confirmed on-chain; poll without real waits.
setChainPollDelaysForTest([0, 0]);

let failures = 0;
function assert(cond: boolean, msg: string, got = ""): void {
  if (cond) console.log(`  OK   ${msg}`);
  else {
    console.error(`  FAIL ${msg}${got && ` (${got})`}`);
    failures++;
  }
}

// ---------------------------------------------------------------------------
// Keys (generated, test-only)
// ---------------------------------------------------------------------------
const PAY_TO: Address = "0xd5F96b537A05f196091502bCde038C572f88efba";
const TOOL = "json_query_xl";
const PRICE = getToolPrice(TOOL, {}).payPerCallMicro;
const DATA_URL = "https://example.com/data.json";
const RPC_URL = "https://rpc.test.invalid/";
const CDP = "https://api.cdp.coinbase.com/platform/v2/x402";

// CDP Ed25519 secrets are base64(seed ‖ public key), 64 bytes.
const { privateKey: edPriv, publicKey: edPub } = generateKeyPairSync("ed25519");
const jwkPriv = edPriv.export({ format: "jwk" }) as { d: string; x: string };
const CDP_SECRET = Buffer.concat([Buffer.from(jwkPriv.d, "base64url"), Buffer.from(jwkPriv.x, "base64url")]).toString("base64");
const CDP_KEY_ID = "00000000-1111-2222-3333-444444444444";

// ---------------------------------------------------------------------------
// Network mock
// ---------------------------------------------------------------------------
type CdpReply = { status: number; body: unknown; headers?: Record<string, string> } | "throw";
const calls: { url: string; body: any; headers: Headers }[] = [];
let verifyReplies: CdpReply[] = [];
let settleReplies: CdpReply[] = [];
let rawTxSent = 0;
const RELAYER_TX = "0x" + "cd".repeat(32);
let relayerInput = "0x";

let lists = noLists();

function rpcResult(method: string, params?: any[]): unknown {
  if (isPayerRead(method, params)) return answerPayerRead(params!, lists, (data) => rpcResult("eth_call", [{ data }]));
  // The block that answers is well after the settlement.
  if (isStateRead(method, params)) return answerStateRead(params!, { number: 2n, time: BigInt(Math.floor(Date.now() / 1000) + 5) }, (data) => rpcResult("eth_call", [{ data }]));
  switch (method) {
    case "eth_call": // simulated transfer: accepted; authorizationState: never used; balanceOf: 1,000,000 USDC
      if (params?.[0]?.data?.startsWith("0xe3ee160e")) return "0x";
      return params?.[0]?.data?.startsWith("0xe94a0102") ? "0x" + "0".repeat(64) : "0x" + (10n ** 12n).toString(16).padStart(64, "0");
    case "eth_chainId": return "0x2105";
    case "eth_getTransactionCount": return "0x0";
    case "eth_estimateGas": return "0x186a0";
    case "eth_maxPriorityFeePerGas": return "0x1";
    case "eth_gasPrice": return "0x2";
    case "eth_getBlockByNumber": return { number: "0x1", baseFeePerGas: "0x1", hash: "0x" + "11".repeat(32), timestamp: "0x1" };
    case "eth_sendRawTransaction":
      rawTxSent++;
      relayerInput = parseTransaction(params![0]).data!;
      return RELAYER_TX;
    // Settlement is confirmed on-chain: the relayer's tx is mined at once, any
    // other is "not mined yet". test/x402-call-nonce.ts models the chain.
    case "eth_getTransactionReceipt":
      return params![0] === RELAYER_TX ? { transactionHash: RELAYER_TX, status: "0x1", blockNumber: "0x1", blockHash: "0x" + "11".repeat(32), transactionIndex: "0x0", logs: [], gasUsed: "0x1", cumulativeGasUsed: "0x1", effectiveGasPrice: "0x1", type: "0x2", from: PAY_TO, to: USDC_ADDRESS, contractAddress: null, logsBloom: "0x" } : null;
    case "eth_getTransactionByHash":
      return params![0] === RELAYER_TX ? { hash: RELAYER_TX, to: USDC_ADDRESS, from: PAY_TO, input: relayerInput, value: "0x0", nonce: "0x0", gas: "0x1", type: "0x2", blockNumber: "0x1", blockHash: "0x" + "11".repeat(32), transactionIndex: "0x0", chainId: "0x2105" } : null;
    default: throw new Error(`unmocked RPC ${method}`);
  }
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input as RequestInfo, init);
  const url = req.url;
  const text = req.method === "GET" ? "" : await req.text();
  const body = text ? JSON.parse(text) : null;
  calls.push({ url, body, headers: req.headers });

  if (url.replace(/#.*/, "") === RPC_URL) {
    const one = async (m: { id: number; method: string; params?: any[] }) => ({ jsonrpc: "2.0", id: m.id, result: await rpcResult(m.method, m.params) });
    return new Response(JSON.stringify(Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body)), { headers: { "content-type": "application/json" } });
  }
  if (url === `${CDP}/verify` || url === `${CDP}/settle`) {
    const queue = url.endsWith("/verify") ? verifyReplies : settleReplies;
    const reply = queue.shift();
    if (!reply) throw new Error(`no CDP reply queued for ${url}`);
    if (reply === "throw") throw new TypeError("fetch failed");
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json", ...(reply.headers ?? {}) } });
  }
  if (url === DATA_URL) {
    return new Response(JSON.stringify({ items: [{ name: "a" }, { name: "b" }] }), { headers: { "content-type": "application/json" } });
  }
  throw new Error(`unmocked fetch ${url}`);
}) as typeof fetch;

// ---------------------------------------------------------------------------
// Env
// ---------------------------------------------------------------------------
const kv = new Map<string, string>();
// Real SQLite with the repo's migrations: the pay-per-call gate reserves the
// authorization nonce in D1 (x402_call_nonces) before running the tool, and
// records the accepted tx hash, unique. A fresh database per env: the CDP mock
// below answers every settlement with the same tx hash, which one shared
// database would rightly refuse to count twice.
function makeEnv(over: Partial<Record<string, unknown>> = {}): Env {
  return {
    X402_PAY_TO_ADDRESS: PAY_TO,
    X402_NETWORK: "base",
    X402_PRICE_USDC: "0.02",
    X402_PREPAID_PRICE_USDC: "0.01",
    BASE_RPC_URL: RPC_URL,
    RELAYER_PRIVATE_KEY: generatePrivateKey(),
    ANALYTICS_HASH_SALT: "salt",
    X402_SETTLER: "cdp",
    CDP_API_KEY_ID: CDP_KEY_ID,
    CDP_API_KEY_SECRET: CDP_SECRET,
    X402_NONCES: {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string) => void kv.set(k, v),
      delete: async (k: string) => void kv.delete(k),
      list: async () => ({ keys: [], list_complete: true, cursor: "" }),
    },
    ABUSE_RL: { limit: async () => ({ success: true }) },
    FREE_FETCH_RL: { limit: async () => ({ success: true }) },
    PREPAID_DB: makeSqliteD1().db,
    ...over,
  } as unknown as Env;
}
const ctx = { waitUntil: (_p: Promise<unknown>) => {}, passThroughOnException() {} } as unknown as ExecutionContext;

async function signedPayload(value: bigint = PRICE, accepted?: Record<string, unknown>): Promise<Record<string, any>> {
  const account = privateKeyToAccount(generatePrivateKey());
  const now = Math.floor(Date.now() / 1000);
  const nonce = ("0x" + Buffer.from(webcrypto.getRandomValues(new Uint8Array(32))).toString("hex")) as Hex;
  const authorization = { from: account.address, to: getAddress(PAY_TO), value, validAfter: BigInt(now - 60), validBefore: BigInt(now + 300), nonce };
  const signature = await account.signTypedData({
    domain: { name: USDC_EIP712_NAME, version: USDC_EIP712_VERSION, chainId: 8453, verifyingContract: USDC_ADDRESS },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message: authorization,
  });
  return {
    x402Version: 2,
    accepted: accepted ?? { scheme: "exact", network: "eip155:8453", amount: PRICE.toString(), asset: USDC_ADDRESS, payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: USDC_EIP712_NAME, version: USDC_EIP712_VERSION } },
    payload: { signature, authorization: Object.fromEntries(Object.entries(authorization).map(([k, v]) => [k, String(v)])) },
  };
}

async function paidCall(env: Env, payload: Record<string, unknown>): Promise<Record<string, any>> {
  return (await dispatch(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: TOOL, arguments: { url: DATA_URL, query: "$.items[*].name" }, _meta: { "x402/payment": payload } } },
    env, false, ctx, "test", "", false, null, null, "127.0.0.1"
  )) as Record<string, any>;
}

const cdpCalls = () => calls.filter((c) => c.url.startsWith(CDP));
const dataCalls = () => calls.filter((c) => c.url === DATA_URL);
function reset() {
  calls.length = 0;
  verifyReplies = [];
  settleReplies = [];
  rawTxSent = 0;
}
const VALID = { status: 200, body: { isValid: true, payer: "0xabc" } };
const TX = "0x" + "aa".repeat(32);

// ---------------------------------------------------------------------------
console.log("Config gate");
{
  assert(cdpEnabled(makeEnv()), "X402_SETTLER=cdp + both keys -> enabled");
  assert(!cdpEnabled(makeEnv({ X402_SETTLER: undefined })), "no X402_SETTLER -> relayer");
  assert(!cdpEnabled(makeEnv({ X402_SETTLER: "relayer" })), "X402_SETTLER=relayer -> relayer");
  assert(!cdpEnabled(makeEnv({ CDP_API_KEY_SECRET: undefined })), "missing secret -> relayer");
  assert(!cdpEnabled(makeEnv({ CDP_API_KEY_ID: "" })), "empty key id -> relayer");
}

console.log("JWT");
{
  const path = "/platform/v2/x402/settle";
  const jwt = await cdpJwt(CDP_KEY_ID, CDP_SECRET, "POST", path);
  const [h, c, sig] = jwt.split(".");
  const header = JSON.parse(Buffer.from(h, "base64url").toString());
  const claims = JSON.parse(Buffer.from(c, "base64url").toString());
  assert(header.alg === "EdDSA" && header.kid === CDP_KEY_ID && header.typ === "JWT" && /^[0-9a-f]{32}$/.test(header.nonce), "header: EdDSA, kid, typ, hex nonce");
  assert(claims.sub === CDP_KEY_ID && claims.iss === "cdp" && claims.uris?.[0] === `POST api.cdp.coinbase.com${path}`, "claims: sub, iss=cdp, uris bound to method+host+path");
  assert(claims.exp - claims.nbf === 120 && claims.iat === claims.nbf, "claims: 120 s lifetime");
  const pub = await webcrypto.subtle.importKey("jwk", edPub.export({ format: "jwk" }) as JsonWebKey, { name: "Ed25519" }, false, ["verify"]);
  const ok = await webcrypto.subtle.verify({ name: "Ed25519" }, pub, Buffer.from(sig, "base64url"), new TextEncoder().encode(`${h}.${c}`));
  assert(ok, "signature verifies with the key's public half");
  let threw = false;
  try {
    await cdpJwt(CDP_KEY_ID, "-----BEGIN EC PRIVATE KEY-----", "POST", path);
  } catch {
    threw = true;
  }
  assert(threw, "non-Ed25519 secret throws (caller treats it as CDP unavailable)");
}

console.log("buildCdpRequest");
{
  const disc = { resource: { url: "mcp://tool/x" }, bazaar: { info: { input: { type: "mcp" } } } };
  const p = await signedPayload();
  let r = buildCdpRequest(p, PAY_TO, PRICE, disc);
  assert(r.paymentRequirements.amount === PRICE.toString() && r.paymentRequirements.payTo === PAY_TO, "requirements: our amount + payTo");
  assert((r.paymentPayload.extensions as any).bazaar === disc.bazaar && (r.paymentPayload.resource as any).url === "mcp://tool/x", "injects resource + bazaar when the buyer didn't echo them");
  assert(r.paymentPayload.payload === p.payload, "signed payload forwarded untouched");

  const evil = await signedPayload(PRICE, { scheme: "exact", network: "eip155:8453", amount: "1", asset: USDC_ADDRESS, payTo: "0x000000000000000000000000000000000000dEaD" });
  r = buildCdpRequest(evil, PAY_TO, PRICE, disc);
  assert(r.paymentRequirements.payTo === PAY_TO && r.paymentRequirements.amount === PRICE.toString(), "a mismatched `accepted` echo is replaced by our requirements");
  assert((r.paymentPayload.accepted as any).payTo === PAY_TO, "payload.accepted aligned with the requirements sent");

  // A matching echo with a different `extra` / maxTimeoutSeconds must not change what CDP gets.
  const sneaky = await signedPayload(PRICE, { scheme: "exact", network: "eip155:8453", amount: PRICE.toString(), asset: USDC_ADDRESS, payTo: PAY_TO, maxTimeoutSeconds: 99999, extra: { name: "Other", version: "9", assetTransferMethod: "permit2" } });
  r = buildCdpRequest(sneaky, PAY_TO, PRICE, disc);
  assert(
    r.paymentRequirements.maxTimeoutSeconds === 300 && (r.paymentRequirements.extra as any).name === USDC_EIP712_NAME && (r.paymentRequirements.extra as any).assetTransferMethod === "eip3009",
    "a matching echo with a different extra/maxTimeoutSeconds does not change the requirements sent to CDP"
  );
  assert(JSON.stringify(r.paymentPayload.accepted) === JSON.stringify(r.paymentRequirements), "payload.accepted equals our requirements");

  const echoed = { ...p, resource: { url: "https://mcp.toolsnap.app/x402/tools/x" }, extensions: { bazaar: { mine: true } } };
  r = buildCdpRequest(echoed, PAY_TO, PRICE, disc);
  assert((r.paymentPayload.extensions as any).bazaar.mine === true && (r.paymentPayload.resource as any).url.startsWith("https://"), "keeps the buyer's echoed resource + bazaar");
}

// ---------------------------------------------------------------------------
console.log("Settle via CDP");
{
  reset();
  verifyReplies = [VALID];
  settleReplies = [{ status: 200, body: { success: true, transaction: TX, network: "eip155:8453", payer: "0xabc" }, headers: { "EXTENSION-RESPONSES": Buffer.from(JSON.stringify({ bazaar: { status: "processing" } })).toString("base64") } }];
  const p = await signedPayload();
  const r = await paidCall(makeEnv(), p);
  const meta = r.result?._meta?.["x402/payment-response"];
  assert(!r.result?.isError && /"a"/.test(r.result?.content?.[0]?.text ?? ""), "tool result returned");
  assert(meta?.success === true && meta.transaction === TX && !meta.pending, "payment-response carries CDP's tx");
  const [v, s] = cdpCalls();
  assert(v?.url.endsWith("/verify") && s?.url.endsWith("/settle") && cdpCalls().length === 2, "verify then settle, once each");
  assert(dataCalls().length === 1 && calls.indexOf(v) < calls.indexOf(dataCalls()[0]) && calls.indexOf(dataCalls()[0]) < calls.indexOf(s), "order: CDP verify -> tool -> CDP settle");
  const auth = s.headers.get("authorization") ?? "";
  const claims = JSON.parse(Buffer.from(auth.replace("Bearer ", "").split(".")[1], "base64url").toString());
  assert(claims.uris[0] === "POST api.cdp.coinbase.com/platform/v2/x402/settle", "settle JWT bound to the settle path");
  assert(s.body.x402Version === 2 && s.body.paymentRequirements.amount === PRICE.toString() && s.body.paymentRequirements.payTo === PAY_TO, "settle body: v2 + our requirements");
  assert(s.body.paymentPayload.extensions?.bazaar?.info?.input?.toolName === TOOL, "settle payload carries extensions.bazaar (what CDP catalogs)");
  assert(s.body.paymentPayload.resource?.url === `https://mcp.toolsnap.app/mcp#${TOOL}` && s.body.paymentPayload.resource?.serviceName === "ToolSnap", "settle payload carries the resource (https://<server>/mcp#<tool>) + service metadata");
  assert(JSON.stringify(v.body) === JSON.stringify(s.body), "verify and settle send the same body");
  assert(kv.get(p.payload.authorization.nonce.toLowerCase()) === TX, "nonce recorded in KV (anti-replay)");
  assert(rawTxSent === 0, "relayer not used");

  // Replay of the same authorization is refused before reaching CDP.
  reset();
  const replay = await paidCall(makeEnv(), p);
  assert(replay.result?.isError && /Nonce already used/.test(replay.result.structuredContent?.error ?? "") && cdpCalls().length === 0, "replay refused locally, CDP not called");
}

console.log("settlement_pending");
{
  reset();
  const pending = { status: 500, body: { success: false, errorReason: "settlement_pending", transaction: "0x" + "bb".repeat(32), network: "eip155:8453" } };
  verifyReplies = [VALID];
  settleReplies = [pending, pending];
  let r = await paidCall(makeEnv(), await signedPayload());
  let meta = r.result?._meta?.["x402/payment-response"];
  const settles = cdpCalls().filter((c) => c.url.endsWith("/settle"));
  assert(settles.length === 2 && JSON.stringify(settles[0].body) === JSON.stringify(settles[1].body), "pending -> the identical request is resent exactly once");
  assert(meta?.success === true && meta.pending === true && meta.transaction === pending.body.transaction, "still pending -> reported as submitted (pending: true), not failed");
  assert(rawTxSent === 0, "pending never falls back to the relayer");

  reset();
  verifyReplies = [VALID];
  settleReplies = [pending, { status: 200, body: { success: true, transaction: TX, network: "eip155:8453" } }];
  r = await paidCall(makeEnv(), await signedPayload());
  meta = r.result?._meta?.["x402/payment-response"];
  assert(meta?.success === true && meta.transaction === TX && !meta.pending, "pending then success -> settled");

  reset();
  verifyReplies = [VALID];
  settleReplies = [pending, "throw"];
  r = await paidCall(makeEnv(), await signedPayload());
  meta = r.result?._meta?.["x402/payment-response"];
  assert(meta?.success === false && rawTxSent === 0, "pending then unreachable -> settle_failed, no relayer (a tx is in flight)");
}

console.log("What a failed settlement says about the transfer");
{
  const env = makeEnv();
  const no = (errorReason?: string, transaction = "") => ({ success: false, errorReason, transaction, network: "eip155:8453" });
  const NODE = "settle_exact_node_failure";
  for (const [status, body, maybeSent, nonceSpent, txHash] of [
    [400, no("insufficient_funds"), false, false, null],
    [200, no("insufficient_funds"), false, false, null],
    [500, no("insufficient_funds"), false, false, null],
    [200, no("invalid_exact_evm_payload_signature"), false, false, null],
    [500, no("settle_exact_failed_onchain"), false, false, null],
    [403, no("kyt_risk_detected"), false, undefined, null],
    [400, no("invalid_exact_evm_payload_authorization_from_address_kyt"), false, undefined, null],
    [400, no("invalid_exact_evm_payload"), false, false, null],
    [400, no("invalid_exact_evm_token_version_mismatch"), false, false, null],
    [400, no("invalid_exact_evm_eip3009_not_supported"), false, false, null],
    [400, no("invalid_exact_evm_network_mismatch"), false, false, null],
    [400, no("invalid_exact_evm_recipient_mismatch"), false, false, null],
    [400, no("invalid_exact_evm_token_name_mismatch"), false, false, null],
    [400, no("invalid_exact_evm_transfer_event_mismatch"), true, false, null], // x402's own facilitator, of a mined one
    [400, no("invalid_exact_evm_failed_to_check_nonce"), true, false, null],
    [400, no("invalid_exact_evm_failed_to_execute_transfer"), true, false, null],
    [400, no("settle_exact_failed_onchain_unconfirmed"), true, false, null], // not in the list as such
    [400, no("invalid_exact_evm_verification_failed"), true, false, null],
    [400, no("invalid_payload"), true, false, null],
    [500, no("unknown_error"), true, false, null],
    [400, no("a_code_of_next_year"), true, false, null],
    [200, no(), true, false, null],
    [400, no(), false, false, null],
    [408, {}, true, undefined, null],
    [409, {}, true, undefined, null],
    [500, { errorReason: NODE, transaction: TX }, true, undefined, TX],
    [400, { errorReason: NODE, transaction: TX }, true, undefined, TX],
    [400, no(NODE), true, false, null],
    [400, no("invalid_exact_evm_failed_to_get_receipt"), true, false, null],
    [400, no("settle_exact_evm_transaction_confirmation_timed_out"), true, false, null],
    [400, no("settlement_pending"), true, false, null], // it must carry a hash, and does not
    [400, no("invalid_exact_evm_nonce_already_used"), true, true, null], // by whoever: the chain tells
    [400, no("invalid_exact_evm_payload_authorization_nonce_used"), false, true, null],
    [400, no("settle_exact_failed_onchain", TX), false, false, TX],
    [401, { errorType: "unauthorized" }, false, undefined, null],
    [429, { errorType: "rate_limit_exceeded" }, false, undefined, null],
    [502, "<html>", true, undefined, null],
    [200, {}, true, undefined, null],
  ] as const) {
    reset();
    settleReplies = [{ status, body }];
    const r = await cdpSettle(env as never, {} as never);
    const facts = r.kind === "settled" ? null : r.facts;
    assert(facts?.maybeSent === maybeSent && facts.nonceSpent === nonceSpent && facts.txHash === txHash, `HTTP ${status} ${JSON.stringify(body).slice(0, 90)}: ${maybeSent ? "may have sent it" : "did not send it"}${nonceSpent ? ", nonce spent" : ""}${txHash ? ", with its hash" : ""} ${facts?.maybeSent === maybeSent ? "" : JSON.stringify(r)}`);
  }
}

{
  // The one that was pending can still land, whatever became of the second.
  const OTHER = "0x" + "0d".repeat(32);
  const said = (errorReason: string, transaction: string) => ({ status: 400, body: { success: false, errorReason, transaction, network: "eip155:8453" } });
  for (const [reason, alsoSent, label] of [
    ["settle_exact_failed_onchain", null, "that failed: only the pending one counts"],
    ["settle_exact_node_failure", OTHER, "in doubt: both count"],
  ] as const) {
    reset();
    settleReplies = [said("settlement_pending", TX), said(reason, OTHER)];
    const r = await cdpSettle(makeEnv() as never, {} as never);
    assert(r.kind === "failed" && r.facts.txHash === TX && r.facts.alsoSent === alsoSent, `pending, then another transaction ${label}`, JSON.stringify(r));
  }
  {
    reset();
    settleReplies = [said("settlement_pending", TX), { status: 502, body: { errorReason: "settle_exact_node_failure", transaction: OTHER } }];
    const r = await cdpSettle(makeEnv() as never, {} as never);
    assert(r.kind === "failed" && r.facts.txHash === TX && r.facts.alsoSent === OTHER, "pending, then a 502 without a verdict and with another transaction: both count", JSON.stringify(r));
  }
  {
    // Turned down at the second answer, with a transfer already on its way.
    reset();
    verifyReplies = [VALID];
    settleReplies = [said("settlement_pending", TX), { status: 403, body: { errorType: "kyt_risk_detected" } }];
    const all = JSON.stringify(await paidCall(makeEnv(), await signedPayload()));
    assert(rawTxSent === 0 && all.includes(TX) && /Before paying again/.test(all) && !/not charged|kyt|risk/i.test(all), "pending, then a 403 about the payer: in doubt, with the transaction, and our relayer sends nothing", all.slice(0, 400));
  }
  for (const second of [TX, OTHER]) {
    reset();
    settleReplies = [said("settlement_pending", TX), said("settlement_pending", second)];
    const r = await cdpSettle(makeEnv() as never, {} as never);
    assert(r.kind === "settled" && r.pending && r.txHash === second && r.facts?.alsoSent === (second === TX ? undefined : TX), `pending twice, with ${second === TX ? "the same transaction" : "two: the first is not forgotten"}`, JSON.stringify(r));
  }
}

console.log("CDP gives the transaction of another payment");
{
  reset();
  const env = makeEnv();
  const settled = { status: 200, body: { success: true, transaction: TX, network: "eip155:8453" } };
  verifyReplies = [VALID, VALID];
  settleReplies = [settled, settled];
  await paidCall(env, await signedPayload());
  const r = await paidCall(env, await signedPayload());
  const meta = r.result?._meta?.["x402/payment-response"];
  const said = String(r.result?.content?.[0]?.text);
  assert(r.result?.isError && meta?.result_withheld === true && !/"a"/.test(said), "result withheld: one transaction does not pay twice", said.slice(0, 200));
  assert(!/not charged/.test(said) && /Before paying again/.test(said) && meta?.errorReason === "settlement_unconfirmed" && meta.transaction === "", "but CDP did say it was paid: in doubt, not \"not charged\", and not with someone else's hash", JSON.stringify(meta));
}

console.log("CDP verify rejects");
{
  reset();
  verifyReplies = [{ status: 400, body: { isValid: false, invalidReason: "invalid_payer", invalidMessage: "payer is sanctioned" } }];
  const r = await paidCall(makeEnv(), await signedPayload());
  assert(r.result?.isError && r.result.structuredContent?.x402Version === 2, "-> payment-required result");
  assert(/CDP verify: invalid_payer/.test(r.result.structuredContent.error), "-> carries CDP's reason");
  assert(dataCalls().length === 0, "tool NOT executed");
  assert(cdpCalls().filter((c) => c.url.endsWith("/settle")).length === 0 && rawTxSent === 0, "nothing settled");
}

console.log("A no from CDP is final; the relayer collects only when CDP did not judge the payment");
{
  const html = "<html>Forbidden</html>";
  const NO = "refused", OUR_TURN = "relayer", DOUBT = "in doubt";
  const NEUTRAL = /The payment processor does not take payments from this wallet to ToolSnap/;
  const FROM_KYT = "invalid_exact_evm_payload_authorization_from_address_kyt";
  const TO_KYT = "invalid_exact_evm_payload_authorization_to_address_kyt";
  for (const [status, body, verify, settle] of [
    [403, { errorType: "kyt_risk_detected", errorMessage: "Payer risk" }, NO, NO],
    [500, { errorType: "kyt_risk_detected", errorMessage: "Payer risk" }, NO, DOUBT],
    [403, { isValid: false, invalidReason: "kyt_risk_detected" }, NO, NO],
    [403, { success: false, errorReason: "kyt_risk_detected" }, NO, NO],
    [403, { isValid: true, errorType: "kyt_risk_detected" }, NO, NO],
    [400, { isValid: false, invalidReason: FROM_KYT, invalidMessage: "Payer failed KYT", success: false, errorReason: FROM_KYT }, NO, NO],
    [400, { isValid: false, invalidReason: TO_KYT, invalidMessage: "Recipient failed KYT", success: false, errorReason: TO_KYT }, NO, NO],
    [403, { errorType: "request_blocked_by_location" }, NO, NO],
    [403, { errorType: "forbidden" }, NO, NO],
    [403, html, NO, NO],
    [400, { errorType: "invalid_request" }, NO, NO],
    [402, {}, NO, NO],
    [404, html, NO, NO],
    [409, { errorType: "operation_in_progress" }, NO, DOUBT],
    [422, { errorType: "invalid_request" }, NO, NO],
    [401, { errorType: "unauthorized" }, OUR_TURN, OUR_TURN],
    [401, html, OUR_TURN, OUR_TURN],
    [402, { errorType: "payment_method_required" }, OUR_TURN, OUR_TURN],
    [408, { errorType: "timed_out" }, OUR_TURN, OUR_TURN],
    [429, { errorType: "rate_limit_exceeded" }, OUR_TURN, OUR_TURN],
    [500, { errorType: "internal_server_error" }, OUR_TURN, OUR_TURN],
    [502, html, OUR_TURN, OUR_TURN],
    [503, { errorType: "service_unavailable" }, OUR_TURN, OUR_TURN],
  ] as const) {
    const screening = /kyt/.test(JSON.stringify(body));
    for (const [op, want] of [["verify", verify], ["settle", settle]] as const) {
      reset();
      verifyReplies = [op === "verify" ? { status, body } : VALID];
      settleReplies = op === "settle" ? [{ status, body }] : [];
      const r = await paidCall(makeEnv(), await signedPayload());
      const label = `${op}, HTTP ${status} ${JSON.stringify(body).slice(0, 80)}`;
      const all = JSON.stringify(r);
      if (want === OUR_TURN) {
        assert(rawTxSent === 1 && r.result?._meta?.["x402/payment-response"]?.success === true, `${label}: the relayer collects`, all.slice(0, 300));
        continue;
      }
      assert(rawTxSent === 0 && r.result?.isError === true && !/"a"/.test(r.result.content[0].text), `${label}: refused, and the relayer does not collect`, `sent ${rawTxSent}; ${all.slice(0, 300)}`);
      assert(dataCalls().length === (op === "verify" ? 0 : 1) && cdpCalls().filter((c) => c.url.endsWith("/settle")).length === (op === "verify" ? 0 : 1), `${label}: ${op === "verify" ? "nothing runs or settles" : "asked once"}`);
      assert(want === DOUBT ? !/not charged/.test(all) && /Before paying again/.test(all) : /You were not charged|nothing was charged on this attempt\. If you already sent/.test(all), `${label}: ${want === DOUBT ? "CDP may have sent it, so in doubt" : "told that it was not charged"}`, all.slice(0, 400));
      assert(!/kyt|risk|location|forbidden/i.test(all) && (want === DOUBT || NEUTRAL.test(all) === screening), `${label}: ${screening ? "a neutral reason, true if it is about us" : "it does not mention the wallet"}`, all.slice(0, 400));
      if (op === "verify") assert(/account_deposit/.test(all) === !screening, `${label}: ${screening ? "a deposit is not suggested" : "a deposit is still suggested"}`, all.slice(0, 1500));
    }
  }
}

console.log("Terminal settle failure");
{
  reset();
  verifyReplies = [VALID];
  settleReplies = [{ status: 400, body: { success: false, errorReason: "insufficient_funds", transaction: "", network: "eip155:8453" } }];
  const r = await paidCall(makeEnv(), await signedPayload());
  const meta = r.result?._meta?.["x402/payment-response"];
  assert(meta?.success === false && /insufficient_funds/.test(meta.errorReason ?? ""), "-> existing settle_failed shape with CDP's reason");
  assert(rawTxSent === 0, "terminal CDP failure does NOT fall back to the relayer");
}

console.log("CDP unreachable -> relayer");
{
  reset();
  verifyReplies = ["throw"];
  let r = await paidCall(makeEnv(), await signedPayload());
  let meta = r.result?._meta?.["x402/payment-response"];
  assert(meta?.success === true && rawTxSent === 1 && cdpCalls().filter((c) => c.url.endsWith("/settle")).length === 0, "verify unreachable -> relayer settles, CDP settle never called");

  reset();
  verifyReplies = [{ status: 401, body: { errorType: "unauthorized", errorMessage: "bad jwt" } }];
  r = await paidCall(makeEnv(), await signedPayload());
  meta = r.result?._meta?.["x402/payment-response"];
  assert(meta?.success === true && rawTxSent === 1, "verify auth error (no isValid) -> relayer");

  reset();
  verifyReplies = [VALID];
  settleReplies = ["throw"];
  r = await paidCall(makeEnv(), await signedPayload());
  meta = r.result?._meta?.["x402/payment-response"];
  assert(meta?.success === true && rawTxSent === 1, "settle unreachable -> relayer settles");

  reset();
  r = await paidCall(makeEnv({ CDP_API_KEY_SECRET: "bm90LWEta2V5" }), await signedPayload());
  meta = r.result?._meta?.["x402/payment-response"];
  assert(meta?.success === true && rawTxSent === 1 && cdpCalls().length === 0, "malformed CDP secret -> relayer (payments keep working)");
}

console.log("Relayer mode untouched");
{
  reset();
  const r = await paidCall(makeEnv({ X402_SETTLER: undefined }), await signedPayload());
  const meta = r.result?._meta?.["x402/payment-response"];
  assert(meta?.success === true && rawTxSent === 1 && cdpCalls().length === 0, "no X402_SETTLER -> relayer only, CDP never called");
}

console.log("HTTP door through CDP");
{
  reset();
  verifyReplies = [VALID];
  settleReplies = [{ status: 200, body: { success: true, transaction: TX, network: "eip155:8453" } }];
  const p = await signedPayload();
  const res = await handleX402HttpTool(
    new Request(`https://mcp.toolsnap.app/x402/tools/${TOOL}`, {
      method: "POST",
      headers: { "content-type": "application/json", "payment-signature": Buffer.from(JSON.stringify(p)).toString("base64") },
      body: JSON.stringify({ url: DATA_URL, query: "$.items[*].name" }),
    }),
    makeEnv(),
    ctx
  );
  const settleBody = cdpCalls().find((c) => c.url.endsWith("/settle"))?.body;
  const pr = JSON.parse(Buffer.from(res.headers.get("PAYMENT-RESPONSE") ?? "", "base64").toString() || "{}");
  assert(res.status === 200 && pr.transaction === TX, "200 + PAYMENT-RESPONSE with CDP's tx");
  assert(settleBody?.paymentPayload.resource?.url === `https://mcp.toolsnap.app/x402/tools/${TOOL}`, "CDP sees the HTTP resource url");
  assert(settleBody?.paymentPayload.extensions?.bazaar?.info?.input?.type === "http", "CDP sees the HTTP bazaar declaration");
}

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nAll CDP settlement tests passed.");
