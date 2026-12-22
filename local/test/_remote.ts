// A simulated ToolSnap server for the companion's tests: streamable HTTP with
// JSON answers, recording every request. It checks the `pages` contract of
// the document tools (phase 4) and answers payments like the real server.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { verifyTypedData } from "viem";

export interface Seen {
  headers: http.IncomingHttpHeaders;
  body: any;
  raw: string;
}

export const PRICE_MICRO = "10000";
/** A payment address used only by the tests, injected into the companion's allow list. */
export const TEST_PAY_TO = "0x1111111111111111111111111111111111111111";

/** What the real server asks: Base, USDC, a payTo (here the test address). */
export const ACCEPT = {
  scheme: "exact",
  network: "eip155:8453",
  amount: PRICE_MICRO,
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  payTo: TEST_PAY_TO,
  maxTimeoutSeconds: 300,
  extra: { name: "USD Coin", version: "2" },
};

const TOOLS = [
  { name: "tool_catalog", description: "catalog", inputSchema: { type: "object", properties: {} } },
  { name: "use_tool", description: "wrapper", inputSchema: { type: "object", properties: { name: { type: "string" }, args: { type: "object" } }, required: ["name"] } },
  { name: "fetch_extract", description: "fetch", inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } },
  { name: "pdf_text_extract", description: "REMOTE COPY, must not win", inputSchema: { type: "object", properties: { url: { type: "string" } } } },
  { name: "doc_ask", description: "ask", inputSchema: { type: "object", properties: { question: { type: "string" }, pages: { type: "array" } }, required: ["question", "pages"] } },
  { name: "paid_tool", description: "paid", inputSchema: { type: "object", properties: {} } },
];

function shapeError(args: any): string | null {
  if ("path" in args) return "path must not reach the server";
  if (!Array.isArray(args.pages)) return "pages must be an array";
  let last = 0;
  for (const p of args.pages) {
    if (!p || typeof p !== "object" || Object.keys(p).sort().join() !== "page,text") return "each entry is exactly {page, text}";
    if (!Number.isInteger(p.page) || p.page < 1) return "page is an integer from 1";
    if (typeof p.text !== "string") return "text is a string";
    if (p.page <= last) return "pages are in increasing order";
    last = p.page;
  }
  return null;
}

const result = (id: unknown, r: unknown) => ({ jsonrpc: "2.0", id, result: r });
const txt = (t: string, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

async function runTool(name: string, args: any, meta: any, headers: http.IncomingHttpHeaders): Promise<any> {
  if (["doc_ask", "doc_find", "doc_extract"].includes(name)) {
    const bad = shapeError(args);
    if (bad) return { result: txt(`bad shape: ${bad}`, true) };
    return { result: txt(`${name} got ${args.pages.length} pages: ${args.pages.map((p: any) => p.page).join(",")}`) };
  }
  if (name === "old_tool") return { error: { code: -32000, message: "Update required", data: { code: "client_too_old", min_version: "9.9.9" } } };
  if (name === "old_result") return { result: { ...txt("Update required", true), structuredContent: { code: "client_too_old", min_version: "2.0.0" } } };
  if (name === "paid_tool") {
    if (headers.authorization) return { result: { ...txt("charged to the API key"), _meta: { "x402/payment-response": { success: true, api_key: true, charged_usdc: "0.01" } } } };
    const pay = meta?.["x402/payment"];
    if (pay) {
      const a = pay.payload.authorization;
      const valid = await verifyTypedData({
        address: a.from,
        domain: { name: ACCEPT.extra.name, version: ACCEPT.extra.version, chainId: 8453, verifyingContract: ACCEPT.asset as `0x${string}` },
        types: {
          TransferWithAuthorization: [
            { name: "from", type: "address" },
            { name: "to", type: "address" },
            { name: "value", type: "uint256" },
            { name: "validAfter", type: "uint256" },
            { name: "validBefore", type: "uint256" },
            { name: "nonce", type: "bytes32" },
          ],
        },
        primaryType: "TransferWithAuthorization",
        message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce },
        signature: pay.payload.signature,
      });
      const validFor = Number(a.validBefore) - Number(a.validAfter);
      const good = valid && a.value === PRICE_MICRO && a.to === ACCEPT.payTo && validFor <= 610;
      return { result: txt(good ? `paid by wallet, signature valid for ${validFor} s` : "bad signature", !good) };
    }
    return { result: { ...txt("Payment required: 0.01 USDC", true), structuredContent: { x402Version: 2, resource: { url: "mcp://tool/paid_tool" }, accepts: [ACCEPT] } } };
  }
  if (name === "pricing") {
    return { result: txt(JSON.stringify({ tools: [{ name: "paid_tool", tier: "paid", price_usdc: 0.02, prepaid_price_usdc: 0.01 }, { name: "dear_tool", tier: "paid", price_usdc: 0.8, prepaid_price_usdc: 0.5 }, { name: "fetch_extract", tier: "free" }] })) };
  }
  if (name === "dear_tool") return { result: { ...txt("dear tool ran"), _meta: { "x402/payment-response": { success: true, charged_usdc: "0.5" } } } };
  if (name === "expensive_tool") {
    return { result: { ...txt("Payment required", true), structuredContent: { x402Version: 2, accepts: [{ ...ACCEPT, amount: "5000000" }] } } };
  }
  return { result: txt(`remote:${name} ${JSON.stringify(args)}`) };
}

export async function startRemote(): Promise<{ url: string; seen: Seen[]; calls: () => { name: string; args: any; meta: any }[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      const body = JSON.parse(raw);
      seen.push({ headers: req.headers, body, raw });
      const head = { "Content-Type": "application/json", "Mcp-Session-Id": "sess-fake-1" };
      if (body.id === undefined) {
        res.writeHead(202, head).end();
        return;
      }
      let out: any;
      if (body.method === "initialize") out = result(body.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
      else if (body.method === "tools/list") out = result(body.id, { tools: TOOLS });
      else if (body.method === "tools/call") {
        let { name, arguments: args = {}, _meta: meta } = body.params;
        if (name === "use_tool") {
          name = args.name;
          args = args.args ?? {};
        }
        const r = await runTool(name, args, meta, req.headers);
        out = r.error ? { jsonrpc: "2.0", id: body.id, error: r.error } : result(body.id, r.result);
      } else out = { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } };
      res.writeHead(200, head).end(JSON.stringify(out));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    seen,
    calls: () =>
      seen
        .filter((s) => s.body.method === "tools/call")
        .map((s) => ({ name: s.body.params.name, args: s.body.params.arguments, meta: s.body.params._meta })),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** A PDF with one line of text per page. */
export function pdfWithPages(lines: string[]): Uint8Array {
  const n = lines.length;
  const objs: string[] = [];
  const pageIds = lines.map((_, i) => 3 + i * 2);
  objs[1] = `<< /Type /Catalog /Pages 2 0 R >>`;
  objs[2] = `<< /Type /Pages /Kids [${pageIds.map((p) => `${p} 0 R`).join(" ")}] /Count ${n} >>`;
  const font = 3 + n * 2;
  lines.forEach((line, i) => {
    const content = `BT /F1 12 Tf 10 100 Td (${line}) Tj ET`;
    objs[3 + i * 2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents ${4 + i * 2} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`;
    objs[4 + i * 2] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
  });
  objs[font] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`;
  let out = "%PDF-1.4\n";
  for (let i = 1; i < objs.length; i++) out += `${i} 0 obj\n${objs[i]}\nendobj\n`;
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\n%%EOF`;
  return new TextEncoder().encode(out);
}

/**
 * A bare fake server for the review tests: `handle` answers each JSON-RPC
 * request (`null` for a notification's 202), or says to hang, to drop the
 * connection, or to answer with a given status and headers.
 */
export type FakeAnswer = { json?: unknown; body?: string; status?: number; headers?: Record<string, string> } | "hang" | "drop";
export async function startFake(handle: (body: any, req: http.IncomingMessage) => FakeAnswer | Promise<FakeAnswer>) {
  const seen: Seen[] = [];
  const hanging: http.ServerResponse[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      let body: any = null;
      try {
        body = JSON.parse(raw);
      } catch {
        /* not JSON */
      }
      seen.push({ headers: req.headers, body, raw });
      const a = await handle(body, req);
      if (a === "hang") return void hanging.push(res);
      if (a === "drop") return void req.socket.destroy();
      if (a.json === undefined) return void res.writeHead(a.status ?? 202, a.headers).end(a.body);
      res.writeHead(a.status ?? 200, { "Content-Type": "application/json", ...a.headers }).end(JSON.stringify(a.json));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    port,
    seen,
    calls: () => seen.filter((s) => s.body?.method === "tools/call").map((s) => ({ name: s.body.params.name, args: s.body.params.arguments, meta: s.body.params._meta })),
    close: () =>
      new Promise<void>((r) => {
        for (const h of hanging) h.destroy();
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}

/** The usual answers: initialize, tools/list (given tools), a notification's 202. */
export function basics(body: any, tools: unknown[] = []): FakeAnswer | null {
  if (!body || body.id === undefined) return {};
  if (body.method === "initialize") return { json: { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } }, headers: { "Mcp-Session-Id": "s1" } };
  if (body.method === "tools/list") return { json: { jsonrpc: "2.0", id: body.id, result: { tools } } };
  return null;
}
export const rpcResult = (id: unknown, result: unknown): FakeAnswer => ({ json: { jsonrpc: "2.0", id, result } });
