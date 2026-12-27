// Live UI server: npm run ui  ->  http://localhost:3000
// Streams every graph step to the browser as it happens (NDJSON over HTTP).
import { randomUUID } from "node:crypto";
import http from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "@langchain/langgraph";
import { ZodError } from "zod";
import { buildGraph } from "../graph/graph.js";
import { runSteps } from "../graph/runner.js";
import { ReviewDecision } from "../graph/hitl.js";
import { MAX_REVISIONS } from "../graph/nodes.js";
import { costUsd } from "../llm/trace.js";
import { openDb } from "../db/index.js";
import { dailyLimit } from "../db/emailQueue.js";
import { Gmail } from "../google/gmail.js";
import { Auth, sessionCookie } from "./auth.js";
import { clientIp, DEMO, demoLimiter, DemoLimitError } from "./demo.js";
import { approveDrafts, DraftEditBody, DraftId, DraftIds, rejectDraft } from "./emailQueue.js";

const PORT = Number(process.env.PORT ?? 3000);
const auth = new Auth(process.env.UI_PASSWORD ?? "");
// Without a login the UI holds personal data anyone on the network could open, so it stays on this machine.
const HOST = process.env.HOST || (auth.enabled || DEMO ? "0.0.0.0" : "127.0.0.1");
const MAX_UPLOAD = 6 * 1024 * 1024; // 6 MB JSON body (resume as base64)
const HERE = path.dirname(fileURLToPath(import.meta.url));
const UPLOADS = path.resolve("data", "uploads");

const db = await openDb();
const graph = buildGraph(db);
const gmail = new Gmail();
await db.emails.recoverInterrupted();

type RunBody = { sample?: boolean; resumeName?: string; resumeBase64?: string; jdText?: string };
type Send = (o: unknown) => void;

function readBody(req: http.IncomingMessage, max = DEMO ? 32 * 1024 : MAX_UPLOAD): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) { reject(new Error("File too large (max ~4 MB)")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// Save the uploaded resume + JD inside ./data/uploads (the only place tools may read)
async function prepareInputs(body: RunBody, id: string) {
  if (body.sample) return { resumePath: "data/resume.txt", jdPath: "data/jds/1.txt" };

  if (!body.resumeBase64 || !body.resumeName) throw new Error("Resume file missing");
  const jd = (body.jdText ?? "").trim();
  if (jd.length < 50) throw new Error("The job description is too short. Paste the full text.");

  const ext = path.extname(body.resumeName).toLowerCase();
  if (![".pdf", ".txt"].includes(ext)) throw new Error("Only .pdf or .txt resumes are supported");

  await mkdir(UPLOADS, { recursive: true });
  const resumePath = path.join("data", "uploads", `${id}-resume${ext}`);
  const jdPath = path.join("data", "uploads", `${id}-jd.txt`);
  await writeFile(resumePath, Buffer.from(body.resumeBase64, "base64"));
  await writeFile(jdPath, jd.slice(0, 20000), "utf8");
  return { resumePath, jdPath };
}

/** Stream a run (new or resumed) to the browser until it finishes or pauses for approval. */
async function streamRun(input: unknown, threadId: string, send: Send) {
  for await (const ev of runSteps(graph, input, { configurable: { thread_id: threadId } })) {
    if (ev.type === "node" || ev.type === "next") send(ev);
    if (ev.type === "interrupt") send({ type: "interrupt", threadId, request: ev.value });
    if (ev.type === "done") {
      // Phase 5: totals for the WHOLE run (also the part before the approval pause), from the llm_calls table
      const st = await db.store.runStats(threadId);
      send({
        type: "done",
        report: ev.values.report,
        application: ev.values.application,
        usage: { calls: st.calls, prompt: st.promptTokens, completion: st.completionTokens, costUsd: costUsd(st.promptTokens, st.completionTokens) },
        byNode: st.byNode,
        seconds: st.latencyMs / 1000,
      });
    }
  }
}

// Locally the real error helps; on the public demo it could reveal internals, so it only goes to the log.
function publicMessage(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  if (!DEMO || e instanceof DemoLimitError || message.startsWith("The live demo")) return message;
  console.error("run failed:", e);
  return "This run failed. The free AI quota may be used up; please try again later.";
}

function ndjson(res: http.ServerResponse): Send {
  res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-cache" });
  return (o) => res.write(JSON.stringify(o) + "\n");
}

async function handleRun(req: http.IncomingMessage, res: http.ServerResponse) {
  const send = ndjson(res);
  const id = `ui-${randomUUID()}`; // unguessable: it is all that is needed to resume a run
  try {
    const body = JSON.parse(await readBody(req)) as RunBody;
    if (DEMO) {
      if (!body.sample) throw new Error("The live demo runs with the sample resume and job only.");
      demoLimiter.take(clientIp(req));
    }
    const input = await prepareInputs(body, id);
    send({ type: "start", threadId: id, threshold: (await db.store.getPrefs()).fitThreshold, maxRevisions: MAX_REVISIONS, input });
    send({ type: "next", nodes: ["load_inputs"] });
    await streamRun(input, id, send);
  } catch (e) {
    send({ type: "error", message: publicMessage(e) });
  }
  res.end();
}

// The human's decision from the approval card resumes the paused run.
async function handleResume(req: http.IncomingMessage, res: http.ServerResponse) {
  const send = ndjson(res);
  try {
    const body = JSON.parse(await readBody(req)) as { threadId?: string; decision?: unknown };
    if (!body.threadId || !/^ui-[0-9a-f-]{36}$/.test(body.threadId)) throw new Error("Invalid threadId");
    const decision = ReviewDecision.parse(body.decision);
    const snap = await graph.getState({ configurable: { thread_id: body.threadId } });
    if (!snap.next.includes("human_review")) throw new Error("This run is not waiting for approval");
    await streamRun(new Command({ resume: decision }), body.threadId, send);
  } catch (e) {
    send({ type: "error", message: publicMessage(e) });
  }
  res.end();
}

function json(res: http.ServerResponse, status: number, body: unknown, headers: http.OutgoingHttpHeaders = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

// Approval queue: review many drafts, then save them to Gmail Drafts together.
async function handleQueue(req: http.IncomingMessage, res: http.ServerResponse) {
  if (req.method === "GET" && req.url === "/api/queue") {
    return json(res, 200, { gmail: gmail.configured, limit: dailyLimit(), drafts: await db.emails.listOpen() });
  }
  if (req.method !== "POST") return json(res, 404, { error: "Not found" });
  try {
    const body: unknown = JSON.parse(await readBody(req, 64 * 1024));
    if (req.url === "/api/queue/approve") {
      return json(res, 200, { results: await approveDrafts({ emails: db.emails, graph, gmail }, DraftIds.parse(body).ids) });
    }
    if (req.url === "/api/queue/edit") {
      const { id, ...edit } = DraftEditBody.parse(body);
      await db.emails.edit(id, edit);
    } else if (req.url === "/api/queue/view") await db.emails.markViewed(DraftId.parse(body).id);
    else if (req.url === "/api/queue/reject") await rejectDraft({ emails: db.emails, graph }, DraftId.parse(body).id);
    else return json(res, 404, { error: "Not found" });
    json(res, 200, { ok: true });
  } catch (e) {
    json(res, 400, { error: e instanceof ZodError ? e.issues[0].message : e instanceof Error ? e.message : String(e) });
  }
}

async function page(res: http.ServerResponse, file: string) {
  const html = await readFile(path.join(HERE, "public", file));
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(html);
}

async function handleLogin(req: http.IncomingMessage, res: http.ServerResponse) {
  let password: unknown;
  try {
    password = (JSON.parse(await readBody(req, 4096)) as { password?: unknown } | null)?.password;
  } catch { /* handled below */ }
  if (typeof password !== "string") return json(res, 400, { error: "Enter the password." });
  const result = auth.login(clientIp(req), password);
  if (result === "blocked") return json(res, 429, { error: "Too many wrong passwords. Try again in 15 minutes." });
  if (result === "wrong") return json(res, 401, { error: "Wrong password." });
  const secure = process.env.TRUST_PROXY === "true" && req.headers["x-forwarded-proto"] === "https";
  json(res, 200, { ok: true }, { "set-cookie": sessionCookie(auth.issue(), secure) });
}

http
  .createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/health") return void res.writeHead(200).end("ok");
      // Another website open in the same browser must not be able to start runs here.
      if (req.method === "POST" && req.headers["sec-fetch-site"] === "cross-site") return json(res, 403, { error: "Cross-site request refused" });
      if (auth.enabled) {
        if (req.method === "GET" && req.url === "/login") return await page(res, "login.html");
        if (req.method === "POST" && req.url === "/api/login") return await handleLogin(req, res);
        if (req.method === "POST" && req.url === "/api/logout") return json(res, 200, { ok: true }, { "set-cookie": sessionCookie("", false) });
        if (!auth.allows(req.headers.cookie)) {
          if (req.url?.startsWith("/api/")) return json(res, 401, { error: "Log in first" });
          return void res.writeHead(302, { location: "/login" }).end();
        }
      }
      if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
        return await page(res, "index.html");
      }
      if (req.method === "GET" && req.url === "/api/applications") {
        // The tracker holds what other visitors typed, so the public demo does not show it.
        return json(res, 200, DEMO ? [] : await db.store.listApplications(50));
      }
      if (req.method === "GET" && req.url === "/api/config") {
        return json(res, 200, { demo: DEMO, login: auth.enabled });
      }
      if (!DEMO && /^\/api\/queue(\/|$)/.test(req.url ?? "")) return await handleQueue(req, res);
      if (req.method === "POST" && req.url === "/api/run") return await handleRun(req, res);
      if (req.method === "POST" && req.url === "/api/resume") return await handleResume(req, res);
      res.writeHead(404).end("Not found");
    } catch (e) {
      console.error("request failed:", e);
      res.writeHead(500).end("Internal error");
    }
  })
  .listen(PORT, HOST, () => {
    console.log(`\nCareer Copilot UI running at  http://localhost:${PORT}  (db: ${db.kind}, login: ${auth.enabled ? "on" : "off"})\n`);
    if (!auth.enabled && !DEMO && HOST !== "127.0.0.1") {
      console.warn(`WARNING: listening on ${HOST} without a login. Set UI_PASSWORD unless only you can reach this port.\n`);
    }
  });
