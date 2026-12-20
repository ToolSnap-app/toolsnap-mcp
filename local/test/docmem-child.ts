// Child process for review179.ts (finding D): N doc_ask calls at once on a big
// local text, against a remote that answers at once. Prints the peak RSS (MB).
// argv: <N> <root> <file>
import { Remote } from "../remote.js";
import { createServer } from "../server.js";
import { basics, rpcResult, startFake } from "./_remote.js";

const [n, root, file] = process.argv.slice(2);
const fake = await startFake((b) => basics(b) ?? rpcResult(b.id, { content: [{ type: "text", text: "ok" }] }));
const s = createServer({ send: () => {}, offline: false, remote: new Remote({ url: fake.url, version: "t", fetch }), roots: [root] });
let peak = 0;
const iv = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 10);
await Promise.all(Array.from({ length: Number(n) }, (_, i) => s.receive(JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "doc_ask", arguments: { path: file, question: "alpha" } } }))));
clearInterval(iv);
await fake.close();
process.stdout.write(`${Math.round(peak / 1e6)}\n`);
process.exit(0);
