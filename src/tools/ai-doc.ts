// Fase 4 — the paid AI document tools. They answer about a document so the
// agent does not have to read it:
//   doc_find    : which pages talk about something (BM25 prefilter to 20
//                 passages, Jev judges each one);
//   doc_ask     : an answer with literal quotes (Jev picks the passages,
//                 Claude Haiku reads ONLY those, with citations);
//   doc_extract : typed fields with the page each came from (Haiku,
//                 structured output).
//
// Charging is the gate's job (src/mcp/server.ts): a run that THROWS is never
// charged (refund or no settlement, by rail); a run that returns is. So every
// failure here throws an AiToolError: bad input, missing provider key, provider
// error, refusal, input over the token cap. "The document does not contain the
// answer" is a valid answer and returns normally.
//
// Behind the AI_TOOLS_ENABLED switch (src/ai/config.ts): with it off these
// tools are hidden by the dispatcher and also refuse to run here.

import type { McpTool } from "../mcp/types.js";
import type { TextBlock, TextBlockParam, DocumentBlockParam } from "@anthropic-ai/sdk/resources/messages/messages";
import {
  AI_PRIVACY_LINE,
  AiToolError,
  aiToolsEnabled,
  ASK_MAX_TOKENS,
  ASK_PASSAGES,
  CITATION_OVERHEAD,
  EXTRACT_MAX_TOKENS,
  HAIKU_MODEL,
  JEV_CANDIDATES,
  JEV_THRESHOLD,
  MAX_INPUT_TOKENS,
  type AiEnv,
} from "../ai/config.js";
import { Budget } from "../ai/budget.js";
import { bm25Top, DOC_INPUT_PROPERTIES, loadDocPages, passagesOf, snippetOf, utf8Bytes, type DocPage, type Passage } from "../ai/doc-input.js";
import { judge, jevUsd, type JevScore } from "../ai/jev.js";
import { countTokens, messagesCreate, messageUsd, type CreateBody } from "../ai/anthropic.js";
import { parseAskArgs, parseExtractArgs, parseFindArgs, toJsonSchema } from "../ai/args.js";

const PRICE_LINE = "Paid: $0.02 per call ($0.015 with prepaid balance or an API key); not charged if it fails.";

function guard(name: string, env: unknown, need: { jev?: boolean; claude?: boolean }): AiEnv {
  if (!aiToolsEnabled(env)) throw new Error(`Tool not found: ${name}`);
  const e = env as AiEnv;
  const missing = [need.jev && !e.TYPESAFE_API_KEY ? "TYPESAFE_API_KEY" : "", need.claude && !e.ANTHROPIC_API_KEY ? "ANTHROPIC_API_KEY" : ""].filter(Boolean);
  if (missing.length) throw new AiToolError(`${name} is not configured on this server yet (missing ${missing.join(" and ")}); not charged.`, "config");
  return e;
}

/** One analytics line per call: counts and cost only, never document text or questions. */
function logUsage(tool: string, t0: number, u: { jevCalls: number; jevTokens: number; inTokens?: number; outTokens?: number; cogsUsd: number; outcome: string }) {
  console.log(
    JSON.stringify({
      event: "ai_usage",
      tool,
      outcome: u.outcome,
      latency_ms: Date.now() - t0,
      jev_calls: u.jevCalls,
      jev_input_tokens: u.jevTokens,
      haiku_input_tokens: u.inTokens ?? 0,
      haiku_output_tokens: u.outTokens ?? 0,
      cogs_usd: Number(u.cogsUsd.toFixed(6)),
    })
  );
}

/** Ranks judged passages: Jev score first (failed calls last), BM25 order breaks ties. */
function rank(scores: JevScore[]): JevScore[] {
  return scores
    .map((s, i) => ({ s, i }))
    .sort((a, b) => (b.s.score ?? -1) - (a.s.score ?? -1) || a.i - b.i)
    .map((x) => x.s);
}

/** Best passage per page, in rank order. */
function byPage(ranked: JevScore[]): JevScore[] {
  const seen = new Set<number>();
  return ranked.filter((s) => (seen.has(s.passage.page) ? false : (seen.add(s.passage.page), true)));
}

const round3 = (n: number | null) => (n === null ? null : Math.round(n * 1000) / 1000);

/**
 * Throws (no charge) if the assembled request may exceed MAX_INPUT_TOKENS.
 * `boundTokens` is a cheap upper bound (UTF-8 bytes); only when it is over the
 * cap is the request sent to count_tokens, so small calls cost no extra round trip.
 */
async function assertUnderCap(env: AiEnv, budget: Budget, body: CreateBody, boundTokens: number, hint: string): Promise<number | null> {
  if (boundTokens <= MAX_INPUT_TOKENS) return null;
  const n = await countTokens(env, budget, body);
  if (n > MAX_INPUT_TOKENS) {
    throw new AiToolError(`The document is too large for one call: ${n} input tokens (max ${MAX_INPUT_TOKENS}). ${hint} Not charged.`, "too_large");
  }
  return n;
}

async function findPassages(env: AiEnv, budget: Budget, source: Parameters<typeof loadDocPages>[0], topic: string, reserve: number) {
  const pages = await loadDocPages(source, budget);
  const passages = passagesOf(pages);
  const candidates = bm25Top(passages, topic, JEV_CANDIDATES);
  const judged = await judge(env, budget, topic, candidates, reserve);
  return { pages, passages, candidates, judged, ranked: rank(judged.scores) };
}

// ---------------------------------------------------------------------------
// doc_find
// ---------------------------------------------------------------------------

export const docFindTool: McpTool = {
  name: "doc_find",
  description:
    `Find which pages of a long document talk about something, without reading it: a keyword prefilter picks the 20 best passages and an AI judge (Jev) scores each one. Returns pages with a relevance score (0-1) and a short snippet. Input: url (PDF, HTML, text), pages ([{page, text}]) or text. ${PRICE_LINE} ${AI_PRIVACY_LINE}`,
  inputSchema: {
    type: "object",
    properties: {
      ...DOC_INPUT_PROPERTIES,
      about: { type: "string", description: "What to look for, in plain words (max 500 characters)." },
      k: { type: "integer", minimum: 1, maximum: 10, description: "How many pages to return (default 3)." },
    },
    required: ["about"],
  },
  run() {
    throw new Error("doc_find needs the server environment.");
  },
  async runWithEnv(args, env) {
    const t0 = Date.now();
    const e = guard("doc_find", env, { jev: true });
    const a = parseFindArgs(args);
    const budget = new Budget();
    const { pages, passages, candidates, judged, ranked } = await findPassages(e, budget, a.source, a.about, 0);
    const results = byPage(ranked)
      .slice(0, a.k)
      .map((s) => ({ page: s.passage.page, score: round3(s.score), relevant: (s.score ?? 0) >= JEV_THRESHOLD, snippet: snippetOf(s.passage.text) }));
    logUsage("doc_find", t0, { jevCalls: candidates.length, jevTokens: judged.inputTokens, cogsUsd: jevUsd(judged.inputTokens), outcome: "ok" });
    return JSON.stringify(
      {
        about: a.about,
        results,
        looked_at: { pages: pages.length, passages: passages.length, judged: candidates.length },
        ...(candidates.length === 0
          ? { note: "No passage shares words with the query; try other wording." }
          : judged.failed
            ? { note: `${judged.failed} passages could not be judged and are ranked by keywords only.` }
            : {}),
      },
      null,
      2
    );
  },
};

// ---------------------------------------------------------------------------
// doc_ask
// ---------------------------------------------------------------------------

const ASK_SYSTEM =
  "You answer a question about a document using ONLY the passages provided. Each passage's title is its page number. Cite the passage that supports each claim. If the passages do not contain the answer, say so plainly instead of answering from memory. Answer in the language of the question.";

export const docAskTool: McpTool = {
  name: "doc_ask",
  description:
    `Ask a question about a long document and get a short answer with literal quotes and page numbers, without loading the document into your context. An AI judge (Jev) picks the relevant passages and Claude Haiku reads only those. If no passage is relevant, it says the document does not contain the answer (and returns the closest pages) instead of guessing. Input: url (PDF, HTML, text), pages ([{page, text}]) or text. ${PRICE_LINE} The model can be wrong: check the quotes. ${AI_PRIVACY_LINE}`,
  inputSchema: {
    type: "object",
    properties: {
      ...DOC_INPUT_PROPERTIES,
      question: { type: "string", description: "The question (max 1,000 characters)." },
      max_words: { type: "integer", minimum: 10, maximum: 300, description: "Longest answer, in words (default 80)." },
    },
    required: ["question"],
  },
  run() {
    throw new Error("doc_ask needs the server environment.");
  },
  async runWithEnv(args, env) {
    const t0 = Date.now();
    const e = guard("doc_ask", env, { jev: true, claude: true });
    const a = parseAskArgs(args);
    const budget = new Budget();
    // Reserve 2 slots after Jev: count_tokens (rarely) and the Haiku call.
    const { pages, candidates, judged, ranked } = await findPassages(e, budget, a.source, a.question, 2);
    const jevCost = jevUsd(judged.inputTokens);
    const chosen = ranked.filter((s) => (s.score ?? 0) >= JEV_THRESHOLD).slice(0, ASK_PASSAGES);
    const closest = byPage(ranked).slice(0, 3).map((s) => ({ page: s.passage.page, score: round3(s.score), snippet: snippetOf(s.passage.text) }));

    // Lesson of fase D2: never hand the model an empty package (it answers from memory).
    if (chosen.length === 0) {
      logUsage("doc_ask", t0, { jevCalls: candidates.length, jevTokens: judged.inputTokens, cogsUsd: jevCost, outcome: "not_found" });
      return JSON.stringify(
        {
          question: a.question,
          found: false,
          answer: null,
          message: "The document does not appear to contain the answer: no passage was judged relevant.",
          closest_pages: closest,
          read: [],
          looked_at: { pages: pages.length, judged: candidates.length },
        },
        null,
        2
      );
    }

    // Passages in document order read better than in score order.
    const docs: Passage[] = chosen.map((s) => s.passage).sort((x, y) => x.id - y.id);
    const content: (DocumentBlockParam | TextBlockParam)[] = docs.map((p) => ({
      type: "document",
      source: { type: "text", media_type: "text/plain", data: p.text },
      title: `page ${p.page}`,
      citations: { enabled: true },
    }));
    content.push({ type: "text", text: `${a.question}\n\nAnswer in at most ${a.maxWords} words.` });
    const body: CreateBody = {
      model: HAIKU_MODEL,
      max_tokens: ASK_MAX_TOKENS,
      thinking: { type: "disabled" },
      output_config: { effort: "low" },
      system: ASK_SYSTEM,
      messages: [{ role: "user", content }],
    };
    const bound = Math.ceil(docs.reduce((s, p) => s + utf8Bytes(p.text), 0) * CITATION_OVERHEAD) + utf8Bytes(a.question) + utf8Bytes(ASK_SYSTEM) + 500;
    await assertUnderCap(e, budget, body, bound, "Ask a narrower question.");
    const msg = await messagesCreate(e, budget, body);

    let answer = "";
    const sources: { page: number; quote: string }[] = [];
    const seen = new Set<string>();
    for (const block of msg.content) {
      if (block.type !== "text") continue;
      const tb = block as TextBlock;
      answer += tb.text;
      for (const c of tb.citations ?? []) {
        if (c.type !== "char_location") continue;
        const page = docs[c.document_index]?.page;
        if (page === undefined) continue;
        const key = `${page}\u0000${c.cited_text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        sources.push({ page, quote: c.cited_text.trim() });
      }
    }
    const cost = jevCost + messageUsd(msg.usage);
    logUsage("doc_ask", t0, {
      jevCalls: candidates.length,
      jevTokens: judged.inputTokens,
      inTokens: msg.usage.input_tokens,
      outTokens: msg.usage.output_tokens,
      cogsUsd: cost,
      outcome: "ok",
    });
    return JSON.stringify(
      {
        question: a.question,
        found: true,
        answer: answer.trim(),
        sources,
        read: [...new Set(docs.map((p) => p.page))].map((page) => ({ page })),
        looked_at: { pages: pages.length, judged: candidates.length, read: docs.length },
      },
      null,
      2
    );
  },
};

// ---------------------------------------------------------------------------
// doc_extract
// ---------------------------------------------------------------------------

const EXTRACT_SYSTEM =
  "You extract fields from a document. Use only what the document says. One field, one value: if the document has several candidates, give the main one. If a field is not in the document, return null for it. For each field, give the page number (shown as [page N]) where the value appears, or null. Dates as YYYY-MM-DD, numbers without currency symbols or thousands separators.";

function documentText(pages: DocPage[]): string {
  return pages.map((p) => `[page ${p.page}]\n${p.text}`).join("\n\n");
}

export const docExtractTool: McpTool = {
  name: "doc_extract",
  description:
    `Extract typed fields from a document (invoice, contract, form, product page) without reading it: give a flat schema like {"invoice_number": "string", "total": "number", "due": "date?", "paid": {"type": "boolean", "description": "..."}} (types string, number, boolean, date; ? marks optional; max 30 fields) and get the values plus the page each came from. Fields not in the document come back null (required ones are listed as missing). Uses Claude Haiku with structured output. Documents over 90,000 tokens are rejected without charge: narrow them with pages. Input: url (PDF, HTML, text), pages ([{page, text}]) or text. ${PRICE_LINE} The model can be wrong: check the values. ${AI_PRIVACY_LINE}`,
  inputSchema: {
    type: "object",
    properties: {
      ...DOC_INPUT_PROPERTIES,
      schema: {
        type: "object",
        description: 'Fields to extract: name -> type ("string", "number", "boolean", "date", with ? for optional) or {type, description}.',
      },
    },
    required: ["schema"],
  },
  run() {
    throw new Error("doc_extract needs the server environment.");
  },
  async runWithEnv(args, env) {
    const t0 = Date.now();
    const e = guard("doc_extract", env, { claude: true });
    const a = parseExtractArgs(args);
    const budget = new Budget();
    const pages = await loadDocPages(a.source, budget);
    const doc = documentText(pages);
    const fieldList = a.fields.map((f) => `- ${f.name} (${f.type}${f.optional ? ", optional" : ""})${f.description ? `: ${f.description}` : ""}`).join("\n");
    const body: CreateBody = {
      model: HAIKU_MODEL,
      max_tokens: EXTRACT_MAX_TOKENS,
      thinking: { type: "disabled" },
      output_config: { effort: "low", format: { type: "json_schema", schema: toJsonSchema(a.fields) } },
      system: EXTRACT_SYSTEM,
      messages: [{ role: "user", content: `Fields to extract:\n${fieldList}\n\nDocument:\n${doc}` }],
    };
    const bound = utf8Bytes(doc) + utf8Bytes(fieldList) + utf8Bytes(EXTRACT_SYSTEM) + JSON.stringify(body.output_config).length + 500;
    await assertUnderCap(e, budget, body, bound, "Send only the relevant pages with `pages` (or a page range of the PDF).");
    const msg = await messagesCreate(e, budget, body);
    const raw = msg.content
      .filter((b) => b.type === "text")
      .map((b) => (b as TextBlock).text)
      .join("");
    let parsed: { values?: Record<string, unknown>; pages?: Record<string, unknown> };
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new AiToolError("The model returned output that is not valid JSON; not charged.", "provider");
    }
    const known = new Set(pages.map((p) => p.page));
    const fields: Record<string, unknown> = {};
    const fieldPages: Record<string, number | null> = {};
    const missing: string[] = [];
    for (const f of a.fields) {
      const v = parsed.values?.[f.name];
      fields[f.name] = v === undefined ? null : v;
      const pg = parsed.pages?.[f.name];
      fieldPages[f.name] = typeof pg === "number" && known.has(pg) && fields[f.name] !== null ? pg : null;
      if (fields[f.name] === null && !f.optional) missing.push(f.name);
    }
    logUsage("doc_extract", t0, {
      jevCalls: 0,
      jevTokens: 0,
      inTokens: msg.usage.input_tokens,
      outTokens: msg.usage.output_tokens,
      cogsUsd: messageUsd(msg.usage),
      outcome: "ok",
    });
    return JSON.stringify({ fields, pages: fieldPages, ...(missing.length ? { missing } : {}), looked_at: { pages: pages.length } }, null, 2);
  },
};

export const aiDocTools: McpTool[] = [docFindTool, docAskTool, docExtractTool];
