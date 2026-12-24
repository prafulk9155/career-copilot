// Runs the eval harness against the mock LLM (used in CI, no API key): npm run eval:mock
// It checks that the harness and the gates work; real quality numbers come from `npm run eval` with Groq.
import { mkdirSync, rmSync } from "node:fs";
import { startMockLlm } from "./mockLlm.js";

const mock = await startMockLlm();
mkdirSync("traces", { recursive: true });
rmSync("traces/eval-mock.sqlite", { force: true });
Object.assign(process.env, { LLM_BASE_URL: mock.url, LLM_API_KEY: "mock", LLM_MODEL: "mock", MYSQL_URL: "", EVAL_PUBLIC_ONLY: "true", CHECKPOINT_DB: "traces/eval-mock.sqlite" });
await import("../evals/run.js"); // exits the process with 0 (gates passed) or 1
