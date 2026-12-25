/**
 * The public website must not list tools the server hides. After PR #180 the
 * site generator dumped the raw tool registry, so /tools and /pricing showed
 * doc_find, doc_ask and doc_extract while AI_TOOLS_ENABLED was off. This test
 * fails if any hidden tool reaches the generated site data — lists, counts or
 * families — with the switch off, and checks they appear only when the build
 * turns it on explicitly.
 *
 * Run: npx tsx test/site-data-hidden-tools.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aiProviders, buildSiteData, envValue, workerVar } from "../site/scripts/site-data.mjs";
import { AI_TOOL_NAMES, hasAiMark, isHiddenTool } from "../src/ai/config.js";
import { tools as registry } from "../src/tools/index.js";
import { requiresPayment } from "../src/x402/middleware.js";

let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) console.log(`  OK   ${msg}`);
  else {
    console.error(`  FAIL ${msg}`);
    failures++;
  }
}

const hidden = registry.filter((t) => isHiddenTool(t.name, {})).map((t) => t.name);
const visible = registry.filter((t) => !isHiddenTool(t.name, {}));

console.log("Switch off (default build)");
for (const env of [{}, { AI_TOOLS_ENABLED: undefined }, { AI_TOOLS_ENABLED: "" }, { AI_TOOLS_ENABLED: "false" }]) {
  const data = buildSiteData(env);
  const dump = JSON.stringify(data);
  const label = JSON.stringify(env);
  assert(hidden.length === 3 && hidden.every((n) => AI_TOOL_NAMES.has(n)), `${label}: the three AI tools are the hidden ones`);
  assert(!hidden.some((n) => dump.includes(`"${n}"`)), `${label}: no hidden tool name anywhere in tools.json or families.json`);
  assert(data.tools.total === visible.length && data.tools.tools.length === visible.length, `${label}: total counts only visible tools (${data.tools.total})`);
  assert(
    data.tools.free === visible.filter((t) => !requiresPayment(t.name)).length && data.tools.paid === visible.filter((t) => requiresPayment(t.name)).length,
    `${label}: free (${data.tools.free}) and paid (${data.tools.paid}) count only visible tools`
  );
  assert(!data.families.some((f) => f.id === "ai") && data.families.every((f) => f.toolCount === f.tools.length && f.toolCount > 0), `${label}: no "ai" family, and every family's toolCount matches its visible tools`);
}

console.log("Switch on, explicitly at build time");
for (const v of ["true", "1"]) {
  const data = buildSiteData({ AI_TOOLS_ENABLED: v });
  const names = data.tools.tools.map((t) => t.name);
  assert(hidden.every((n) => names.includes(n)) && data.tools.total === registry.length, `AI_TOOLS_ENABLED=${v}: the three appear and total is ${registry.length}`);
  assert(data.families.some((f) => f.id === "ai" && f.toolCount === 3), `AI_TOOLS_ENABLED=${v}: the "ai" family appears with 3 tools`);
  // Balance-only price (review of PR #180, decision 12): no per-call x402
  // price, not "from", only the balance price of 0.015.
  const ai = data.tools.tools.filter((t) => AI_TOOL_NAMES.has(t.name));
  assert(
    ai.length === 3 && ai.every((t) => t.balance_only && t.price_usdc === null && t.prepaid_price_usdc === 0.015 && !t.dynamic),
    `AI_TOOLS_ENABLED=${v}: the AI tools show only the balance price (0.015), no per-call price, not "from"`
  );
  assert(data.tools.tools.filter((t) => !AI_TOOL_NAMES.has(t.name)).every((t) => !t.balance_only), `AI_TOOLS_ENABLED=${v}: no other tool is marked balance-only`);
}

console.log("The build follows the Worker's switch in wrangler.jsonc");
{
  const dir = mkdtempSync(join(tmpdir(), "site-data-"));
  const file = join(dir, "wrangler.jsonc");
  writeFileSync(file, `{\n  "vars": {\n    // "AI_TOOLS_ENABLED": "false",\n    "X": "1",\n    "AI_TOOLS_ENABLED": "true"\n  }\n}\n`);
  assert(workerVar(file, "AI_TOOLS_ENABLED") === "true", "a commented-out line is skipped; the real value is read");
  writeFileSync(file, `{\n  "vars": {\n    "X": "1"\n  }\n}\n`);
  assert(workerVar(file, "AI_TOOLS_ENABLED") === undefined, "absent var: undefined (the build stays off)");
  writeFileSync(file, `{\n  /* "vars": { "AI_TOOLS_ENABLED": "false" } */\n  "url": "https://example.com/a//b", // a // inside a string is not a comment\n  "vars": {\n    "AI_TOOLS_ENABLED": "true", /* block */\n    "AI_FIND_JUDGE": "haiku",\n  },\n  "env": { "staging": { "vars": { "AI_TOOLS_ENABLED": "false" } } },\n}\n`);
  assert(workerVar(file, "AI_TOOLS_ENABLED") === "true" && workerVar(file, "AI_FIND_JUDGE") === "haiku", "whole-file JSONC parse: block comments, // inside strings, trailing commas, env.<name>.vars ignored");
  writeFileSync(file, `{ "vars": { "AI_TOOLS_ENABLED": "" } }`);
  assert(workerVar(file, "AI_TOOLS_ENABLED") === undefined, "an empty var counts as absent");
  assert(envValue("") === undefined && envValue(undefined) === undefined && envValue("true") === "true", "an empty environment value never overrides wrangler.jsonc");
  rmSync(dir, { recursive: true, force: true });
  const repo = join(import.meta.dirname, "..", "wrangler.jsonc");
  const real = workerVar(repo, "AI_TOOLS_ENABLED");
  assert(real === undefined || real === "true" || real === "false", `the repo's wrangler.jsonc parses and its switch is readable (${real}, judge ${workerVar(repo, "AI_FIND_JUDGE")})`);
}

console.log("Site texts and legal-page data follow the judge (review of PR #184)");
for (const judge of ["jev", "haiku"] as const) {
  const env = { AI_TOOLS_ENABLED: "true", AI_FIND_JUDGE: judge };
  const data = buildSiteData(env);
  const dump = JSON.stringify(data);
  assert(!hasAiMark(dump), `${judge}: no unresolved {{ai:…}} mark in tools.json or families.json`);
  const desc = (n: string) => data.tools.tools.find((t) => t.name === n)!.description;
  assert(/TypeSafe/.test(desc("doc_find")) === (judge === "jev") && /TypeSafe/.test(desc("doc_ask")) === (judge === "jev") && !/TypeSafe/.test(desc("doc_extract")), `${judge}: site descriptions name TypeSafe only with Jev, never for doc_extract`);
  const p = aiProviders(env);
  assert(p.enabled && p.anthropic && p.typesafe === (judge === "jev"), `${judge}: legal pages get anthropic=true, typesafe=${judge === "jev"}`);
}
{
  const p = aiProviders({});
  assert(!p.enabled && !p.anthropic && !p.typesafe, "off: legal pages name no AI document provider");
}

console.log(failures === 0 ? "\nAll site data tests passed." : `\n${failures} failure(s).`);
process.exit(failures === 0 ? 0 : 1);
