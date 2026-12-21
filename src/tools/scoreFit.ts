import { z } from "zod";
import { hasSkill, normList } from "./skills.js";

export const ScoreFitInput = z.object({
  resumeSkills: z.array(z.string()).describe("Skills from parse_resume output"),
  jdRequired: z.array(z.string()).describe("'required' from analyze_jd output"),
  jdNiceToHave: z.array(z.string()).default([]).describe("'niceToHave' from analyze_jd output"),
  yearsExperience: z.number().nullable().default(null),
  yearsRequired: z.number().nullable().default(null),
});

// DETERMINISTIC scoring: no LLM. Same input -> same score. Cheap, fast, unit-testable.
export function scoreFit(raw: unknown) {
  const i = ScoreFitInput.parse(raw);
  const has = new Set(normList(i.resumeSkills));
  const req = normList(i.jdRequired);
  const nice = normList(i.jdNiceToHave);

  const matched = req.filter((s) => hasSkill(has, s));
  const missing = req.filter((s) => !hasSkill(has, s));
  const niceMatched = nice.filter((s) => hasSkill(has, s));

  const reqPart = req.length ? (matched.length / req.length) * 80 : 80;
  const nicePart = nice.length ? (niceMatched.length / nice.length) * 20 : 20;

  let expPenalty = 0;
  if (i.yearsRequired != null && i.yearsExperience != null && i.yearsExperience < i.yearsRequired) {
    expPenalty = Math.min(15, (i.yearsRequired - i.yearsExperience) * 5);
  }

  const score = Math.max(0, Math.round(reqPart + nicePart - expPenalty));
  return {
    score,
    verdict: score >= 70 ? "strong" : score >= 50 ? "stretch" : "weak",
    matched,
    missing,
    niceMatched,
    expPenalty,
  };
}

export type FitResult = ReturnType<typeof scoreFit>;
