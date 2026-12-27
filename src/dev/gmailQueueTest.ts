// Queue -> Gmail Drafts -> tracker, over real HTTP with a fake LLM and a fake Google. Run: npm run test:gmail
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, statSync } from "node:fs";
import { startMockGoogle } from "./mockGoogle.js";
import { startMockLlm } from "./mockLlm.js";

const FILE = "traces/gmail-test.sqlite";
const TOKEN = "traces/gmail-test-token.json";
mkdirSync("traces", { recursive: true });
rmSync(FILE, { force: true });
rmSync(TOKEN, { force: true });
const llm = await startMockLlm();
const google = await startMockGoogle();
Object.assign(process.env, {
  LLM_BASE_URL: llm.url, LLM_API_KEY: "mock", LLM_MODEL: "mock", FIT_THRESHOLD: "60", CHECKPOINT_DB: FILE,
  GOOGLE_TEST_URL: google.url, GMAIL_CLIENT_ID: "id", GMAIL_CLIENT_SECRET: "secret", GMAIL_TOKEN_FILE: TOKEN,
  EMAIL_DAILY_LIMIT: "1000", UI_PASSWORD: "", DEMO_MODE: "", EMBED_MODEL: "",
});
const { buildMessage, encodeHeader } = await import("../google/gmail.js");
const { openDb } = await import("../db/index.js");
const { buildGraph } = await import("../graph/graph.js");
const { Command } = await import("@langchain/langgraph");

// --- message format ---
assert.equal(encodeHeader("Hi\r\nBcc: x@y.z"), "Hi Bcc: x@y.z", "no header injection");
const long = "नमस्ते 👋 ".repeat(12).trim();
const words = encodeHeader(long).split("\r\n ");
assert.ok(words.every((w) => w.length <= 75));
assert.equal(words.map((w) => Buffer.from(w.slice(10, -2), "base64").toString()).join(""), long);
const bodyOf = (raw: string) => Buffer.from(raw.split("\r\n\r\n")[1], "base64").toString();
assert.equal(bodyOf(buildMessage({ to: "a@b.co", subject: "s", body: "₹1\n" + "x".repeat(300) })), "₹1\r\n" + "x".repeat(300));
console.log("✓ message: UTF-8 subject and body, no header injection");

// --- sign-in command ---
const auth = spawn(process.execPath, ["--import", "tsx", "src/google/auth.ts"], { env: process.env, stdio: ["ignore", "pipe", "inherit"] });
const exit = new Promise((r) => auth.once("exit", r));
let printed = "";
const link = await new Promise<URL>((resolve) => auth.stdout.on("data", (c) => {
  printed += c;
  const m = printed.match(/https:\/\/accounts\.google\.com\S+/);
  if (m) resolve(new URL(m[0]));
}));
const back = link.searchParams.get("redirect_uri")!;
assert.equal(link.searchParams.get("scope"), "https://www.googleapis.com/auth/gmail.compose");
assert.equal((await fetch(`${back}/?state=wrong&code=c`)).status, 404, "a wrong state is ignored");
await fetch(`${back}/?state=${encodeURIComponent(link.searchParams.get("state")!)}&code=c`);
assert.equal(await exit, 0);
assert.equal(statSync(TOKEN).mode & 0o777, 0o600);
assert.ok(google.tokenCalls[0].get("code_verifier"));
console.log("✓ gmail:auth: state and PKCE checked, token file private");

// --- five paused runs ---
const db = await openDb();
const graph = buildGraph(db);
const run = `gq-${Date.now()}`;
const thread = (n: number) => `${run}-${n}`;
const start = (n: number, extra = {}) => graph.invoke({ resumePath: "data/resume.txt", jdPath: "data/jds/1.txt", ...extra }, { configurable: { thread_id: thread(n) } });
for (let n = 0; n < 5; n++) await start(n);
await start(9, { autoApprove: true });
const mine = async () => (await db.emails.listOpen()).filter((d) => d.thread_id.startsWith(run));
const drafts = Object.fromEntries((await mine()).map((d) => [d.thread_id, d.id]));
assert.equal(Object.keys(drafts).length, 5, "each paused run is queued once, an auto-approved run is not");
const id = (n: number) => drafts[thread(n)];
const status = async (n: number) => (await db.emails.get(id(n)))!.status;
const tracked = async (n: number) => (await db.store.listApplications(50)).find((a) => a.thread_id === thread(n));

const PORT = "34573";
const url = `http://127.0.0.1:${PORT}`;
const server = spawn(process.execPath, ["--import", "tsx", "src/server/server.ts"], { env: { ...process.env, PORT, HOST: "127.0.0.1" }, stdio: ["ignore", "ignore", "inherit"] });
try {
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    up = await fetch(`${url}/health`).then((r) => r.ok, () => false);
    if (!up) await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(up, "server started");
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`${url}/api/queue/${path}`, { method: "POST", body: JSON.stringify(body) });
    return { status: r.status, data: (await r.json()) as { error?: string; results?: { id: number; ok: boolean; message: string }[] } };
  };
  const prepare = async (n: number, hrEmail: string) => {
    assert.equal((await post("edit", { id: id(n), hrEmail, subject: `Subject ${n}`, body: "Hello there" })).status, 200);
    assert.equal((await post("view", { id: id(n) })).status, 200);
  };
  const approve = async (...ns: number[]) => (await post("approve", { ids: ns.map(id) })).data.results!;

  assert.match((await post("edit", { id: id(0), hrEmail: "nope", subject: "s", body: "b" })).data.error!, /valid recruiter email/);
  await prepare(0, `a-${run}@acme.test`);
  await prepare(1, `b-${run}@acme.test`);
  await prepare(2, `a-${run}@acme.test`); // same recruiter and job as 0
  google.tokenError = "invalid_grant";
  assert.match((await post("approve", { ids: [id(0)] })).data.error!, /expired.*gmail:auth/);
  assert.equal(await status(0), "pending", "an expired connection changes nothing");
  google.tokenError = "";

  const bulk = await approve(0, 1, 2, 3);
  assert.deepEqual(bulk.map((r) => r.ok), [true, true, false, false]);
  assert.match(bulk[2].message, /already approved/);
  assert.match(bulk[3].message, /read it before/);
  assert.equal(google.drafts.length, 2);
  assert.match(google.drafts[0], new RegExp(`^To: a-${run}@acme\\.test\r\nSubject: Subject 0\r\n`));
  assert.equal((await tracked(0))!.status, "approved");
  assert.equal((await tracked(0))!.email_subject, "Subject 0");
  assert.equal((await approve(0))[0].ok, false, "approving twice does nothing");
  assert.equal(google.drafts.length, 2);
  console.log("✓ bulk approve: 2 saved, duplicate and unread refused, tracker updated");

  await prepare(3, `c-${run}@acme.test`);
  google.failNext = 503;
  assert.match((await approve(3))[0].message, /503.*Check your Gmail Drafts/);
  assert.equal(await status(3), "failed");
  assert.equal(await tracked(3), undefined, "the run is still waiting");
  assert.equal((await approve(3))[0].ok, true);
  console.log("✓ Gmail error: draft marked as failed, a new approval works");

  assert.equal((await post("reject", { id: id(2) })).status, 200);
  assert.equal((await tracked(2))!.status, "rejected_by_user");
  await graph.invoke(new Command({ resume: { action: "approve", hrEmail: "x@acme.test" } }), { configurable: { thread_id: thread(4) } });
  assert.equal(await status(4), "manual", "approved on the run's own card: it leaves the queue");
  assert.equal((await mine()).length, 0);
  assert.equal((await post("send", { id: id(0) })).status, 404);
  assert.deepEqual(google.other, [], "only the token and drafts endpoints are ever called");
  console.log("✓ reject and card approval keep queue and tracker in step; nothing is ever sent");
} finally {
  server.kill();
  await db.sql.run(`DELETE FROM email_drafts WHERE thread_id LIKE ?`, [`${run}-%`]);
  await db.close();
  await llm.close();
  await google.close();
}
console.log(`Gmail queue tests passed (${db.kind}).`);
