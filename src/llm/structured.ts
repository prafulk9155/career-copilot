import { z } from "zod";
import { chat } from "./trace.js";

type Msg = { role: "system" | "user" | "assistant"; content: string };

const stripFences = (s: string) => s.replace(/^\s*```(?:json)?/i, "").replace(/```\s*$/, "").trim();

/**
 * Ask the LLM for JSON and VALIDATE it with zod.
 * If it is invalid, send the error back and let the model fix it (self-correction).
 * Works with any provider: no dependency on provider-specific "JSON mode".
 */
export async function structured<T>(
  schema: z.ZodType<T>,
  system: string,
  user: string,
  retries = 1,
  model?: string,
): Promise<T> {
  const messages: Msg[] = [
    { role: "system", content: `${system}\nReturn ONLY valid JSON. No prose, no markdown.` },
    { role: "user", content: user },
  ];
  let lastErr = "";
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await chat({ messages, temperature: 0, ...(model ? { model } : {}) });
    const raw = res.choices[0]?.message?.content ?? "";
    try {
      return schema.parse(JSON.parse(stripFences(raw)));
    } catch (e) {
      lastErr = String(e).slice(0, 600);
      messages.push(
        { role: "assistant", content: raw },
        { role: "user", content: `That was invalid: ${lastErr}\nFix it and return ONLY the JSON.` },
      );
    }
  }
  throw new Error(`Structured output failed after ${retries + 1} attempts: ${lastErr}`);
}
