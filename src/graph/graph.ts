import { END, START, StateGraph } from "@langchain/langgraph";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";
import { CopilotState } from "./state.js";
import {
  criticNode, loadInputs, reportNode, routeAfterCritic, routeAfterScore, scoreNode, tailorNode,
} from "./nodes.js";

/*
  START -> load_inputs -> score_fit --(score >= threshold?)--> tailor_resume -> critic
                                    \--(no)----------------> build_report      |  ^
                                                                               |  | FAIL & attempts < max
                                                     build_report <--PASS------+--+
  build_report -> END
*/
export function buildGraph(dbPath = "checkpoints.sqlite") {
  // Every node's output is checkpointed to SQLite -> runs survive crashes and can be resumed.
  // (Phase 6 swaps this for a Postgres checkpointer on the server.)
  const checkpointer = SqliteSaver.fromConnString(dbPath);

  return new StateGraph(CopilotState)
    .addNode("load_inputs", loadInputs)
    .addNode("score_fit", scoreNode)
    .addNode("tailor_resume", tailorNode)
    .addNode("critic", criticNode)
    .addNode("build_report", reportNode)
    .addEdge(START, "load_inputs")
    .addEdge("load_inputs", "score_fit")
    .addConditionalEdges("score_fit", routeAfterScore, ["tailor_resume", "build_report"])
    .addEdge("tailor_resume", "critic")
    .addConditionalEdges("critic", routeAfterCritic, ["tailor_resume", "build_report"])
    .addEdge("build_report", END)
    .compile({ checkpointer });
}
