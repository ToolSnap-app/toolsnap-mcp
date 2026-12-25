/**
 * The `toolsnap` skill has one version number in three places: the live
 * /SKILL.md, the copy in skills/toolsnap/SKILL.md (vendored by the plugins) and
 * `latest_skill_version` in tool_catalog(). An installed skill compares its own
 * version with the last one to tell its user about an update, so a number left
 * behind means a false notice, or none. It also checks that neither text tells
 * the agent to replace the skill or write to memory without the user.
 *
 * Run:  npx tsx test/skill-version.ts
 */
import { readFileSync } from "node:fs";
import type { Env } from "../src/index.js";
import { toolCatalogTool } from "../src/tools/tool-catalog.js";
import { SKILL_VERSION } from "../src/skill-version.js";

let failures = 0;
function assert(cond: boolean, msg: string) {
  console.log(`${cond ? "ok" : "FAIL"} - ${msg}`);
  if (!cond) failures++;
}

const env = {
  X402_PRICE_USDC: "0.02",
  X402_PREPAID_PRICE_USDC: "0.015",
  X402_MIN_DEPOSIT_USDC: "0.50",
} as unknown as Env;
const versionOf = (md: string) => /^version:\s*(\S+)$/m.exec(md)?.[1];

// src/index.ts imports .html files that only wrangler can load, so the live text
// is read from the template in its source.
const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
const template = /function buildSkillMd[\s\S]*?return `(---[\s\S]*?[^\\])`;/.exec(source)?.[1] ?? "";
const live = template.replaceAll("${SKILL_VERSION}", SKILL_VERSION);
const repo = readFileSync(new URL("../skills/toolsnap/SKILL.md", import.meta.url), "utf8");
const overview = JSON.parse(String(await toolCatalogTool.runWithEnv!({}, env)));

assert(/^\d+\.\d+\.\d+$/.test(SKILL_VERSION), `SKILL_VERSION is a plain x.y.z (${SKILL_VERSION})`);
assert(template.includes("version: ${SKILL_VERSION}"), "live /SKILL.md takes its version from SKILL_VERSION");
assert(versionOf(live) === SKILL_VERSION, `live /SKILL.md: ${versionOf(live)}`);
assert(versionOf(repo) === SKILL_VERSION, `skills/toolsnap/SKILL.md: ${versionOf(repo)}`);
assert(overview.latest_skill_version === SKILL_VERSION, `tool_catalog(): ${overview.latest_skill_version}`);

for (const [name, md] of [["live", live], ["repo", repo]] as const) {
  const flat = md.replace(/[\s>]+/g, " ");
  assert(flat.includes("latest_skill_version") && /ask whether they want to update/.test(flat), `${name}: tells the user and asks before updating`);
  assert(!/replace (it|this file) with (it|this file)/.test(flat), `${name}: no instruction to replace itself`);
  assert(/save it only if they approve/.test(flat), `${name}: memory only with the user's approval`);
  assert(/pass through ToolSnap's server/.test(flat) && /ask your user first/.test(flat), `${name}: credentials need the user's permission`);
}

console.log(failures === 0 ? "\nAll skill version tests passed." : `\n${failures} failure(s).`);
process.exit(failures === 0 ? 0 : 1);
