import type { Critique, Draft } from "./state.js";
import { hasSkill, normSkill } from "../tools/skills.js";

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * DETERMINISTIC critic (no LLM): catches the one failure that can cost a candidate a job —
 * claiming a skill they don't have. It checks every JD skill the candidate is MISSING;
 * if the draft mentions it, that's a hallucinated claim.
 *
 * Why not an LLM judge? This rule is checkable by code -> 100% reliable, free, instant.
 * LLM-as-judge (for tone/quality) comes in Phase 5, on top of this.
 */
export function critique(draft: Draft, resumeSkills: string[], jdSkills: string[]): Critique {
  const has = new Set(resumeSkills.map(normSkill));
  const missing = [...new Set(jdSkills.map(normSkill))].filter((s) => !hasSkill(has, s));
  const text = [draft.summary, ...draft.bullets].join("\n").toLowerCase();
  const issues: string[] = [];

  for (const skill of missing) {
    const re = new RegExp(`(^|[^a-z0-9])${escape(skill)}($|[^a-z0-9])`, "i");
    if (re.test(text)) issues.push(`Claims "${skill}" but it is NOT in the resume. Remove it.`);
  }
  if (draft.bullets.length < 3 || draft.bullets.length > 5) {
    issues.push(`Need 3-5 bullets, got ${draft.bullets.length}.`);
  }
  draft.bullets.forEach((b, i) => {
    if (b.length > 220) issues.push(`Bullet ${i + 1} is too long (${b.length} chars, max 220).`);
  });

  return { ok: issues.length === 0, issues };
}
