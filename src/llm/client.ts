import "dotenv/config";
import OpenAI from "openai";

// One provider-agnostic client. Swap provider by changing .env only.
export const llm = new OpenAI({
  apiKey: process.env.LLM_API_KEY ?? "missing",
  baseURL: process.env.LLM_BASE_URL ?? "https://api.groq.com/openai/v1",
  // Free tiers (Groq) return 429 when you hit rate limits. The SDK retries 429/5xx
  // with exponential backoff and respects the Retry-After header.
  maxRetries: Number(process.env.LLM_MAX_RETRIES ?? 4),
  timeout: 60_000,
});

export const MODEL = process.env.LLM_MODEL ?? "openai/gpt-oss-120b";

// Global token meter: every LLM call (agent + tools) reports here.
export const usage = { calls: 0, prompt: 0, completion: 0 };

export function track(u?: { prompt_tokens?: number; completion_tokens?: number } | null) {
  usage.calls++;
  usage.prompt += u?.prompt_tokens ?? 0;
  usage.completion += u?.completion_tokens ?? 0;
}

export const totalTokens = () => usage.prompt + usage.completion;
