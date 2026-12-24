// Embeddings are optional: test them on, and test the fallback when the endpoint is down. Run: npm run test:embeddings
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { startMockLlm } from "./mockLlm.js";

const mock = await startMockLlm();
Object.assign(process.env, { LLM_BASE_URL: mock.url, LLM_API_KEY: "mock", LLM_MODEL: "mock", EMBED_BASE_URL: mock.url, EMBED_API_KEY: "mock", EMBED_MODEL: "mock-embed" });

const { nearest } = await import("../llm/embeddings.js");
const { makeMatchSkillsNode, retrieveEvidenceNode } = await import("../graph/memory.js");
const { AppStore } = await import("../db/appStore.js");
const { sqliteSql } = await import("../db/sql.js");
type State = import("../graph/state.js").State;

const top = await nearest(["restful services"], ["docker", "rest services", "kafka"], 1);
assert.deepEqual(top, [["rest services"]]);
await nearest(["restful services"], ["docker", "rest services", "kafka"], 1);
assert.equal(mock.counts.embed, 1, "vectors are cached");
console.log("✓ nearest: ranks by similarity, caches vectors");

const store = new AppStore(sqliteSql(new Database(":memory:")));
await store.migrate();
const match = makeMatchSkillsNode(store);
const skills = ["mysql", "react", "docker", "kafka", "figma", "redis", "linux", "jest", "git", "html"];
const state = (resume: string[]) => ({ resume: { skills: resume }, jd: { required: ["sql"], niceToHave: [] } }) as unknown as State;

const first = await match(state(skills));
assert.deepEqual(first.equivalences, [{ jdSkill: "sql", resumeSkill: "mysql", source: "llm" }]);
const saved = await store.getSkillJudgments(["sql"]);
assert.equal(saved.length, 8, "only the shortlist is judged and saved");
assert.equal((await match(state(skills))).equivalences![0].source, "memory");
assert.equal(mock.counts.match, 1, "the LLM is asked once");
console.log("✓ match_skills: the LLM decides on a shortlist, memory reuses it");

const evidence = async () => (await retrieveEvidenceNode({
  resumePath: "data/evals/resumes/backend.txt", equivalences: [], fit: { matched: ["event streams"], niceMatched: [] },
} as unknown as State)).evidence!;
assert.match((await evidence())[0], /Kafka event streaming/, "a skill no line names still finds the closest line");
console.log("✓ retrieve_evidence: finds a line by similarity");

await mock.close();
const log = console.error;
console.error = () => {};
assert.equal(await nearest(["new text"], ["other text"], 1), null, "endpoint down -> null, the caller falls back");
console.error = log;
process.env.EMBED_MODEL = "";
assert.deepEqual(await evidence(), [], "embeddings off -> word matching only");
console.log("✓ fallback: endpoint down or embeddings off");
