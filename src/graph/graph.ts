import { END, START, StateGraph, type LangGraphRunnableConfig } from "@langchain/langgraph";
import { traceContext } from "../llm/trace.js";
import type { State } from "./state.js";
import type { Db } from "../db/index.js";
import { draftOutreachNode, humanReviewNode, makeSaveApplicationNode } from "./hitl.js";
import { makeMatchSkillsNode, retrieveEvidenceNode } from "./memory.js";
import { CopilotState } from "./state.js";
import {
  criticNode, makeLoadInputsNode, reportNode, routeAfterCritic, routeAfterScore, scoreNode, tailorNode,
} from "./nodes.js";

/*
  START -> load_inputs -> match_skills -> score_fit --(score >= threshold, not blocked)--> retrieve_evidence -> tailor_resume -> critic
                                     \--(below)--------------------------+       |  ^ FAIL & attempts left
                                                                          |       |  |
                         critic PASS -> draft_outreach -> human_review    |       +--+
                                         (LLM)             (interrupt:    |  critic gave up
                                                            YOU decide)   |       |
                                                                 |        v       v
                                                                 +--> save_application -> build_report -> END
*/
/** Wrap a node so every LLM call inside it is traced with (run id, node name). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function traced<R>(node: string, fn: (s: State, c: LangGraphRunnableConfig) => R) {
  return (s: State, c: LangGraphRunnableConfig): R =>
    traceContext.run({ threadId: String(c.configurable?.thread_id ?? "none"), node }, () => fn(s, c));
}

export function buildGraph(db: Pick<Db, "saver" | "store" | "emails">) {
  // Every node's output is checkpointed (MySQL by default) -> runs survive crashes,
  // and a run paused at human_review can be resumed hours later, even from another process.
  return new StateGraph(CopilotState)
    .addNode("load_inputs", traced("load_inputs", makeLoadInputsNode(db.store)))
    .addNode("match_skills", traced("match_skills", makeMatchSkillsNode(db.store)))
    .addNode("score_fit", traced("score_fit", scoreNode))
    .addNode("retrieve_evidence", traced("retrieve_evidence", retrieveEvidenceNode))
    .addNode("tailor_resume", traced("tailor_resume", tailorNode))
    .addNode("critic", traced("critic", criticNode))
    .addNode("draft_outreach", traced("draft_outreach", (s, c) => draftOutreachNode(s, c, db.emails)))
    .addNode("human_review", traced("human_review", humanReviewNode))
    .addNode("save_application", traced("save_application", makeSaveApplicationNode(db.store, db.emails)))
    .addNode("build_report", traced("build_report", reportNode))
    .addEdge(START, "load_inputs")
    .addEdge("load_inputs", "match_skills")
    .addEdge("match_skills", "score_fit")
    .addConditionalEdges("score_fit", routeAfterScore, ["retrieve_evidence", "save_application"])
    .addEdge("retrieve_evidence", "tailor_resume")
    .addEdge("tailor_resume", "critic")
    .addConditionalEdges("critic", routeAfterCritic, ["tailor_resume", "draft_outreach", "save_application"])
    .addEdge("draft_outreach", "human_review")
    .addEdge("human_review", "save_application")
    .addEdge("save_application", "build_report")
    .addEdge("build_report", END)
    .compile({ checkpointer: db.saver });
}
