// Child of memory.ts: runs csv_query on a big CSV in-process (same code the
// bundle runs) and prints the peak resident memory. Usage: <csv> <query-json>
import { createServer } from "../server.js";
import path from "node:path";

const [file, queryJson] = process.argv.slice(2);
const lines: string[] = [];
const server = createServer({ send: (l) => lines.push(l), roots: [path.dirname(file)], offline: true });
const base = process.resourceUsage().maxRSS;
const t0 = Date.now();
await server.receive(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "csv_query", arguments: { path: file, ...JSON.parse(queryJson) } } }));
const res = JSON.parse(lines[0]);
const text = res.result.content[0].text;
console.log(JSON.stringify({ isError: !!res.result.isError, preview: text.slice(0, 400), maxRSS_MB: Math.round(process.resourceUsage().maxRSS / 1024), baseRSS_MB: Math.round(base / 1024), seconds: (Date.now() - t0) / 1000 }));
