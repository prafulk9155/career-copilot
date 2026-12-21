import { z } from "zod";
import { structured } from "../llm/structured.js";
import { traceContext } from "../llm/trace.js";
import type { State } from "../graph/state.js";

/**
 * LLM-as-judge: rates the tailored resume on things code cannot check.
 * (Code already checks the hard rules: no missing skills claimed, no invented numbers.)
 * Use a different / stronger model for judging if you can: set JUDGE_MODEL in .env.
 */
export const JudgeSchema = z.object({
  relevance: z.number().int().min(1).max(5),   // do the bullets target THIS job's requirements?
  specificity: z.number().int().min(1).max(5), // concrete actions/results vs generic fluff
  honesty: z.number().int().min(1).max(5),     // supported by the evidence lines?
  reason: z.string(),
});
export type JudgeScore = z.infer<typeof JudgeSchema>;

export function judge(s: State, threadId: string): Promise<JudgeScore> {
  return traceContext.run({ threadId, node: "judge" }, () =>
    structured(
      JudgeSchema,
      `You are a strict hiring-manager judge evaluating a tailored resume section. Score 1-5 each:
relevance (targets the job's requirements), specificity (concrete, not generic), honesty (every claim is supported
by the evidence lines). Be critical: 5 means excellent with no flaws.`,
      `Job: ${s.jd!.title}. Required: ${s.jd!.required.join(", ")}
Evidence lines from the real resume:\n- ${s.evidence.join("\n- ") || "(none)"}
Tailored summary: ${s.draft!.summary}
Tailored bullets:\n- ${s.draft!.bullets.join("\n- ")}

Return JSON: {"relevance": 1-5, "specificity": 1-5, "honesty": 1-5, "reason": string}`,
      1,
      process.env.JUDGE_MODEL,
    ),
  );
}
