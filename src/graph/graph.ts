import { END, START, StateGraph } from "@langchain/langgraph";
import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";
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
export function buildGraph(checkpointer: BaseCheckpointSaver) {
  // Every node's output is checkpointed (MySQL by default, see src/db/checkpointer.ts)
  // -> runs survive crashes and can be resumed.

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
