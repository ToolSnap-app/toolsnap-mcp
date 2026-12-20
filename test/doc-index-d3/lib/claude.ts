// Cliente de Anthropic: lee la clave de ~/.config/orquestador/anthropic.key sin imprimirla,
// aplica el techo antes de cada llamada y apunta el coste real de `usage` después.
import Anthropic from "@anthropic-ai/sdk";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { guard, PRICE, record } from "./common.js";

export const KEY_FILE = path.join(os.homedir(), ".config/orquestador/anthropic.key");
export const hasKey = () => existsSync(KEY_FILE) && readFileSync(KEY_FILE, "utf8").trim().length > 20;
let client: Anthropic | null = null;
export function claude() {
  if (!client) {
    if (!hasKey()) throw new Error(`Falta la clave en ${KEY_FILE}`);
    client = new Anthropic({ apiKey: readFileSync(KEY_FILE, "utf8").trim(), maxRetries: 6 });
  }
  return client;
}

export function usageCost(model: string, u: any) {
  const p: any = (PRICE as any)[model];
  const inTok = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
  const long = model === "claude-haiku-5-5" && inTok > 100_000;
  return (u.input_tokens ?? 0) * (long ? p.in_long : p.in)
    + (u.cache_creation_input_tokens ?? 0) * (p.cache_write ?? p.in * 1.25)
    + (u.cache_read_input_tokens ?? 0) * (p.cache_read ?? p.in * 0.1)
    + (u.output_tokens ?? 0) * (long ? p.out_long : p.out);
}

/** Una llamada con techo previo (estimación) y apunte real. */
export async function call(step: string, params: any, estimateUsd: number, kind: "create" | "parse" = "create") {
  guard("anthropic", estimateUsd, step);
  const c = claude();
  const t0 = performance.now();
  const r: any = kind === "parse" ? await c.messages.parse(params) : await c.messages.create(params);
  const usd = usageCost(params.model, r.usage);
  record("anthropic", step, usd, { model: params.model, in: r.usage.input_tokens, cache_r: r.usage.cache_read_input_tokens ?? 0, cache_w: r.usage.cache_creation_input_tokens ?? 0, out: r.usage.output_tokens, ms: Math.round(performance.now() - t0), stop: r.stop_reason });
  return { r, usd, ms: Math.round(performance.now() - t0) };
}

/** Ejecuta fn sobre items con N en paralelo, en orden de entrada. */
export async function pool<T, U>(items: T[], n: number, fn: (x: T, i: number) => Promise<U>): Promise<U[]> {
  const out: U[] = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}
