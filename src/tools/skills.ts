// Alias-based normalization: the free first step. What it can't match ("REST APIs" vs "RESTful services")
// goes to skill memory and the LLM in src/graph/memory.ts.
const ALIASES: Record<string, string> = {
  js: "javascript",
  ts: "typescript",
  node: "node.js",
  nodejs: "node.js",
  reactjs: "react",
  "react.js": "react",
  nextjs: "next.js",
  next: "next.js",
  angularjs: "angular",
  postgres: "postgresql",
  mongo: "mongodb",
  k8s: "kubernetes",
  "amazon web services": "aws",
  "gcp": "google cloud",
  llms: "llm",
  "large language models": "llm",
  "retrieval augmented generation": "rag",
  "llm api": "llm apis",
  "ci/cd": "ci/cd",
  cicd: "ci/cd",
  "ci cd": "ci/cd",
  "ci-cd": "ci/cd",
  "continuous integration": "ci/cd",
  "rest api": "rest apis",
  "restful apis": "rest apis",
};

export function normSkill(s: string): string {
  const k = s.trim().toLowerCase().replace(/\s+/g, " ");
  return ALIASES[k] ?? k;
}

export const normList = (xs: string[]) => [...new Set(xs.map(normSkill).filter(Boolean))];

const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Does the candidate have this JD skill?
 * 1) exact match after normalization, or
 * 2) a resume skill CONTAINS the JD skill as a whole word:
 *    "llm apis" covers "llm", "aws lambda" covers "aws".
 *    Whole-word only, so "javascript" does NOT cover "java".
 * One-directional on purpose: JD "llm apis" is NOT covered by resume "llm" (that would over-credit).
 */
export function hasSkill(resumeSkills: Set<string>, jdSkill: string): boolean {
  const s = normSkill(jdSkill);
  if (resumeSkills.has(s)) return true;
  const re = new RegExp(`(^|[^a-z0-9])${esc(s)}($|[^a-z0-9])`);
  for (const r of resumeSkills) if (re.test(r)) return true;
  return false;
}
