import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { parseResume, ParseResumeInput } from "./parseResume.js";
import { analyzeJd, AnalyzeJdInput } from "./analyzeJd.js";
import { scoreFit, ScoreFitInput } from "./scoreFit.js";

type Tool = {
  description: string;
  schema: z.ZodTypeAny;
  run: (args: unknown) => Promise<unknown> | unknown;
};

// ONE registry = single source of truth for: what the LLM sees + what actually runs.
export const registry: Record<string, Tool> = {
  parse_resume: {
    description:
      "Read the candidate's resume and return skills, years of experience and recent roles. Call once per resume.",
    schema: ParseResumeInput,
    run: parseResume,
  },
  analyze_jd: {
    description:
      "Read a job description and return title, seniority, required skills, nice-to-have skills and years required.",
    schema: AnalyzeJdInput,
    run: analyzeJd,
  },
  score_fit: {
    description:
      "Deterministically score resume-vs-JD fit (0-100). Call ONLY after you have outputs from parse_resume and analyze_jd. Pass their fields exactly.",
    schema: ScoreFitInput,
    run: scoreFit,
  },
};

function toParams(schema: z.ZodTypeAny) {
  const { $schema, ...rest } = zodToJsonSchema(schema, { $refStrategy: "none" }) as Record<string, unknown>;
  return rest;
}

export const toolDefs = Object.entries(registry).map(([name, t]) => ({
  type: "function" as const,
  function: { name, description: t.description, parameters: toParams(t.schema) },
}));
