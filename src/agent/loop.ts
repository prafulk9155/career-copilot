import { appendFile, mkdir } from "node:fs/promises";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { llm, MODEL, track, totalTokens, usage } from "../llm/client.js";
import { registry, toolDefs } from "../tools/index.js";

const MAX_STEPS = Number(process.env.MAX_STEPS ?? 8);
const MAX_TOTAL_TOKENS = Number(process.env.MAX_TOTAL_TOKENS ?? 40000);

const SYSTEM = `You are Career Copilot, a job-fit analyst.
Use tools to get facts. Never guess skills or scores.
Typical order: parse_resume -> analyze_jd -> score_fit. You may call independent tools in parallel.
When you have the score, STOP calling tools and write the final answer:
1) Score and verdict  2) Matched skills  3) Missing skills  4) Three concrete, honest suggestions.
Never suggest claiming a skill the candidate does not have.`;

// ---- tracing: every step goes to traces/<runId>.jsonl (Phase 5 swaps this for Langfuse) ----
const runId = new Date().toISOString().replace(/[:.]/g, "-");
async function trace(event: Record<string, unknown>) {
  await mkdir("traces", { recursive: true });
  await appendFile(`traces/${runId}.jsonl`, JSON.stringify({ t: Date.now(), ...event }) + "\n");
}
const short = (x: unknown, n = 300) => {
  const s = typeof x === "string" ? x : JSON.stringify(x);
  return s.length > n ? s.slice(0, n) + "…" : s;
};

export async function runAgent(goal: string): Promise<string> {
  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: SYSTEM },
    { role: "user", content: goal },
  ];

  for (let step = 1; step <= MAX_STEPS; step++) {
    // Guardrail 1: token / cost budget
    if (totalTokens() > MAX_TOTAL_TOKENS) {
      await trace({ step, type: "stop", reason: "token_budget" });
      return `Stopped: token budget (${MAX_TOTAL_TOKENS}) exceeded.`;
    }

    const res = await llm.chat.completions.create({
      model: MODEL,
      messages,
      tools: toolDefs,
      temperature: 0,
    });
    track(res.usage);
    const msg = res.choices[0].message;
    messages.push(msg);

    // Stop condition: model answered in text, no tool calls
    if (!msg.tool_calls?.length) {
      await trace({ step, type: "final", content: short(msg.content, 2000) });
      return msg.content ?? "";
    }

    // Run all tool calls of this step in parallel, but push results in the SAME ORDER
    // as msg.tool_calls (some providers reject out-of-order tool results).
    const toolMsgs = await Promise.all(
      msg.tool_calls.map(async (call) => {
        const name = call.function.name;
        const started = Date.now();
        let result: unknown;
        try {
          const tool = registry[name];
          if (!tool) throw new Error(`Unknown tool "${name}". Available: ${Object.keys(registry).join(", ")}`);
          const args = JSON.parse(call.function.arguments || "{}");
          result = await tool.run(args);
        } catch (e) {
          // Error-as-result: the model reads it and can fix its own mistake
          result = { error: String(e instanceof Error ? e.message : e).slice(0, 500) };
        }
        const ms = Date.now() - started;
        console.log(`  [step ${step}] ${name}(${short(call.function.arguments, 80)}) -> ${short(result, 120)} (${ms}ms)`);
        await trace({ step, type: "tool", name, args: call.function.arguments, result: short(result, 1500), ms });
        return { role: "tool" as const, tool_call_id: call.id, content: JSON.stringify(result) };
      }),
    );
    messages.push(...toolMsgs);
  }

  // Guardrail 2: step limit
  await trace({ type: "stop", reason: "max_steps", usage });
  return `Stopped: reached MAX_STEPS (${MAX_STEPS}) without a final answer.`;
}
