import { z } from "zod";
import { structured } from "../llm/structured.js";
import { readText } from "../tools/readText.js";
import { hasSkill, normSkill } from "../tools/skills.js";
import type { AppStore, SkillJudgment } from "../db/appStore.js";
import type { State } from "./state.js";
import { nearest } from "../llm/embeddings.js";

export type Equivalence = { jdSkill: string; resumeSkill: string; source: "memory" | "llm" };

/**
 * Skills the candidate effectively has = resume skills + JD skills proven equivalent
 * (e.g. JD "sql" is covered by resume "mysql"). Used by BOTH scorer and critic, so they agree.
 */
export function effectiveSkills(s: Pick<State, "resume" | "equivalences">): string[] {
  return [...(s.resume?.skills ?? []), ...(s.equivalences ?? []).map((e) => e.jdSkill)];
}

// ---------- Node: skill matching with LONG-TERM MEMORY ----------
/** With embeddings on, the LLM compares a JD skill with this many of the closest resume skills, not all of them. */
const SHORTLIST = 8;

const MatchSchema = z.object({
  matches: z.array(z.object({ jd: z.string(), resume: z.string().nullable() })),
});

export function makeMatchSkillsNode(store: AppStore) {
  return async function matchSkillsNode(s: State): Promise<Partial<State>> {
    const resumeSkills = s.resume!.skills.map(normSkill);
    const have = new Set(resumeSkills);
    const jdSkills = [...new Set([...s.jd!.required, ...s.jd!.niceToHave].map(normSkill))];
    const unmatched = jdSkills.filter((j) => !hasSkill(have, j)); // rules (Phase 2) first: free

    if (!unmatched.length) return { equivalences: [], log: ["match_skills: all JD skills matched by rules"] };

    // 1) Ask MEMORY first: what did we learn in earlier runs?
    const known = await store.getSkillJudgments(unmatched);
    const equivalences: Equivalence[] = [];
    const open: string[] = [];
    for (const j of unmatched) {
      const hit = known.find((k) => k.jdSkill === j && k.equivalent && have.has(k.resumeSkill));
      if (hit) { equivalences.push({ jdSkill: j, resumeSkill: hit.resumeSkill, source: "memory" }); continue; }
      open.push(j);
    }

    // Candidates per JD skill: the closest resume skills by meaning, or all of them without embeddings.
    // With a shortlist, adding an unrelated skill to the resume no longer re-opens every old judgment.
    const near = resumeSkills.length > SHORTLIST ? await nearest(open, resumeSkills, SHORTLIST) : null;
    const candidates = new Map(open.map((j, i) => [j, near?.[i] ?? resumeSkills]));
    const unknown = open.filter((j) => // not yet judged against all its candidates -> ask the LLM
      !candidates.get(j)!.every((r) => known.some((k) => k.jdSkill === j && k.resumeSkill === r)));

    // 2) Only the truly unknown skills go to the LLM (one call for all of them)
    let llmCount = 0;
    if (unknown.length) {
      const out = await structured(
        MatchSchema,
        `You decide skill equivalence for job matching. For each JD skill, return the ONE resume skill that clearly
covers it (a synonym, the same technology under another name, or a specific product of a general skill, e.g.
"mysql" covers "sql", "express" covers "node.js frameworks"). Return null if none clearly covers it.
Related but different technologies are NOT equivalent: "mysql" does not cover "postgresql", "angular" does not cover "react".`,
        `JD skills to check: ${JSON.stringify(unknown)}
${near
  ? `Closest resume skills for each (pick only from its own list): ${JSON.stringify(Object.fromEntries(unknown.map((j) => [j, candidates.get(j)])))}`
  : `Resume skills: ${JSON.stringify(resumeSkills)}`}
Return JSON: {"matches": [{"jd": string, "resume": string | null}]}`,
      );
      // 3) VALIDATE the LLM (it can only pick skills that really exist on both sides), then REMEMBER
      const judgments: SkillJudgment[] = [];
      for (const j of unknown) {
        const m = out.matches.find((x) => normSkill(x.jd) === j);
        const r = m?.resume ? normSkill(m.resume) : null;
        const valid = r !== null && candidates.get(j)!.includes(r);
        for (const rs of candidates.get(j)!) judgments.push({ jdSkill: j, resumeSkill: rs, equivalent: valid && rs === r, source: "llm" });
        if (valid) { equivalences.push({ jdSkill: j, resumeSkill: r!, source: "llm" }); llmCount++; }
      }
      await store.saveSkillJudgments(judgments);
    }

    const fromMemory = equivalences.filter((e) => e.source === "memory").length;
    return {
      equivalences,
      log: [`match_skills: ${unmatched.length} unmatched, ${fromMemory} from memory, ${unknown.length} asked LLM, ${llmCount} learned`],
    };
  };
}

// ---------- Node: retrieve evidence from the resume (grounding, a tiny RAG) ----------
// The Writer gets the candidate's REAL resume lines for the matched skills, instead of only a skill list.
// Whole-word matching comes first: free and exact. With embeddings on, a matched skill that no line names
// also gets its closest line. Every line is copied from the resume, so a poor match can't invent anything.
export async function retrieveEvidenceNode(s: State): Promise<Partial<State>> {
  const text = await readText(s.resumePath);
  const lines = text.split(/\r?\n|(?<=[.!?])\s+(?=[A-Z])/).map((l) => l.trim()).filter((l) => l.length > 25 && l.length < 400);
  const skills = s.fit!.matched.concat(s.fit!.niceMatched);
  // JD "sql" matched through resume "mysql": the resume line says "mysql", so look for both names.
  const names = (sk: string) => [sk, ...s.equivalences.filter((e) => e.jdSkill === sk).map((e) => e.resumeSkill)];
  const mentions = (line: string, sk: string) => names(sk).some((n) =>
    new RegExp(`(^|[^a-z0-9])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9])`).test(line.toLowerCase()));
  const scored = lines.map((line) => ({ line, score: skills.filter((sk) => mentions(line, sk)).length }));
  const exact = scored.filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 8).map((x) => x.line);

  const unnamed = skills.filter((sk) => !lines.some((l) => mentions(l, sk)));
  const semantic = (await nearest(unnamed, lines, 1))?.flat() ?? [];
  const evidence = [...new Set([...exact, ...semantic])].slice(0, 10);
  const resumeNumbers = [...new Set(text.match(/\d+(?:\.\d+)?%?/g) ?? [])];
  return { evidence, resumeNumbers, log: [`retrieve_evidence: ${evidence.length} resume lines`] };
}

