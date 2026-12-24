/**
 * CDP facilitator client: verify + settle pay-per-call x402 payments through
 * Coinbase's hosted facilitator instead of our own relayer.
 *
 * Why: the CDP Bazaar (agentic.market and the CDP discovery API) only catalogs
 * a resource after CDP itself settles a payment whose PaymentPayload carries
 * the `bazaar` extension. CDP also pays the settlement gas (the relayer stops
 * spending ETH) and screens payers (OFAC/KYT). Pricing: first 1,000 on-chain
 * settlements a month free, then $0.001 each; verify is always free.
 *
 * Active only when X402_SETTLER = "cdp" AND both CDP_API_KEY_ID and
 * CDP_API_KEY_SECRET are set; otherwise every call keeps settling through the
 * relayer exactly as before. Our own verifyPayment still runs first (it is the
 * anti-replay and balance guard); CDP verify runs after it, before the tool.
 *
 * Money rules this file keeps:
 *  - It never moves funds itself; it only forwards the buyer's EIP-3009
 *    authorization, which can settle at most once on-chain (USDC tracks the
 *    nonce), so a fallback to the relayer can never charge twice.
 *  - CDP turning a payment down is final, whatever its answer looks like (see
 *    turnsDown): the relayer must not collect what CDP would not. It steps in
 *    only when CDP did not judge the payment.
 *  - `settlement_pending` is not a failure: the identical request is resent
 *    once (CDP then checks the transaction it already broadcast) and a still
 *    pending answer is reported as submitted, never retried with new data.
 *  - A failure carries what CDP let us know (SettlementFacts): the hash of a
 *    transaction it sent, that the nonce is spent, or that it may have sent the
 *    transfer without telling us. Without it, an RPC that is behind would have
 *    the payer told "not charged".
 *
 * Decision record: ADR-004 (vault, mcp.toolsnap.app/12 — Especificaciones y decisiones técnicas).
 *
 * API: https://docs.cdp.coinbase.com/x402/core-concepts/facilitator
 * Auth (JWT): https://docs.cdp.coinbase.com/api-reference/v2/authentication
 * Pending: https://docs.cdp.coinbase.com/x402/seller/settlement-pending
 */

import { NETWORK, NONCE_SPENT_REASON, THIS_ATTEMPT, USDC_ADDRESS, USDC_EIP712_NAME, USDC_EIP712_VERSION, type SettlementFacts } from "./middleware.js";
import { CDP_DECLINED, CDP_DECLINED_LOG, CDP_REFUSED_LOG } from "./screening.js";

export const CDP_FACILITATOR_HOST = "api.cdp.coinbase.com";
export const CDP_FACILITATOR_BASE_PATH = "/platform/v2/x402";
const CDP_TIMEOUT_MS = 30_000;

export interface CdpEnv {
  X402_SETTLER?: string;
  CDP_API_KEY_ID?: string;
  CDP_API_KEY_SECRET?: string;
  X402_PAY_TO_ADDRESS: string;
}

/** True when pay-per-call settlement should go through CDP. */
export function cdpEnabled(env: CdpEnv): boolean {
  return env.X402_SETTLER === "cdp" && Boolean(env.CDP_API_KEY_ID) && Boolean(env.CDP_API_KEY_SECRET);
}

// ---------------------------------------------------------------------------
// JWT (EdDSA / Ed25519), same claims as @coinbase/cdp-sdk generateJwt
// ---------------------------------------------------------------------------

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlJson(value: unknown): string {
  return b64url(new TextEncoder().encode(JSON.stringify(value)));
}

let cachedKey: { secret: string; key: CryptoKey } | null = null;

async function importEd25519(secret: string): Promise<CryptoKey> {
  if (cachedKey?.secret === secret) return cachedKey.key;
  let raw: Uint8Array;
  try {
    raw = Uint8Array.from(atob(secret.trim()), (c) => c.charCodeAt(0));
  } catch {
    throw new Error("CDP_API_KEY_SECRET is not base64 (create the key with the Ed25519 algorithm)");
  }
  if (raw.length !== 64) {
    throw new Error("CDP_API_KEY_SECRET must be a base64 Ed25519 key (64 bytes: seed + public key)");
  }
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "Ed25519", d: b64url(raw.subarray(0, 32)), x: b64url(raw.subarray(32)) },
    { name: "Ed25519" },
    false,
    ["sign"]
  );
  cachedKey = { secret, key };
  return key;
}

/** Bearer JWT for one CDP REST call (valid 120 s, bound to method + host + path). */
export async function cdpJwt(keyId: string, secret: string, method: string, path: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  const header = { alg: "EdDSA", kid: keyId, typ: "JWT", nonce };
  const claims = {
    sub: keyId,
    iss: "cdp",
    uris: [`${method} ${CDP_FACILITATOR_HOST}${path}`],
    iat: now,
    nbf: now,
    exp: now + 120,
  };
  const signingInput = `${b64urlJson(header)}.${b64urlJson(claims)}`;
  const key = await importEd25519(secret);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, new TextEncoder().encode(signingInput)));
  return `${signingInput}.${b64url(sig)}`;
}

// ---------------------------------------------------------------------------
// Request building
// ---------------------------------------------------------------------------

export interface CdpRequest {
  x402Version: 2;
  paymentPayload: Record<string, unknown>;
  paymentRequirements: Record<string, unknown>;
}

/**
 * Build the verify/settle body. Requirements are the ones we advertised for
 * this call (the gate's price) and are always ours: the buyer's `accepted` echo
 * never steers what CDP settles against, even when it agrees. Our resource
 * and bazaar declaration are added to the payload when the buyer didn't echo
 * them: they are the resource server's own declarations, outside the signed
 * authorization, and CDP only catalogs a settlement that carries them.
 */
export function buildCdpRequest(
  paymentPayload: Record<string, unknown>,
  payTo: string,
  priceMicro: bigint,
  discovery: { resource: Record<string, unknown>; bazaar: Record<string, unknown> | null }
): CdpRequest {
  const ours: Record<string, unknown> = {
    scheme: "exact",
    network: NETWORK,
    amount: priceMicro.toString(),
    asset: USDC_ADDRESS,
    payTo,
    maxTimeoutSeconds: 300,
    extra: { name: USDC_EIP712_NAME, version: USDC_EIP712_VERSION, assetTransferMethod: "eip3009" },
  };
  // Always our own requirements, never the buyer's echo: a matching echo may
  // still differ in `extra` or `maxTimeoutSeconds`, which must not reach CDP.
  const requirements = ours;

  const extensions = { ...((paymentPayload.extensions as Record<string, unknown> | undefined) ?? {}) };
  if (!extensions.bazaar && discovery.bazaar) extensions.bazaar = discovery.bazaar;

  return {
    x402Version: 2,
    paymentPayload: {
      ...paymentPayload,
      accepted: requirements,
      resource: paymentPayload.resource ?? discovery.resource,
      extensions,
    },
    paymentRequirements: requirements,
  };
}

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------

type CdpCall =
  | { ok: true; status: number; data: Record<string, unknown>; extensionResponses: Record<string, unknown> | null }
  /** status: the HTTP status, or null with no answer. */
  | { ok: false; status: number | null; reason: string };

function decodeExtensionResponses(h: string | null): Record<string, unknown> | null {
  if (!h) return null;
  try {
    const bin = atob(h.trim());
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * POST to the facilitator. `ok: false` means CDP could not be reached or did
 * not answer with a JSON body we understand (transport-level); a JSON body is
 * returned as-is with its status, even on 4xx/5xx, for the caller to read.
 */
async function postCdp(env: CdpEnv, op: "verify" | "settle", body: CdpRequest): Promise<CdpCall> {
  const path = `${CDP_FACILITATOR_BASE_PATH}/${op}`;
  let status: number | null = null;
  try {
    const jwt = await cdpJwt(env.CDP_API_KEY_ID!, env.CDP_API_KEY_SECRET!, "POST", path);
    const res = await fetch(`https://${CDP_FACILITATOR_HOST}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CDP_TIMEOUT_MS),
    });
    status = res.status;
    const text = await res.text();
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return { ok: false, status, reason: `CDP ${op} HTTP ${res.status}: ${text.slice(0, 200)}` };
    }
    if (!data || typeof data !== "object") {
      return { ok: false, status, reason: `CDP ${op} HTTP ${res.status}: unexpected body` };
    }
    return {
      ok: true,
      status: res.status,
      data: data as Record<string, unknown>,
      extensionResponses: decodeExtensionResponses(res.headers.get("EXTENSION-RESPONSES")),
    };
  } catch (err) {
    return { ok: false, status, reason: `CDP ${op} unreachable: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function bazaarStatus(r: CdpCall): string | undefined {
  if (!r.ok) return undefined;
  const b = r.extensionResponses?.bazaar as { status?: string; rejectedReason?: string } | undefined;
  if (!b?.status) return undefined;
  return b.rejectedReason ? `${b.status} (${b.rejectedReason})` : b.status;
}

/**
 * CDP's codes for a payment that its sanctions and risk screening stops. Its
 * error guide only explains the first (HTTP 403, not retryable): "the payer or
 * the recipient was declined", and the recipient is us. If it is our address,
 * every pay-per-call stops, so these page (error-alerts.ts).
 */
const SCREENING_CODES = [
  "kyt_risk_detected",
  "invalid_exact_evm_payload_authorization_from_address_kyt",
  "invalid_exact_evm_payload_authorization_to_address_kyt",
];
/** The fields that can carry a code. The docs do not show the body of that 403, so all are looked at. */
const codesIn = (d: Record<string, unknown>) => [d.errorType, d.invalidReason, d.errorReason].filter((c): c is string => typeof c === "string" && /^\w+$/.test(c));
/** The code with which CDP's screening stopped the payment, if it did. */
const screeningCode = (d: Record<string, unknown>) => codesIn(d).find((c) => SCREENING_CODES.includes(c));

/** CDP's complaint is about us: our key (401), or our account having no payment method once past the free tier (402). */
const refusesUs = (status: number | null, d: Record<string, unknown>) => status === 401 || (status === 402 && d.errorType === "payment_method_required");

/**
 * Did CDP turn the payment down, even if its answer lacks the usual verdict? Any
 * 4xx does, except those that say nothing about the payment: refusesUs, 408 and
 * 429. A 403 for our key's permissions looks like one for the payer, and a 409
 * may be CDP settling it already: neither goes to the relayer.
 */
function turnsDown(status: number | null, d: Record<string, unknown>): boolean {
  if (screeningCode(d)) return true;
  return status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429 && !refusesUs(status, d);
}

/** What CDP answered instead of a verdict, for our log. No quotes: our analytics and pages blank whatever is quoted. */
const inShort = (status: number | null, d: Record<string, unknown>) => [`HTTP ${status}`, ...codesIn(d).slice(0, 1)].join(", ");

/** How CDP failed to judge a payment, for `detail` in our analytics (error-alerts.ts pages on "refuses us"). */
const whyNoVerdict = (status: number | null, d: Record<string, unknown>) => (refusesUs(status, d) ? `refuses us: HTTP ${status}` : "unavailable");

export type CdpVerifyResult =
  | { kind: "valid"; payer?: string; bazaar?: string }
  /** reason: for the client. detail: for our log. */
  | { kind: "invalid"; reason: string; detail: string; declinedByScreening?: boolean }
  | { kind: "unavailable"; reason: string; why: string };

export async function cdpVerify(env: CdpEnv, req: CdpRequest): Promise<CdpVerifyResult> {
  const r = await postCdp(env, "verify", req);
  const d = r.ok ? r.data : {};
  const answer = r.ok ? `CDP verify HTTP ${r.status}: ${JSON.stringify(d).slice(0, 200)}` : r.reason;
  const screening = screeningCode(d);
  if (screening) return { kind: "invalid", reason: `${CDP_DECLINED} ${THIS_ATTEMPT}`, detail: `${CDP_DECLINED_LOG}: ${screening}`, declinedByScreening: true };
  if (d.isValid === false) {
    const reason = `CDP verify: ${[d.invalidReason, d.invalidMessage].filter(Boolean).join(": ") || "rejected by CDP facilitator"}`;
    return { kind: "invalid", reason, detail: reason };
  }
  if (turnsDown(r.status, d)) {
    console.warn(answer);
    return { kind: "invalid", reason: `The payment processor did not accept this payment (HTTP ${r.status}). ${THIS_ATTEMPT}`, detail: `${CDP_REFUSED_LOG}: ${inShort(r.status, d)}` };
  }
  if (!r.ok || d.isValid !== true) return { kind: "unavailable", reason: answer, why: whyNoVerdict(r.status, d) };
  return { kind: "valid", payer: d.payer as string | undefined, bazaar: bazaarStatus(r) };
}

export type CdpSettleResult =
  | { kind: "settled"; txHash: string; pending: boolean; bazaar?: string; facts?: SettlementFacts }
  | { kind: "failed"; reason: string; facts: SettlementFacts }
  | { kind: "unavailable"; reason: string; why: string; facts: SettlementFacts };

const NONCE_SPENT_CODE = /nonce_(already_)?used/;
/**
 * The reasons in CDP's OpenAPI (x402SettleErrorReason, read 2026-12-24) that
 * rule the transfer out for `exact` on EVM: turned down for what it says, or
 * sent and reverted. Not the rest: CDP could not read the chain or get an answer
 * (settle_exact_node_failure, invalid_exact_evm_failed_to_check_nonce), its error
 * reference says that the payment may have landed
 * (invalid_exact_evm_verification_failed), or it is a catch-all (invalid_payload).
 */
const RULED_OUT_CODE = new RegExp(
  "^(insufficient_funds|amount_too_low|self_send_not_allowed|kyt_risk_detected|request_blocked_by_location" +
    "|preflight_validation_failed|unsupported_payload_type|settle_exact_failed_onchain" +
    "|invalid_(amount|scheme|network|x402_version|payment_requirements|bazaar_extension)" +
    "|invalid_exact_evm_(payload\\w*|signature\\w*|(network|recipient|token_name|token_version)_mismatch|insufficient_(balance|funds)|transaction_simulation_failed" +
    "|scheme|unsupported_scheme|authorization_value|required_amount|missing_eip712_domain|eip3009_not_supported|failed_to_parse_signature))$"
);

/**
 * Could CDP have sent the transfer, given how it answered? Its reason decides;
 * without one, only a 4xx says no (408 and 409 aside).
 */
function mayHaveSent(status: number | null, errorReason?: unknown): boolean {
  if (errorReason) return !RULED_OUT_CODE.test(String(errorReason));
  return status === null || status < 400 || status >= 500 || status === 408 || status === 409;
}

export async function cdpSettle(env: CdpEnv, req: CdpRequest): Promise<CdpSettleResult> {
  let r = await postCdp(env, "settle", req);
  /** The first transaction CDP gave: the answer after a "pending" may leave it out, or be about another. */
  let sentTx: string | null = null;
  /** That other, if it may land too. */
  let alsoSent: string | null = null;
  for (let attempt = 0; ; attempt++) {
    const d = r.ok ? r.data : {};
    const screening = screeningCode(d);
    if (typeof d.transaction === "string" && /^0x[0-9a-f]{64}$/i.test(d.transaction)) {
      sentTx ??= d.transaction;
      if (d.transaction !== sentTx && mayHaveSent(r.status, d.errorReason)) alsoSent = d.transaction;
    }
    if (d.success === true && typeof d.transaction === "string" && d.transaction) {
      return { kind: "settled", txHash: d.transaction, pending: false, bazaar: bazaarStatus(r) };
    }
    if (d.errorReason === "settlement_pending" && typeof d.transaction === "string" && d.transaction) {
      if (attempt === 0) {
        r = await postCdp(env, "settle", req); // identical body, once
        continue;
      }
      const facts = alsoSent ? { maybeSent: true, alsoSent: sentTx } : undefined;
      return { kind: "settled", txHash: d.transaction, pending: true, bazaar: bazaarStatus(r), facts };
    }
    const facts: SettlementFacts = { maybeSent: mayHaveSent(r.status, d.errorReason), txHash: sentTx, alsoSent, declinedByScreening: screening !== undefined };
    // The client reads these reasons: they do not say what the screening found.
    if (screening) return { kind: "failed", reason: "CDP settle: turned down by the payment processor", facts: { ...facts, answered: `${CDP_DECLINED_LOG}: ${screening}` } };
    if (typeof d.success !== "boolean") {
      const answer = r.ok ? `CDP settle HTTP ${r.status}: ${JSON.stringify(d).slice(0, 200)}` : r.reason;
      if (r.status !== null) facts.answered = inShort(r.status, d);
      if (turnsDown(r.status, d)) {
        console.warn(answer);
        return { kind: "failed", reason: `CDP settle: the payment processor did not accept this payment (HTTP ${r.status})`, facts };
      }
      // The first answer said pending: a tx is in flight, so this is not
      // "unavailable" (that would trigger the relayer fallback).
      if (attempt > 0) return { kind: "failed", reason: answer, facts };
      return { kind: "unavailable", reason: answer, why: whyNoVerdict(r.status, d), facts };
    }
    const reason = [d.errorReason, d.errorMessage].filter(Boolean).join(": ") || "settlement failed";
    const nonceSpent = NONCE_SPENT_CODE.test(String(d.errorReason)) || NONCE_SPENT_REASON.test(reason);
    return { kind: "failed", reason: `CDP settle: ${reason}`, facts: { ...facts, nonceSpent } };
  }
}
