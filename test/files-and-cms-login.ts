/**
 * GET /files/<key> response headers and the CMS login popup.
 *
 * Pure logic: no network, no R2, no browser. The popup's script is run in a
 * node:vm context with a stand-in for `window`.
 *
 * Run:  npx tsx test/files-and-cms-login.ts
 */

import vm from "node:vm";
import { handleCmsAuthCallback, handleCmsAuthStart } from "../src/cms-auth.js";
import { serveStoredFile } from "../src/files.js";
import { UPLOAD_ALLOWED_TYPES } from "../src/upload.js";

let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) console.log(`  OK   ${msg}`);
  else {
    console.error(`  FAIL ${msg}`);
    failures++;
  }
}

console.log("/files/: every accepted upload type");
const serve = (contentType?: string) =>
  serveStoredFile({ body: new Response("x").body as ReadableStream, httpMetadata: contentType ? { contentType } : undefined });
const images = ["image/jpeg", "image/jpg", "image/png", "image/webp", "image/gif"];
for (const type of [...Object.keys(UPLOAD_ALLOWED_TYPES), "TEXT/HTML; charset=utf-8", "image/svg+xml", "application/xhtml+xml", "text/javascript", undefined]) {
  const h = serve(type).headers;
  const sent = h.get("content-type") ?? "";
  const markup = /html|xml|svg|javascript/i.test(type ?? "");
  assert(h.get("x-content-type-options") === "nosniff", `${type}: nosniff`);
  assert(h.get("content-security-policy") === "default-src 'none'; sandbox", `${type}: content security policy`);
  assert(h.get("content-disposition") === (images.includes(type ?? "") ? "inline" : "attachment"), `${type}: ${h.get("content-disposition")}`);
  assert(markup ? sent === "text/plain; charset=utf-8" : sent === (type ?? "application/octet-stream"), `${type}: sent as ${sent}`);
  assert(h.get("access-control-allow-origin") === "*", `${type}: still readable from other sites`);
}
assert((await serve("text/csv").text()) === "x", "the bytes are sent unchanged");

console.log("CMS login popup");
const ORIGIN = "https://mcp.toolsnap.app";
const env = { GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "secret" };
const TOKEN = "made-up-token";

type Listener = (e: { origin: string; source: unknown; data?: unknown }) => void;
async function popup(html: string) {
  const sent: { data: string; target: string }[] = [];
  const listeners = new Set<Listener>();
  const opener = { postMessage: (data: string, target: string) => void sent.push({ data, target }) };
  const window = {
    opener,
    addEventListener: (_: string, l: Listener) => void listeners.add(l),
    removeEventListener: (_: string, l: Listener) => void listeners.delete(l),
  };
  const script = /<script>([\s\S]*?)<\/script>/.exec(html);
  if (!script) throw new Error("no script in the popup");
  vm.runInNewContext(script[1], { window });
  return { sent, opener, answer: (origin: string, source: unknown) => [...listeners].forEach((l) => l({ origin, source })) };
}

const realFetch = globalThis.fetch;
globalThis.fetch = (async () => Response.json({ access_token: TOKEN })) as typeof fetch;
try {
  const start = handleCmsAuthStart(new Request(`${ORIGIN}/admin/auth`), env);
  const state = new URL(start.headers.get("location") ?? "").searchParams.get("state");
  const finish = async (query: string, cookie = `cms_oauth_state=${state}`) =>
    (await handleCmsAuthCallback(new Request(`${ORIGIN}/admin/callback?${query}`, { headers: { cookie } }), env)).text();

  const ok = await popup(await finish(`code=c&state=${state}`));
  assert(ok.sent.length === 1 && ok.sent[0].data === "authorizing:github" && ok.sent[0].target === ORIGIN, "announces itself to the CMS origin only");
  ok.answer("https://other.example", ok.opener);
  assert(ok.sent.length === 1, "an answer from another origin gets nothing");
  ok.answer(ORIGIN, {});
  assert(ok.sent.length === 1, "an answer from a window that is not the opener gets nothing");
  ok.answer(ORIGIN, ok.opener);
  assert(ok.sent.length === 2, "the CMS tab still gets its answer after those");
  assert(ok.sent[1]?.target === ORIGIN, "the result is addressed to the CMS origin");
  assert(ok.sent[1]?.data === `authorization:github:success:${JSON.stringify({ token: TOKEN, provider: "github" })}`, "in the format Decap expects");
  ok.answer(ORIGIN, ok.opener);
  assert(ok.sent.length === 2, "and only once");

  const bad = await popup(await finish("code=c&state=another"));
  bad.answer(ORIGIN, bad.opener);
  assert(bad.sent[1]?.target === ORIGIN && bad.sent[1].data.startsWith("authorization:github:error:"), "an error reaches the CMS tab the same way");
} finally {
  globalThis.fetch = realFetch;
}

console.log(failures === 0 ? "\nAll passed" : `\n${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
