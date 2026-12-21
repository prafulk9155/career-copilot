// Verifies your key + model BEFORE running the agent: npm run check:llm
import { llm, MODEL } from "../llm/client.js";

const key = process.env.LLM_API_KEY ?? "";
if (!key || key.includes("your_")) {
  console.error("✗ LLM_API_KEY is not set. Copy .env.example to .env and paste your Groq key.");
  process.exit(1);
}
try {
  const models = await llm.models.list();
  const ids = models.data.map((m) => m.id).sort();
  console.log(`✓ Key works. ${ids.length} models available:\n  ${ids.join("\n  ")}`);
  if (!ids.includes(MODEL)) console.warn(`\n⚠ LLM_MODEL="${MODEL}" is not in the list. Pick one above.`);

  const res = await llm.chat.completions.create({
    model: MODEL,
    messages: [{ role: "user", content: "What is 2+2? Use the tool." }],
    tools: [{ type: "function", function: { name: "add", description: "Add two numbers",
      parameters: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] } } }],
  });
  const call = res.choices[0].message.tool_calls?.[0];
  console.log(call
    ? `✓ Tool calling works with ${MODEL}: ${call.function.name}(${call.function.arguments})`
    : `⚠ ${MODEL} answered without calling the tool. Try another model.`);
} catch (e) {
  console.error("✗ LLM check failed:", e instanceof Error ? e.message : e);
  process.exit(1);
}
