/**
 * CORS and JSON response helpers shared by the Worker's routes. Outside
 * src/index.ts so modules such as src/upload.ts can use them without importing
 * the entry module.
 */

import { X402_EXPOSE_HEADERS } from "./x402/http-door.js";

export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, X-Api-Key, Mcp-Session-Id, Mcp-Protocol-Version, X-Admin-Key, X-ToolSnap-Internal, PAYMENT-SIGNATURE, X-PAYMENT",
  // The server assigns/echoes Mcp-Session-Id on MCP responses (see POST /mcp
  // in src/index.ts) — browser-based clients need it exposed to read the header. The
  // x402 HTTP door (/x402/tools/*) answers in PAYMENT-REQUIRED/-RESPONSE.
  "Access-Control-Expose-Headers": `Mcp-Session-Id, ${X402_EXPOSE_HEADERS}`,
};

export function withCors(response: Response): Response {
  const newHeaders = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    newHeaders.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  });
}

export function jsonResponse(data: unknown, status = 200): Response {
  return withCors(
    new Response(JSON.stringify(data, null, 2), {
      status,
      headers: { "Content-Type": "application/json" },
    })
  );
}
