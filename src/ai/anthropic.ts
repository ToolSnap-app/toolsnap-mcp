// Fase 4 — Claude Haiku 5.5 for doc_ask and doc_extract, with the official
// SDK (decision 9).
//
// Only the minimal client is bundled: BaseAnthropic plus the Messages
// resource (create and countTokens). Importing the default `Anthropic` class
// pulls every resource (beta, batches, files, models…) and grows the Worker
// by 83 %; this way it grows by about 24 % (HALLAZGOS.md, fase 4, decided by
// the orchestrator on 2026-12-20). Do not import from "@anthropic-ai/sdk"
// itself or from its helpers.
//
// Every attempt the SDK makes, retries included, goes through a fetch that
// first takes a slot of the call's subrequest Budget, so the SDK's own retry
// can never push an invocation past MAX_SUBREQUESTS. Errors are mapped from
// the SDK's typed classes to AiToolError kinds (never echoing the provider's
// message, which can quote the request); a refusal or an answer cut by
// max_tokens also throws. Every throw means "not charged".

import { BaseAnthropic } from "@anthropic-ai/sdk/client";
import { Messages, type Message, type MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages/messages";
import { APIConnectionError, APIError, RateLimitError } from "@anthropic-ai/sdk/core/error";
import { AiToolError, HAIKU_IN_USD, HAIKU_OUT_USD, type AiEnv } from "./config.js";
import type { Budget } from "./budget.js";

/** One retry per request (the SDK's backoff), counted against the Budget. */
const MAX_RETRIES = 1;
const TIMEOUT_MS = 60_000;

class HaikuClient extends BaseAnthropic {
  messages = new Messages(this);
}

export type CreateBody = MessageCreateParamsNonStreaming;

function client(env: AiEnv, budget: Budget): HaikuClient {
  const counted = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    budget.take(1, "Anthropic");
    // Looked up at call time so a test can replace globalThis.fetch.
    return globalThis.fetch(input, init);
  };
  return new HaikuClient({
    apiKey: env.ANTHROPIC_API_KEY,
    maxRetries: MAX_RETRIES,
    timeout: TIMEOUT_MS,
    fetch: counted as typeof fetch,
  });
}

function mapError(err: unknown): AiToolError {
  if (err instanceof AiToolError) return err;
  // A Budget refusal thrown inside our fetch surfaces wrapped by the SDK.
  const cause = (err as { cause?: unknown } | null)?.cause;
  if (cause instanceof AiToolError) return cause;
  if (err instanceof RateLimitError) return new AiToolError("The model provider (Anthropic) is busy (rate limited); not charged. Try again.", "provider");
  if (err instanceof APIConnectionError) return new AiToolError("The model provider (Anthropic) could not be reached; not charged. Try again.", "provider");
  if (err instanceof APIError) {
    const status = err.status ?? 0;
    const type = (err.error as { error?: { type?: string } } | undefined)?.error?.type;
    const what =
      status === 529 ? "is overloaded" : status >= 500 ? `failed (HTTP ${status})` : `rejected the request (HTTP ${status}${type ? `, ${type}` : ""})`;
    return new AiToolError(`The model provider (Anthropic) ${what}; not charged. Try again.`, "provider");
  }
  return new AiToolError("The model call failed; not charged.", "provider");
}

/** Input tokens of the assembled request, as Anthropic counts them. */
export async function countTokens(env: AiEnv, budget: Budget, body: CreateBody): Promise<number> {
  const { model, system, messages, output_config } = body;
  try {
    const r = await client(env, budget).messages.countTokens({ model, messages, ...(system ? { system } : {}), ...(output_config ? { output_config } : {}) });
    return r.input_tokens;
  } catch (err) {
    throw mapError(err);
  }
}

/**
 * One Messages call. Throws (no charge) on a provider error, a refusal, or an
 * answer cut by max_tokens; returns the message otherwise.
 */
export async function messagesCreate(env: AiEnv, budget: Budget, body: CreateBody): Promise<Message> {
  let msg: Message;
  try {
    msg = await client(env, budget).messages.create(body);
  } catch (err) {
    throw mapError(err);
  }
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
