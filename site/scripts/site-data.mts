// The website's tool data, built from the Worker source (../../src/**) so the
// site can never drift from what the MCP server serves. Pure: no files
// written here (generate-data.mts writes them), so tests can call it.
//
// Hidden tools stay hidden: the same source of truth as the server
// (isHiddenTool in src/ai/config.ts) filters the AI document tools out of
// every list, count and family unless the build turns them on explicitly with
// AI_TOOLS_ENABLED=true (the same variable the Worker reads). Default: off.
import { tools } from "../../src/tools/index.js";
import { requiresPayment, getToolPrice, estimateCogsUsdc } from "../../src/x402/middleware.js";
import { FAMILIES, CORE_TOOLS, NOTES } from "../../src/tools/catalog.js";
import { AI_TOOL_NAMES, isHiddenTool } from "../../src/ai/config.js";
import { readFileSync } from "node:fs";

// getToolPrice reads env vars for the flat-rate fallback; the three paid
// tools all have explicit overrides so this only matters as a default.
const fakeEnv = { X402_PRICE_USDC: "0.02", X402_PREPAID_PRICE_USDC: "0.01" } as any;

/**
 * A string var from the Worker's wrangler.jsonc ("vars"), so the site build
 * follows the same switch the deployed Worker reads. Lines that are comments
 * are skipped; undefined if the var is absent.
 */
export function workerVar(wranglerPath: string, name: string): string | undefined {
  const re = new RegExp(`^\\s*"${name}"\\s*:\\s*"([^"]*)"`);
  for (const line of readFileSync(wranglerPath, "utf8").split("\n")) {
    const m = re.exec(line);
    if (m) return m[1];
  }
  return undefined;
}

export interface SiteBuildEnv {
  AI_TOOLS_ENABLED?: string;
}

export function buildSiteData(env: SiteBuildEnv = {}) {
  const visible = tools.filter((t) => !isHiddenTool(t.name, env));

  const toolData = visible.map((t) => {
    const paid = requiresPayment(t.name);
    const price = paid ? getToolPrice(t.name, fakeEnv) : null;
    // The AI document tools are paid from a balance only, at one flat price
    // (review of PR #180, decisions 2 and 12): no per-call x402 price to show,
    // and not "from": the quote never changes with the document.
    const balanceOnly = AI_TOOL_NAMES.has(t.name);
    return {
      name: t.name,
      description: t.description,
      tier: paid ? ("paid" as const) : ("free" as const),
      price_usdc: price && !balanceOnly ? Number(price.payPerCallStr) : null,
      prepaid_price_usdc: price ? Number(price.prepaidStr) : null,
      balance_only: balanceOnly,
      // True for tools priced per-call from real args (e.g. media generation) —
      // the representative price above is just one example quote, not a flat
      // rate, so the site should render it as "from $X" (Fase 13.1c).
      dynamic: price && !balanceOnly ? estimateCogsUsdc(t.name, price) !== undefined : false,
      notes: NOTES[t.name] ?? null,
    };
  });

  const toolsByName = new Map(toolData.map((t) => [t.name, t]));

  const families = Object.entries(FAMILIES)
    .map(([id, fam]) => {
      const famTools = fam.tools.map((name) => toolsByName.get(name)).filter((t): t is (typeof toolData)[number] => Boolean(t));
      return {
        id,
        label: fam.label,
        oneLiner: fam.oneLiner,
        tools: famTools,
        toolCount: famTools.length,
        freeCount: famTools.filter((t) => t.tier === "free").length,
      };
    })
    // A family whose tools are all hidden (the "ai" family while the switch is off) is not shown.
    .filter((f) => f.toolCount > 0);

  return {
    tools: {
      total: toolData.length,
      free: toolData.filter((t) => t.tier === "free").length,
      paid: toolData.filter((t) => t.tier === "paid").length,
      coreCount: CORE_TOOLS.length,
      tools: toolData,
    },
    families,
  };
}
