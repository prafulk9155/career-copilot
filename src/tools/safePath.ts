import path from "node:path";

// The LLM chooses tool arguments, so treat them as untrusted input.
// Only allow reading files inside ./data (blocks "../../etc/passwd" style paths).
const ROOT = path.resolve("data");

export function safePath(p: string): string {
  const full = path.resolve(p);
  if (full !== ROOT && !full.startsWith(ROOT + path.sep)) {
    throw new Error(`Access denied: only files inside ./data can be read (got "${p}")`);
  }
  return full;
}
