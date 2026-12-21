import { runAgent } from "./agent/loop.js";
import { usage } from "./llm/client.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

const resume = arg("resume") ?? "data/resume.txt";
const jd = arg("jd") ?? "data/jds/1.txt";

const goal = `Evaluate my fit for the job at "${jd}" using my resume at "${resume}".`;

console.log(`\nCareer Copilot — Phase 1\nGoal: ${goal}\n`);
const t0 = Date.now();
const answer = await runAgent(goal);
console.log(`\n================ ANSWER ================\n${answer}\n`);
console.log(
  `LLM calls: ${usage.calls} | tokens in/out: ${usage.prompt}/${usage.completion} | time: ${((Date.now() - t0) / 1000).toFixed(1)}s`,
);
console.log(`Trace saved in ./traces\n`);
