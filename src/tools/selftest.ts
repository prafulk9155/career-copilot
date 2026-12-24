// Runs WITHOUT any API key: tests the deterministic parts.
import assert from "node:assert/strict";
import { scoreFit } from "./scoreFit.js";
import { safePath } from "./safePath.js";
import { readText } from "./readText.js";
import { toolDefs } from "./index.js";
import { critique } from "../graph/critic.js";
import { hasSkill, normSkill } from "./skills.js";

const r = scoreFit({
  resumeSkills: ["JS", "ReactJS", "Node", "MongoDB", "Docker"],
  jdRequired: ["javascript", "react", "node.js", "postgresql"],
  jdNiceToHave: ["docker", "kubernetes"],
  yearsExperience: 4,
  yearsRequired: 5,
});
assert.deepEqual(r.matched, ["javascript", "react", "node.js"]);
assert.deepEqual(r.missing, ["postgresql"]);
assert.equal(r.score, 66); // 63.75 + 7.5 - 5
console.log("score_fit OK:", r);

assert.throws(() => safePath("../../etc/passwd"));
console.log("safePath blocks traversal OK");

const jd = await readText("data/jds/1.txt");
assert.ok(jd.length > 100);
console.log("readText OK:", jd.length, "chars");

assert.equal(toolDefs.length, 3);
console.log("toolDefs OK:", toolDefs.map((t) => t.function.name).join(", "));
const bad = critique(
  { summary: "Engineer", bullets: ["Built APIs in Node", "Designed PostgreSQL schemas", "Shipped React apps"] },
  ["node.js", "react"], ["postgresql", "react", "go"],
);
assert.equal(bad.ok, false);
assert.equal(bad.issues.length, 1); // postgresql flagged; "go" must NOT match inside other words
const good = critique({ summary: "Engineer", bullets: ["a", "b", "c"] }, ["react"], ["postgresql"]);
assert.equal(good.ok, true);
console.log("critic OK:", bad.issues);

const rs = new Set(["llm apis", "javascript", "ci/cd", "aws lambda"].map(normSkill));
assert.ok(hasSkill(rs, "LLM"), "llm apis covers llm");
assert.ok(hasSkill(rs, "CICD"), "cicd alias");
assert.ok(hasSkill(rs, "aws"), "aws lambda covers aws");
assert.ok(!hasSkill(rs, "java"), "javascript must NOT cover java");
assert.ok(!hasSkill(new Set(["llm"]), "llm apis"), "one-directional");
console.log("hasSkill OK");

const num = critique({ summary: "Engineer", bullets: ["Cut latency by 40%", "Led a team of 4", "Built APIs"] }, ["node.js"], [], ["4", "2021"]);
assert.equal(num.issues.length, 1);
assert.match(num.issues[0], /"40%"/);
console.log("critic grounding OK:", num.issues);

console.log("\nAll self-tests passed.");
