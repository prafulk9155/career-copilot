// Email queue tests. Uses MySQL when MYSQL_URL is set, otherwise a temp SQLite file. Run: npm run test:queue
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { DraftStateError, DuplicateEmailError, dailyLimit, sendKey } from "../db/emailQueue.js";

const FILE = "traces/queue-test.sqlite";
mkdirSync("traces", { recursive: true });
rmSync(FILE, { force: true });
process.env.CHECKPOINT_DB = FILE;
const { openDb } = await import("../db/index.js");
const db = await openDb();
const q = db.emails;
const run = `queue-${Date.now()}`;
const add = (n: string, company = `${run}-${n}`) =>
  q.add({ thread_id: `${run}-${n}`, job_title: "Backend Engineer", company, subject: "Hello", body: "Draft body" });
const status = async (id: number) => (await q.get(id))!.status;
// Fixed far-future days keep the counters away from real ones; cleared so MySQL reruns start at 0.
const day1 = new Date("2099-01-01T10:00:00Z");
const day2 = new Date("2099-01-02T10:00:00Z");
const clearDays = () => db.sql.run(`DELETE FROM email_send_days WHERE send_day IN ('2099-01-01', '2099-01-02')`);
await clearDays();

try {
  const a = await add("a");
  assert.equal(a.status, "pending");
  assert.equal((await add("a")).id, a.id, "same run = same draft");
  assert.equal(await q.claim(a.id, 5, day1), "not_approved", "a pending draft cannot be claimed");
  await assert.rejects(q.approve(a.id, { hrEmail: " " }), /required/);
  await q.approve(a.id, { hrEmail: "hr@acme.test", subject: "Edited" });
  assert.equal((await q.get(a.id))!.subject, "Edited");
  assert.equal((await q.get(a.id))!.body, "Draft body");
  await assert.rejects(q.approve(a.id, { hrEmail: "hr@acme.test" }), DraftStateError);
  console.log("✓ status flow: pending -> approved, edits kept, invalid moves refused");

  const claims = await Promise.all(Array.from({ length: 8 }, () => q.claim(a.id, 20, day1)));
  assert.equal(claims.filter((c) => c === "claimed").length, 1, "one winner");
  await assert.rejects(q.retry(a.id), DraftStateError, "stuck in sending: no automatic retry");
  await assert.rejects(q.reject(a.id), DraftStateError, "too late to cancel");
  await q.markFailed(a.id, "x".repeat(500));
  await q.retry(a.id);
  assert.equal(await q.claim(a.id, 20, day1), "claimed");
  await q.markSent(a.id);
  assert.equal(await q.claim(a.id, 20, day1), "not_approved");
  await assert.rejects(q.retry(a.id), DraftStateError);
  assert.equal((await q.get(a.id))!.attempts, 2);
  console.log("✓ no double send: 8 parallel claims give 1 winner, a sent draft cannot be retried");

  const b = await add("b", `${run}-A`);
  await assert.rejects(q.approve(b.id, { hrEmail: " HR@acme.test " }), DuplicateEmailError);
  assert.equal(await status(b.id), "pending");
  await q.approve(b.id, { hrEmail: "other@acme.test" });
  await q.reject(b.id);
  assert.equal(await q.claim(b.id, 20, day1), "not_approved", "a cancelled draft is never claimed");
  const c = await add("c", `${run}-a`);
  await q.approve(c.id, { hrEmail: "other@acme.test" }); // key was freed by the cancel
  assert.notEqual(sendKey("a@x.co", "b", "c"), sendKey("a@x.co", "", "b c"));
  console.log("✓ duplicates: same recruiter and job refused across runs, cancel frees the key");

  const ids = await Promise.all(["d", "e", "f", "g", "h"].map(async (n) => {
    const d = await add(n);
    await q.approve(d.id, { hrEmail: "hr@acme.test" });
    return d.id;
  }));
  const day = await Promise.all(ids.map((id) => q.claim(id, 3, day2)));
  assert.equal(day.filter((r) => r === "claimed").length, 3);
  assert.equal(day.filter((r) => r === "limit_reached").length, 2);
  assert.equal(await q.claim(c.id, 0, day2), "limit_reached", "0 stops sending");
  assert.deepEqual([dailyLimit(""), dailyLimit("abc"), dailyLimit("-1"), dailyLimit("0"), dailyLimit("7")], [20, 20, 20, 0, 7]);
  console.log("✓ daily limit: 5 parallel claims with limit 3 give exactly 3");
} finally {
  await db.sql.run(`DELETE FROM email_drafts WHERE thread_id LIKE ?`, [`${run}-%`]);
  await clearDays();
  await db.close();
}
console.log(`Email queue tests passed (${db.kind}).`);
