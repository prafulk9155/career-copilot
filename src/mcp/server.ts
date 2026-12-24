// MCP server: lets any MCP client (Claude Desktop, Claude Code, Cursor...) use Career Copilot as tools.
// Run: npm run mcp   (stdio transport). Human-in-the-loop still applies: evaluate_job pauses for approval,
// and only approve_outreach (called after YOU decide) finishes the run.
import "./stdioSafe.js";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Command } from "@langchain/langgraph";
import { z } from "zod";
import { openDb } from "../db/index.js";
import { buildGraph } from "../graph/graph.js";
import { runSteps } from "../graph/runner.js";
import { safePath } from "../tools/safePath.js";
import { costUsd } from "../llm/trace.js";
import type { State } from "../graph/state.js";

const db = await openDb();
const graph = buildGraph(db);
const server = new McpServer({ name: "career-copilot", version: "0.8.0" });

const text = (o: unknown) => ({ content: [{ type: "text" as const, text: typeof o === "string" ? o : JSON.stringify(o, null, 2) }] });
const fail = (msg: string) => ({ ...text(`Error: ${msg}`), isError: true });

/** Run until done or paused, and summarise the state for the calling model. */
async function drive(input: unknown, runId: string) {
  let paused = null;
  for await (const ev of runSteps(graph, input, { configurable: { thread_id: runId } })) {
    if (ev.type === "interrupt") paused = ev.value;
  }
  const s = (await graph.getState({ configurable: { thread_id: runId } })).values as State;
  return {
    run_id: runId,
    status: paused ? "waiting_for_approval" : s.application?.status ?? "done",
    job: s.jd ? `${s.jd.title}${s.jd.company ? ` @ ${s.jd.company}` : ""}` : null,
    score: s.fit?.score ?? null,
    verdict: s.fit?.verdict ?? null,
    matched: s.fit?.matched ?? [],
    missing: s.fit?.missing ?? [],
    learned_skill_matches: s.equivalences,
    tailored_bullets: s.draft?.bullets ?? [],
    critic_passed: s.critique?.ok ?? null,
    outreach_draft: paused ? { subject: paused.subject, body: paused.body } : null,
    gmail_link: s.application?.gmailLink ?? null,
    next_step: paused
      ? "Show the draft to the user. After the USER decides, call approve_outreach with their decision. Never approve on your own."
      : null,
  };
}

server.registerTool(
  "evaluate_job",
  {
    title: "Evaluate a job against a resume",
    description:
      "Scores how well a resume fits a job description, tailors resume bullets (verified: no invented skills or numbers) " +
      "and drafts a recruiter email. Pauses for human approval; returns run_id and status 'waiting_for_approval' when it does.",
    inputSchema: {
      resume_path: z.string().describe("Path of the resume inside the project's data/ folder, e.g. data/resume.txt or data/my_resume.pdf"),
      jd_text: z.string().min(50).describe("Full job description text"),
    },
  },
  async ({ resume_path, jd_text }) => {
    try {
      safePath(resume_path); // only files under ./data
      const runId = `mcp-${Date.now()}`;
      await mkdir(path.join("data", "uploads"), { recursive: true });
      const jdPath = path.join("data", "uploads", `${runId}-jd.txt`);
      await writeFile(jdPath, jd_text.slice(0, 20000), "utf8");
      return text(await drive({ resumePath: resume_path, jdPath }, runId));
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "approve_outreach",
  {
    title: "Apply the user's decision on a paused run",
    description:
      "Resumes a run that is waiting_for_approval with the USER's decision. Only call this after the user explicitly " +
      "approved or rejected the draft. The agent never sends email; approval saves the application and returns a Gmail compose link.",
    inputSchema: {
      run_id: z.string().regex(/^mcp-\d+$/),
      action: z.enum(["approve", "reject"]),
      subject: z.string().optional().describe("Edited subject, if the user changed it"),
      body: z.string().optional().describe("Edited body, if the user changed it"),
      hr_email: z.string().email().optional().describe("Recruiter email for the Gmail link"),
    },
  },
  async ({ run_id, action, subject, body, hr_email }) => {
    try {
      const snap = await graph.getState({ configurable: { thread_id: run_id } });
      if (!snap.next.includes("human_review")) return fail("This run is not waiting for approval.");
      return text(await drive(new Command({ resume: { action, subject, body, hrEmail: hr_email ?? "" } }), run_id));
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "list_applications",
  {
    title: "List tracked applications",
    description: "Returns the most recent applications from the tracker (job, score, status, recruiter).",
    inputSchema: { limit: z.number().int().min(1).max(100).optional() },
    annotations: { readOnlyHint: true },
  },
  async ({ limit }) => {
    const rows = await db.store.listApplications(limit ?? 20);
    return text(rows.map((r) => ({ id: r.id, job: r.job_title, company: r.company, score: r.score, status: r.status, recruiter: r.hr_email })));
  },
);

server.registerTool(
  "run_stats",
  {
    title: "Cost and latency of a run",
    description: "LLM calls, tokens, latency and estimated cost of one run, broken down by graph node.",
    inputSchema: { run_id: z.string() },
    annotations: { readOnlyHint: true },
  },
  async ({ run_id }) => {
    const s = await db.store.runStats(run_id);
    return text({ ...s, estimated_cost_usd: costUsd(s.promptTokens, s.completionTokens) });
  },
);

await server.connect(new StdioServerTransport());
console.error(`career-copilot MCP server ready (db: ${db.kind})`);
