// Fase 4 — price of doc_find, doc_ask and doc_extract (decision 10).
//
// Same formula and rounding as the fal.ai media tools (src/fal/pricing.ts):
//   payPerCall = max(2 × COGS, $0.02), prepaid = 75 % of it, rounded up to
//   the milli-USDC, integer micro-USDC arithmetic.
//
// COGS here is an UPPER BOUND computed from the call's own arguments before
// any provider is called: the most Jev and Haiku can be asked to read and
// write for this call, at list price. Tokens are bounded by characters (no
// tokenizer runs in the gate). Every model call is capped at MAX_INPUT_TOKENS
// input tokens, so the worst case (doc_extract at the cap) is about $0.0095 of
// COGS and the price stays at the $0.02 / $0.015 floor (fase 0, tabla 4).
//
// A pricer that throws makes the gate return the error WITHOUT charging
// (contract of DYNAMIC_PRICERS in src/x402/middleware.ts), so argument
// validation happens here, through the same parsers the tools use.

import type { ToolPrice } from "../x402/middleware.js";
import { priceFromCogsMicro } from "../fal/pricing.js";
import { parseAskArgs, parseExtractArgs, parseFindArgs, MAX_QUESTION_CHARS, MAX_TOPIC_CHARS } from "./args.js";
import { type DocSource } from "./doc-input.js";
import {
  ASK_MAX_TOKENS,
  ASK_PASSAGES,
  CITATION_OVERHEAD,
  EXTRACT_MAX_TOKENS,
  JUDGE_MAX_TOKENS,
  HAIKU_IN_USD,
  HAIKU_OUT_USD,
  JEV_CANDIDATES,
  JEV_IN_USD,
  JEV_OVERHEAD_TOKENS,
  MAX_INPUT_TOKENS,
  PASSAGE_CHARS,
} from "./config.js";

/** System prompt and per-block overhead of a model call, in tokens (generous). */
const PROMPT_OVERHEAD_TOKENS = 1_500;

/** Characters of the document known before fetching it (null for a URL: assume the cap). */
function knownChars(src: DocSource): number | null {
  if (src.kind === "text") return src.text.length;
  if (src.kind === "pages") return src.pages.reduce((s, p) => s + p.text.length + 20, 0);
  return null;
}

/** Jev: K candidate passages, each at most PASSAGE_CHARS plus the topic and the fixed prompt. */
export function jevCogsUsd(topicChars: number, docChars: number | null): number {
  const passages = docChars === null ? JEV_CANDIDATES : Math.min(JEV_CANDIDATES, Math.ceil(docChars / (PASSAGE_CHARS / 2)) + 1);
  const perCall = Math.min(PASSAGE_CHARS, docChars ?? PASSAGE_CHARS) + topicChars + JEV_OVERHEAD_TOKENS;
  return passages * perCall * JEV_IN_USD;
}

/**
 * The passage judge can be Jev or Haiku (AI_FIND_JUDGE). The pricer sees only
 * the call's arguments, not the env, so it bounds COGS with the dearer of the
 * two; both keep the price at the floor.
 */
export function haikuJudgeCogsUsd(topicChars: number, docChars: number | null): number {
  const passages = docChars === null ? JEV_CANDIDATES : Math.min(JEV_CANDIDATES, Math.ceil(docChars / (PASSAGE_CHARS / 2)) + 1);
  const input = passages * (Math.min(PASSAGE_CHARS, docChars ?? PASSAGE_CHARS) + 30) + topicChars + PROMPT_OVERHEAD_TOKENS;
  return input * HAIKU_IN_USD + JUDGE_MAX_TOKENS * HAIKU_OUT_USD;
}

export function judgeCogsUsd(topicChars: number, docChars: number | null): number {
  return Math.max(jevCogsUsd(topicChars, docChars), haikuJudgeCogsUsd(topicChars, docChars));
}

/** doc_ask's Haiku call: at most ASK_PASSAGES passages with citations, the question, the answer cap. */
export function askHaikuCogsUsd(questionChars: number): number {
  const input = Math.min(MAX_INPUT_TOKENS, ASK_PASSAGES * PASSAGE_CHARS * CITATION_OVERHEAD + questionChars + PROMPT_OVERHEAD_TOKENS);
  return input * HAIKU_IN_USD + ASK_MAX_TOKENS * HAIKU_OUT_USD;
}

/** doc_extract's Haiku call: the whole document up to the cap, the schema, the answer cap. */
export function extractHaikuCogsUsd(docChars: number | null, schemaChars: number): number {
  const input = Math.min(MAX_INPUT_TOKENS, (docChars ?? MAX_INPUT_TOKENS) + schemaChars + PROMPT_OVERHEAD_TOKENS);
  return input * HAIKU_IN_USD + EXTRACT_MAX_TOKENS * HAIKU_OUT_USD;
}

const usdToMicro = (usd: number): bigint => BigInt(Math.ceil(usd * 1_000_000));

export function docFindCogsUsd(args: Record<string, unknown>): number {
  const a = parseFindArgs(args);
  return judgeCogsUsd(a.about.length, knownChars(a.source));
}

export function docAskCogsUsd(args: Record<string, unknown>): number {
  const a = parseAskArgs(args);
  return judgeCogsUsd(a.question.length, knownChars(a.source)) + askHaikuCogsUsd(a.question.length);
}

export function docExtractCogsUsd(args: Record<string, unknown>): number {
  const a = parseExtractArgs(args);
  return extractHaikuCogsUsd(knownChars(a.source), JSON.stringify(args.schema).length * 3);
}

/** Representative args for a quote with no call to price (discovery, catalog): the worst case, a URL. */
const QUOTE_ARGS: Record<string, Record<string, unknown>> = {
  doc_find: { url: "https://example.com/doc.pdf", about: "x".repeat(MAX_TOPIC_CHARS) },
  doc_ask: { url: "https://example.com/doc.pdf", question: "x".repeat(MAX_QUESTION_CHARS) },
  doc_extract: { url: "https://example.com/doc.pdf", schema: { field: "string" } },
};

function pricer(name: string, cogs: (args: Record<string, unknown>) => number) {
  return (args?: Record<string, unknown>): ToolPrice => priceFromCogsMicro(usdToMicro(cogs(args ?? QUOTE_ARGS[name])));
}

/** Registry merged into src/x402/middleware.ts's DYNAMIC_PRICERS. */
export const AI_DYNAMIC_PRICERS: Record<string, (args?: Record<string, unknown>) => ToolPrice> = {
  doc_find: pricer("doc_find", docFindCogsUsd),
  doc_ask: pricer("doc_ask", docAskCogsUsd),
  doc_extract: pricer("doc_extract", docExtractCogsUsd),
};
