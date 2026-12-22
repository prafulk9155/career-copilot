// Live UI server: npm run ui  ->  http://localhost:3000
// Streams every graph step to the browser as it happens (NDJSON over HTTP).
import { randomUUID } from "node:crypto";
import http from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "@langchain/langgraph";
import { buildGraph } from "../graph/graph.js";
import { runSteps } from "../graph/runner.js";
import { ReviewDecision } from "../graph/hitl.js";
import { MAX_REVISIONS } from "../graph/nodes.js";
import { costUsd } from "../llm/trace.js";
import { openDb } from "../db/index.js";
import { clientIp, DEMO, demoLimiter, DemoLimitError } from "./demo.js";

const PORT = Number(process.env.PORT ?? 3000);
const MAX_UPLOAD = 6 * 1024 * 1024; // 6 MB JSON body (resume as base64)
const HERE = path.dirname(fileURLToPath(import.meta.url));
const UPLOADS = path.resolve("data", "uploads");

const db = await openDb();
const graph = buildGraph(db);

type RunBody = { sample?: boolean; resumeName?: string; resumeBase64?: string; jdText?: string };
type Send = (o: unknown) => void;

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > (DEMO ? 32 * 1024 : MAX_UPLOAD)) { reject(new Error("File too large (max ~4 MB)")); req.destroy(); return; }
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

http
  .createServer(async (req, res) => {
    try {
      if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
        const html = await readFile(path.join(HERE, "public", "index.html"));
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end(html);
      }
      if (req.method === "GET" && req.url === "/api/applications") {
        res.writeHead(200, { "content-type": "application/json" });
        // The tracker holds what other visitors typed, so the public demo does not show it.
        return res.end(JSON.stringify(DEMO ? [] : await db.store.listApplications(50)));
      }
      if (req.method === "GET" && req.url === "/api/config") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ demo: DEMO }));
      }
      if (req.method === "GET" && req.url === "/health") return void res.writeHead(200).end("ok");
      if (req.method === "POST" && req.url === "/api/run") return await handleRun(req, res);
      if (req.method === "POST" && req.url === "/api/resume") return await handleResume(req, res);
      res.writeHead(404).end("Not found");
    } catch (e) {
      console.error("request failed:", e);
      res.writeHead(500).end("Internal error");
    }
  })
  .listen(PORT, () => {
    console.log(`\nCareer Copilot UI running at  http://localhost:${PORT}  (db: ${db.kind})\n`);
  });
