import { AsyncLocalStorage } from "node:async_hooks";
import type OpenAI from "openai";
import { llm, MODEL, track } from "./client.js";

/**
 * Observability (Phase 5): every LLM call is recorded as a span with
 * run id, graph node, model, tokens, latency and success.
 *
 * AsyncLocalStorage carries "which run + which node" through all the awaits,
 * so a tool deep inside a node doesn't need to pass that information around.
 */
export type TraceContext = { threadId: string; node: string };
export type LlmSpan = TraceContext & {
  model: string;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
  ok: boolean;
  error: string | null;
};

export const traceContext = new AsyncLocalStorage<TraceContext>();
type Sink = (span: LlmSpan) => Promise<void> | void;
const sinks: Sink[] = [];

/** Register where spans go (the DB registers itself in openDb). Returns an unsubscribe function. */
export function addTraceSink(sink: Sink): () => void {
  sinks.push(sink);
  return () => sinks.splice(sinks.indexOf(sink), 1);
}

type ChatParams = OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;

/** Drop-in replacement for llm.chat.completions.create that records a span. */
export async function chat(params: Omit<ChatParams, "model"> & { model?: string }) {
  const ctx = traceContext.getStore() ?? { threadId: "none", node: "none" };
  const model = params.model ?? MODEL;
  const t0 = Date.now();
  let span: LlmSpan = { ...ctx, model, promptTokens: 0, completionTokens: 0, latencyMs: 0, ok: false, error: null };
  try {
    const res = await llm.chat.completions.create({ ...params, model });
    track(res.usage);
    span = { ...span, ok: true, promptTokens: res.usage?.prompt_tokens ?? 0, completionTokens: res.usage?.completion_tokens ?? 0 };
    return res;
  } catch (e) {
    span.error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    throw e;
  } finally {
    span.latencyMs = Date.now() - t0;
    // tracing must never break the agent
    await Promise.all(sinks.map(async (s) => { try { await s(span); } catch { /* ignore */ } }));
  }
}

/** Estimated cost in USD. Free tier = 0; set prices per 1M tokens in .env to see paid-tier cost. */
export function costUsd(promptTokens: number, completionTokens: number): number {
  const pin = Number(process.env.LLM_PRICE_IN_PER_M ?? 0);
  const pout = Number(process.env.LLM_PRICE_OUT_PER_M ?? 0);
  return (promptTokens * pin + completionTokens * pout) / 1_000_000;
}
