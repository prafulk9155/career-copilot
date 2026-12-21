import { z } from "zod";
import { structured } from "../llm/structured.js";
import { readText } from "./readText.js";
import { normList } from "./skills.js";

export const AnalyzeJdInput = z.object({
  path: z.string().describe("Path to the job description file inside ./data/jds"),
});

const JdProfile = z.object({
  title: z.string(),
  company: z.string().nullable(),
  seniority: z.enum(["intern", "junior", "mid", "senior", "lead", "unknown"]),
  required: z.array(z.string()),
  niceToHave: z.array(z.string()),
  yearsRequired: z.number().nullable(),
});

export type JdResult = z.infer<typeof JdProfile>;

export async function analyzeJd(raw: unknown): Promise<JdResult> {
  const { path } = AnalyzeJdInput.parse(raw);
  const text = (await readText(path)).slice(0, 8000);
  const jd = await structured(
    JdProfile,
    "You analyze job descriptions. Split skills into must-have (required) and nice-to-have. Use short skill names like 'react', 'node.js', 'docker'.",
    `Job description:\n"""${text}"""\n\nReturn JSON: {"title": string, "company": string|null, "seniority": "intern"|"junior"|"mid"|"senior"|"lead"|"unknown", "required": string[], "niceToHave": string[], "yearsRequired": number|null}`,
  );
  return { ...jd, required: normList(jd.required), niceToHave: normList(jd.niceToHave) };
}
