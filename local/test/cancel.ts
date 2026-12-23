// notifications/cancelled (second review of PR #191, N1 and N12): a call that
// waits its turn is dropped, one not sent to the server yet is never sent (nor
// charged), and one already sent runs to its end without an answer. Stopping
// pdf_ocr itself in mid-page needs the engine: see ocr-e2e.ts.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { check, done, tmpDir } from "./_support.js";
import { basics, rpcResult, startFake, type FakeAnswer } from "./_remote.js";
import { Remote } from "../remote.js";
import { createServer } from "../server.js";

const dir = await tmpDir();
await writeFile(path.join(dir, "rows.csv"), "a,b\n" + Array.from({ length: 20_000 }, (_, i) => `${i},${i * 2}`).join("\n"));
await writeFile(path.join(dir, "doc.md"), "# Notes\n\nThe refund window is 30 days.\n");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const REMOTE_TOOLS = [
  { name: "doc_ask", description: "ask", inputSchema: { type: "object", properties: { question: { type: "string" }, pages: { type: "array" } } } },
  { name: "fetch_metadata", description: "meta", inputSchema: { type: "object", properties: {} } },
];

function start(remote?: Remote) {
  const out: any[] = [];
  const server = createServer({ send: (l) => void out.push(JSON.parse(l)), offline: !remote, remote, roots: [dir] });
  const say = (m: object) => server.receive(JSON.stringify({ jsonrpc: "2.0", ...m }));
  return {
    server,
    out,
    call: (id: string | number, name: string, args: object) => say({ id, method: "tools/call", params: { name, arguments: args } }),
    cancel: (requestId: unknown) => say({ method: "notifications/cancelled", params: { requestId, reason: "timeout" } }),
    ids: () => out.map((m) => m.id),
  };
}
const CSV = { path: "rows.csv", query: "select count(*) from data" };

// --- offline: the queue
{
  const s = start();
  const first = s.call(1, "csv_query", CSV);
  const second = s.call(2, "csv_query", CSV);
  const third = s.call("3", "doc_read", { path: "doc.md" });
  void s.cancel(2);
  void s.cancel(3); // the number: the call was made with the string "3"
  void s.cancel(99);
  await Promise.all([first, second, third]);
  check(s.ids().join() === "1,3" && s.out[1].id === "3", `a cancelled call that waited its turn gets no answer, the others do (${JSON.stringify(s.ids())})`);
  await s.call(2, "doc_read", { path: "doc.md" });
  check(s.ids().filter((i) => i === 2).length === 1, "an id that was cancelled can be used again");
  await s.cancel(1);
  await s.cancel(undefined);
  await s.server.receive(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled" }));
  await s.call(5, "doc_read", { path: "doc.md" });
  check(s.ids().includes(5), "cancelling an answered call, or nothing, changes nothing");
}

// --- online: what was not sent is not sent
{
  let slow: (() => void) | null = null;
  const fake = await startFake((b): FakeAnswer | Promise<FakeAnswer> => {
    const answer = basics(b, REMOTE_TOOLS) ?? rpcResult(b.id, { content: [{ type: "text", text: `remote:${b.params.name}` }] });
    if (b.params?.name === "fetch_metadata") return new Promise((r) => (slow = () => r(answer)));
    return answer;
  });
  const s = start(new Remote({ url: fake.url, version: "test", fetch, startupTimeoutMs: 2000 }));
  const sent = (name: string) => fake.seen.filter((x) => x.body.method === "tools/call" && x.body.params.name === name).length;

  const busy = s.call(1, "csv_query", CSV);
  const ask = s.call(2, "doc_ask", { path: "doc.md", question: "How long is the refund window?" });
  void s.cancel(2);
  await Promise.all([busy, ask]);
  check(sent("doc_ask") === 0, "a paid call cancelled while it waited behind a local one is never sent");
  check(s.ids().join() === "1", "and gets no answer");
  await s.call(3, "doc_ask", { path: "doc.md", question: "How long is the refund window?" });
  check(sent("doc_ask") === 1 && s.ids().includes(3), "the same call, not cancelled, is sent and answered");

  const flying = s.call(4, "fetch_metadata", {});
  for (let i = 0; i < 250 && !slow; i++) await wait(20);
  await s.cancel(4);
  (slow as (() => void) | null)?.();
  await flying;
  check(sent("fetch_metadata") === 1 && !s.ids().includes(4), "a call already sent runs to its end, once, without an answer");
  await fake.close();
}
done();
