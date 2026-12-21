import "dotenv/config";
import OpenAI from "openai";

// One provider-agnostic client. Swap provider by changing .env only.
export const llm = new OpenAI({
  apiKey: process.env.LLM_API_KEY ?? "missing",
  baseURL: process.env.LLM_BASE_URL,
});

export const MODEL = process.env.LLM_MODEL ?? "gpt-4o-mini";

// Global token meter: every LLM call (agent + tools) reports here.
export const usage = { calls: 0, prompt: 0, completion: 0 };

export function track(u?: { prompt_tokens?: number; completion_tokens?: number } | null) {
  usage.calls++;
  usage.prompt += u?.prompt_tokens ?? 0;
  usage.completion += u?.completion_tokens ?? 0;
}

export const totalTokens = () => usage.prompt + usage.completion;
