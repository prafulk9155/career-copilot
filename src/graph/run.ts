import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { Command } from "@langchain/langgraph";
import { buildGraph } from "./graph.js";
import { runSteps } from "./runner.js";
import type { ReviewDecision, ReviewRequest } from "./hitl.js";
import { usage } from "../llm/client.js";
import { openDb } from "../db/index.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

const resumePath = arg("resume") ?? "data/resume.txt";
const jdPath = arg("jd") ?? "data/jds/1.txt";
const resumeThread = arg("resume-thread"); // continue a crashed / paused run
const autoApprove = process.argv.includes("--yes");
const threadId = resumeThread ?? `run-${Date.now()}`;

const db = await openDb();
const graph = buildGraph(db);
const config = { configurable: { thread_id: threadId } };
const rl = createInterface({ input: stdin, output: stdout });

/** Ask the human in the terminal (this is the human-in-the-loop). */
async function askHuman(req: ReviewRequest): Promise<ReviewDecision> {
  console.log(`\n────────── APPROVAL NEEDED ──────────`);
  console.log(`Job: ${req.job}   Score: ${req.score}/100`);
  console.log(`Subject: ${req.subject}\n\n${req.body}\n`);
  const a = (await rl.question("[a]pprove  [e]dit  [r]eject ? ")).trim().toLowerCase();
  if (a.startsWith("r")) return { action: "reject" };
  let subject: string | undefined;
  let body: string | undefined;
  if (a.startsWith("e")) {
    subject = (await rl.question("New subject (Enter = keep): ")).trim() || undefined;
    body = (await rl.question("New body, one line (Enter = keep): ")).trim() || undefined;
  }
  const hrEmail = (await rl.question("Recruiter email (Enter = skip): ")).trim();
  return { action: "approve", subject, body, hrEmail };
}

console.log(`\nCareer Copilot\nthread: ${threadId}${resumeThread ? "  (resuming)" : ""} | db: ${db.kind}\n`);
const t0 = Date.now();

// First call starts the run (or continues it with input = null); later calls resume after approval.
let input: unknown = resumeThread ? null : { resumePath, jdPath, autoApprove };
for (;;) {
  let paused: ReviewRequest | null = null;
  for await (const ev of runSteps(graph, input, config)) {
    if (ev.type === "node") console.log(`  ✓ ${ev.node.padEnd(16)} ${ev.out.log?.join(" | ") ?? ""}`);
    if (ev.type === "interrupt") paused = ev.value;
    if (ev.type === "done") console.log(`\n${ev.values.report}\n`);
  }
  if (!paused) break;
  if (!stdin.isTTY) {
    console.log(`\n⏸  Paused for approval. Resume with: npm run agent -- --resume-thread ${threadId}`);
    break;
  }
  input = new Command({ resume: await askHuman(paused) });
}

console.log(`LLM calls: ${usage.calls} | tokens in/out: ${usage.prompt}/${usage.completion} | time: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.log(`Applications so far: npm run apps\n`);
rl.close();
await db.close();
