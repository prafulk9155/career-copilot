// Login tests: the Auth class, then the real server over HTTP. Run: npm run test:auth
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { Auth, COOKIE, SESSION_MS } from "../server/auth.js";

const t0 = Date.parse("2026-12-24T10:00:00Z");
const a = new Auth("correct horse");
const token = a.issue(t0);
const cookie = (v: string) => `other=1; ${COOKIE}=${v}`;
assert.ok(a.allows(cookie(token), t0));
assert.ok(!a.allows(cookie(token), t0 + SESSION_MS + 1), "expired");
assert.ok(!a.allows(undefined, t0));
assert.ok(!a.allows(cookie(token.replace(/^\d+/, String(t0 + 10 * SESSION_MS))), t0), "a changed expiry breaks the signature");
assert.ok(!new Auth("new password").allows(cookie(token), t0), "changing the password logs everyone out");
assert.ok(new Auth("").allows(undefined), "no password = no login");
for (let i = 0; i < 5; i++) assert.equal(a.login("ip1", "guess", t0 + i), "wrong");
assert.equal(a.login("ip1", "correct horse", t0 + 10), "blocked");
assert.equal(a.login("ip2", "correct horse", t0 + 10), "ok", "other addresses are not affected");
assert.equal(a.login("ip1", "correct horse", t0 + 16 * 60 * 1000), "ok", "works again after 15 minutes");
console.log("✓ auth: signed sessions, expiry, password change, lockout");

const PORT = "34571";
const url = `http://127.0.0.1:${PORT}`;
mkdirSync("traces", { recursive: true });
rmSync("traces/auth-test.sqlite", { force: true });
const server = spawn(process.execPath, ["--import", "tsx", "src/server/server.ts"], {
  env: { ...process.env, PORT, HOST: "127.0.0.1", UI_PASSWORD: "correct horse", DEMO_MODE: "", MYSQL_URL: "", CHECKPOINT_DB: "traces/auth-test.sqlite" },
  stdio: ["ignore", "ignore", "inherit"],
});
try {
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    up = await fetch(`${url}/health`).then((r) => r.ok, () => false);
    if (!up) await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(up, "server started");
  const post = (p: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url + p, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  const home = await fetch(url, { redirect: "manual" });
  assert.equal(home.status, 302);
  assert.equal(home.headers.get("location"), "/login");
  for (const p of ["/api/applications", "/api/config", "/api/unknown"]) assert.equal((await fetch(url + p)).status, 401, p);
  assert.equal((await post("/api/run", { sample: true })).status, 401);
  assert.equal((await post("/api/resume", {})).status, 401);
  assert.equal((await post("/api/login", { password: "nope" })).status, 401);
  assert.equal((await post("/api/login", null)).status, 400);

  const ok = await post("/api/login", { password: "correct horse" });
  assert.equal(ok.status, 200);
  const set = ok.headers.get("set-cookie")!;
  assert.match(set, /HttpOnly; SameSite=Lax/);
  const session = { cookie: set.split(";")[0] };
  assert.equal((await fetch(`${url}/api/applications`, { headers: session })).status, 200);
  assert.equal((await fetch(url, { headers: session })).status, 200);
  assert.equal((await post("/api/run", { sample: true }, { ...session, "sec-fetch-site": "cross-site" })).status, 403);
  console.log("✓ server: every page and API needs the login, cross-site requests are refused");
} finally {
  server.kill();
}
