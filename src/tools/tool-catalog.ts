import type { McpTool } from "../mcp/types.js";
import type { Env } from "../index.js";
import { FAMILIES, NOTES } from "./catalog.js";
import { annotationsFor } from "./annotations.js";
import { requiresPayment, getToolPrice } from "../x402/middleware.js";
import { SKILL_VERSION } from "../skill-version.js";
import { isHiddenTool, AI_TOOL_NAMES, aiJudge, resolveAiText } from "../ai/config.js";

const HANDLED_AT_SERVER =
  "tool_catalog is env-aware and handled by the server dispatcher (runWithEnv); it must not be run directly.";

type ToolPriceShape = "free" | { payPerCall: string; prepaid: string } | { balanceOnly: string; note: string };

function priceFor(name: string, env: Env): ToolPriceShape {
  if (!requiresPayment(name)) return "free";
  const p = getToolPrice(name, env);
  // The AI document tools are paid from a balance only (review of PR #180, decision 12).
  if (AI_TOOL_NAMES.has(name)) {
    return { balanceOnly: `$${p.prepaidStr}`, note: "Balance only: API key, OAuth or prepaid deposit; per-call x402 is not accepted." };
  }
  return { payPerCall: `$${p.payPerCallStr}`, prepaid: `$${p.prepaidStr}` };
}

/** Layer 1: families overview. */
function buildFamiliesLayer(env: Env, allTools: McpTool[]): string {
  const byName = new Map(allTools.map((t) => [t.name, t]));
  const families = Object.entries(FAMILIES)
    // A family whose tools are all hidden (the "ai" family while AI_TOOLS_ENABLED is off) is not listed.
    .filter(([, fam]) => fam.tools.some((n) => byName.has(n)))
    .map(([id, fam]) => ({
    id,
    label: fam.label,
    one_liner: resolveAiText(fam.oneLiner, aiJudge(env)),
    tool_count: fam.tools.filter((n) => byName.has(n)).length,
  }));

  return JSON.stringify(
    {
      families,
      total_tools: allTools.length,
      latest_skill_version: SKILL_VERSION,
      how_to_run:
        "Tools listed here but not in your tools/list: call them via use_tool(name, args), or directly by name if your client allows it; if your client can refresh the tool list, refresh after this call. Call tool_catalog(family='<id>') for the full tool list + schemas of a family, or tool_catalog(tool='<name>') for a single tool's detail.",
    },
    null,
    2
  );
}

/** Families with at least one visible tool. */
function visibleFamilyIds(allTools: McpTool[]): string[] {
  const names = new Set(allTools.map((t) => t.name));
  return Object.entries(FAMILIES)
    .filter(([, fam]) => fam.tools.some((n) => names.has(n)))
    .map(([id]) => id);
}

/** Shape of a single tool's detail entry (layer 2). */
function toolDetail(tool: McpTool, env: Env) {
  const annotations = annotationsFor(tool.name);
  return {
    name: tool.name,
    price: priceFor(tool.name, env),
    description: resolveAiText(tool.description, aiJudge(env)),
    // Hints of the tool itself (readOnlyHint etc.), so a caller going through
    // use_tool can judge the inner tool rather than the dispatcher's worst case.
    ...(annotations ? { annotations } : {}),
    ...(NOTES[tool.name] ? { notes: NOTES[tool.name] } : {}),
    inputSchema: tool.inputSchema,
  };
}

/** Layer 2: full detail for every tool in a family. */
function buildFamilyLayer(familyId: string, env: Env, allTools: McpTool[]): string {
  const byName = new Map(allTools.map((t) => [t.name, t]));
  const family = FAMILIES[familyId];
  if (!family || !family.tools.some((n) => byName.has(n))) {
    return JSON.stringify(
      {
        error: `Unknown family "${familyId}". Valid families: ${visibleFamilyIds(allTools).join(", ")}`,
      },
      null,
      2
    );
  }
  const tools = family.tools
    .map((n) => byName.get(n))
    .filter((t): t is McpTool => Boolean(t))
    .map((t) => toolDetail(t, env));

  return JSON.stringify(
    {
      family: familyId,
      label: family.label,
      one_liner: resolveAiText(family.oneLiner, aiJudge(env)),
      ...(family.dataHandling ? { data_handling: resolveAiText(family.dataHandling, aiJudge(env)) } : {}),
      tools,
    },
    null,
    2
  );
}

/** Single-tool detail. */
function buildToolLayer(toolName: string, env: Env, allTools: McpTool[]): string {
  const tool = allTools.find((t) => t.name === toolName);
  if (!tool) {
    return JSON.stringify(
      {
        error: `Unknown tool "${toolName}". Call tool_catalog() with no arguments to list families, or tool_catalog(family='<id>') to list tools in a family.`,
        valid_families: visibleFamilyIds(allTools),
      },
      null,
      2
    );
  }
  return JSON.stringify(toolDetail(tool, env), null, 2);
}

async function runToolCatalog(args: Record<string, unknown>, env: Env): Promise<string> {
  // Import lazily to avoid a circular import at module-load time
  // (index.ts imports this tool; this tool needs the full tool list).
  const { tools: registered } = await import("./index.js");
  // AI tools are not in the catalog while AI_TOOLS_ENABLED is off.
  const tools = registered.filter((t) => !isHiddenTool(t.name, env));

  const family = typeof args.family === "string" ? args.family.trim() : "";
  const toolName = typeof args.tool === "string" ? args.tool.trim() : "";

  if (toolName) return buildToolLayer(toolName, env, tools);
  if (family) return buildFamilyLayer(family, env, tools);
  return buildFamiliesLayer(env, tools);
}

export const toolCatalogTool: McpTool = {
  name: "tool_catalog",
  description:
    "Free, read-only, no network. Browse the full catalog by family (web, seo, data, documents, images, media, ai, utils, payments, recipes, meta). No args: families with id, label, one-liner, tool count. family='<id>': each tool with name, price, description, notes, inputSchema. tool='<name>': that entry alone; wins over family. Unknown ids error naming the valid families. Run what you find via use_tool.",
  inputSchema: {
    type: "object",
    properties: {
      family: { type: "string", description: "Family id, e.g. 'web', 'data'. Lists its tools with schemas." },
      tool: { type: "string", description: "Exact tool name, e.g. 'fetch_rendered'. Takes precedence over family." },
    },
    required: [],
  },
  run() {
    throw new Error(HANDLED_AT_SERVER);
  },
  async runWithEnv(args, env) {
    return runToolCatalog(args, env as Env);
  },
};
