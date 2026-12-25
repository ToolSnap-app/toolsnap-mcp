// Pulls the live tool/pricing/recipe registry straight from the Worker source
// (../../src/**) so the website can never drift out of sync with what the
// MCP server actually serves. Run automatically before dev/build.
//
// Tools hidden on the server (the AI document tools while AI_TOOLS_ENABLED
// is off) are left out of the site too: see site-data.mts. To publish them,
// build with AI_TOOLS_ENABLED=true, only once they are on in production.
// Without the environment variable the build reads the Worker's own value in
// wrangler.jsonc (vars.AI_TOOLS_ENABLED), so the deploy that turns the tools
// on also publishes them, and one that turns them off hides them again.
import { writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { RECIPES } from "../../src/recipes.js";
import { ADD_CREDIT_URL, CONNECTOR_RESOURCE, CONNECTOR_TOOLS, DAILY_CAP_MICRO, listConnectorTools, usd } from "../../src/mcp/connector.js";
import { getToolPrice } from "../../src/x402/middleware.js";
import { aiProviders, buildSiteData, envValue, workerVar } from "./site-data.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(__dirname, "..", "src", "data");
mkdirSync(OUT_DIR, { recursive: true });

const WRANGLER = join(__dirname, "..", "..", "wrangler.jsonc");
const aiSwitch = envValue(process.env.AI_TOOLS_ENABLED) ?? workerVar(WRANGLER, "AI_TOOLS_ENABLED");
const aiJudgeVar = envValue(process.env.AI_FIND_JUDGE) ?? workerVar(WRANGLER, "AI_FIND_JUDGE");
const buildEnv = { AI_TOOLS_ENABLED: aiSwitch, AI_FIND_JUDGE: aiJudgeVar };
const { tools, families } = buildSiteData(buildEnv);

writeFileSync(join(OUT_DIR, "tools.json"), JSON.stringify(tools, null, 2));

// For the legal pages (privacy, terms, security): which AI providers the
// deployed configuration actually uses, so they name Anthropic (and TypeSafe
// only with the Jev judge) exactly when the AI tools are on.
writeFileSync(join(OUT_DIR, "ai.json"), JSON.stringify(aiProviders(buildEnv), null, 2));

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

// The connector page (/connector): the tools, prices and limit that POST /mcp/connector serves.
writeFileSync(
  join(OUT_DIR, "connector.json"),
  JSON.stringify(
    {
      url: CONNECTOR_RESOURCE,
      addCreditUrl: ADD_CREDIT_URL,
      dailyLimit: usd(DAILY_CAP_MICRO),
      tools: listConnectorTools(buildEnv as never).map(({ name, title }) => ({
        name,
        title,
        access: CONNECTOR_TOOLS[name].access,
        price: CONNECTOR_TOOLS[name].access === "paid" ? usd(getToolPrice(name, buildEnv).prepaidMicro) : null,
      })),
    },
    null,
    2
  )
);

console.log(
  `[generate-data] ${tools.total} tools (${tools.free} free / ${tools.paid} paid), ${families.length} families, ${RECIPES.length} recipes -> site/src/data/*.json${aiSwitch ? ` (AI_TOOLS_ENABLED=${aiSwitch})` : ""}`
);
