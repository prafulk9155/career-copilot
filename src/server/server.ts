// Live UI server: npm run ui  ->  http://localhost:3000
// Streams every graph step to the browser as it happens (NDJSON over HTTP).
import http from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildGraph } from "../graph/graph.js";
import { FIT_THRESHOLD, MAX_REVISIONS } from "../graph/nodes.js";
import { usage } from "../llm/client.js";
import { createCheckpointer } from "../db/checkpointer.js";

const PORT = Number(process.env.PORT ?? 3000);
const MAX_UPLOAD = 6 * 1024 * 1024; // 6 MB JSON body (resume as base64)
const HERE = path.dirname(fileURLToPath(import.meta.url));
const UPLOADS = path.resolve("data", "uploads");

const db = await createCheckpointer();
const graph = buildGraph(db.saver);

type RunBody = { sample?: boolean; resumeName?: string; resumeBase64?: string; jdText?: string };

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_UPLOAD) { reject(new Error("File too large (max ~4 MB)")); req.destroy(); return; }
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

async function handleRun(req: http.IncomingMessage, res: http.ServerResponse) {
  res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-cache" });
  const send = (o: unknown) => res.write(JSON.stringify(o) + "\n");

  const id = `ui-${Date.now()}`;
  const config = { configurable: { thread_id: id } };
  const before = { ...usage };
  const t0 = Date.now();

  try {
    const body = JSON.parse(await readBody(req)) as RunBody;
    const input = await prepareInputs(body, id);
    send({ type: "start", threadId: id, threshold: FIT_THRESHOLD, maxRevisions: MAX_REVISIONS, input });
    send({ type: "next", nodes: ["load_inputs"] });

    for await (const update of await graph.stream(input, { ...config, streamMode: "updates" })) {
      for (const [node, out] of Object.entries(update as Record<string, unknown>)) {
        send({ type: "node", node, out, ms: Date.now() - t0 });
      }
      const snap = await graph.getState(config);
      send({ type: "next", nodes: snap.next });
    }

    const final = (await graph.getState(config)).values;
    send({
      type: "done",
      report: final.report,
      usage: {
        calls: usage.calls - before.calls,
        prompt: usage.prompt - before.prompt,
        completion: usage.completion - before.completion,
      },
      seconds: (Date.now() - t0) / 1000,
    });
  } catch (e) {
    send({ type: "error", message: e instanceof Error ? e.message : String(e) });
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
      if (req.method === "POST" && req.url === "/api/run") return await handleRun(req, res);
      res.writeHead(404).end("Not found");
    } catch (e) {
      res.writeHead(500).end(String(e));
    }
  })
  .listen(PORT, () => {
    console.log(`\nCareer Copilot UI running at  http://localhost:${PORT}  (checkpoints: ${db.kind})\n`);
  });
