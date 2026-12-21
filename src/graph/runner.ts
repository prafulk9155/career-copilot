import type { buildGraph } from "./graph.js";
import type { State } from "./state.js";
import type { ReviewRequest } from "./hitl.js";

export type Graph = ReturnType<typeof buildGraph>;
export type RunEvent =
  | { type: "node"; node: string; out: Partial<State> }
  | { type: "next"; nodes: string[] }
  | { type: "interrupt"; value: ReviewRequest }
  | { type: "done"; values: State };

/**
 * Runs (or resumes) a graph and yields one event per finished node.
 * Ends with "interrupt" (paused, waiting for a human) or "done".
 * Used by the CLI, the web UI and the MCP server, so all three behave the same.
 */
export async function* runSteps(graph: Graph, input: unknown, config: { configurable: { thread_id: string } }): AsyncGenerator<RunEvent> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for await (const update of await graph.stream(input as any, { ...config, streamMode: "updates" })) {
    for (const [node, out] of Object.entries(update as Record<string, Partial<State>>)) {
      if (node === "__interrupt__") continue;
      yield { type: "node", node, out };
    }
    const snap = await graph.getState(config);
    if (snap.next.length) yield { type: "next", nodes: [...snap.next] };
  }
  const snap = await graph.getState(config);
  const pending = snap.tasks.flatMap((t) => t.interrupts ?? []);
  if (pending.length) yield { type: "interrupt", value: pending[0].value as ReviewRequest };
  else yield { type: "done", values: snap.values as State };
}
