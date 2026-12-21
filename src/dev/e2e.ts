// End-to-end test of the Phase 2 graph against the mock LLM. Run: npm run test:e2e
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { startMockLlm } from "./mockLlm.js";

// Uses MySQL when MYSQL_URL is set (e.g. npm run test:e2e:mysql), otherwise a temp SQLite file.
const DB = "traces/e2e-checkpoints.sqlite";
mkdirSync("traces", { recursive: true });
rmSync(DB, { force: true });
if (!process.env.MYSQL_URL) process.env.CHECKPOINT_DB = DB;

const mock = await startMockLlm({ failTailorOnce: true });
// env BEFORE importing the LLM client (it reads env at import time)
process.env.LLM_BASE_URL = mock.url;
process.env.LLM_API_KEY = "mock";
process.env.LLM_MODEL = "mock";
process.env.FIT_THRESHOLD = "60";

const { buildGraph } = await import("../graph/graph.js");
const { createCheckpointer } = await import("../db/checkpointer.js");
const db = await createCheckpointer();
console.log(`checkpointer: ${db.kind}`);
const graph = buildGraph(db.saver);
const threadId = `e2e-${Date.now()}`;
const config = { configurable: { thread_id: threadId } };
const input = { resumePath: "data/resume.txt", jdPath: "data/jds/1.txt" };

// --- Run 1: crashes inside tailor_resume (mock returns HTTP 400) ---
await assert.rejects(graph.invoke(input, config), /400|simulated/);
let snap = await graph.getState(config);
assert.deepEqual(snap.next, ["tailor_resume"], "checkpoint should point at the failed node");
assert.ok(snap.values.fit, "score saved before the crash");
console.log("✓ crash mid-run: state checkpointed, next =", snap.next);

// --- Run 2: resume the SAME thread with input = null ---
await graph.invoke(null, config);
snap = await graph.getState(config);
const s = snap.values;

assert.equal(mock.counts.resume, 1, "resume NOT re-parsed after resume (saved tokens)");
assert.equal(mock.counts.jd, 1, "JD NOT re-analysed after resume");
console.log("✓ resumed from checkpoint without redoing finished nodes");

assert.equal(s.fit!.score, 74);
assert.equal(mock.counts.tailor, 2, "critic rejected attempt 1, tailor ran twice");
assert.equal(s.attempts, 2);
assert.equal(s.critique!.ok, true);
assert.ok(!s.draft!.bullets.join(" ").toLowerCase().includes("postgresql"));
assert.match(s.report, /Verified by critic after 2 attempt/);
console.log("✓ critic loop: hallucinated 'postgresql' rejected, fixed on attempt 2");

console.log("\n--- node log ---\n" + s.log.join("\n"));
console.log("\n--- report ---\n" + s.report);

// history: one checkpoint per step, newest first
let count = 0;
for await (const _ of db.saver.list(config)) count++;
assert.ok(count >= 8, `expected >= 8 checkpoints, got ${count}`);
console.log(`✓ ${count} checkpoints saved for this run`);

await db.saver.deleteThread(threadId);
assert.equal(await db.saver.getTuple(config), undefined);
console.log("✓ deleteThread removed the run");

await db.close();
await mock.close();
console.log(`\nAll Phase 2 e2e tests passed (${db.kind}).`);
