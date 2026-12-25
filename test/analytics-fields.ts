/**
 * Los campos de texto de un evento se guardan normalizados (src/analytics/fields.ts):
 * longitudes acotadas, nombre de tool del catalogo o etiqueta fija, e
 * identificadores del servidor intactos.
 *
 * Run: npx tsx test/analytics-fields.ts
 */
import "./_support/text-modules.js";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeSqliteD1 } from "./_support/sqlite-d1.js";
import { writeEvent, type AnalyticsEvent } from "../src/analytics/logger.js";
import { FIELD_MAX, isKnownToolName, UNKNOWN_TOOL } from "../src/analytics/fields.js";
import { persistSessionClient } from "../src/analytics/surface.js";
import { findBrokenTools } from "../src/alerts/health.js";
import { classifyToolError } from "../src/alerts/error-classification.js";
import { getDashboardData } from "../src/analytics/queries.js";
import { handleMcpRequest } from "../src/mcp/server.js";
import { tools } from "../src/tools/index.js";
import type { Env } from "../src/index.js";

let failures = 0;
function check(cond: boolean, msg: string): void {
  console.log(`  ${cond ? "✓" : "✗"}  ${msg}`);
  if (!cond) failures++;
}

// Nada de esta prueba sale a la red: se cuentan los intentos.
const sent: string[] = [];
globalThis.fetch = (async (url: unknown) => {
  sent.push(String(url));
  return new Response(JSON.stringify({ ok: true }));
}) as typeof fetch;
const logged: string[] = [];
console.error = (...a: unknown[]) => void logged.push(a.map(String).join(" "));

const d1 = makeSqliteD1();
const kv = new Map<string, string>();
const kvNs = {
  get: async (k: string) => kv.get(k) ?? null,
  put: async (k: string, v: string) => void kv.set(k, v),
  delete: async (k: string) => void kv.delete(k),
} as unknown as KVNamespace;
const env = { PREPAID_DB: d1.db, X402_NONCES: kvNs, TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "1" } as unknown as Env;

type Row = Record<"tool_name" | "payer" | "client" | "client_name" | "client_version" | "session_id" | "detail" | "payment_type", string | null>;
const lastRow = () => d1.sqlite.prepare("SELECT * FROM analytics_events ORDER BY rowid DESC LIMIT 1").get() as unknown as Row;

async function run(fn: (ctx: ExecutionContext) => unknown): Promise<void> {
  const waits: Promise<unknown>[] = [];
  await fn({ waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException() {} } as unknown as ExecutionContext);
  await Promise.allSettled(waits);
}

const call = (name: string, args: Record<string, unknown> = {}, session = "") =>
  run((ctx) =>
    handleMcpRequest(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      env, false, ctx, "test-client", session, false, null, null, "203.0.113.9"
    )
  );

const write = async (e: Partial<AnalyticsEvent>): Promise<Row> => {
  await run((ctx) => writeEvent(env, { toolName: "uuid_generate", paymentType: "free_tool", payer: "anon", revenueUsdc: 0, latencyMs: 0, ...e }, ctx));
  return lastRow();
};

console.log("Nombre de tool");
await call("x".repeat(1_000_000));
let row = lastRow();
check(row.tool_name === UNKNOWN_TOOL, "un nombre fuera del catalogo se guarda con la etiqueta fija");
check(JSON.stringify(row).length < 2_000, `fila corta (${JSON.stringify(row).length} caracteres)`);
check(logged.every((l) => l.length < 2_000), "la linea del log tambien es corta");

await call("uuid_generate");
row = lastRow();
check(row.tool_name === "uuid_generate" && row.payment_type === "free_tool", "una tool del catalogo conserva su nombre");

for (const name of ["constructor", "__proto__", "toString"]) {
  await call(name, {}, "session-a");
  check(lastRow().tool_name === UNKNOWN_TOOL, `"${name}" no es una tool`);
}
for (const t of tools) check(isKnownToolName(t.name) && t.name.length <= FIELD_MAX.toolName, `registro: ${t.name}`);

// Una etiqueta nueva del servidor que no este en la lista se guardaria como desconocida.
const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const labels = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .filter((f) => f.endsWith(".ts"))
  .flatMap((f) => [...readFileSync(join(SRC, f), "utf8").matchAll(/\btoolName: "([^"]+)"/g)].map((m) => m[1]));
check(labels.length > 0 && labels.every(isKnownToolName), `etiquetas escritas en src/: ${[...new Set(labels)].join(", ")}`);

console.log("Resto de campos");
const long = "y".repeat(1_000_000);
row = await write({ payer: long, client: long, clientName: long, clientVersion: long, sessionId: long, detail: long });
check(row.payer!.length === FIELD_MAX.payer, "payer acotado");
check(row.client!.length === FIELD_MAX.client, "client acotado");
check(row.client_name!.length === FIELD_MAX.clientName, "client_name acotado");
check(row.client_version!.length === FIELD_MAX.clientVersion, "client_version acotado");
check(row.session_id!.length === FIELD_MAX.sessionId, "session_id acotado");
check(row.detail!.length === 500, "detail acotado");

row = await write({ clientName: { a: 1 } as unknown as string, clientVersion: 3 as unknown as string });
check(row.client_name === null && row.client_version === null, "lo que no es texto queda en null");

const uuid = "123e4567-e89b-42d3-a456-426614174000";
for (const payer of [`0x${"aB".repeat(20)}`, "anon", "anon:1c04c4c8b1d7", "admin", "key:0a1b2c3d", `oauth:${uuid}`, `account:${uuid}`]) {
  check((await write({ payer })).payer === payer, `payer intacto: ${payer}`);
}
row = await write({ clientName: "claude-ai (via mcp-remote 0.1.37)", clientVersion: "0.1.0", sessionId: `connector:${uuid}`, client: "BrickBlueBot/0.1 (+https://brick.blue/bot)" });
check(row.client_name === "claude-ai (via mcp-remote 0.1.37)" && row.client_version === "0.1.0", "cliente intacto");
check(row.session_id === `connector:${uuid}` && row.client === "BrickBlueBot/0.1 (+https://brick.blue/bot)", "sesion y User-Agent intactos");

kv.clear();
await persistSessionClient(kvNs, "s1", { name: long, version: long });
check([...kv.values()].every((v) => v.length < 300) && kv.size === 1, "el cliente de la sesion se guarda acotado");

console.log("Alertas y panel");
kv.clear();
sent.length = 0;
check(classifyToolError("Tool not found: runWithEnv") === "caller", "una tool inexistente es siempre error del llamante");
await call("runWithEnv");
check(sent.length === 0 && kv.size === 0, "y no genera aviso");
check(classifyToolError("json_query is env-aware and must be called via runWithEnv") === "internal", "un cableado roto sigue siendo nuestro");

d1.sqlite
  .prepare("INSERT INTO analytics_events (ts, tool_name, payment_type, payer, revenue_usdc, latency_ms, session_id, internal) VALUES (?, 'constructor', 'tool_error', 'anon', 0, 0, 's', 0)")
  .run(Date.now());
const missing = Array.from({ length: 12 }, (_, i) => ({
  tool_name: UNKNOWN_TOOL, payment_type: "tool_error", detail: `Tool not found: t${i}`, client_name: `agent-${i}`, client: null, payer: `anon:${i}`,
}));
check(findBrokenTools(missing).length === 0, "la etiqueta fija no cuenta como tool rota");

let panel = "ok";
try {
  await getDashboardData(d1.db, false);
} catch (err) {
  panel = String(err);
}
check(panel === "ok", `el panel se calcula con nombres fuera del catalogo (${panel})`);

console.log(failures ? `\n${failures} fallos` : "\nTodo correcto");
process.exit(failures ? 1 : 0);
