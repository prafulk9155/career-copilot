// Observability report: npm run traces            -> last runs (calls, tokens, latency)
//                        npm run traces -- <runId> -> per-node breakdown of one run
import { fmtDate } from "../db/fmt.js";
import { openDb } from "../db/index.js";
import { costUsd } from "./trace.js";

const db = await openDb();
const id = process.argv[2];
if (id) {
  const s = await db.store.runStats(id);
  console.log(`\nRun ${id}: ${s.calls} LLM calls, ${s.promptTokens}+${s.completionTokens} tokens, ${(s.latencyMs / 1000).toFixed(1)}s in LLM, ${s.errors} errors, est. $${costUsd(s.promptTokens, s.completionTokens).toFixed(4)}\n`);
  console.table(s.byNode.map((b) => ({ node: b.node, calls: b.calls, tokens: b.tokens, "llm time (s)": (b.latencyMs / 1000).toFixed(2) })));
} else {
  console.table((await db.store.recentRuns(20)).map((r) => ({ run: r.thread_id, started: fmtDate(r.started), calls: Number(r.calls), tokens: Number(r.tokens), "llm time (s)": (Number(r.latency_ms) / 1000).toFixed(1) })));
  console.log("Details for one run: npm run traces -- <run id>");
}
await db.close();
