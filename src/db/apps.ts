// Show the application tracker: npm run apps
import { openDb } from "./index.js";

const db = await openDb();
const rows = await db.store.listApplications(50);
if (!rows.length) console.log("No applications yet. Run: npm run agent");
else {
  console.table(rows.map((r) => ({
    id: r.id,
    date: String(r.created_at).slice(0, 16),
    job: `${r.job_title}${r.company ? " @ " + r.company : ""}`.slice(0, 45),
    score: r.score,
    status: r.status,
    hr_email: r.hr_email ?? "",
  })));
}
await db.close();
