// Finds the scoring settings that agree best with the human labels: npm run eval:calibrate [-- results.json]
// Uses the features saved by the last eval run, so it makes no LLM call. It only prints; you decide whether
// to copy the suggestion into SCORING in src/tools/scoreFit.ts.
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { SCORING } from "../tools/scoreFit.js";
import { accuracy, crossValidate, fit, misses, type Labeled } from "./calibration.js";

const DIR = "evals/results";
const MIN_CASES = 20;

type Result = { id: string; features?: Labeled["features"]; expectedVerdict: Labeled["expected"] };
async function load(file: string) {
  const r = JSON.parse(await readFile(file, "utf8")) as { summary: { model: string }; results: Result[] };
  const cases = r.results.flatMap((x) => (x.features ? [{ id: x.id, features: x.features, expected: x.expectedVerdict }] : []));
  return { file, model: r.summary.model, cases };
}

const files = process.argv[2]
  ? [process.argv[2]]
  : (existsSync(DIR) ? await readdir(DIR) : []).filter((f) => f.endsWith(".json")).sort().reverse().map((f) => path.join(DIR, f));
let run: Awaited<ReturnType<typeof load>> | undefined;
for (const f of files) {
  const r = await load(f);
  if (r.cases.length >= MIN_CASES) { run = r; break; }
}
if (!run) {
  console.error(`No eval run with at least ${MIN_CASES} finished cases. Run "npm run eval" first.`);
  process.exit(1);
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const best = fit(run.cases);
console.log(`\nCalibration on ${run.cases.length} cases from ${run.file} (model ${run.model})\n`);
console.log(`Current    ${JSON.stringify(SCORING)}  accuracy ${pct(accuracy(run.cases, SCORING))}`);
for (const m of misses(run.cases, SCORING)) console.log(`           ✗ ${m.id}: ${m.score} ${m.got}, want ${m.want}`);
console.log(`Suggested  ${JSON.stringify(best)}  accuracy ${pct(accuracy(run.cases, best))}`);
for (const m of misses(run.cases, best)) console.log(`           ✗ ${m.id}: ${m.score} ${m.got}, want ${m.want}`);
console.log(`\nLeave-one-out accuracy (the honest number for unseen jobs): ${pct(crossValidate(run.cases))}\n`);
