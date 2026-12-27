// What the approval queue does with your decision: save the email to Gmail Drafts, then finish the paused run.
import { Command } from "@langchain/langgraph";
import { z } from "zod";
import type { EmailQueue } from "../db/emailQueue.js";
import type { Gmail } from "../google/gmail.js";
import type { ReviewDecision } from "../graph/hitl.js";
import type { Graph } from "../graph/runner.js";

export const DraftId = z.object({ id: z.number().int().positive() });
export const DraftIds = z.object({ ids: z.array(z.number().int().positive()).min(1).max(50) });
export const DraftEditBody = DraftId.extend({
  hrEmail: z.string().trim().email("Enter a valid recruiter email").max(255).or(z.literal("")),
  subject: z.string().trim().min(1, "The subject is empty").max(500),
  body: z.string().trim().min(1, "The email is empty").max(10_000),
});

type Deps = { emails: EmailQueue; graph: Graph; gmail: Gmail };
export type DraftResult = { id: number; ok: boolean; message: string };

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Finish the run that waits at human_review. A run that was already decided is left alone. */
async function finishRun(graph: Graph, threadId: string, decision: ReviewDecision): Promise<void> {
  const config = { configurable: { thread_id: threadId } };
  if (!(await graph.getState(config)).next.includes("human_review")) return;
  await graph.invoke(new Command({ resume: decision }), config);
}

async function approveOne({ emails, graph, gmail }: Deps, id: number): Promise<DraftResult> {
  try {
    const before = await emails.get(id);
    if (before?.status === "failed") await emails.retry(id);
    if (before?.status !== "approved") await emails.approve(id); // "approved" = left over from a full day
    const claim = await emails.claim(id);
    if (claim === "limit_reached") return { id, ok: false, message: "Approved, but today's limit is reached. Try again tomorrow." };
    if (claim === "not_approved") return { id, ok: false, message: "This draft was already handled." };
  } catch (e) {
    return { id, ok: false, message: messageOf(e) };
  }
  const d = (await emails.get(id))!; // cannot change any more: it is claimed
  try {
    await gmail.createDraft({ to: d.hr_email!, subject: d.subject, body: d.body });
  } catch (e) {
    await emails.markFailed(id, messageOf(e));
    return { id, ok: false, message: messageOf(e) };
  }
  await emails.markDrafted(id);
  try {
    await finishRun(graph, d.thread_id, { action: "approve", subject: d.subject, body: d.body, hrEmail: d.hr_email! });
  } catch (e) {
    return { id, ok: true, message: `Saved to Gmail Drafts, but the tracker was not updated: ${messageOf(e)}` };
  }
  return { id, ok: true, message: "Saved to Gmail Drafts" };
}

export async function approveDrafts(deps: Deps, ids: number[]): Promise<DraftResult[]> {
  await deps.gmail.accessToken(); // not connected or expired: stop before any draft changes
  const results: DraftResult[] = [];
  for (const id of new Set(ids)) results.push(await approveOne(deps, id));
  return results;
}

export async function rejectDraft({ emails, graph }: Omit<Deps, "gmail">, id: number): Promise<void> {
  await emails.reject(id);
  await finishRun(graph, (await emails.get(id))!.thread_id, { action: "reject" });
}
