/**
 * POST /x402/tools/<name> — the HTTP door onto the MCP payment gate, so the
 * x402 indexes (which only probe HTTP routes) see a real `402` with a
 * `PAYMENT-REQUIRED` header. See discovery.ts for the why.
 *
 * Without a payment header: answer the x402 v2 challenge (HTTP transport:
 * base64 PaymentRequired in PAYMENT-REQUIRED, same object as the body).
 * With `PAYMENT-SIGNATURE`: re-dispatch as an MCP tools/call carrying the
 * decoded payload in _meta["x402/payment"] and translate the answer back. How
 * the payment ended, paid or not, goes in PAYMENT-RESPONSE.
 * Every money decision (verify, first-call-free, settle) stays in
 * src/mcp/server.ts; nothing here charges, settles or skips a check.
 */

import type { Env } from "../index.js";
import { dispatch } from "../mcp/server.js";
import { requiresPayment, getToolPrice, isPaymentRequiredResult, RETRY_LATER_META_KEY, type ToolPrice } from "./middleware.js";
import { AI_TOOL_NAMES } from "../ai/config.js";
import { HTTP_TOOL_PREFIX, buildHttpPaymentRequired } from "./discovery.js";


function b64encodeJson(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function b64decodeJson(value: string): unknown {
  const bin = atob(value.trim());
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** Headers browser-based x402 clients need to read on the HTTP door. */
export const X402_EXPOSE_HEADERS = "PAYMENT-REQUIRED, PAYMENT-RESPONSE";

function jsonOut(data: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...extra },
  });
}


function paymentRequiredResponse(body: Record<string, unknown>): Response {
  return jsonOut(body, 402, { "PAYMENT-REQUIRED": b64encodeJson(body) });
}

/**
 * Quote for a probe with no payment: the real price when the body carries
 * enough to price it, else the tool's representative quote (dynamic pricers
 * never throw for undefined args). A payer who signs the representative quote
 * for args that cost more is rejected by verifyPayment and gets a fresh 402
 * with the right amount — nothing is charged.
 */
function quote(toolName: string, env: Env, args: Record<string, unknown>): ToolPrice {
  try {
    return getToolPrice(toolName, env, args);
  } catch {
    return getToolPrice(toolName, env);
  }
}

export async function handleX402HttpTool(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  const url = new URL(request.url);
  const toolName = url.pathname.slice(HTTP_TOOL_PREFIX.length);
  // Fase 4: the AI document tools are balance-only (review of PR #180,
  // decision 2), so this per-call x402 door never serves them, switch on or off.
  if (!requiresPayment(toolName) || AI_TOOL_NAMES.has(toolName)) {
    return jsonOut({ error: "not_found", hint: "Only paid tools are served here; see /.well-known/x402." }, 404);
  }

  const paymentHeader = request.headers.get("payment-signature") ?? request.headers.get("x-payment");

  if (request.method === "GET") {
    // Probes that try GET first still get the challenge (x402scan's
    // method-aware fallback); the bazaar declaration says POST.
    if (paymentHeader) {
      return jsonOut({ error: "method_not_allowed", hint: "Send paid calls as POST with a JSON body." }, 405, { Allow: "POST" });
    }
    const p = getToolPrice(toolName, env);
    return paymentRequiredResponse(buildHttpPaymentRequired(toolName, p.payPerCallStr, env.X402_PAY_TO_ADDRESS));
  }
  if (request.method !== "POST") {
    return jsonOut({ error: "method_not_allowed" }, 405, { Allow: "GET, POST" });
  }

  // Unauthenticated probes must reach the 402 before any body validation, so
  // a missing or malformed body only matters once a payment is attached.
  let args: Record<string, unknown> = {};
  let bodyOk = true;
  try {
    const text = await request.text();
    if (text.trim()) {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        args = parsed as Record<string, unknown>;
      } else {
        bodyOk = false;
      }
    }
  } catch {
    bodyOk = false;
  }

  if (!paymentHeader) {
    const p = quote(toolName, env, args);
    return paymentRequiredResponse(buildHttpPaymentRequired(toolName, p.payPerCallStr, env.X402_PAY_TO_ADDRESS));
  }
  if (!bodyOk) {
    return jsonOut({ error: "invalid_body", hint: "Body must be a JSON object with the tool arguments." }, 400);
  }

  let paymentPayload: unknown;
  try {
    paymentPayload = b64decodeJson(paymentHeader);
  } catch {
    const p = quote(toolName, env, args);
    return paymentRequiredResponse(
      buildHttpPaymentRequired(toolName, p.payPerCallStr, env.X402_PAY_TO_ADDRESS, "PAYMENT-SIGNATURE is not base64-encoded JSON")
    );
  }

  // Echo this door's own resource + bazaar declaration when the buyer didn't,
  // so a CDP settlement catalogs the HTTP resource (the MCP gate only fills
  // in its mcp:// ones when these are absent). Outside the signed part.
  if (paymentPayload && typeof paymentPayload === "object" && !Array.isArray(paymentPayload)) {
    const pp = paymentPayload as Record<string, unknown>;
    const challenge = buildHttpPaymentRequired(toolName, quote(toolName, env, args).payPerCallStr, env.X402_PAY_TO_ADDRESS);
    pp.resource ??= challenge.resource;
    const ext = { ...((pp.extensions as Record<string, unknown> | undefined) ?? {}) };
    ext.bazaar ??= (challenge.extensions as Record<string, unknown>).bazaar;
    pp.extensions = ext;
  }

  // Same gate as MCP: no admin flag, no API key, no OAuth identity, no
  // prepaid proof — only the x402 payload, so it lands on the whitelist or
  // pay-per-call path exactly as an MCP client with a wallet would.
  const rpc = await dispatch(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: args, _meta: { "x402/payment": paymentPayload } },
    },
    env,
    false,
    ctx,
    request.headers.get("user-agent") ?? "",
    "",
    false,
    null,
    null,
    request.headers.get("cf-connecting-ip") ?? "unknown"
  );

  const r = rpc as {
    error?: { code: number; message: string };
    result?: {
      content?: Array<{ text?: string }>;
      isError?: boolean;
      structuredContent?: { error?: string; accepts?: Array<{ amount?: string }> };
      _meta?: Record<string, unknown>;
    };
  } | null;

  // We could not serve just now: nothing wrong with the request. Looked at
  // before the challenge, which would ask for another payment.
  if (r?.result?._meta?.[RETRY_LATER_META_KEY]) {
    return jsonOut({ error: r.result.structuredContent?.error ?? r.result.content?.[0]?.text }, 503);
  }

  if (isPaymentRequiredResult(r)) {
    // Re-issue the challenge in HTTP form, at the amount the gate asked for.
    const pr = r!.result!.structuredContent!;
    const amountMicro = pr.accepts?.[0]?.amount;
    const priceUSDC = amountMicro ? (Number(amountMicro) / 1_000_000).toString() : quote(toolName, env, args).payPerCallStr;
    return paymentRequiredResponse(
      buildHttpPaymentRequired(toolName, priceUSDC, env.X402_PAY_TO_ADDRESS, pr.error ?? "Payment required")
    );
  }
  if (!r?.result || r.error) {
    return jsonOut({ error: r?.error?.message ?? "internal_error" }, 500);
  }

  const text = r.result.content?.[0]?.text ?? "";
  const settlement = r.result._meta?.["x402/payment-response"];
  const settlementHeader: Record<string, string> = settlement ? { "PAYMENT-RESPONSE": b64encodeJson(settlement) } : {};
  if (r.result.isError) {
    // The tool ran and the payment was not confirmed: "Payment Failed" in the
    // x402 v2 HTTP transport, a 402 whose PAYMENT-RESPONSE says why. No new
    // PAYMENT-REQUIRED: the payment may be in doubt (settlement_pending,
    // settlement_unconfirmed), and answering a challenge would be paying again.
    if (settlement) return jsonOut({ error: text }, 402, settlementHeader);
    // Pricing or tool failure: the MCP gate never settles on these.
    return jsonOut({ error: text }, 422);
  }

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = { result: text };
  }
  return jsonOut(data, 200, settlementHeader);
}

