// Fase 4 — argument parsing of doc_find, doc_ask and doc_extract. Synchronous
// and network-free: the pricer runs it in the payment gate (a bad argument is
// rejected before anything is charged) and the tool runs it again to execute.

import { AiToolError } from "./config.js";
import { parseDocSource, type DocSource } from "./doc-input.js";

const str = (v: unknown, field: string, max: number): string => {
  if (typeof v !== "string" || v.trim() === "") throw new AiToolError(`${field} must be a non-empty string.`, "input");
  if (v.length > max) throw new AiToolError(`${field} is too long (max ${max} characters).`, "input");
  return v.trim();
};

const int = (v: unknown, field: string, min: number, max: number, dflt: number): number => {
  if (v === undefined || v === null) return dflt;
  if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) {
    throw new AiToolError(`${field} must be an integer from ${min} to ${max}.`, "input");
  }
  return v as number;
};

export interface FindArgs {
  source: DocSource;
  about: string;
  k: number;
}
export interface AskArgs {
  source: DocSource;
  question: string;
  maxWords: number;
}
export interface ExtractArgs {
  source: DocSource;
  fields: ExtractField[];
}

/** The topic goes to Jev as data; bounded (review of PR #180, decision 4). doc_ask's question is the topic too. */
export const MAX_TOPIC_CHARS = 300;
export const MAX_QUESTION_CHARS = 300;

export function parseFindArgs(args: Record<string, unknown>): FindArgs {
  return { source: parseDocSource(args), about: str(args.about, "about", MAX_TOPIC_CHARS), k: int(args.k, "k", 1, 10, 3) };
}

export function parseAskArgs(args: Record<string, unknown>): AskArgs {
  return {
    source: parseDocSource(args),
    question: str(args.question, "question", MAX_QUESTION_CHARS),
    maxWords: int(args.max_words, "max_words", 10, 300, 80),
  };
}

// ---------------------------------------------------------------------------
// doc_extract schema: a flat object of typed fields
//   { "invoice_number": "string", "total": "number", "due": "date?",
//     "paid": { "type": "boolean", "description": "true if marked paid" } }
// ---------------------------------------------------------------------------

export type FieldType = "string" | "number" | "boolean" | "date";
export interface ExtractField {
  name: string;
  type: FieldType;
  optional: boolean;
  description?: string;
}

export const MAX_FIELDS = 30;
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** Names that collide with Object.prototype (review of PR #180, decision 7). */
const RESERVED_FIELDS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const TYPES: ReadonlySet<string> = new Set(["string", "number", "boolean", "date"]);

function parseType(raw: string, field: string): { type: FieldType; optional: boolean } {
  const optional = raw.endsWith("?");
  const t = optional ? raw.slice(0, -1) : raw;
  if (!TYPES.has(t)) throw new AiToolError(`schema.${field}: type must be string, number, boolean or date (add ? for optional), got "${raw}".`, "input");
  return { type: t as FieldType, optional };
}

export function parseSchema(raw: unknown): ExtractField[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AiToolError('schema must be an object of fields, e.g. {"total": "number", "due": "date?"}.', "input");
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0) throw new AiToolError("schema needs at least one field.", "input");
  if (entries.length > MAX_FIELDS) throw new AiToolError(`schema has ${entries.length} fields (max ${MAX_FIELDS}).`, "input");
  return entries.map(([name, spec]) => {
    if (RESERVED_FIELDS.has(name)) throw new AiToolError(`schema field name "${name}" is reserved; use another name.`, "input");
    if (!FIELD_NAME.test(name)) throw new AiToolError(`schema field name "${name.slice(0, 40)}" must be letters, digits and _ (max 64).`, "input");
    if (typeof spec === "string") return { name, ...parseType(spec, name) };
    if (spec && typeof spec === "object" && !Array.isArray(spec) && typeof (spec as Record<string, unknown>).type === "string") {
      const s = spec as Record<string, unknown>;
      const d = s.description;
      if (d !== undefined && (typeof d !== "string" || d.length > 300)) throw new AiToolError(`schema.${name}.description must be a string up to 300 characters.`, "input");
      return { name, ...parseType(s.type as string, name), ...(d ? { description: d as string } : {}) };
    }
    throw new AiToolError(`schema.${name} must be a type string or {type, description}.`, "input");
  });
}

export function parseExtractArgs(args: Record<string, unknown>): ExtractArgs {
  return { source: parseDocSource(args), fields: parseSchema(args.schema) };
}

/**
 * JSON Schema for structured outputs: { values: {...}, pages: {...} }, every
 * property required, additionalProperties false; every value may be null
 * (not in the document). `pages` says which page each value came from (null when not found).
 */
export function toJsonSchema(fields: ExtractField[]): Record<string, unknown> {
  const valueSchema = (f: ExtractField): Record<string, unknown> => {
    const base: Record<string, unknown> =
      f.type === "date"
        ? { type: "string", description: `${f.description ? f.description + ". " : ""}Date as YYYY-MM-DD.` }
        : { type: f.type, ...(f.description ? { description: f.description } : {}) };
    // Always nullable: a field the document does not contain comes back null
    // instead of being invented. Required-but-null fields are reported as `missing`.
    return { anyOf: [base, { type: "null" }] };
  };
  const names = fields.map((f) => f.name);
  return {
    type: "object",
    properties: {
      values: {
        type: "object",
        properties: Object.fromEntries(fields.map((f) => [f.name, valueSchema(f)])),
        required: names,
        additionalProperties: false,
      },
      pages: {
        type: "object",
        properties: Object.fromEntries(fields.map((f) => [f.name, { anyOf: [{ type: "integer" }, { type: "null" }] }])),
        required: names,
        additionalProperties: false,
      },
    },
    required: ["values", "pages"],
    additionalProperties: false,
  };
}
