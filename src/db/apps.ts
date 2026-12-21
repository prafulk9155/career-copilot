// Show the application tracker: npm run apps
import { fmtDate } from "./fmt.js";
import { openDb } from "./index.js";

const db = await openDb();
const rows = await db.store.listApplications(50);
if (!rows.length) console.log("No applications yet. Run: npm run agent");
else {
  console.table(rows.map((r) => ({
    id: r.id,
    date: fmtDate(r.created_at),
    job: `${r.job_title}${r.company ? " @ " + r.company : ""}`.slice(0, 45),
    score: r.score,
    status: r.status,
    hr_email: r.hr_email ?? "",
  })));
}
await db.close();
