import { Annotation } from "@langchain/langgraph";
import type { ResumeResult } from "../tools/parseResume.js";
import type { JdResult } from "../tools/analyzeJd.js";
import type { FitResult } from "../tools/scoreFit.js";
import type { Preferences } from "../db/appStore.js";
import type { Equivalence } from "./memory.js";

export type Draft = { summary: string; bullets: string[] };
export type Critique = { ok: boolean; issues: string[] };
export type Outreach = { subject: string; body: string };
export type Review = { action: "approve" | "reject"; subject: string; body: string; hrEmail: string | null };
export type SavedApplication = { id: number; status: string; gmailLink: string | null };

// "last write wins" reducer for plain fields
const last = <T>(init: () => T) => Annotation<T>({ reducer: (_old, next) => next, default: init });

/**
 * The graph's STATE = everything the agent knows at any moment.
 * Every node reads state and returns a PARTIAL update; LangGraph merges it
 * and saves a checkpoint after each node (that is how resume-after-crash works).
 * Note: node names must not equal state keys (e.g. node "build_report", key "report").
 */
export const CopilotState = Annotation.Root({
  resumePath: last<string>(() => ""),
  jdPath: last<string>(() => ""),
  resume: last<ResumeResult | null>(() => null),
  jd: last<JdResult | null>(() => null),
  prefs: last<Preferences | null>(() => null),        // Phase 4: your saved preferences
  equivalences: last<Equivalence[]>(() => []),       // Phase 4: learned skill matches
  fit: last<FitResult | null>(() => null),
  evidence: last<string[]>(() => []),                // Phase 4: real resume lines for the Writer
  resumeNumbers: last<string[]>(() => []),           // Phase 4: numbers that really appear in the resume
  draft: last<Draft | null>(() => null),
  critique: last<Critique | null>(() => null),
  attempts: last<number>(() => 0),
  outreach: last<Outreach | null>(() => null),
  review: last<Review | null>(() => null),
  application: last<SavedApplication | null>(() => null),
  autoApprove: last<boolean>(() => false), // evals/tests: skip the human pause
  report: last<string>(() => ""),
  // append-only reducer: every node adds a log line, nothing is overwritten
  log: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
});

export type State = typeof CopilotState.State;
