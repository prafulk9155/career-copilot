// Phase 1: simple alias-based normalization.
// Known limitation (fixed in Phase 4 with embeddings): "REST APIs" vs "RESTful services" won't match.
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
};

export function normSkill(s: string): string {
  const k = s.trim().toLowerCase().replace(/\s+/g, " ");
  return ALIASES[k] ?? k;
}

export const normList = (xs: string[]) => [...new Set(xs.map(normSkill).filter(Boolean))];
