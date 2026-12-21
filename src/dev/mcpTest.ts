// End-to-end test of the MCP server over real stdio, against the mock LLM: npm run test:mcp
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startMockLlm } from "./mockLlm.js";

const mock = await startMockLlm();
const DB = "traces/mcp-test.sqlite";
rmSync(DB, { force: true });
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  LLM_BASE_URL: mock.url, LLM_API_KEY: "mock", LLM_MODEL: "mock", CHECKPOINT_DB: DB, MYSQL_URL: "",
};
const transport = new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", "src/mcp/server.ts"], env, stderr: "pipe" });
const client = new Client({ name: "test", version: "1.0.0" });
await client.connect(transport);

const tools = (await client.listTools()).tools.map((t) => t.name).sort();
assert.deepEqual(tools, ["approve_outreach", "evaluate_job", "list_applications", "run_stats"]);
console.log("✓ tools:", tools.join(", "));

const jd = (await import("node:fs")).readFileSync("data/jds/1.txt", "utf8");
const parse = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0].text);
const ev = parse(await client.callTool({ name: "evaluate_job", arguments: { resume_path: "data/resume.txt", jd_text: jd } }));
assert.equal(ev.status, "waiting_for_approval");
assert.ok(ev.outreach_draft.subject);
console.log(`✓ evaluate_job: score ${ev.score}, paused for approval (${ev.run_id})`);

const bad = await client.callTool({ name: "evaluate_job", arguments: { resume_path: "../../etc/passwd", jd_text: jd } });
assert.equal((bad as { isError?: boolean }).isError, true);
console.log("✓ path outside data/ refused");

const ap = parse(await client.callTool({ name: "approve_outreach", arguments: { run_id: ev.run_id, action: "approve", hr_email: "hr@acme.test" } }));
assert.equal(ap.status, "approved");
assert.ok(ap.gmail_link.startsWith("https://mail.google.com/"));
console.log("✓ approve_outreach: approved, Gmail link returned");

const apps = parse(await client.callTool({ name: "list_applications", arguments: {} }));
assert.equal(apps[0].status, "approved");
const st = parse(await client.callTool({ name: "run_stats", arguments: { run_id: ev.run_id } }));
assert.ok(st.calls >= 4);
console.log(`✓ list_applications + run_stats (${st.calls} LLM calls traced)`);

await client.close();
await mock.close();
rmSync(DB, { force: true });
console.log("\nAll MCP tests passed.");
