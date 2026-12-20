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
import { buildSiteData } from "../site/scripts/site-data.mjs";
import { AI_TOOL_NAMES, isHiddenTool } from "../src/ai/config.js";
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
}

console.log(failures === 0 ? "\nAll site data tests passed." : `\n${failures} failure(s).`);
process.exit(failures === 0 ? 0 : 1);
