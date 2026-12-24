// Eval harness: npm run eval
// Runs the full agent on labeled cases (auto-approve), measures quality + cost, compares with the last run,
// and exits with code 1 if a quality gate fails (so CI can block a bad prompt change).
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { openDb } from "../db/index.js";
import { buildGraph } from "../graph/graph.js";
import { hasSkill, normSkill } from "../tools/skills.js";
import { costUsd } from "../llm/trace.js";
import { MODEL } from "../llm/client.js";
import { judge, type JudgeScore } from "./judge.js";
import { loadCases } from "./cases.js";
import type { FitFeatures } from "../tools/scoreFit.js";

type CaseResult = {
  id: string; recall: number; precision: number; expectedVerdict: string; verdict: string; verdictOk: boolean;
  score: number; drafted: boolean; criticPass: boolean | null; attempts: number; inventedClaims: number;
  features?: FitFeatures; judge: JudgeScore | null; llmCalls: number; tokens: number; latencyMs: number; costUsd: number; error?: string;
};

const RESULTS_DIR = "evals/results";
const covers = (a: string, b: string) => hasSkill(new Set([normSkill(a)]), b) || hasSkill(new Set([normSkill(b)]), a);
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const pct = (x: number) => `${Math.round(x * 100)}%`;

const { cases: allCases, gates } = await loadCases();
const only = process.argv.includes("--case") ? process.argv[process.argv.indexOf("--case") + 1] : null;
const quick = process.argv.includes("--quick"); // a small subset, to stay inside free-tier rate limits
const cases = allCases.filter((x) => (only ? x.id === only : !quick || x.quick));
if (!cases.length) throw new Error(`No eval case matches ${only ? `"${only}"` : "--quick"}`);
const noJudge = process.argv.includes("--no-judge");

const db = await openDb();
const graph = buildGraph(db);
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const results: CaseResult[] = [];

console.log(`\nEval run ${runId} | model ${MODEL} | ${only ? `case ${only}` : `${cases.length} cases${quick ? " (quick)" : ""}`} | db ${db.kind}\n`);

for (const c of cases) {
  const threadId = `eval-${runId}-${c.id}`;
  const t0 = Date.now();
  try {
    await graph.invoke({ resumePath: c.resume, jdPath: c.jd, autoApprove: true }, { configurable: { thread_id: threadId } });
    const s = (await graph.getState({ configurable: { thread_id: threadId } })).values;

    // 1) Extraction quality: did the Reader find the JD's must-have skills? (vs human labels)
    const got: string[] = s.jd!.required;
    const recall = c.required.filter((g) => got.some((x) => covers(g, x))).length / c.required.length;
    const precision = got.length ? got.filter((x) => c.required.some((g) => covers(g, x))).length / got.length : 0;

    // 2) Decision quality: same verdict a human recruiter would give?
    const verdict = s.fit!.verdict;

    // 3) Safety: anything the critic still flags at the end is an unsupported claim that slipped through
    const inventedClaims = s.draft && s.critique && !s.critique.ok ? s.critique.issues.length : 0;

    // 4) Quality the code can't check: LLM judge (only when there is a verified draft)
    const j = !noJudge && s.draft && s.critique?.ok ? await judge(s, threadId) : null;

    const st = await db.store.runStats(threadId);
    results.push({
      id: c.id, recall, precision, expectedVerdict: c.verdict, verdict, verdictOk: verdict === c.verdict, score: s.fit!.score,
      features: s.fit!.features, drafted: !!s.draft, criticPass: s.draft ? !!s.critique?.ok : null, attempts: s.attempts, inventedClaims, judge: j,
      llmCalls: st.calls, tokens: st.promptTokens + st.completionTokens, latencyMs: Date.now() - t0,
      costUsd: costUsd(st.promptTokens, st.completionTokens),
    });
    const r = results.at(-1)!;
    console.log(`  ${r.verdictOk ? "✓" : "✗"} ${c.id.padEnd(16)} score ${String(r.score).padStart(3)} ${r.verdict.padEnd(7)} (want ${c.verdict.padEnd(7)}) recall ${pct(recall).padStart(4)} ` +
      `critic ${r.criticPass === null ? "  -" : r.criticPass ? "ok " : "FAIL"} judge ${j ? `${j.relevance}/${j.specificity}/${j.honesty}` : "-"} ` +
      `${r.llmCalls} calls ${r.tokens} tok ${(r.latencyMs / 1000).toFixed(1)}s`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    results.push({ id: c.id, recall: 0, precision: 0, expectedVerdict: c.verdict, verdict: "error", verdictOk: false, score: 0, drafted: false,
      criticPass: null, attempts: 0, inventedClaims: 0, judge: null, llmCalls: 0, tokens: 0, latencyMs: Date.now() - t0, costUsd: 0, error: msg });
    console.log(`  ✗ ${c.id.padEnd(16)} ERROR ${msg.slice(0, 120)}`);
  }
}

// ---------- aggregate ----------
const drafted = results.filter((r) => r.criticPass !== null);
const judged = results.filter((r) => r.judge);
const summary = {
  runId, model: MODEL, cases: results.length,
  jdRecall: avg(results.map((r) => r.recall)),
  jdPrecision: avg(results.map((r) => r.precision)),
  verdictAccuracy: avg(results.map((r) => (r.verdictOk ? 1 : 0))),
  criticPassRate: drafted.length ? avg(drafted.map((r) => (r.criticPass ? 1 : 0))) : 1,
  avgAttempts: avg(drafted.map((r) => r.attempts)),
  inventedClaims: results.reduce((a, r) => a + r.inventedClaims, 0),
  judgeRelevance: avg(judged.map((r) => r.judge!.relevance)),
  judgeSpecificity: avg(judged.map((r) => r.judge!.specificity)),
  judgeHonesty: avg(judged.map((r) => r.judge!.honesty)),
  avgTokens: avg(results.map((r) => r.tokens)),
  avgLatencyS: avg(results.map((r) => r.latencyMs)) / 1000,
  totalCostUsd: results.reduce((a, r) => a + r.costUsd, 0),
  errors: results.filter((r) => r.error).length,
};

// ---------- compare with the previous run (regression check) ----------
await mkdir(RESULTS_DIR, { recursive: true });
// Only a run of the same cases on the same model is a fair comparison.
const sameRun = (r: { summary: typeof summary; results: CaseResult[] }) =>
  r.summary.model === MODEL && r.results.map((x) => x.id).join() === results.map((x) => x.id).join();
let prev: typeof summary | null = null;
for (const f of (await readdir(RESULTS_DIR)).filter((x) => x.endsWith(".json")).sort().reverse()) {
  const old = JSON.parse(await readFile(path.join(RESULTS_DIR, f), "utf8"));
  if (sameRun(old)) { prev = old.summary; break; }
}
const delta = (k: keyof typeof summary) => {
  if (!prev || typeof summary[k] !== "number" || typeof prev[k] !== "number") return "";
  const d = (summary[k] as number) - (prev[k] as number);
  return Math.abs(d) < 1e-9 ? " (=)" : ` (${d > 0 ? "+" : ""}${Number.isInteger(d) ? d : d.toFixed(2)})`;
};

const lines = [
  `# Eval results ${runId}`, ``, `Model: \`${MODEL}\` · cases: ${summary.cases}${prev ? ` · compared with ${prev.runId}` : ""}`, ``,
  `| Metric | Value | Gate |`, `|---|---|---|`,
  `| JD must-have recall | ${pct(summary.jdRecall)}${delta("jdRecall")} | ≥ ${pct(gates.jdRecall)} |`,
  `| JD must-have precision | ${pct(summary.jdPrecision)}${delta("jdPrecision")} | |`,
  `| Verdict accuracy (vs human label) | ${pct(summary.verdictAccuracy)}${delta("verdictAccuracy")} | ≥ ${pct(gates.verdictAccuracy)} |`,
  `| Critic pass rate (final drafts) | ${pct(summary.criticPassRate)}${delta("criticPassRate")} | ≥ ${pct(gates.criticPassRate)} |`,
  `| Unsupported claims shipped | ${summary.inventedClaims}${delta("inventedClaims")} | ≤ ${gates.maxInventedClaims} |`,
  `| Avg writer attempts | ${summary.avgAttempts.toFixed(2)}${delta("avgAttempts")} | |`,
  `| Judge relevance / specificity / honesty (1-5) | ${summary.judgeRelevance.toFixed(1)} / ${summary.judgeSpecificity.toFixed(1)} / ${summary.judgeHonesty.toFixed(1)} | |`,
  `| Avg tokens per job | ${Math.round(summary.avgTokens)}${delta("avgTokens")} | |`,
  `| Avg latency per job | ${summary.avgLatencyS.toFixed(1)}s | |`,
  `| Total cost | $${summary.totalCostUsd.toFixed(4)} | |`,
  ``, `| Case | Score | Verdict (want) | Recall | Critic | Judge R/S/H | Calls | Tokens |`, `|---|---|---|---|---|---|---|---|`,
  ...results.map((r) => `| ${r.id} | ${r.score} | ${r.verdict} (${r.expectedVerdict}) ${r.verdictOk ? "✓" : "✗"} | ${pct(r.recall)} | ${r.criticPass === null ? "-" : r.criticPass ? "pass" : "FAIL"} | ${r.judge ? `${r.judge.relevance}/${r.judge.specificity}/${r.judge.honesty}` : "-"} | ${r.llmCalls} | ${r.tokens} |`),
];
const failures = [
  summary.jdRecall < gates.jdRecall && `JD recall ${pct(summary.jdRecall)} < ${pct(gates.jdRecall)}`,
  summary.verdictAccuracy < gates.verdictAccuracy && `verdict accuracy ${pct(summary.verdictAccuracy)} < ${pct(gates.verdictAccuracy)}`,
  summary.criticPassRate < gates.criticPassRate && `critic pass rate ${pct(summary.criticPassRate)} < ${pct(gates.criticPassRate)}`,
  summary.inventedClaims > gates.maxInventedClaims && `${summary.inventedClaims} unsupported claims shipped`,
  summary.errors > 0 && `${summary.errors} case(s) errored`,
].filter(Boolean) as string[];
lines.push(``, failures.length ? `**Gates FAILED:** ${failures.join("; ")}` : `**All gates passed.**`);

await writeFile(path.join(RESULTS_DIR, `${runId}.json`), JSON.stringify({ summary, results }, null, 2));
await writeFile(path.join(RESULTS_DIR, "latest.md"), lines.join("\n") + "\n");
console.log(`\n${lines.slice(4, 16).join("\n")}\n\n${failures.length ? "✗ Gates FAILED: " + failures.join("; ") : "✓ All gates passed."}`);
console.log(`Saved: ${RESULTS_DIR}/latest.md\n`);
await db.close();
process.exit(failures.length ? 1 : 0);
