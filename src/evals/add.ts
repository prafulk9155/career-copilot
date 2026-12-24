// Add one of YOUR real jobs as a labeled eval case (kept out of Git):
//   npm run eval:add -- --id acme-sde2 --resume data/me.pdf --jd data/jds/acme.txt \
//     --required "react,node.js,mysql" --verdict stretch
// Label it BEFORE looking at the agent's score, otherwise the eval only measures agreement with itself.
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { Case, loadCases, loadPrivateCases, PRIVATE_DIR, PRIVATE_FILE } from "./cases.js";
import { readText } from "../tools/readText.js";

const str = { type: "string" as const };
const { values: v } = parseArgs({ options: { id: str, resume: str, jd: str, required: str, verdict: str } });
if (!v.id || !v.resume || !v.jd || !v.required || !v.verdict) {
  console.error('Usage: npm run eval:add -- --id <id> --resume <file in data/> --jd <file in data/> --required "a,b,c" --verdict strong|stretch|weak');
  process.exit(1);
}

const copyTo = (from: string, kind: string) => `${PRIVATE_DIR}/${v.id}-${kind}${path.extname(from).toLowerCase()}`;
const parsed = Case.safeParse({
  id: v.id,
  resume: copyTo(v.resume, "resume"),
  jd: copyTo(v.jd, "jd"),
  required: v.required.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
  verdict: v.verdict,
});
if (!parsed.success) {
  console.error(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n"));
  process.exit(1);
}
if ((await loadCases()).cases.some((c) => c.id === v.id)) {
  console.error(`A case with id "${v.id}" already exists.`);
  process.exit(1);
}
// readText also checks that both files are inside data/ and readable
for (const f of [v.resume, v.jd]) {
  if ((await readText(f)).trim().length < 50) {
    console.error(`${f} has almost no text (a scanned PDF?).`);
    process.exit(1);
  }
}

await mkdir(PRIVATE_DIR, { recursive: true });
await copyFile(v.resume, parsed.data.resume);
await copyFile(v.jd, parsed.data.jd);
const mine = [...(await loadPrivateCases()), parsed.data];
await writeFile(PRIVATE_FILE, JSON.stringify(mine, null, 2) + "\n");
console.log(`✓ added "${v.id}" (${mine.length} private case${mine.length === 1 ? "" : "s"}). Run: npm run eval -- --case ${v.id}`);
