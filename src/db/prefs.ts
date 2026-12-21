// Manage what the agent remembers:
//   npm run prefs                          show preferences + learned skill matches
//   npm run prefs -- threshold 70          only tailor for jobs scoring >= 70
//   npm run prefs -- block "Acme Labs"     never draft for this company
//   npm run prefs -- unblock "Acme Labs"
//   npm run prefs -- forget sql mysql      delete one learned skill match
import { openDb } from "./index.js";

const [cmd, a, b] = process.argv.slice(2);
const db = await openDb();
const prefs = await db.store.getPrefs();

if (cmd === "threshold") {
  const n = Number(a);
  if (!Number.isInteger(n) || n < 0 || n > 100) throw new Error("threshold must be a whole number 0-100");
  await db.store.setPref("fitThreshold", n);
  console.log(`✓ fitThreshold = ${n}`);
} else if (cmd === "block" && a) {
  await db.store.setPref("blockedCompanies", [...new Set([...prefs.blockedCompanies, a])]);
  console.log(`✓ blocked: ${a}`);
} else if (cmd === "unblock" && a) {
  await db.store.setPref("blockedCompanies", prefs.blockedCompanies.filter((c) => c.toLowerCase() !== a.toLowerCase()));
  console.log(`✓ unblocked: ${a}`);
} else if (cmd === "forget" && a && b) {
  await db.store.forgetSkillMatch(a.toLowerCase(), b.toLowerCase());
  console.log(`✓ forgot: ${a} ← ${b}`);
} else {
  console.log("Preferences:", await db.store.getPrefs());
  const learned = await db.store.listSkillMatches();
  console.log(`\nLearned skill matches (${learned.length}):`);
  for (const m of learned) console.log(`  ${m.jdSkill} ← ${m.resumeSkill}  (${m.source})`);
}
await db.close();
