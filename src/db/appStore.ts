import type { Sql } from "./sql.js";

export type ApplicationStatus =
  | "approved"            // you approved the outreach email
  | "rejected_by_user"    // you rejected it
  | "skipped_low_fit"     // score below threshold, nothing drafted
  | "needs_manual_review"; // critic still failed after max attempts

export type ApplicationRow = {
  id: number;
  thread_id: string;
  created_at: string;
  job_title: string;
  company: string | null;
  score: number;
  verdict: string;
  status: ApplicationStatus;
  hr_email: string | null;
  email_subject: string | null;
  email_body: string | null;
};

export type NewApplication = Omit<ApplicationRow, "id" | "created_at">;

/** Application tracker: one row per evaluated job (Phase 3). */
export class AppStore {
  constructor(readonly sql: Sql) {}

  async migrate(): Promise<void> {
    const id = this.sql.dialect === "mysql" ? "INT AUTO_INCREMENT PRIMARY KEY" : "INTEGER PRIMARY KEY AUTOINCREMENT";
    const text = this.sql.dialect === "mysql" ? "TEXT" : "TEXT";
    const key = this.sql.dialect === "mysql" ? "VARCHAR(255)" : "TEXT";
    await this.sql.run(`
      CREATE TABLE IF NOT EXISTS applications (
        id ${id},
        thread_id ${key} NOT NULL UNIQUE,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        job_title VARCHAR(255) NOT NULL,
        company VARCHAR(255) NULL,
        score INT NOT NULL,
        verdict VARCHAR(32) NOT NULL,
        status VARCHAR(32) NOT NULL,
        hr_email VARCHAR(255) NULL,
        email_subject VARCHAR(500) NULL,
        email_body ${text} NULL
      )`);
  }

  /** Upsert by thread_id: re-running the save step for the same run never creates duplicates. */
  async saveApplication(a: NewApplication): Promise<ApplicationRow> {
    const cols = ["thread_id", "job_title", "company", "score", "verdict", "status", "hr_email", "email_subject", "email_body"];
    const vals = cols.map((c) => (a as Record<string, unknown>)[c] ?? null);
    const ph = cols.map(() => "?").join(", ");
    const upd = cols.slice(1);
    const sql =
      this.sql.dialect === "mysql"
        ? `INSERT INTO applications (${cols.join(", ")}) VALUES (${ph}) ON DUPLICATE KEY UPDATE ${upd.map((c) => `${c} = VALUES(${c})`).join(", ")}`
        : `INSERT INTO applications (${cols.join(", ")}) VALUES (${ph}) ON CONFLICT(thread_id) DO UPDATE SET ${upd.map((c) => `${c} = excluded.${c}`).join(", ")}`;
    await this.sql.run(sql, vals);
    const [row] = await this.sql.all<ApplicationRow>(`SELECT * FROM applications WHERE thread_id = ?`, [a.thread_id]);
    return row;
  }

  async listApplications(limit = 50): Promise<ApplicationRow[]> {
    return this.sql.all<ApplicationRow>(`SELECT * FROM applications ORDER BY id DESC LIMIT ${Math.max(1, Math.min(500, Math.floor(limit)))}`);
  }
}
