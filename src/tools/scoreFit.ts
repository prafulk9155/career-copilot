import { z } from "zod";
import { hasSkill, normList } from "./skills.js";

export const ScoreFitInput = z.object({
  resumeSkills: z.array(z.string()).describe("Skills from parse_resume output"),
  jdRequired: z.array(z.string()).describe("'required' from analyze_jd output"),
  jdNiceToHave: z.array(z.string()).default([]).describe("'niceToHave' from analyze_jd output"),
  yearsExperience: z.number().nullable().default(null),
  yearsRequired: z.number().nullable().default(null),
});

/**
 * Scoring settings. Picked by `npm run eval:calibrate` against the labeled cases, not by feel.
 * must + nice = 100 points. Below `stretchAt` the verdict is "weak".
 */
export type Scoring = { must: number; nice: number; perYear: number; maxPenalty: number; strongAt: number; stretchAt: number };
export const SCORING: Scoring = { must: 85, nice: 15, perYear: 5, maxPenalty: 15, strongAt: 75, stretchAt: 50 };

/** What the score depends on: share of must-haves and nice-to-haves matched (0-1), and missing years. */
export type FitFeatures = { must: number; nice: number; gapYears: number };

export const penalty = (gapYears: number, cfg: Scoring = SCORING) => Math.min(cfg.maxPenalty, gapYears * cfg.perYear);
export const points = (f: FitFeatures, cfg: Scoring = SCORING) =>
  Math.max(0, Math.round(f.must * cfg.must + f.nice * cfg.nice - penalty(f.gapYears, cfg)));

export type Verdict = "strong" | "stretch" | "weak";
export const verdictOf = (score: number, cfg: Scoring = SCORING): Verdict =>
  score >= cfg.strongAt ? "strong" : score >= cfg.stretchAt ? "stretch" : "weak";

// DETERMINISTIC scoring: no LLM. Same input -> same score. Cheap, fast, unit-testable.
export function scoreFit(raw: unknown) {
  const i = ScoreFitInput.parse(raw);
  const has = new Set(normList(i.resumeSkills));
  const req = normList(i.jdRequired);
  const nice = normList(i.jdNiceToHave);

  const matched = req.filter((s) => hasSkill(has, s));
  const missing = req.filter((s) => !hasSkill(has, s));
  const niceMatched = nice.filter((s) => hasSkill(has, s));

  const features: FitFeatures = {
    must: req.length ? matched.length / req.length : 1,
    nice: nice.length ? niceMatched.length / nice.length : 1,
    gapYears: i.yearsRequired != null && i.yearsExperience != null ? Math.max(0, i.yearsRequired - i.yearsExperience) : 0,
  };
  const score = points(features);
  return {
    score,
    verdict: verdictOf(score),
    matched,
    missing,
    niceMatched,
    expPenalty: penalty(features.gapYears),
    features,
  };
}

export type FitResult = ReturnType<typeof scoreFit>;
