// Pulls the live tool/pricing/recipe registry straight from the Worker source
// (../../src/**) so the website can never drift out of sync with what the
// MCP server actually serves. Run automatically before dev/build.
//
// Tools hidden on the server (the AI document tools while AI_TOOLS_ENABLED
// is off) are left out of the site too: see site-data.mts. To publish them,
// build with AI_TOOLS_ENABLED=true, only once they are on in production.
import { writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { RECIPES } from "../../src/recipes.js";
import { buildSiteData } from "./site-data.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(__dirname, "..", "src", "data");
mkdirSync(OUT_DIR, { recursive: true });

const { tools, families } = buildSiteData({ AI_TOOLS_ENABLED: process.env.AI_TOOLS_ENABLED });

writeFileSync(join(OUT_DIR, "tools.json"), JSON.stringify(tools, null, 2));

writeFileSync(join(OUT_DIR, "families.json"), JSON.stringify(families, null, 2));

writeFileSync(
  join(OUT_DIR, "recipes.json"),
  JSON.stringify(
    RECIPES.map((r) => ({
      id: r.id,
      title: r.title,
      summary: r.summary,
      audience: r.audience,
      tools: r.tools,
      est_cost: r.est_cost,
      prompt: r.prompt,
    })),
    null,
    2
  )
);

console.log(
  `[generate-data] ${tools.total} tools (${tools.free} free / ${tools.paid} paid), ${families.length} families, ${RECIPES.length} recipes -> site/src/data/*.json${process.env.AI_TOOLS_ENABLED ? ` (AI_TOOLS_ENABLED=${process.env.AI_TOOLS_ENABLED})` : ""}`
);
