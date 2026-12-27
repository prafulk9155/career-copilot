import { interrupt, type LangGraphRunnableConfig } from "@langchain/langgraph";
import { z } from "zod";
import { structured } from "../llm/structured.js";
import type { AppStore, ApplicationStatus } from "../db/appStore.js";
import type { EmailQueue } from "../db/emailQueue.js";
import type { Review, State } from "./state.js";

// ---------- Node: draft the recruiter email (LLM) ----------
const OutreachSchema = z.object({ subject: z.string().min(5).max(150), body: z.string().min(50) });

export async function draftOutreachNode(s: State, config: LangGraphRunnableConfig, emails: EmailQueue): Promise<Partial<State>> {
  const outreach = await structured(
    OutreachSchema,
    `You write short, honest recruiter outreach emails for job applications.
RULES: under 150 words, no greeting fluff, mention 2-3 real strengths from the tailored bullets,
never claim a skill that is not in the candidate's skills, end with a polite call to action. Plain text, no markdown.`,
    `Job: ${s.jd!.title}${s.jd!.company ? ` at ${s.jd!.company}` : ""}
Candidate summary: ${s.draft!.summary}
Tailored bullets:\n- ${s.draft!.bullets.join("\n- ")}
Candidate skills: ${s.resume!.skills.join(", ")}

Return JSON: {"subject": string, "body": string}`,
  );
  // Queue it here and not in human_review, which runs twice. add() ignores a run it already has.
  if (!s.autoApprove) {
    await emails.add({
      thread_id: String(config.configurable?.thread_id ?? "unknown"),
      job_title: s.jd!.title, company: s.jd!.company, subject: outreach.subject, body: outreach.body,
    });
  }
  return { outreach, log: [`draft_outreach: "${outreach.subject}"`] };
}

// ---------- Node: HUMAN-IN-THE-LOOP ----------
// interrupt() pauses the graph and saves state to the DB. The run resumes when someone calls
// graph.invoke(new Command({ resume: <decision> })). On resume THIS NODE RUNS AGAIN from the top,
// and interrupt() returns the decision instead of pausing. That is why there is no LLM call or
// side effect in this node: anything before interrupt() would run twice.
export const ReviewDecision = z.object({
  action: z.enum(["approve", "reject"]),
  subject: z.string().optional(),
  body: z.string().optional(),
  hrEmail: z.string().email().optional().or(z.literal("")),
});
export type ReviewDecision = z.infer<typeof ReviewDecision>;

export type ReviewRequest = {
  kind: "approve_outreach";
  job: string;
  score: number;
  subject: string;
  body: string;
};

export function humanReviewNode(s: State): Partial<State> {
  const o = s.outreach!;
  let decision: ReviewDecision;
  if (s.autoApprove) {
    decision = { action: "approve" };
  } else {
    const raw = interrupt<ReviewRequest, unknown>({
      kind: "approve_outreach",
      job: `${s.jd!.title}${s.jd!.company ? ` @ ${s.jd!.company}` : ""}`,
      score: s.fit!.score,
      subject: o.subject,
      body: o.body,
    });
    decision = ReviewDecision.parse(raw); // the resume value comes from outside: validate it
  }
  const review: Review = {
    action: decision.action,
    subject: decision.subject?.trim() || o.subject, // human edits win
    body: decision.body?.trim() || o.body,
    hrEmail: decision.hrEmail?.trim() || null,
  };
  return { review, log: [`human_review: ${review.action}${decision.subject || decision.body ? " (edited)" : ""}`] };
}

// ---------- Node: save to the applications tracker (code + DB) ----------
export function gmailComposeLink(to: string, subject: string, body: string): string {
  const q = new URLSearchParams({ view: "cm", fs: "1", to, su: subject, body });
  return `https://mail.google.com/mail/?${q.toString()}`;
}

export function makeSaveApplicationNode(store: AppStore, emails: EmailQueue) {
  return async function saveApplicationNode(s: State, config: LangGraphRunnableConfig): Promise<Partial<State>> {
    const threadId = String(config.configurable?.thread_id ?? "unknown");
    let status: ApplicationStatus;
    if (s.prefs?.blockedCompanies.some((c) => c.toLowerCase() === (s.jd!.company ?? "").toLowerCase())) status = "skipped_blocked";
    else if (!s.draft) status = "skipped_low_fit";
    else if (!s.critique?.ok) status = "needs_manual_review";
    else if (s.review?.action === "approve") status = "approved";
    else status = "rejected_by_user";

    const approved = status === "approved";
    const row = await store.saveApplication({
      thread_id: threadId,
      job_title: s.jd!.title,
      company: s.jd!.company,
      score: s.fit!.score,
      verdict: s.fit!.verdict,
      status,
      hr_email: approved ? s.review!.hrEmail : null,
      email_subject: approved ? s.review!.subject : null,
      email_body: approved ? s.review!.body : null,
    });
    if (s.review) await emails.close(threadId, approved ? "manual" : "rejected", approved ? s.review.hrEmail : null);
    // The agent NEVER sends email. It prepares a Gmail compose link; you press Send yourself.
    const gmailLink = approved && s.review!.hrEmail ? gmailComposeLink(s.review!.hrEmail, s.review!.subject, s.review!.body) : null;
    return { application: { id: row.id, status, gmailLink }, log: [`save_application: #${row.id} ${status}`] };
  };
}
