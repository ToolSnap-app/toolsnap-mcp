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
import { AI_TOOL_NAMES, aiJudge, aiToolsEnabled, isHiddenTool, resolveAiText } from "../../src/ai/config.js";
import { readFileSync } from "node:fs";

// getToolPrice reads env vars for the flat-rate fallback; the three paid
// tools all have explicit overrides so this only matters as a default.
const fakeEnv = { X402_PRICE_USDC: "0.02", X402_PREPAID_PRICE_USDC: "0.01" } as any;

/** JSONC to JSON: drops // and block comments and trailing commas, never inside a string. */
export function stripJsonc(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end === -1 ? src.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  // Trailing commas before } or ] (strings are already intact, so a "," inside one is never followed by } here unquoted).
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/**
 * A top-level var from the Worker's wrangler.jsonc ("vars"), so the site build
 * follows the same configuration the deployed Worker reads. The whole file is
 * parsed (comments of both kinds and trailing commas allowed); per-environment
 * blocks (env.<name>.vars) are not read, as the deploy uses the top level.
 * undefined if the var is absent or empty.
 */
export function workerVar(wranglerPath: string, name: string): string | undefined {
  const config = JSON.parse(stripJsonc(readFileSync(wranglerPath, "utf8"))) as { vars?: Record<string, unknown> };
  const v = config.vars?.[name];
  return typeof v === "string" && v !== "" ? v : undefined;
}

/** An environment value, or undefined when it is unset or empty (an empty value never overrides wrangler.jsonc). */
export function envValue(v: string | undefined): string | undefined {
  return v === undefined || v === "" ? undefined : v;
}

export interface SiteBuildEnv {
  AI_TOOLS_ENABLED?: string;
  /** Passage judge, as in the Worker: the privacy texts name TypeSafe only with "jev". */
  AI_FIND_JUDGE?: string;
}

/** What the legal pages need: are the AI tools on, and which providers they send data to. */
export function aiProviders(env: SiteBuildEnv = {}) {
  const enabled = aiToolsEnabled(env);
  const judge = aiJudge(env);
  return { enabled, judge, anthropic: enabled, typesafe: enabled && judge === "jev" };
}

export function buildSiteData(env: SiteBuildEnv = {}) {
  const visible = tools.filter((t) => !isHiddenTool(t.name, env));
  const judge = aiJudge(env);

  const toolData = visible.map((t) => {
    const paid = requiresPayment(t.name);
    const price = paid ? getToolPrice(t.name, fakeEnv) : null;
    // The AI document tools are paid from a balance only, at one flat price
    // (review of PR #180, decisions 2 and 12): no per-call x402 price to show,
    // and not "from": the quote never changes with the document.
    const balanceOnly = AI_TOOL_NAMES.has(t.name);
    return {
      name: t.name,
      description: resolveAiText(t.description, judge),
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
        oneLiner: resolveAiText(fam.oneLiner, judge),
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
