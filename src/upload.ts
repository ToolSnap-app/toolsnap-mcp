/**
 * POST /upload: out-of-band file upload (generalized from the original
 * image-only endpoint). See the route handler in src/index.ts for the rationale.
 *
 * Outside src/index.ts because that is the Worker's entry module, and workerd
 * rejects any named export there that is not a function, a class or a handler
 * object: exporting FREE_UPLOAD_MAX_BYTES (a number) kept `wrangler dev` from
 * starting.
 */

import type { Env } from "./index.js";
import { jsonResponse } from "./http.js";
import { writeEvent } from "./analytics/logger.js";
import { accountAddress, looksLikeApiKey, touchKey, verifyApiKey } from "./fiat/keys.js";
import { getBalanceMicro, microToUsdc, usdcToMicro } from "./x402/prepaid.js";
import { debitOrQueue, describeRefund, refundOrQueue } from "./x402/pending-refunds.js";

export const UPLOAD_ALLOWED_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "text/csv": "csv",
  "application/json": "json",
  "application/pdf": "pdf",
  "text/html": "html",
  "text/plain": "txt",
  "text/markdown": "md",
  "application/xml": "xml",
  "text/xml": "xml",
};

export const FREE_UPLOAD_MAX_BYTES = 25 * 1024 * 1024; // 25 MB — anonymous, no auth
export const PAID_UPLOAD_MAX_BYTES = 100 * 1024 * 1024; // 100 MB — requires API key + debit
const PAID_UPLOAD_PRICE_USDC = "0.02";

export async function handleFileUpload(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  // Same internal-traffic marking as the MCP path — keeps our own e2e/test
  // uploads out of the public analytics numbers.
  const internalHeader = request.headers.get("x-toolsnap-internal");
  const isInternal = Boolean(env.TOOLSNAP_INTERNAL_TOKEN && internalHeader === env.TOOLSNAP_INTERNAL_TOKEN);
  const clientUA = request.headers.get("user-agent") ?? "";

  const contentType = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const ext = UPLOAD_ALLOWED_TYPES[contentType];
  if (!ext) {
    return jsonResponse(
      { error: `Unsupported content-type "${contentType}". Allowed: ${Object.keys(UPLOAD_ALLOWED_TYPES).join(", ")}` },
      415
    );
  }

  const declaredLength = Number(request.headers.get("content-length") ?? "");
  if (!Number.isFinite(declaredLength) || declaredLength <= 0) {
    return jsonResponse({ error: "Content-Length header is required and must be a positive integer." }, 411);
  }
  if (declaredLength > PAID_UPLOAD_MAX_BYTES) {
    return jsonResponse({ error: `File too large: ${declaredLength} bytes (max ${PAID_UPLOAD_MAX_BYTES}, the paid tier's ceiling).` }, 413);
  }

  const key = `uploads/${Date.now()}-${Math.random().toString(36).slice(2, 9)}.${ext}`;
  const workerBase = new URL(request.url).origin;
  const expires = "≤24h (auto-delete)";

  // ---- Free tier: anonymous, <= FREE_UPLOAD_MAX_BYTES, buffered. ----------
  if (declaredLength <= FREE_UPLOAD_MAX_BYTES) {
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength > FREE_UPLOAD_MAX_BYTES) {
      return jsonResponse({ error: `File too large: ${bytes.byteLength} bytes (max ${FREE_UPLOAD_MAX_BYTES} free — present an API key for up to ${PAID_UPLOAD_MAX_BYTES}).` }, 413);
    }
    await env.SCREENSHOTS_BUCKET.put(key, bytes, { httpMetadata: { contentType } });
    writeEvent(
      env,
      {
        toolName: "upload_endpoint",
        paymentType: "free_tool",
        payer: "anon",
        revenueUsdc: 0,
        latencyMs: 0,
        detail: `free upload ${bytes.byteLength}B ${contentType}`,
        client: clientUA,
        internal: isInternal,
      },
      ctx
    );
    return jsonResponse({
      url: `${workerBase}/files/${key}`,
      key,
      content_type: contentType,
      file_size_bytes: bytes.byteLength,
      tier: "free",
      expires,
    });
  }

  // ---- Paid tier: 25-100 MB, requires a fiat API key, streamed to R2. -----
  const authHeader = request.headers.get("authorization") ?? "";
  const bearerKey = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : authHeader.trim();
  const rawApiKey = request.headers.get("x-api-key") ?? bearerKey;

  if (!looksLikeApiKey(rawApiKey)) {
    return jsonResponse(
      {
        error: `Files over ${FREE_UPLOAD_MAX_BYTES} bytes require an API key (up to ${PAID_UPLOAD_MAX_BYTES}, $${PAID_UPLOAD_PRICE_USDC}/upload).`,
        error_code: "api_key_required",
        get_credits: "https://mcp.toolsnap.app/checkout",
        alternative: "Host the file yourself and pass its URL to the tool instead — no upload needed.",
      },
      402
    );
  }

  const account = await verifyApiKey(env.PREPAID_DB, rawApiKey);
  if (!account) {
    // Same event the MCP dispatcher writes for a bad key — a probing pattern
    // should be as visible from this endpoint as from tools/call.
    writeEvent(
      env,
      {
        toolName: "upload_endpoint",
        paymentType: "api_key_rejected",
        payer: "anon",
        revenueUsdc: 0,
        latencyMs: 0,
        detail: "invalid_or_revoked_key",
        client: clientUA,
        internal: isInternal,
      },
      ctx
    );
    return jsonResponse({ error: "Invalid or revoked API key.", error_code: "invalid_api_key" }, 401);
  }

  // Same payer label the MCP fiat rail uses (`key:{keyId}`, server.ts) — one
  // identity per payer in the panel, and no account id in analytics rows.
  const payerLabel = `key:${account.keyId}`;
  const addr = accountAddress(account.accountId);
  const priceMicro = usdcToMicro(PAID_UPLOAD_PRICE_USDC);
  const nonce = crypto.randomUUID();
  const debit = await debitOrQueue(env, addr, priceMicro, nonce, "upload_endpoint");
  if (!debit.ok) {
    const bal = await getBalanceMicro(env.PREPAID_DB, addr);
    writeEvent(
      env,
      {
        toolName: "upload_endpoint",
        paymentType: "api_key_insufficient",
        payer: payerLabel,
        revenueUsdc: 0,
        latencyMs: 0,
        detail: `have ${microToUsdc(bal)} USDC, need ${PAID_UPLOAD_PRICE_USDC}`,
        client: clientUA,
        internal: isInternal,
      },
      ctx
    );
    return jsonResponse(
      {
        error: `Insufficient balance: have $${microToUsdc(bal)}, need $${PAID_UPLOAD_PRICE_USDC}.`,
        error_code: "insufficient_balance",
        top_up: `https://mcp.toolsnap.app/checkout?account=${account.accountId}`,
      },
      402
    );
  }
  ctx.waitUntil(touchKey(env.PREPAID_DB, account.keyId));

  /** Gives the charge back and says so in the answer. */
  const refund = async () => {
    const outcome = await refundOrQueue(env, { address: addr, priceMicro, tool: "upload_endpoint", nonce });
    return describeRefund(outcome, priceMicro);
  };

  if (!request.body) {
    const { fields, note } = await refund();
    return jsonResponse({ error: `Request had no body.${note}`, ...fields }, 400);
  }

  try {
    // Streamed straight to R2 — never buffered whole in Worker memory, which
    // is what makes the 100 MB paid ceiling safe (the free tier's 25 MB is
    // small enough to buffer, matching the original image-only endpoint).
    await env.SCREENSHOTS_BUCKET.put(key, request.body, {
      httpMetadata: { contentType },
    });
  } catch (err) {
    const { fields, note } = await refund();
    writeEvent(
      env,
      {
        toolName: "upload_endpoint",
        paymentType: "tool_error",
        payer: payerLabel,
        revenueUsdc: 0,
        latencyMs: 0,
        detail: err instanceof Error ? err.message : String(err),
        client: clientUA,
        internal: isInternal,
      },
      ctx
    );
    return jsonResponse({ error: `Upload failed: ${err instanceof Error ? err.message : String(err)}${note ? `.${note}` : ""}`, ...fields }, 500);
  }

  writeEvent(
    env,
    {
      toolName: "upload_endpoint",
      paymentType: "api_key",
      payer: payerLabel,
      revenueUsdc: Number(PAID_UPLOAD_PRICE_USDC),
      latencyMs: 0,
      detail: `paid upload ${declaredLength}B ${contentType}`,
      client: clientUA,
      internal: isInternal,
    },
    ctx
  );

  return jsonResponse({
    url: `${workerBase}/files/${key}`,
    key,
    content_type: contentType,
    file_size_bytes: declaredLength,
    tier: "paid",
    price_usdc: PAID_UPLOAD_PRICE_USDC,
    expires,
  });
}
