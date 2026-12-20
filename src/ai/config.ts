// Fase 4 — the AI document tools (doc_find, doc_ask, doc_extract): names,
// the on/off switch, provider keys and the shared constants every module
// reads, so a number changes in exactly one place.
//
// The switch is OFF unless AI_TOOLS_ENABLED is "true" or "1": with it off the
// three tools are not listed anywhere and cannot be called by any path
// (tools/call, use_tool, the HTTP x402 door, REST, callTool itself). That way
// this code can be merged and deployed before the provider keys exist.

export const AI_TOOL_NAMES: ReadonlySet<string> = new Set(["doc_find", "doc_ask", "doc_extract"]);

export interface AiEnv {
  AI_TOOLS_ENABLED?: string;
  ANTHROPIC_API_KEY?: string;
  TYPESAFE_API_KEY?: string;
}

export function aiToolsEnabled(env: unknown): boolean {
  const v = (env as AiEnv | null | undefined)?.AI_TOOLS_ENABLED;
  return v === "true" || v === "1";
}

/** True for an AI tool while the switch is off: treat it as if it did not exist. */
export function isHiddenTool(name: string, env: unknown): boolean {
  return AI_TOOL_NAMES.has(name) && !aiToolsEnabled(env);
}

/** Generative model (decision 9) and the Jev judge. */
export const HAIKU_MODEL = "claude-haiku-5-5";
export const JEV_MODEL = "jev-latest";
export const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export const ANTHROPIC_BASE = "https://api.anthropic.com";
export const ANTHROPIC_VERSION = "2023-06-01";

/** Input token cap of one model call, counted on the assembled request (decision 10). */
export const MAX_INPUT_TOKENS = 90_000;
/** Citations add up to 52 % over plain text (fase 0, tabla 3). */
export const CITATION_OVERHEAD = 1.52;

/** `pages` input: total UTF-8 bytes and entries (contract with the local companion). */
export const MAX_PAGES_BYTES = 2_000_000;
export const MAX_PAGES_ENTRIES = 2_000;
/** `text` input and the text extracted from a URL: same byte cap. */
export const MAX_TEXT_BYTES = 2_000_000;
/** A URL download (PDF, HTML or text) is cut here before extraction. */
export const MAX_URL_BYTES = 20_000_000;

/** Plain text and markdown become pseudo-pages of about this many characters. */
export const TEXT_PAGE_CHARS = 3_000;
/** Passages judged by Jev never cross a page and stay under this many characters. */
export const PASSAGE_CHARS = 1_800;

/** BM25 candidates sent to Jev (fase 0: K=20 gives 96,7 % at rank 1). */
export const JEV_CANDIDATES = 20;
/** A passage is relevant from this Jev noul up (fase D2). */
export const JEV_THRESHOLD = 0.5;
/** doc_ask reads at most this many passages. */
export const ASK_PASSAGES = 5;

/** Hard ceiling of outbound requests one invocation may make (Workers Free allows 50). */
export const MAX_SUBREQUESTS = 40;

/** Output caps of the model calls (they bound the worst-case COGS). */
export const ASK_MAX_TOKENS = 1_024;
export const EXTRACT_MAX_TOKENS = 1_024;

/** Provider prices in USD per token (Haiku 5.5 up to 100k prompt tokens; Jev input only, output free). */
export const HAIKU_IN_USD = 0.1 / 1e6;
export const HAIKU_OUT_USD = 0.5 / 1e6;
export const JEV_IN_USD = 0.042 / 1e6;
/** Jev prompt overhead per call beyond the passage and the question (fase 0: ~740-820 tokens with 1.800 chars). */
export const JEV_OVERHEAD_TOKENS = 700;

/** The privacy sentence every AI tool description carries (data_handling has the full text). */
export const AI_PRIVACY_LINE =
  "Privacy: the passages it reads are sent to TypeSafe (Jev) and Anthropic (Claude Haiku) to answer; ToolSnap does not store them. Anthropic deletes API inputs and outputs within 30 days and does not train on them.";

/** A call that must fail without charging: bad input, missing key, provider error, refusal, cap exceeded. */
export class AiToolError extends Error {
  constructor(message: string, readonly kind: "input" | "config" | "provider" | "refusal" | "too_large" | "budget") {
    super(message);
    this.name = "AiToolError";
  }
}
