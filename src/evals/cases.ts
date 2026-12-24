import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { z } from "zod";

export const CASES_FILE = "data/evals/cases.json";
/** Your own real JDs and resume live here. Git-ignored and docker-ignored: they are personal data. */
export const PRIVATE_DIR = "data/evals/private";
export const PRIVATE_FILE = `${PRIVATE_DIR}/cases.json`;

export const Case = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "use lowercase letters, digits and dashes"),
  resume: z.string(),
  jd: z.string(),
  required: z.array(z.string().min(1)).min(1),
  verdict: z.enum(["strong", "stretch", "weak"]),
  quick: z.boolean().optional(),
});
export type Case = z.infer<typeof Case>;

const Gates = z.object({ jdRecall: z.number(), verdictAccuracy: z.number(), criticPassRate: z.number(), maxInventedClaims: z.number() });

export async function loadPrivateCases(): Promise<Case[]> {
  if (!existsSync(PRIVATE_FILE)) return [];
  return z.array(Case).parse(JSON.parse(await readFile(PRIVATE_FILE, "utf8")));
}

/** Public synthetic cases plus your private real ones (skipped with EVAL_PUBLIC_ONLY=true). */
export async function loadCases() {
  const { cases, gates } = z.object({ cases: z.array(Case), gates: Gates }).parse(JSON.parse(await readFile(CASES_FILE, "utf8")));
  const all = process.env.EVAL_PUBLIC_ONLY === "true" ? cases : [...cases, ...(await loadPrivateCases())];
  const ids = all.map((c) => c.id);
  const twice = ids.find((id, i) => ids.indexOf(id) !== i);
  if (twice) throw new Error(`Eval case id "${twice}" is used twice`);
  return { cases: all, gates };
}
