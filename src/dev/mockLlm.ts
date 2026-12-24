import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A fake OpenAI-compatible server for tests. No API key, no cost, 100% repeatable.
 * Scripted behaviour:
 *  - resume / JD extraction -> fixed JSON
 *  - tailor attempt 1 -> HALLUCINATES "postgresql" (so the critic must reject it)
 *  - tailor attempt 2 (prompt contains "REJECTED") -> clean draft
 *  - failTailorOnce -> first tailor call returns HTTP 400 (simulates a crash mid-run)
 */
// Keyword extraction used for every input that is NOT the Acme sample (e.g. eval fixtures),
// so the eval harness can be tested end to end without an API key.
const VOCAB = ["react", "typescript", "javascript", "next.js", "redux", "css", "html", "jest", "rest apis", "git", "figma",
  "java", "spring boot", "mysql", "redis", "kafka", "docker", "kubernetes", "aws", "microservices", "linux", "graphql",
  "storybook", "python", "pytorch", "pandas", "sql", "spark", "airflow", "node.js", "postgresql", "terraform", "ci/cd", "prometheus",
  "express", "mongodb", "django", "ansible"];
const found = (text: string) => VOCAB.filter((v) => new RegExp(`(^|[^a-z0-9])${v.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}($|[^a-z0-9])`, "i").test(text));
const quoted = (user: string) => (user.match(/"""([\s\S]*?)"""/) ?? ["", ""])[1];

export type MockCounts = { resume: number; jd: number; tailor: number; failed: number; outreach: number; match: number; embed: number };

// Toy embedding: letter pairs hashed into 64 numbers. Similar spelling = similar vector, which is enough for tests.
function toyVector(text: string): number[] {
  const v = new Array<number>(64).fill(0);
  const t = text.toLowerCase();
  for (let i = 0; i < t.length - 1; i++) v[(t.charCodeAt(i) * 31 + t.charCodeAt(i + 1)) % 64]++;
  return v;
}

export async function startMockLlm(opts: { failTailorOnce?: boolean } = {}) {
  const counts: MockCounts = { resume: 0, jd: 0, tailor: 0, failed: 0, outreach: 0, match: 0, embed: 0 };
  let failNext = !!opts.failTailorOnce;

  const ok = (content: string) => JSON.stringify({
    id: "mock", object: "chat.completion", created: 0, model: "mock",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
    usage: { prompt_tokens: 100, completion_tokens: 50 },
  });

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url?.endsWith("/embeddings")) {
        counts.embed++;
        const { input } = JSON.parse(body) as { input: string[] };
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ object: "list", model: "mock", data: input.map((t, index) => ({ object: "embedding", index, embedding: toyVector(t) })), usage: { prompt_tokens: 1, total_tokens: 1 } }));
      }
      const { messages } = JSON.parse(body) as { messages: { role: string; content: string }[] };
      const system = messages[0]?.content ?? "";
      const user = messages.filter((m) => m.role === "user").map((m) => m.content).join("\n");
      res.setHeader("content-type", "application/json");

      if (system.includes("extract facts from resumes") && !user.includes("SAMPLE RESUME")) {
        counts.resume++;
        const t = quoted(user);
        return res.end(ok(JSON.stringify({ skills: found(t), yearsExperience: Number((t.match(/(\d+) years/) ?? [])[1] ?? 0) || null, recentRoles: [] })));
      }
      if (system.includes("analyze job descriptions") && !user.includes("Acme Labs")) {
        counts.jd++;
        const t = quoted(user);
        const [must, nice = ""] = t.split(/nice to have/i);
        const required = found(must.split(/must have/i)[1] ?? must);
        return res.end(ok(JSON.stringify({
          title: t.split(" — ")[0].trim(), company: (t.split(" — ")[1] ?? "").split(",")[0].trim() || null, seniority: "mid",
          required, niceToHave: found(nice).filter((x) => !required.includes(x)), yearsRequired: Number((t.match(/(\d+)\+? years/) ?? [])[1] ?? 0) || null,
        })));
      }
      if (system.includes("honest resume writer") && !user.includes("Senior Full Stack Engineer")) {
        counts.tailor++;
        const ev = (user.match(/Evidence from the resume:\n([\s\S]*?)\nCandidate roles/) ?? ["", ""])[1].split("\n- ").map((x) => x.replace(/^- /, "").trim()).filter(Boolean);
        return res.end(ok(JSON.stringify({ summary: "Engineer with hands-on experience in the required stack.", bullets: (ev.length >= 3 ? ev : [...ev, "Delivered features end to end", "Collaborated with product and design", "Wrote clean, tested code"]).slice(0, 4) })));
      }
      if (system.includes("hiring-manager judge")) {
        return res.end(ok(JSON.stringify({ relevance: 4, specificity: 4, honesty: 5, reason: "mock judge" })));
      }
      if (system.includes("extract facts from resumes")) {
        counts.resume++;
        return res.end(ok('{"skills":["JS","TypeScript","Angular","ReactJS","Node","MongoDB","MySQL","Docker","RAG","LLM APIs","Git"],"yearsExperience":4,"recentRoles":["Full Stack Engineer","Project Engineer"]}'));
      }
      if (system.includes("analyze job descriptions")) {
        counts.jd++;  // Acme sample
        return res.end(ok('{"title":"Senior Full Stack Engineer","company":"Acme Labs","seniority":"senior","required":["javascript","typescript","react","node.js","postgresql","sql","llm apis","git"],"niceToHave":["rag","langgraph","docker","kubernetes"],"yearsRequired":5}'));
      }
      if (system.includes("honest resume writer")) {
        if (failNext) {
          failNext = false;
          counts.failed++;
          res.statusCode = 400;
          return res.end(JSON.stringify({ error: { message: "simulated provider failure" } }));
        }
        counts.tailor++;
        if (!user.includes("REJECTED")) {
          return res.end(ok(JSON.stringify({
            summary: "Full stack engineer with 4 years building AI search features.",
            bullets: [
              "Built AI search with LLM APIs and a RAG pipeline on Node.js services",
              "Designed PostgreSQL schemas for high-traffic platforms", // <- hallucination
              "Shipped React and Angular front-ends used by thousands of professionals",
            ],
          })));
        }
        return res.end(ok(JSON.stringify({
          summary: "Full stack engineer with 4 years building AI search features.",
          bullets: [
            "Built AI search with LLM APIs and a RAG pipeline on Node.js services",
            "Designed MongoDB data models for document-level AI features",
            "Shipped React and Angular front-ends used by thousands of professionals",
            "Containerised services with Docker for repeatable deployments",
          ],
        })));
      }
      if (system.includes("skill equivalence")) {
        counts.match++;
        const asked = JSON.parse(user.match(/JD skills to check: (\[.*?\])/)![1]) as string[];
        // "sql" is covered by "mysql"; everything else (postgresql, langgraph, kubernetes) is not.
        return res.end(ok(JSON.stringify({ matches: asked.map((j) => ({ jd: j, resume: j === "sql" ? "mysql" : null })) })));
      }
      if (system.includes("recruiter outreach emails")) {
        counts.outreach++;
        return res.end(ok(JSON.stringify({
          subject: "Senior Full Stack Engineer role: AI search experience",
          body: "Hi,\n\nI am a full stack engineer with 4 years of experience. I built AI search with LLM APIs and a RAG pipeline on Node.js, and shipped React and Angular front-ends.\n\nI would love to talk about the Senior Full Stack Engineer role.\n\nThanks",
        })));
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { message: "mock: unknown prompt" } }));
    });
  });

  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    counts,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
