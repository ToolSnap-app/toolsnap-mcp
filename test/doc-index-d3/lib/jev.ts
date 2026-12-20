// Lanza lotes a Jev con jev_batch.py (la clave la lee el cliente `jev`, nunca pasa por aquí),
// con techo de gasto antes y apunte en el libro de cuentas después.
import { execFileSync } from "node:child_process";
import { approxTokens, guard, PRICE, R, record } from "./common.js";

export type JevTask = { id: string | number; state: string; questions: Record<string, unknown> };
export type JevResult = { id: string | number; ok: boolean; status: number; ms: number; input_tokens?: number; answers?: any; retries: number; statuses?: number[]; error?: string };

export function runJev(tasks: JevTask[], step: string, workers = 60, chunk = 600) {
  const est = tasks.reduce((s, t) => s + approxTokens(t.state) + 170 * Object.keys(t.questions).length + 120, 0) * PRICE.jev_in;
  guard("jev", est, step);
  const out: JevResult[] = []; let wall = 0, tokens = 0;
  for (let i = 0; i < tasks.length; i += chunk) {
    const part = tasks.slice(i, i + chunk);
    const raw = execFileSync("python3", [R("lib/jev_batch.py"), "--workers", String(workers)], { input: part.map((t) => JSON.stringify(t)).join("\n"), maxBuffer: 256 << 20 }).toString();
    const rows = raw.trim().split("\n").map((l) => JSON.parse(l));
    const b = rows.find((r) => r._batch); wall += b.wall_ms;
    const res = rows.filter((r) => !r._batch) as JevResult[];
    const tk = res.reduce((s, r) => s + (r.input_tokens ?? 0), 0); tokens += tk;
    record("jev", step, tk * PRICE.jev_in, { calls: res.length, input_tokens: tk, wall_ms: b.wall_ms, failed: res.filter((r) => !r.ok).length });
    out.push(...res);
    process.stderr.write(`  ${step}: ${Math.min(i + chunk, tasks.length)}/${tasks.length} (${b.wall_ms} ms)\n`);
  }
  const statuses = out.flatMap((r) => r.statuses ?? []);
  return { results: out, wall_ms: wall, input_tokens: tokens, usd: +(tokens * PRICE.jev_in).toFixed(5),
    calls: out.length, failed: out.filter((r) => !r.ok).length, retries: out.reduce((s, r) => s + r.retries, 0),
    status_429: statuses.filter((s) => s === 429).length, statuses_seen: [...new Set(statuses)] };
}
