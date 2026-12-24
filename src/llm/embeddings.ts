import OpenAI from "openai";

/**
 * Optional semantic similarity (any OpenAI-compatible /embeddings endpoint, e.g. Ollama with nomic-embed-text).
 * Off unless EMBED_MODEL is set, and every caller has a lexical fallback, so the agent never depends on it.
 *
 * Embeddings only RANK candidates here. They never decide that two skills are the same: "mysql" and "postgresql"
 * are very close in vector space, and treating them as equal would put a false claim on a resume.
 */
export const embeddingsOn = () => !!process.env.EMBED_MODEL;

let client: OpenAI | undefined;
const cache = new Map<string, number[]>();
const CACHE_MAX = 5000;

/** Unit vectors for the texts, or null when embeddings are off or the endpoint fails. */
async function embed(texts: string[]): Promise<number[][] | null> {
  const model = process.env.EMBED_MODEL;
  if (!model) return null;
  client ??= new OpenAI({
    baseURL: process.env.EMBED_BASE_URL || process.env.LLM_BASE_URL || "https://api.groq.com/openai/v1",
    apiKey: process.env.EMBED_API_KEY || process.env.LLM_API_KEY || "missing",
    maxRetries: 1,
    timeout: 20_000,
  });
  const out = new Map<string, number[]>();
  for (const t of texts) if (cache.has(t)) out.set(t, cache.get(t)!);
  const todo = [...new Set(texts)].filter((t) => !out.has(t));
  try {
    for (let i = 0; i < todo.length; i += 64) {
      const batch = todo.slice(i, i + 64);
      const res = await client.embeddings.create({ model, input: batch, encoding_format: "float" });
      if (res.data.length !== batch.length) throw new Error(`expected ${batch.length} vectors, got ${res.data.length}`);
      for (const d of res.data) {
        const norm = Math.hypot(...d.embedding) || 1;
        out.set(batch[d.index], d.embedding.map((x) => x / norm));
      }
    }
  } catch (e) {
    console.error(`embeddings unavailable, using word matching: ${e instanceof Error ? e.message : e}`);
    return null;
  }
  if (cache.size + todo.length > CACHE_MAX) cache.clear();
  for (const t of todo) cache.set(t, out.get(t)!);
  return texts.map((t) => out.get(t)!);
}

/** For each query, the k most similar options (best first). Null when embeddings are unavailable. */
export async function nearest(queries: string[], options: string[], k: number): Promise<string[][] | null> {
  if (!embeddingsOn() || !queries.length || !options.length) return null;
  const vectors = await embed([...queries, ...options]);
  if (!vectors) return null;
  const optionVectors = vectors.slice(queries.length);
  return queries.map((_, q) =>
    options
      .map((o, i) => ({ o, sim: vectors[q].reduce((sum, x, d) => sum + x * optionVectors[i][d], 0) }))
      .sort((a, b) => b.sim - a.sim)
      .slice(0, k)
      .map((x) => x.o));
}
