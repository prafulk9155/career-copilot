import { readFile } from "node:fs/promises";
import { extractText, getDocumentProxy } from "unpdf";
import { safePath } from "./safePath.js";

// Deterministic: PDF or text file -> plain text. No LLM involved.
export async function readText(p: string): Promise<string> {
  const full = safePath(p);
  const buf = await readFile(full);
  if (full.toLowerCase().endsWith(".pdf")) {
    const pdf = await getDocumentProxy(new Uint8Array(buf));
    const { text } = await extractText(pdf, { mergePages: true });
    return String(text);
  }
  return buf.toString("utf8");
}
