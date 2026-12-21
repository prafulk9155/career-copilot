import { z } from "zod";
import { structured } from "../llm/structured.js";
import { parseResume } from "../tools/parseResume.js";
import { analyzeJd } from "../tools/analyzeJd.js";
import { scoreFit } from "../tools/scoreFit.js";
import { critique } from "./critic.js";
import type { State } from "./state.js";
import type { AppStore } from "../db/appStore.js";
import { effectiveSkills } from "./memory.js";

export const FIT_THRESHOLD = Number(process.env.FIT_THRESHOLD ?? 60);
export const MAX_REVISIONS = Number(process.env.MAX_REVISIONS ?? 2);

// ---------- Node 1: load inputs + your preferences (a WORKFLOW step: order is known) ----------
export function makeLoadInputsNode(store: AppStore) {
  return async function loadInputs(s: State): Promise<Partial<State>> {
    const [resume, jd, prefs] = await Promise.all([
      parseResume({ path: s.resumePath }),
      analyzeJd({ path: s.jdPath }),
      store.getPrefs(),
    ]);
    return { resume, jd, prefs, log: [`load_inputs: ${resume.skills.length} resume skills, JD "${jd.title}", threshold ${prefs.fitThreshold}`] };
  };
}

// ---------- Node 2: deterministic scoring ----------
export function scoreNode(s: State): Partial<State> {
  const fit = scoreFit({
    resumeSkills: effectiveSkills(s), // resume skills + learned equivalences (Phase 4)
    jdRequired: s.jd!.required,
    jdNiceToHave: s.jd!.niceToHave,
    yearsExperience: s.resume!.yearsExperience,
    yearsRequired: s.jd!.yearsRequired,
  });
  return { fit, log: [`score_fit: ${fit.score}/100 (${fit.verdict})`] };
}

// ---------- Router: decide where to go after scoring ----------
export const threshold = (s: State) => s.prefs?.fitThreshold ?? FIT_THRESHOLD;
export const isBlocked = (s: State) =>
  !!s.jd?.company && (s.prefs?.blockedCompanies ?? []).some((c) => c.toLowerCase() === s.jd!.company!.toLowerCase());

export const routeAfterScore = (s: State) =>
  !isBlocked(s) && s.fit!.score >= threshold(s) ? "retrieve_evidence" : "save_application";

// ---------- Node 3: LLM tailors the resume (the creative step) ----------
const DraftSchema = z.object({
  summary: z.string(),
  bullets: z.array(z.string()),
});

export async function tailorNode(s: State): Promise<Partial<State>> {
  const feedback = s.critique && !s.critique.ok
    ? `\n\nYour previous attempt was REJECTED by the reviewer:\n- ${s.critique.issues.join("\n- ")}\nFix every issue.`
    : "";

  const draft = await structured(
    DraftSchema,
    `You are an honest resume writer. Rewrite the candidate's experience for this job.
RULES: Use ONLY skills from the candidate's skill list. NEVER mention a skill from the "missing" list.
Base every bullet on the EVIDENCE lines from the real resume. Never invent numbers or metrics.
Write a 1-2 sentence summary and 3-5 bullets, each under 200 characters, starting with a strong verb.`,
    `Job: ${s.jd!.title} (${s.jd!.seniority})
JD required: ${s.jd!.required.join(", ")}
Candidate skills: ${effectiveSkills(s).join(", ")}
Evidence from the resume:\n- ${s.evidence.length ? s.evidence.join("\n- ") : "(none found)"}
Candidate roles: ${s.resume!.recentRoles.join(", ")}; years: ${s.resume!.yearsExperience ?? "unknown"}
Missing (DO NOT CLAIM): ${s.fit!.missing.join(", ") || "none"}${feedback}

Return JSON: {"summary": string, "bullets": string[]}`,
  );

  const attempts = s.attempts + 1;
  return { draft, attempts, log: [`tailor_resume: attempt ${attempts}, ${draft.bullets.length} bullets`] };
}

// ---------- Node 4: critic (deterministic verifier) ----------
export function criticNode(s: State): Partial<State> {
  const c = critique(s.draft!, effectiveSkills(s), [...s.jd!.required, ...s.jd!.niceToHave], s.resumeNumbers);
  return { critique: c, log: [`critic: ${c.ok ? "PASS" : `FAIL (${c.issues.length} issues)`}`] };
}

// ---------- Router: the CRITIC LOOP (bounded!) ----------
export const routeAfterCritic = (s: State) => {
  if (s.critique!.ok) return "draft_outreach";
  if (s.attempts < MAX_REVISIONS) return "tailor_resume"; // loop back with feedback
  return "save_application"; // give up safely: saved as needs_manual_review, report shows the warning
};

// ---------- Node 5: final report (plain code, no LLM = no extra cost) ----------
export function reportNode(s: State): Partial<State> {
  const f = s.fit!;
  const lines = [
    `# Fit report: ${s.jd!.title}${s.jd!.company ? ` @ ${s.jd!.company}` : ""}`,
    `**Score:** ${f.score}/100 (${f.verdict})`,
    `**Matched:** ${f.matched.join(", ") || "none"}`,
    `**Missing:** ${f.missing.join(", ") || "none"}`,
  ];
  if (f.expPenalty) lines.push(`**Experience gap penalty:** -${f.expPenalty}`);

  if (s.equivalences.length) {
    lines.push(`**Learned skill matches:** ${s.equivalences.map((e) => `${e.jdSkill} ← ${e.resumeSkill} (${e.source})`).join(", ")}`);
  }
  if (isBlocked(s)) {
    lines.push(`\n${s.jd!.company} is on your blocked list, so nothing was drafted.`);
  } else if (!s.draft) {
    lines.push(`\nScore is below your threshold (${threshold(s)}), so no tailored resume was drafted.`,
      `Close these gaps first: ${f.missing.slice(0, 3).join(", ")}`);
  } else {
    lines.push(`\n## Tailored summary\n${s.draft.summary}`, `\n## Tailored bullets`, ...s.draft.bullets.map((b) => `- ${b}`));
    if (!s.critique?.ok) {
      lines.push(`\n> WARNING: draft still failed review after ${s.attempts} attempts:`,
        ...s.critique!.issues.map((i) => `> - ${i}`));
    } else {
      lines.push(`\n_Verified by critic after ${s.attempts} attempt(s): no unsupported skill claims._`);
    }
  }
  if (s.review) {
    lines.push(`\n## Outreach email (${s.review.action === "approve" ? "approved by you" : "rejected by you"})`,
      `**Subject:** ${s.review.subject}`, "", ...s.review.body.split("\n"));
  }
  if (s.application) {
    lines.push(`\n**Tracker:** application #${s.application.id}, status ${s.application.status}`);
    if (s.application.gmailLink) lines.push(`**Send it yourself:** ${s.application.gmailLink}`);
  }
  return { report: lines.join("\n"), log: ["build_report: done"] };
}
