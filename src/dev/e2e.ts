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
const { openDb } = await import("../db/index.js");
const { Command } = await import("@langchain/langgraph");
const db = await openDb();
console.log(`db: ${db.kind}`);
const graph = buildGraph(db);
const threadId = `e2e-${Date.now()}`;
const config = { configurable: { thread_id: threadId } };
const input = { resumePath: "data/resume.txt", jdPath: "data/jds/1.txt" };

// clean slate for skill memory so the test is repeatable on a persistent MySQL
await db.store.forgetSkillMatch("sql", "mysql");
for (const r of ["javascript","typescript","angular","react","node.js","mongodb","mysql","docker","rag","llm apis","git"])
  for (const j of ["sql","postgresql","langgraph","kubernetes"]) await db.store.forgetSkillMatch(j, r);

// --- Run 1: crashes inside tailor_resume (mock returns HTTP 400) ---
await assert.rejects(graph.invoke(input, config), /400|simulated/);
let snap = await graph.getState(config);
assert.deepEqual(snap.next, ["tailor_resume"], "checkpoint should point at the failed node");
assert.ok(snap.values.fit, "score saved before the crash");
console.log("✓ crash mid-run: state checkpointed, next =", snap.next);

// --- Run 2: resume the SAME thread with input = null -> runs until the human pause ---
await graph.invoke(null, config);
snap = await graph.getState(config);
assert.deepEqual(snap.next, ["human_review"], "graph must pause for human approval");
const pending = snap.tasks.flatMap((t) => t.interrupts ?? []);
assert.equal((pending[0].value as { kind: string }).kind, "approve_outreach");
assert.equal(mock.counts.outreach, 1);
console.log("✓ paused at human_review with the drafted email (interrupt)");

// --- Run 3: the human approves with an edited subject + recruiter email ---
await graph.invoke(new Command({ resume: { action: "approve", subject: "Edited subject", hrEmail: "hr@acme.test" } }), config);
snap = await graph.getState(config);
const s = snap.values;
assert.equal(mock.counts.outreach, 1, "outreach LLM NOT called again on resume");
assert.equal(s.review!.subject, "Edited subject", "human edit wins");
assert.equal(s.application!.status, "approved");
assert.ok(s.application!.gmailLink!.startsWith("https://mail.google.com/mail/?"));
const apps = await db.store.listApplications(5);
assert.ok(apps.some((a) => a.thread_id === threadId && a.status === "approved" && a.hr_email === "hr@acme.test"));
console.log("✓ approved: saved to applications tracker with Gmail compose link");

assert.equal(mock.counts.resume, 1, "resume NOT re-parsed after resume (saved tokens)");
assert.equal(mock.counts.jd, 1, "JD NOT re-analysed after resume");
console.log("✓ resumed from checkpoint without redoing finished nodes");

assert.equal(s.fit!.score, 75); // 7/8 required (sql via learned "mysql") + 2/4 nice - 5
assert.deepEqual(s.equivalences, [{ jdSkill: "sql", resumeSkill: "mysql", source: "llm" }]);
assert.equal(mock.counts.match, 1);
assert.ok(s.evidence.length > 0, "writer got real resume lines");
console.log("✓ memory: LLM learned sql ← mysql and it was saved; evidence lines retrieved");
assert.equal(mock.counts.tailor, 2, "critic rejected attempt 1, tailor ran twice");
assert.equal(s.attempts, 2);
assert.equal(s.critique!.ok, true);
assert.ok(!s.draft!.bullets.join(" ").toLowerCase().includes("postgresql"));
assert.match(s.report, /Verified by critic after 2 attempt/);
console.log("✓ critic loop: hallucinated 'postgresql' rejected, fixed on attempt 2");

// --- Reject path on a second run (auto-approve off, human says no) ---
const t2 = { configurable: { thread_id: `${threadId}-b` } };
await graph.invoke(input, t2);
assert.equal(mock.counts.match, 1, "second run used MEMORY, no new LLM call for skill matching");
assert.equal((await graph.getState(t2)).values.equivalences[0].source, "memory");
console.log("✓ memory: second run reused sql ← mysql without calling the LLM");
assert.deepEqual((await graph.getState(t2)).next, ["human_review"]);
await graph.invoke(new Command({ resume: { action: "reject" } }), t2);
const s2 = (await graph.getState(t2)).values;
assert.equal(s2.application!.status, "rejected_by_user");
assert.equal(s2.application!.gmailLink, null);
console.log("✓ rejected: saved as rejected_by_user, no Gmail link");

// --- Bad resume value is refused (input from outside is validated) ---
const t3 = { configurable: { thread_id: `${threadId}-c` } };
await graph.invoke(input, t3);
await assert.rejects(graph.invoke(new Command({ resume: { action: "send_now" } }), t3));
console.log("✓ invalid human decision rejected by zod");

console.log("\n--- node log ---\n" + s.log.join("\n"));
console.log("\n--- report ---\n" + s.report);

// --- Observability: every LLM call of the run was recorded with its node ---
const stats = await db.store.runStats(threadId);
assert.ok(stats.calls >= 5, `expected >= 5 traced LLM calls, got ${stats.calls}`);
const nodes = stats.byNode.map((b) => b.node);
for (const n of ["load_inputs", "match_skills", "tailor_resume", "draft_outreach"]) assert.ok(nodes.includes(n), `missing trace for ${n}`);
assert.ok(stats.errors >= 1, "the simulated 400 failure is traced as an error");
console.log(`✓ tracing: ${stats.calls} LLM calls recorded by node (${nodes.join(", ")}), ${stats.errors} error`);

// --- Preferences memory: a blocked company is skipped without any drafting ---
const prefsBefore = await db.store.getPrefs();
await db.store.setPref("blockedCompanies", ["Acme Labs"]);
const t4 = { configurable: { thread_id: `${threadId}-d` } };
const tailorBefore = mock.counts.tailor;
await graph.invoke(input, t4);
const s4 = (await graph.getState(t4)).values;
assert.equal(s4.application!.status, "skipped_blocked");
assert.equal(mock.counts.tailor, tailorBefore, "no tailoring for a blocked company");
await db.store.setPref("blockedCompanies", prefsBefore.blockedCompanies);
console.log("✓ preferences: blocked company skipped, no LLM drafting");

// history: one checkpoint per step, newest first
let count = 0;
for await (const _ of db.saver.list(config)) count++;
assert.ok(count >= 10, `expected >= 10 checkpoints, got ${count}`);
console.log(`✓ ${count} checkpoints saved for this run`);

await db.saver.deleteThread(threadId);
assert.equal(await db.saver.getTuple(config), undefined);
console.log("✓ deleteThread removed the run");

await db.close();
await mock.close();
console.log(`\nAll e2e tests passed (${db.kind}).`);
