import { END, START, StateGraph } from "@langchain/langgraph";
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
export function buildGraph(db: Pick<Db, "saver" | "store">) {
  // Every node's output is checkpointed (MySQL by default) -> runs survive crashes,
  // and a run paused at human_review can be resumed hours later, even from another process.
  return new StateGraph(CopilotState)
    .addNode("load_inputs", makeLoadInputsNode(db.store))
    .addNode("match_skills", makeMatchSkillsNode(db.store))
    .addNode("score_fit", scoreNode)
    .addNode("retrieve_evidence", retrieveEvidenceNode)
    .addNode("tailor_resume", tailorNode)
    .addNode("critic", criticNode)
    .addNode("draft_outreach", draftOutreachNode)
    .addNode("human_review", humanReviewNode)
    .addNode("save_application", makeSaveApplicationNode(db.store))
    .addNode("build_report", reportNode)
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
