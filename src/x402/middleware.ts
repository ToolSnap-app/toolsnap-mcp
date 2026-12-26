/**
 * x402 payment middleware for toolsnap-mcp.
 *
 * Implements real off-chain verification (EIP-712 / EIP-3009) and on-chain
 * settlement via viem on Base mainnet. Payment payload transport follows the
 * x402 v2 spec MCP transport: the PaymentPayload object is placed as-is in
 * _meta["x402/payment"] (no base64 wrapping for MCP).
 *
 * Spec reference: https://github.com/coinbase/x402/blob/main/specs/x402-specification-v2.md
 * EIP-3009 EVM scheme: https://github.com/coinbase/x402/blob/main/specs/schemes/exact/scheme_exact_evm.md
 */

import {
  createPublicClient,
  createWalletClient,
  recoverTypedDataAddress,
  getAddress,
  BaseError,
  ContractFunctionRevertedError,
  type Hex,
  type Address,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { usdcToMicro } from "./prepaid.js";
import { baseTransport, type BaseRpcEnv } from "./rpc.js";
import { SANCTIONS_ORACLE, SANCTIONS_ORACLE_ABI, USDC_BLACKLIST_ABI, WALLET_REFUSED, WALLET_REFUSED_LOG } from "./screening.js";
import { FAL_DYNAMIC_PRICERS } from "../fal/pricing.js";
import { AI_DYNAMIC_PRICERS } from "../ai/pricing.js";

// ---------------------------------------------------------------------------
// Constants – Base mainnet
// ---------------------------------------------------------------------------

/** CAIP-2 network identifier for Base mainnet. */
export const NETWORK = "eip155:8453" as const;

/** USDC contract on Base mainnet. */
export const USDC_ADDRESS: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

/** USDC EIP-712 domain parameters (name + version required by EIP-3009). */
export const USDC_EIP712_NAME = "USD Coin";
export const USDC_EIP712_VERSION = "2";

/** Price: $0.02 USDC = 20 000 micro-USDC (6 decimals). */
export const PRICE_MICRO_USDC = 20_000n;
export const PRICE_MICRO_USDC_STR = "20000";

/**
 * An authorization nonce, exactly bytes32. viem hashes one that lacks a
 * character as if it started with 0 (before 2.58, as if it ended in 0), so the
 * same signature would be valid under two spellings: one nonce on-chain, two
 * rows in x402_call_nonces.
 */
const BYTES32 = /^0x[0-9a-f]{64}$/i;

/** r, s and v of a 65-byte signature. Some signers write v as 0 or 1 instead of 27 or 28. */
const SIGNATURE_65 = /^0x([0-9a-f]{64})([0-9a-f]{64})(00|01|1b|1c)$/i;

/** Half the secp256k1 order: USDC only accepts signatures whose s is not above it. */
const MAX_S = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/** EIP-3009 typed-data types (from x402 EVM constants). */
const AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/**
 * Minimal ABI covering:
 *  - transferWithAuthorization (v,r,s form — safest for Base USDC)
 *  - balanceOf
 *  - authorizationState (nonce used check)
 */
const EIP3009_ABI = [
  {
    inputs: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
      { name: "v", type: "uint8" },
      { name: "r", type: "bytes32" },
      { name: "s", type: "bytes32" },
    ],
    name: "transferWithAuthorization",
    outputs: [],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [{ name: "account", type: "address" }],
    name: "balanceOf",
    outputs: [{ name: "", type: "uint256" }],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      { name: "authorizer", type: "address" },
      { name: "nonce", type: "bytes32" },
    ],
    name: "authorizationState",
    outputs: [{ name: "", type: "bool" }],
    stateMutability: "view",
    type: "function",
  },
] as const;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Bindings relevant to x402 (subset of full Env). */
export interface X402Env extends BaseRpcEnv {
  X402_PAY_TO_ADDRESS: string;
  X402_NETWORK: string;
  X402_PRICE_USDC: string;
  RELAYER_PRIVATE_KEY: string;
  X402_NONCES: KVNamespace;
}

/**
 * EIP-3009 authorization parameters carried inside the x402 PaymentPayload.
 * All numeric fields are decimal strings (as per spec).
 */
export interface Eip3009Authorization {
  from: string;
  to: string;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: string; // 0x-prefixed bytes32
}

/**
 * The scheme-specific payload inside PaymentPayload.payload for the EIP-3009
 * asset transfer method.
 */
export interface Eip3009Payload {
  signature: string; // 65-byte 0x-prefixed hex
  authorization: Eip3009Authorization;
}

/**
 * x402 v2 PaymentPayload as placed in _meta["x402/payment"] by the client.
 * MCP transport: plain JSON object (no base64 wrapping).
 */
export interface X402PaymentPayload {
  x402Version: number;
  resource?: {
    url?: string;
    description?: string;
    mimeType?: string;
  };
  accepted: {
    scheme: string;
    network: string;
    amount: string;
    asset: string;
    payTo: string;
    maxTimeoutSeconds?: number;
    extra?: Record<string, unknown>;
  };
  payload: Eip3009Payload;
  extensions?: Record<string, unknown>;
}

/** Structured result from verifyPayment. */
export interface VerifyResult {
  ok: boolean;
  /** Why not, for the client. */
  reason?: string;
  /** Why not, for our log, when it must say more. */
  detail?: string;
  /**
   * With ok: the sanctions oracle answered, and the payer is not on it. If it is
   * false, nobody has checked the payer, and our relayer must not collect: only
   * CDP, which screens payers itself.
   */
  screened?: boolean;
  /** The payer is on a list. */
  declinedByScreening?: boolean;
  /** With !ok: the chain could not be read, so this is no verdict on the payment. */
  retryLater?: boolean;
  authorization?: Eip3009Authorization;
  /** The payer's signature as USDC takes it: v written as 27 or 28. */
  signature?: Hex;
  payer?: string;
}

/**
 * Legacy PaymentConfig kept for buildPaymentRequiredResponse signature compat.
 * (resource is the tool name)
 */
export interface PaymentConfig {
  payToAddress: string;
  network: string;
  priceUSDC: string;
  resource: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Tools that require payment before execution.
 *
 * fetch_extract and fetch_html were liberated to free in Fase 18 (2026-07-03,
 * approved decision) — they are the free flagship tools now. Only real-COGS
 * tools remain paid, PLUS the two "_xl" file-size tiers (csv_query_xl,
 * json_query_xl): near-zero marginal cost, but deliberately paid — see the
 * TOOL_PRICE_OVERRIDES comment below for why they're excluded from
 * first-call-free despite having no real COGS.
 */
const PAID_TOOLS = new Set([
  "screenshot_url",
  "fetch_rendered",
  "keyword_research",
  "remove_background",
  "csv_query_xl",
  "json_query_xl",
  // Fase 13.1 — fal.ai media resale, priced dynamically per call (see
  // DYNAMIC_PRICERS below). media_job (the free polling tool) is
  // deliberately NOT in this set.
  "image_generate",
  "image_upscale",
  "audio_transcribe",
  "text_to_speech",
  "video_generate",
  // Fase 4 — AI document tools (Jev + Claude Haiku), priced dynamically per
  // call (src/ai/pricing.ts). Hidden and uncallable unless AI_TOOLS_ENABLED.
  "doc_find",
  "doc_ask",
  "doc_extract",
]);

/** Returns true if the tool requires a payment. */
export function requiresPayment(toolName: string): boolean {
  return PAID_TOOLS.has(toolName);
}

/**
 * Per-tool price overrides (USDC decimal strings). Tools not listed use the
 * global flat price (X402_PRICE_USDC / X402_PREPAID_PRICE_USDC).
 *
 * Pure-compute tools (fetch_extract, fetch_html) have ~zero marginal cost, so
 * the flat $0.02 / $0.01 clears trivially. Tools with real COGS price ABOVE the
 * flat rate (vault rule: every paid tool must be tariffed over its resource
 * cost). screenshot_url calls an external/headless capture (~$0.003–0.009/shot)
 * + R2 storage, so each call must clear that.
 */
const TOOL_PRICE_OVERRIDES: Record<string, { payPerCall: string; prepaid: string }> = {
  screenshot_url: { payPerCall: "0.04", prepaid: "0.025" },
  // Cloudflare Browser Rendering COGS: free tier caps at 10 browser-minutes/day;
  // overage on Workers Paid runs ~$0.0001-0.0002/call (browser seconds), so the
  // flagship $0.04 price clears with wide margin. Priced same as screenshot_url
  // (also a real headless-render cost).
  fetch_rendered: { payPerCall: "0.04", prepaid: "0.025" },
  // DataForSEO bills $0.09 per live Google Ads request and a call makes two
  // (volume + related), so $0.18 per call. Same price on every rail: the usual
  // prepaid discount would sell below cost.
  keyword_research: { payPerCall: "0.25", prepaid: "0.25" },
  remove_background: { payPerCall: "0.03", prepaid: "0.02" },
  // csv_query_xl / json_query_xl: this override matches the global flat rate
  // exactly ($0.02 / $0.01) — it exists ONLY to opt these two tools out of
  // first-call-free (see firstCallFreeEligible below), not to change their
  // price. Decision: the free csv_query/json_query already let an agent try
  // the product; a free first call on the "_xl" paid tier would hand out up
  // to 100 MB of streamed compute per throwaway wallet for nothing, which is
  // a real (if small) COGS and an abuse vector, not pure marketing.
  csv_query_xl: { payPerCall: "0.02", prepaid: "0.01" },
  json_query_xl: { payPerCall: "0.02", prepaid: "0.01" },
};

export interface ToolPrice {
  payPerCallStr: string;
  prepaidStr: string;
  payPerCallMicro: bigint;
  prepaidMicro: bigint;
}

/**
 * Registry of per-tool dynamic pricing functions (Fase 13.1) — computes a
 * ToolPrice from the tool's OWN call args instead of a fixed override. Takes
 * priority over TOOL_PRICE_OVERRIDES/the flat rate. Populated by the fal.ai
 * media tools (src/fal/pricing.ts); merge additional entries there, not here.
 *
 * Contract: called with `args: undefined` must return a representative quote
 * (never throw — used by discovery endpoints with no real call to price).
 * Called with a real args object (even {}) from the payment gate, it MUST
 * throw a clear Error if the args don't carry enough to price the call
 * safely — the gate catches that and returns an error WITHOUT charging.
 */
export const DYNAMIC_PRICERS: Record<string, (args?: Record<string, unknown>) => ToolPrice> = {
  ...FAL_DYNAMIC_PRICERS,
  ...AI_DYNAMIC_PRICERS,
};

/**
 * Whether a tool is eligible for the per-wallet first-call-free hook.
 *
 * Zero-COGS tools (fetch_extract, fetch_html…) ARE eligible: a free first call
 * is pure marketing, costs us nothing. COGS tools (those with a price override,
 * e.g. screenshot_url, or a dynamic per-call pricer, e.g. image_generate) are
 * NOT: a free call is a direct loss AND an abuse vector (mint throwaway
 * wallets → drain the provider's free quota). Such tools always settle from
 * the first call.
 */
export function firstCallFreeEligible(toolName: string): boolean {
  return !(toolName in TOOL_PRICE_OVERRIDES) && !(toolName in DYNAMIC_PRICERS);
}

/**
 * Paid tools whose marginal cost is near zero: the "_xl" file-size tiers (see
 * TOOL_PRICE_OVERRIDES). Every OTHER paid tool spends real money per call
 * (fal.ai, screenshot/render/keyword providers), including any paid tool added
 * later, which is the safe default.
 */
const NEAR_ZERO_COGS_PAID_TOOLS = new Set(["csv_query_xl", "json_query_xl"]);

/**
 * Whether a paid tool has its own per-call cost (security review of PR #181,
 * finding 4). The pay-per-call gate lets each payer run only one such call at
 * a time, so N authorizations from a wallet holding the price of one cannot
 * buy N provider calls.
 */
export function hasOwnCost(toolName: string): boolean {
  return requiresPayment(toolName) && !NEAR_ZERO_COGS_PAID_TOOLS.has(toolName);
}

/**
 * Validity window accepted for an EIP-3009 authorization.
 *
 * MAX: at most one hour ahead, for every caller (pay-per-call and deposits).
 * x402 clients sign validBefore = now + maxTimeoutSeconds (300 in our
 * requirements), so this rejects nobody legitimate, and it bounds how long a
 * reserved nonce can matter, so x402_call_nonces rows with valid_before < now
 * can be purged safely.
 *
 * PAY_PER_CALL_MIN: the authorization must outlive the tool run plus
 * settlement. Signing validBefore = now + 7 s used to make settlement fail on
 * purpose (the tool takes longer) and get the result for free. The longest
 * paid tool run is ~60 s (fal.ai sync timeout) plus re-hosting; 120 s covers
 * it. Not 300: a standard x402 client signs exactly now + 300, which is
 * already < 300 by the time it reaches us.
 */
export const MAX_AUTHORIZATION_VALIDITY_SEC = 3_600;
export const PAY_PER_CALL_MIN_REMAINING_SEC = 120;

/**
 * USDC only takes an authorization in a block strictly later than validAfter,
 * and Base mines every 2 s: a payment signed with validAfter = now cannot be
 * settled yet. verifyPayment waits until validAfter is this far behind (two
 * blocks) instead of refusing it, since it does settle a moment later. Clients
 * that backdate validAfter (x402 clients sign now - 600) never wait.
 */
const SETTLEABLE_AFTER_SEC = 4;

/** Seconds of validity left that settlement itself needs (block time, matching the x402 reference). */
const SETTLE_MARGIN_SEC = 6;

/**
 * Gas a settlement may use. A regular account takes under 100 000 and an
 * EIP-7702 one with MetaMask's code under 120 000; past this, collecting
 * could cost more than the payment.
 */
const MAX_SETTLE_GAS = 500_000n;

/**
 * Best-effort estimated COGS (USD) for a dynamically-priced tool call, for
 * analytics/margin auditing only (never used to charge). Approximated as
 * payPerCall / 2 — exact per the pricing formula (payPerCall = max(2×COGS,
 * floor)) except when the $0.02 floor overrode a smaller real COGS, in which
 * case this slightly OVERSTATES cogsUsdc (bounded by the floor/2) — the safe
 * direction for a margin audit. Returns undefined for flat-priced tools.
 */
export function estimateCogsUsdc(toolName: string, price: ToolPrice): number | undefined {
  if (!(toolName in DYNAMIC_PRICERS)) return undefined;
  return Number(price.payPerCallMicro) / 2 / 1_000_000;
}

/**
 * Resolve the effective price for a tool.
 *
 * Priority: dynamic pricer (per-call args) > static override > global flat
 * default. `args` should be the real tools/call arguments when pricing an
 * actual call (even {} if none were given) so a dynamic pricer can validate
 * them; omit it (or pass undefined) for a representative/default quote (e.g.
 * discovery endpoints listing every tool's price with no call to price).
 */
export function getToolPrice(
  toolName: string,
  env: { X402_PRICE_USDC?: string; X402_PREPAID_PRICE_USDC?: string },
  args?: Record<string, unknown>
): ToolPrice {
  const dynamicPricer = DYNAMIC_PRICERS[toolName];
  if (dynamicPricer) {
    return dynamicPricer(args);
  }
  const o = TOOL_PRICE_OVERRIDES[toolName];
  const payPerCallStr = o?.payPerCall ?? env.X402_PRICE_USDC ?? "0.02";
  const prepaidStr = o?.prepaid ?? env.X402_PREPAID_PRICE_USDC ?? "0.01";
  return {
    payPerCallStr,
    prepaidStr,
    payPerCallMicro: usdcToMicro(payPerCallStr),
    prepaidMicro: usdcToMicro(prepaidStr),
  };
}

/**
 * How far ahead a whitelisted authorization may expire. x402 clients sign
 * validBefore = now + maxTimeoutSeconds (300 in our requirements); 600 leaves
 * room for clock skew and nothing more. Short on purpose: a whitelisted
 * authorization is never settled, so its window and its single-use nonce
 * (x402_call_nonces) are the only things that stop a copy being reused.
 */
export const WHITELIST_MAX_VALIDITY_SEC = 600;

export interface WhitelistedAuthorization {
  /** Recovered signer, lowercase. */
  payer: string;
  /** EIP-3009 nonce, lowercase 0x + 64 hex: the caller reserves it once. */
  nonce: string;
  validBefore: number;
}

/**
 * Check if an x402 payment payload is a fresh authorization signed by a
 * whitelisted wallet (review of PR #184, finding 3). No balance check and no
 * settlement, so everything that makes it single-use is checked here or by
 * the caller:
 *  - the EIP-712 signature recovers to a whitelisted address;
 *  - `to` is this server's pay-to address (an authorization the wallet signed
 *    for anyone else is not a ticket here);
 *  - validAfter <= now < validBefore, and validBefore at most
 *    WHITELIST_MAX_VALIDITY_SEC ahead (an old or long-lived signature that
 *    leaked, e.g. from a settled transaction's calldata, is refused);
 *  - the nonce is a well-formed bytes32. The caller must reserve it in
 *    x402_call_nonces before running anything, and fail closed if it cannot.
 * Returns null when any of these fail, so the payload is then treated as an
 * ordinary pay-per-call payment.
 */
export async function isWhitelistedPayer(
  paymentPayload: unknown,
  whitelistedAddresses: string[],
  payToAddress: string,
  nowSec: number = Math.floor(Date.now() / 1000)
): Promise<WhitelistedAuthorization | null> {
  if (!whitelistedAddresses.length) return null;
  if (!payToAddress) return null;
  if (!paymentPayload || typeof paymentPayload !== "object") return null;

  const p = paymentPayload as Record<string, unknown>;
  const inner = p["payload"] as Record<string, unknown> | undefined;
  if (!inner || typeof inner !== "object") return null;

  const signature = inner["signature"] as string | undefined;
  const auth = inner["authorization"] as Record<string, unknown> | undefined;
  if (!signature || !auth || typeof auth !== "object") return null;

  const from = String(auth["from"] ?? "");
  const to = String(auth["to"] ?? "");
  const value = String(auth["value"] ?? "0");
  const validAfter = String(auth["validAfter"] ?? "0");
  const validBefore = String(auth["validBefore"] ?? "0");
  const nonce = String(auth["nonce"] ?? "");

  if (to.toLowerCase() !== payToAddress.toLowerCase()) return null;
  if (!BYTES32.test(nonce)) return null;

  let validAfterBig: bigint;
  let validBeforeBig: bigint;
  try {
    validAfterBig = BigInt(validAfter);
    validBeforeBig = BigInt(validBefore);
  } catch {
    return null;
  }
  const now = BigInt(nowSec);
  if (validAfterBig > now) return null;
  if (validBeforeBig <= now) return null;
  if (validBeforeBig > now + BigInt(WHITELIST_MAX_VALIDITY_SEC)) return null;

  try {
    const recovered = await recoverTypedDataAddress({
      domain: {
        name: USDC_EIP712_NAME,
        version: USDC_EIP712_VERSION,
        chainId: 8453,
        verifyingContract: USDC_ADDRESS,
      },
      types: AUTHORIZATION_TYPES,
      primaryType: "TransferWithAuthorization",
      message: {
        from: getAddress(from) as Address,
        to: getAddress(to) as Address,
        value: BigInt(value),
        validAfter: validAfterBig,
        validBefore: validBeforeBig,
        nonce: nonce as Hex,
      },
      signature: signature as Hex,
    });

    const recoveredLower = recovered.toLowerCase();
    if (whitelistedAddresses.some((a) => a.toLowerCase() === recoveredLower)) {
      return { payer: recoveredLower, nonce: nonce.toLowerCase(), validBefore: Number(validBeforeBig) };
    }
  } catch {
    // Invalid signature or payload — not a whitelisted payer
  }

  return null;
}

/**
 * Split a payment signature into the v, r and s of transferWithAuthorization,
 * or null if it does not have the form USDC's ECRecover library requires:
 * exactly 65 bytes, v 27 or 28 (0 and 1 are converted) and s in the lower half
 * of the curve order. Both the check before running anything and the
 * settlement go through here.
 */
function splitSignature(sig: string): { v: 27 | 28; r: Hex; s: Hex } | null {
  const m = SIGNATURE_65.exec(sig);
  if (!m) return null;
  const s = `0x${m[2]}` as Hex;
  if (BigInt(s) > MAX_S) return null;
  const v = m[3] === "00" || m[3].toLowerCase() === "1b" ? 27 : 28;
  return { v, r: `0x${m[1]}` as Hex, s };
}

/**
 * The USDC call that settles an authorization. verifyPayment simulates it and
 * settlePayment sends it: one builder, so that both are the same call.
 */
function transferCall(authorization: Eip3009Authorization, { v, r, s }: { v: 27 | 28; r: Hex; s: Hex }) {
  const { from, to, value, validAfter, validBefore, nonce } = authorization;
  return {
    address: USDC_ADDRESS,
    abi: EIP3009_ABI,
    functionName: "transferWithAuthorization",
    args: [
      getAddress(from) as Address,
      getAddress(to) as Address,
      BigInt(value),
      BigInt(validAfter),
      BigInt(validBefore),
      nonce as Hex,
      v,
      r,
      s,
    ],
  } as const;
}

/** Cut to `max` characters, without the hash that does not fit: half of one is of no use. */
export function clip(text: string, max: number): string {
  const cut = text.slice(0, max);
  return /^[0-9a-f]/i.test(text.slice(max)) ? cut.replace(/0x[0-9a-f]*$/i, "") : cut;
}

/**
 * What went wrong in an RPC call, short enough for a client: viem's full
 * message carries the RPC URL and the whole calldata, signature included. Nor
 * the URL that a network error quotes: it may carry a key.
 */
export function rpcErrorText(err: unknown): string {
  const text = err instanceof BaseError ? err.details || err.shortMessage : err instanceof Error ? err.message : String(err);
  return clip(text.replace(/\b(https?|wss?):\/\/[^\s"'<>]+/gi, "[url]"), 200);
}

/**
 * What a refusal before the reservation can promise. It speaks of this attempt
 * only: the same authorization may have paid in an earlier one that ended in
 * doubt, and whoever refuses here has not looked, or read an RPC that is behind.
 */
export const THIS_ATTEMPT =
  "Nothing ran and nothing was charged on this attempt. If you already sent this same authorization before, check whether that payment went through before paying again.";

/**
 * _meta key of a tool error that asks to retry in a few minutes: it is us who
 * cannot serve right now, and nothing ran. The HTTP door answers it with 503.
 */
export const RETRY_LATER_META_KEY = "toolsnap/retry-later";

// ---------------------------------------------------------------------------
// buildPaymentRequiredResponse
// ---------------------------------------------------------------------------

/**
 * Build the MCP tool result signalling payment is required.
 *
 * x402 v2 MCP transport (specs/transports-v2/mcp.md): a tool RESULT with
 * isError: true, the PaymentRequired object in structuredContent and the same
 * object JSON-encoded in content[0].text. Spec clients (@x402/mcp, the
 * Cloudflare agents x402 client) and the CDP Bazaar crawler read exactly this.
 * Until 2026-10 this was a JSON-RPC error (code 402, error.data), which those
 * clients do not recognise; scripts/pay-proxy.mjs accepts both shapes.
 * network is CAIP-2 "eip155:8453".
 */
export function buildPaymentRequiredResponse(
  config: PaymentConfig,
  requestId: string | number | null,
  reason?: string,
  discovery?: { description: string; resource: Record<string, unknown>; extensions: Record<string, unknown> },
  /** Screening turned the payment down: a deposit from that wallet is not suggested. */
  declinedByScreening = false,
  /** The payment could not be checked (VerifyResult.retryLater): marked, for the HTTP door. */
  retryLater = false
): object {
  // Amount comes from the per-tool price carried in config.priceUSDC (set by the
  // dispatcher via getToolPrice), not a hardcoded flat rate.
  const amountMicro = usdcToMicro(config.priceUSDC || "0.02");
  const paymentRequired = {
    x402Version: 2,
    error: reason ?? "Payment required to use this tool",
    resource: {
      url: `mcp://tool/${config.resource}`,
      description:
        discovery?.description ?? `Pay $${config.priceUSDC} USDC on Base to call the ${config.resource} tool`,
      mimeType: "application/json",
      // x402 Bazaar service metadata (serviceName/tags/iconUrl), see discovery.ts.
      ...(discovery?.resource ?? {}),
    },
    accepts: [
      {
        scheme: "exact",
        network: NETWORK,
        amount: amountMicro.toString(),
        asset: USDC_ADDRESS,
        payTo: config.payToAddress,
        maxTimeoutSeconds: 300,
        extra: {
          name: USDC_EIP712_NAME,
          version: USDC_EIP712_VERSION,
          assetTransferMethod: "eip3009",
        },
      },
    ],
    ...(declinedByScreening
      ? {}
      : {
          parallel_calls:
            "Pay-per-call runs one paid call per wallet at a time (tools with a real per-call cost). For parallel calls, deposit once with account_deposit and spend from the prepaid balance.",
        }),
    fiat: {
      checkout: "https://mcp.toolsnap.app/checkout",
      how: "No crypto? Buy credits with a card and get an API key — send it as an Authorization: Bearer header, or embed it in the URL as /mcp/<key> if your client can't send custom headers.",
    },
    oauth: {
      connect_url: "https://mcp.toolsnap.app/mcp/oauth",
      hint: "Prefer signing in over copying a key? Reconnect using this URL as your MCP server — your client will walk you through sign-in, no key to copy. Your credits balance is shared across OAuth and API-key connections, so switching doesn't lose anything.",
    },
    extensions: { ...(discovery?.extensions ?? {}) },
  };

  // content[0].text must be the JSON (spec), which an agent reading plain
  // text won't parse. Absent a specific verification failure (`reason`), a
  // second text block carries the actionable next steps in prose.
  const message =
    reason ??
    `Payment required: $${config.priceUSDC} USDC on Base per call to ${config.resource}. Pay-per-call runs one paid call per wallet at a time; for parallel calls, deposit once with account_deposit and pay from the prepaid balance (also cheaper). No x402 wallet? Call the free wallet_setup tool. Prefer a card? Buy credits at https://mcp.toolsnap.app/checkout and send the API key as Authorization: Bearer. Most other tools in this catalog are free.`;

  return {
    jsonrpc: "2.0",
    id: requestId,
    result: {
      isError: true,
      structuredContent: paymentRequired,
      content: [
        { type: "text", text: JSON.stringify(paymentRequired) },
        { type: "text", text: message },
      ],
      ...(retryLater ? { _meta: { [RETRY_LATER_META_KEY]: true } } : {}),
    },
  };
}

/** True for a JSON-RPC response that is an x402 payment-required tool result. */
export function isPaymentRequiredResult(rpc: unknown): boolean {
  const r = (rpc as { result?: { isError?: boolean; structuredContent?: Record<string, unknown> } } | null)?.result;
  return Boolean(r?.isError && r.structuredContent?.x402Version && Array.isArray(r.structuredContent.accepts));
}

// ---------------------------------------------------------------------------
// verifyPayment — off-chain, no gas
// ---------------------------------------------------------------------------

/**
 * Verify an x402 PaymentPayload (EIP-3009 / exact scheme).
 *
 * Steps:
 *  1. Parse and validate the payload structure (the nonce, exactly bytes32; the
 *     signature, one that USDC accepts: see splitSignature).
 *  2. Recover EIP-712 signer and assert it equals authorization.from.
 *  3. Assert authorization.to === env.X402_PAY_TO_ADDRESS (case-insensitive).
 *  4. Assert value >= PRICE_MICRO_USDC.
 *  5. Assert now within [validAfter, validBefore].
 *  6. Anti-replay: check nonce not already in KV.
 *  7. On-chain checks, in one batched RPC request: the payer on no sanctions
 *     list (screening.ts), USDC balanceOf(from) >= value, the nonce not yet
 *     used or canceled (authorizationState), and a simulation of the exact
 *     transferWithAuthorization that would settle it. A payment signed with
 *     validAfter = now waits a few seconds first.
 *
 * The simulation speaks for this moment, not for when settlement arrives:
 * confirmAuthorizationPaid still decides whether a result goes out.
 *
 * Does NOT write the nonce to KV (settlement does that).
 */
export async function verifyPayment(
  paymentPayload: unknown,
  config: PaymentConfig,
  env: X402Env,
  minValueMicro: bigint = PRICE_MICRO_USDC,
  opts: { minRemainingSec?: number } = {}
): Promise<VerifyResult> {
  // --- 1. Parse payload ---
  if (!paymentPayload || typeof paymentPayload !== "object") {
    return { ok: false, reason: "Missing or invalid x402 payment payload" };
  }

  const p = paymentPayload as Record<string, unknown>;

  if (p["x402Version"] !== 2) {
    return { ok: false, reason: `Unsupported x402 version: ${p["x402Version"]}` };
  }

  const innerPayload = p["payload"] as Record<string, unknown> | undefined;
  if (!innerPayload || typeof innerPayload !== "object") {
    return { ok: false, reason: "Missing payload field" };
  }

  const rawSignature = innerPayload["signature"] as string | undefined;
  if (!rawSignature || typeof rawSignature !== "string") {
    return { ok: false, reason: "Missing payload.signature" };
  }

  const auth = innerPayload["authorization"] as Record<string, unknown> | undefined;
  if (!auth || typeof auth !== "object") {
    return { ok: false, reason: "Missing payload.authorization" };
  }

  const authorization: Eip3009Authorization = {
    from: String(auth["from"] ?? ""),
    to: String(auth["to"] ?? ""),
    value: String(auth["value"] ?? "0"),
    validAfter: String(auth["validAfter"] ?? "0"),
    validBefore: String(auth["validBefore"] ?? "0"),
    nonce: String(auth["nonce"] ?? ""),
  };

  const { from, to, value, validAfter, validBefore, nonce } = authorization;

  if (!from || !to || !nonce) {
    return { ok: false, reason: "Incomplete authorization fields" };
  }
  if (!BYTES32.test(nonce)) {
    return { ok: false, reason: "Invalid nonce: expected bytes32 (0x and 64 hex characters)" };
  }
  const parts = splitSignature(rawSignature);
  if (!parts) {
    return {
      ok: false,
      reason:
        "Invalid signature: expected 65 bytes in hex (r, s, v) from a regular wallet, with v 27 or 28 (or 0 or 1) and s in the lower half of the curve order. Contract wallet signatures (EIP-1271, EIP-6492) are not supported",
    };
  }
  const signature = `${parts.r}${parts.s.slice(2)}${parts.v.toString(16)}` as Hex;

  // --- 2. Recover EIP-712 signer ---
  let recovered: string;
  try {
    recovered = await recoverTypedDataAddress({
      domain: {
        name: USDC_EIP712_NAME,
        version: USDC_EIP712_VERSION,
        chainId: 8453,
        verifyingContract: USDC_ADDRESS,
      },
      types: AUTHORIZATION_TYPES,
      primaryType: "TransferWithAuthorization",
      message: {
        from: getAddress(from) as Address,
        to: getAddress(to) as Address,
        value: BigInt(value),
        validAfter: BigInt(validAfter),
        validBefore: BigInt(validBefore),
        nonce: nonce as Hex,
      },
      signature,
    });
  } catch (err) {
    return {
      ok: false,
      reason: `Signature recovery failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (recovered.toLowerCase() !== from.toLowerCase()) {
    return {
      ok: false,
      reason: `Signer mismatch: recovered ${recovered}, expected ${from}`,
    };
  }

  // --- 3. Recipient check ---
  if (to.toLowerCase() !== env.X402_PAY_TO_ADDRESS.toLowerCase()) {
    return {
      ok: false,
      reason: `Wrong recipient: got ${to}, expected ${env.X402_PAY_TO_ADDRESS}`,
    };
  }

  // --- 4. Amount check ---
  let valueBigInt: bigint;
  try {
    valueBigInt = BigInt(value);
  } catch {
    return { ok: false, reason: `Invalid authorization.value: ${value}` };
  }
  if (valueBigInt < minValueMicro) {
    return {
      ok: false,
      reason: `Insufficient payment: got ${value}, required ${minValueMicro}`,
    };
  }

  // --- 5. Time window check ---
  const nowSec = BigInt(Math.floor(Date.now() / 1000));
  let validAfterBig: bigint;
  let validBeforeBig: bigint;
  try {
    validAfterBig = BigInt(validAfter);
    validBeforeBig = BigInt(validBefore);
  } catch {
    return { ok: false, reason: "Invalid validAfter/validBefore values" };
  }

  if (nowSec < validAfterBig) {
    return {
      ok: false,
      reason: `Authorization not yet valid (validAfter=${validAfter}, now=${nowSec})`,
    };
  }
  // Callers that run something before settling ask for more than the settlement
  // margin (minRemainingSec). A recent validAfter also waits first (step 7).
  const settleableAt = validAfterBig + BigInt(SETTLEABLE_AFTER_SEC);
  const waitSec = settleableAt > nowSec ? Number(settleableAt - nowSec) : 0;
  const minRemaining = BigInt(Math.max(SETTLE_MARGIN_SEC + waitSec, Math.floor(opts.minRemainingSec ?? 0)));
  if (validBeforeBig < nowSec + minRemaining) {
    return {
      ok: false,
      reason: `Authorization expired or expiring too soon (validBefore=${validBefore}, now=${nowSec}, need at least ${minRemaining}s left)`,
    };
  }
  if (validBeforeBig > nowSec + BigInt(MAX_AUTHORIZATION_VALIDITY_SEC)) {
    return {
      ok: false,
      reason: `Authorization valid for too long (validBefore=${validBefore}, now=${nowSec}, at most ${MAX_AUTHORIZATION_VALIDITY_SEC}s ahead)`,
    };
  }

  // --- 6. Anti-replay: KV nonce check ---
  // Best-effort pre-check. The authoritative replay guard is on-chain: USDC's
  // authorizationState makes transferWithAuthorization revert for a reused
  // nonce, so a KV outage (quota exhausted, Fase 25.14 incident) must degrade
  // to "let the chain decide", never to a 500 for every paid call.
  const nonceKey = nonce.toLowerCase();
  let existingTx: string | null = null;
  try {
    existingTx = await env.X402_NONCES.get(nonceKey);
  } catch (err) {
    console.warn("x402 nonce KV read failed, relying on on-chain replay guard:", err instanceof Error ? err.message : String(err));
  }
  if (existingTx !== null) {
    return {
      ok: false,
      reason: `Nonce already used (settled in tx ${existingTx})`,
    };
  }

  // --- 7. Sanctions lists, balance, on-chain nonce state and simulation: one batched RPC request ---
  // authorizationState(from, nonce) already true means the nonce was used (or
  // canceled) by ANOTHER authorization: EIP-3009 does not bind a nonce to a
  // recipient or amount, so the payer could have spent it on a transfer to
  // itself. Such an authorization can never pay us (review of PR #181, N1).
  // The simulation covers what USDC checks and we cannot see from here: a pause
  // and the signature of an account with code (EIP-7702), which USDC asks that
  // code about instead of recovering the signer. That code runs only there: the
  // payer cannot make the other reads fail.
  const waitMs = Number(settleableAt) * 1000 - Date.now();
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));

  let screened: boolean;
  try {
    const publicClient = createPublicClient({
      chain: base,
      transport: baseTransport(env, { batch: true }),
      ccipRead: false, // a revert must never make this server fetch a URL
    });

    const account = getAddress(from);
    const [[sanctioned, blacklisted, balance, nonceUsed], simulationError] = await Promise.all([
      publicClient.multicall({
        contracts: [
          { address: SANCTIONS_ORACLE, abi: SANCTIONS_ORACLE_ABI, functionName: "isSanctioned", args: [account] },
          { address: USDC_ADDRESS, abi: USDC_BLACKLIST_ABI, functionName: "isBlacklisted", args: [account] },
          { address: USDC_ADDRESS, abi: EIP3009_ABI, functionName: "balanceOf", args: [account] },
          { address: USDC_ADDRESS, abi: EIP3009_ABI, functionName: "authorizationState", args: [account, nonce as Hex] },
        ],
      }),
      publicClient
        .simulateContract({
          ...transferCall(authorization, parts),
          gas: MAX_SETTLE_GAS,
          // Our clock, not the answering node's latest block: public RPC nodes
          // can be 20 s behind, which would refuse a good, recent validAfter.
          blockOverrides: { time: BigInt(Math.floor(Date.now() / 1000)) },
        })
        .then(() => null, (err: unknown) => err),
    ]);

    if (sanctioned.result || blacklisted.result) {
      const list = sanctioned.result ? "Chainalysis oracle" : "USDC blacklist";
      return { ok: false, reason: `${WALLET_REFUSED} ${THIS_ATTEMPT}`, detail: `${WALLET_REFUSED_LOG}: ${list}`, payer: from, declinedByScreening: true };
    }
    if (balance.error || nonceUsed.error) throw balance.error ?? nonceUsed.error;
    screened = sanctioned.status === "success";

    if (nonceUsed.result) {
      return {
        ok: false,
        reason: `Authorization nonce already used or canceled on-chain. ${THIS_ATTEMPT} A new payment needs a new nonce.`,
      };
    }

    if (balance.result < valueBigInt) {
      return {
        ok: false,
        reason: `Insufficient USDC balance: have ${balance.result}, need ${valueBigInt}`,
      };
    }

    if (simulationError) {
      const said = rpcErrorText(simulationError);
      // Anything but a revert is the node failing, which says nothing about the payment.
      if (!/^execution reverted/i.test(said)) throw simulationError;
      return {
        ok: false,
        reason: `This payment cannot be settled on-chain: USDC would reject the transfer (${said}). An account with code (EIP-7702) can only pay if that code accepts its signature. ${THIS_ATTEMPT}`,
      };
    }
  } catch (err) {
    return {
      ok: false,
      reason: `On-chain payment check RPC error: ${rpcErrorText(err)}. Try again in a few minutes. ${THIS_ATTEMPT}`,
      retryLater: true,
    };
  }

  return {
    ok: true,
    authorization,
    signature,
    payer: from,
    screened,
  };
}

// ---------------------------------------------------------------------------
// settlePayment — on-chain, uses relayer private key
// ---------------------------------------------------------------------------

/**
 * Settle an EIP-3009 payment by calling transferWithAuthorization on Base USDC.
 *
 * Uses the v,r,s form (safest/most widely supported by Base USDC).
 * Does NOT wait for the transaction receipt to keep latency low — the tx hash
 * is returned immediately after submission.
 *
 * Throws a SettlementError if nothing was submitted, with what the refusal says
 * about the authorization.
 *
 * After successful submission, the nonce is written to KV with a 7-day TTL.
 * That write is best-effort: once the tx is submitted the payer HAS paid, so
 * nothing after that point may throw (a throw here used to make the deposit
 * handler answer "not charged" and skip the credit while the USDC had moved,
 * see H11 in .claude/security-review/plan-seguridad.md). `nonceRecorded`
 * tells the caller whether the KV pre-check still covers this nonce; the
 * on-chain authorizationState covers it regardless.
 */
export interface SettlementResult {
  txHash: string;
  /** false when the KV nonce write failed (quota or outage); the payment itself succeeded. */
  nonceRecorded: boolean;
}

/**
 * What a settler that failed still knows about the authorization. Hints for
 * confirmAuthorizationPaid, never proof: they can turn "not charged" into "in
 * doubt", and only the chain turns anything into "paid".
 */
export interface SettlementFacts {
  /** The nonce is already spent. By what, the chain tells. */
  nonceSpent?: boolean;
  /** The facilitator may have sent the transfer, or still send it, without telling us. */
  maybeSent?: boolean;
  /** A transaction the facilitator says it sent. */
  txHash?: string | null;
  /** Another one it gave for the same payment, besides the one being looked up. It may still land. */
  alsoSent?: string | null;
  /** The facilitator's screening turned the payment down: the payer, or our address. */
  declinedByScreening?: boolean;
  /** What it answered, when that was no verdict. For our log, not for the client. */
  answered?: string;
}

export class SettlementError extends Error {
  constructor(
    message: string,
    readonly facts: SettlementFacts
  ) {
    super(message);
    this.name = "SettlementError";
  }
}

export const settlementFacts = (err: unknown): SettlementFacts => (err instanceof SettlementError ? err.facts : {});

/** USDC's own words when the nonce of a transferWithAuthorization is spent. */
export const NONCE_SPENT_REASON = /authorization is used or canceled/i;

/** The reason USDC gave for reverting a call, or null if it was not USDC that failed. */
function usdcRevertReason(err: unknown): string | null {
  const reverted = err instanceof BaseError ? err.walk((e) => e instanceof ContractFunctionRevertedError) : null;
  const { data, reason } = (reverted ?? {}) as Partial<ContractFunctionRevertedError>;
  if (data && reason) return reason; // decoded from the revert data
  return /^execution reverted: (.+)/i.exec(rpcErrorText(err))?.[1] ?? null; // an RPC that only words it
}

/**
 * Mark a settled nonce as used in KV (7-day TTL). Never throws: returns false
 * when KV refuses the write, so callers can alert instead of failing a
 * payment that already went through.
 */
export async function recordSettledNonce(
  env: Pick<X402Env, "X402_NONCES">,
  nonce: string,
  txHash: string
): Promise<boolean> {
  try {
    await env.X402_NONCES.put(nonce.toLowerCase(), txHash, {
      expirationTtl: 604_800,
    });
    return true;
  } catch (err) {
    console.warn("x402 nonce KV write failed after settlement:", err instanceof Error ? err.message : String(err));
    return false;
  }
}

export async function settlePayment(
  authorization: Eip3009Authorization,
  signature: string,
  env: X402Env
): Promise<SettlementResult> {
  // Normalise the relayer key: trim whitespace and ensure 0x prefix.
  // (viem's privateKeyToAccount requires a 0x-prefixed 32-byte hex string.)
  const rawKey = env.RELAYER_PRIVATE_KEY.trim();
  const hexKey = (rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`) as Hex;
  const account = privateKeyToAccount(hexKey);

  const walletClient = createWalletClient({
    account,
    chain: base,
    transport: baseTransport(env, { batch: true }),
  });

  const parts = splitSignature(signature);
  if (!parts) throw new Error("Invalid signature: not the 65-byte form USDC requires");

  let txHash: Hex;
  try {
    txHash = await walletClient.writeContract(transferCall(authorization, parts));
  } catch (err) {
    // Any other refusal ("exceeds balance") says nothing about the nonce: the
    // RPC that gave it may be behind.
    throw new SettlementError(rpcErrorText(err), NONCE_SPENT_REASON.test(usdcRevertReason(err) ?? "") ? { nonceSpent: true } : {});
  }

  // The payer has paid from here on: nothing below may throw.
  const nonceRecorded = await recordSettledNonce(env, authorization.nonce, txHash);

  return { txHash, nonceRecorded };
}
