import { z } from "zod";
import { structured } from "../llm/structured.js";
import { readText } from "./readText.js";
import { normList } from "./skills.js";

export const ParseResumeInput = z.object({
  path: z.string().describe("Path to the resume file inside ./data (.pdf or .txt)"),
});

const ResumeProfile = z.object({
  skills: z.array(z.string()),
  yearsExperience: z.number().nullable(),
  recentRoles: z.array(z.string()),
});

const cache = new Map<string, unknown>(); // same resume twice in a run = zero extra tokens

export async function parseResume(raw: unknown) {
  const { path } = ParseResumeInput.parse(raw);
  if (cache.has(path)) return cache.get(path);

  const text = (await readText(path)).slice(0, 12000); // cap input size = cap cost
  const profile = await structured(
    ResumeProfile,
    "You extract facts from resumes. Only list skills EXPLICITLY written in the resume. Never infer or add skills.",
    `Resume:\n"""${text}"""\n\nReturn JSON: {"skills": string[], "yearsExperience": number|null, "recentRoles": string[]}`,
  );

  // Return a SMALL summary, not the full resume text -> keeps the agent's context lean.
  const result = { ...profile, skills: normList(profile.skills) };
  cache.set(path, result);
  return result;
}
