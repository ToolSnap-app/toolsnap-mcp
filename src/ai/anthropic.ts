// Fase 4 — Claude Haiku 5.5 for doc_ask and doc_extract.
//
// Thin client over POST /v1/messages and /v1/messages/count_tokens. The
// request and response shapes are the official SDK's own types, imported as
// types only (they add nothing to the Worker bundle); see HALLAZGOS.md, fase 4,
// for why the SDK runtime is not bundled (+23,6 % to +83 % of the Worker).
//
// No automatic retries: every attempt is an outbound subrequest counted by the
// Budget, and a failed call is simply not charged. Errors are typed
// (AiToolError kinds) so the tool can tell a refusal from a provider outage.

import type { MessageCreateParamsNonStreaming, Message, MessageCountTokensParams } from "@anthropic-ai/sdk/resources/messages/messages";
import { AiToolError, ANTHROPIC_BASE, ANTHROPIC_VERSION, HAIKU_IN_USD, HAIKU_OUT_USD, type AiEnv } from "./config.js";
import type { Budget } from "./budget.js";

const TIMEOUT_MS = 60_000;

/**
 * Request body. `output_config` (effort, structured-output format) and
 * `thinking: disabled` are typed loosely here so the module does not depend
 * on which SDK minor version is installed for the type import.
 */
export type CreateBody = Omit<MessageCreateParamsNonStreaming, "thinking"> & {
  thinking?: { type: "disabled" } | { type: "adaptive" };
  output_config?: { effort?: "low" | "medium" | "high"; format?: { type: "json_schema"; schema: Record<string, unknown> } };
};

async function post(env: AiEnv, path: string, body: unknown): Promise<Response> {
  try {
    return await fetch(`${ANTHROPIC_BASE}${path}`, {
      method: "POST",
      headers: {
        "x-api-key": env.ANTHROPIC_API_KEY ?? "",
        "anthropic-version": ANTHROPIC_VERSION,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new AiToolError(`The model provider (Anthropic) could not be reached; not charged. ${err instanceof Error ? err.message : ""}`.trim(), "provider");
  }
}

async function failure(res: Response): Promise<AiToolError> {
  let type = "";
  try {
    const j = (await res.json()) as { error?: { type?: string } };
    type = j.error?.type ?? "";
  } catch {
    /* body not JSON */
  }
  // Never echo the provider's message: it can quote the request.
  const what =
    res.status === 429 || res.status === 529
      ? "is busy (rate limited or overloaded)"
      : res.status >= 500
        ? `failed (HTTP ${res.status})`
        : `rejected the request (HTTP ${res.status}${type ? `, ${type}` : ""})`;
  return new AiToolError(`The model provider (Anthropic) ${what}; not charged. Try again.`, "provider");
}

/** Input tokens of the assembled request, as Anthropic counts them. One subrequest. */
export async function countTokens(env: AiEnv, budget: Budget, body: CreateBody): Promise<number> {
  budget.take(1, "count_tokens");
  const { model, system, messages } = body;
  const req: MessageCountTokensParams = { model, messages, ...(system ? { system } : {}) };
  const res = await post(env, "/v1/messages/count_tokens", req);
  if (!res.ok) throw await failure(res);
  const j = (await res.json()) as { input_tokens?: unknown };
  if (typeof j.input_tokens !== "number") throw new AiToolError("The model provider returned no token count; not charged.", "provider");
  return j.input_tokens;
}

/**
 * One Messages call. Throws (no charge) on a provider error, a refusal, or an
 * answer cut by max_tokens; returns the message otherwise.
 */
export async function messagesCreate(env: AiEnv, budget: Budget, body: CreateBody): Promise<Message> {
  budget.take(1, "messages");
  const res = await post(env, "/v1/messages", body);
  if (!res.ok) throw await failure(res);
  const msg = (await res.json()) as Message;
  if (msg.stop_reason === "refusal") {
    throw new AiToolError("The model declined to process this document; not charged.", "refusal");
  }
  if (msg.stop_reason === "max_tokens") {
    throw new AiToolError("The model's answer was cut off before it finished; not charged. Ask for fewer fields or a shorter answer.", "provider");
  }
  return msg;
}

/** Real cost of a message from its usage (Haiku 5.5, prompts up to 100k tokens). */
export function messageUsd(usage: { input_tokens: number; output_tokens: number }): number {
  return usage.input_tokens * HAIKU_IN_USD + usage.output_tokens * HAIKU_OUT_USD;
}
