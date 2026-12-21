import { buildGraph } from "./graph.js";
import { usage } from "../llm/client.js";
import { createCheckpointer } from "../db/checkpointer.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

const resumePath = arg("resume") ?? "data/resume.txt";
const jdPath = arg("jd") ?? "data/jds/1.txt";
const resumeThread = arg("resume-thread"); // continue a crashed / stopped run
const threadId = resumeThread ?? `run-${Date.now()}`;

const db = await createCheckpointer();
const graph = buildGraph(db.saver);
const config = { configurable: { thread_id: threadId } };

console.log(`\nCareer Copilot — Phase 2 (LangGraph)\nthread: ${threadId}${resumeThread ? "  (resuming)" : ""} | checkpoints: ${db.kind}\n`);
const t0 = Date.now();

// input = null means "continue from the last checkpoint of this thread"
const input = resumeThread ? null : { resumePath, jdPath };

// streamMode "updates" = one event per finished node -> live progress for free (Phase 6 UI uses this)
for await (const update of await graph.stream(input, { ...config, streamMode: "updates" })) {
  for (const [node, out] of Object.entries(update as Record<string, { log?: string[] }>)) {
    console.log(`  ✓ ${node.padEnd(14)} ${out?.log?.join(" | ") ?? ""}`);
  }
}

const final = (await graph.getState(config)).values;
console.log(`\n${final.report}\n`);
console.log(
  `LLM calls: ${usage.calls} | tokens in/out: ${usage.prompt}/${usage.completion} | time: ${((Date.now() - t0) / 1000).toFixed(1)}s`,
);
console.log(`Resume this run later with: npm run agent -- --resume-thread ${threadId}\n`);
await db.close();
