// Child of limits.ts: runs one tool call in-process (the code the bundle runs)
// and prints the result and the peak resident memory.  Usage: <root> <tool> <args-json>
import { createServer } from "../server.js";

const [root, tool, argsJson] = process.argv.slice(2);
const lines: string[] = [];
const server = createServer({ send: (l) => lines.push(l), roots: [root], offline: true });
const t0 = Date.now();
await server.receive(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: JSON.parse(argsJson) } }));
const res = JSON.parse(lines[0]);
console.log(JSON.stringify({ isError: !!res.result.isError, text: res.result.content[0].text, maxRSS_MB: Math.round(process.resourceUsage().maxRSS / 1024), seconds: (Date.now() - t0) / 1000 }));
