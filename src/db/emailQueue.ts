import { createHash } from "node:crypto";
import type { Sql } from "./sql.js";

/*
  pending --approve--> approved --claim--> saving --+--> drafted   (it is in your Gmail Drafts)
     ^                                              |
     +------------------- retry ---------------- failed

  pending, approved and failed can also become:
    rejected  you said no
    manual    you approved on the run's own card or in the CLI, and use the Gmail compose link

  Nothing here sends email. The last step is always you, pressing Send in Gmail.
*/
export type DraftStatus = "pending" | "approved" | "saving" | "drafted" | "failed" | "rejected" | "manual";

export type EmailDraft = {
  id: number;
  thread_id: string;
  created_at: string;
  job_title: string;
  company: string | null;
  hr_email: string | null;
  subject: string;
  body: string;
  status: DraftStatus;
  viewed: number;
  email_key: string | null;
  attempts: number;
  error: string | null;
};

export type NewDraft = Pick<EmailDraft, "thread_id" | "job_title" | "company" | "subject" | "body">;
export type DraftEdit = { hrEmail: string; subject: string; body: string };

/** Still needs something from you. */
const OPEN = "('pending', 'approved', 'failed')";

export class DuplicateEmailError extends Error {}
export class DraftStateError extends Error {}

/** EMAIL_DAILY_LIMIT: 0 stops new Gmail drafts; empty or invalid values fall back to 20. */
export function dailyLimit(raw = process.env.EMAIL_DAILY_LIMIT): number {
  return raw && /^\d+$/.test(raw.trim()) ? Number(raw) : 20;
}

/** Same recruiter + same job = same email, even when it was drafted by two different runs. */
export function emailKey(hrEmail: string, company: string | null, jobTitle: string): string {
  const parts = [hrEmail, company ?? "", jobTitle].map((s) => s.trim().toLowerCase().replace(/\s+/g, " "));
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

const isDuplicate = (e: unknown) =>
  ["ER_DUP_ENTRY", "SQLITE_CONSTRAINT_UNIQUE"].includes((e as { code?: string } | null)?.code ?? "");

export class EmailQueue {
  constructor(private readonly sql: Sql) {}

  async migrate(): Promise<void> {
    const mysql = this.sql.dialect === "mysql";
    await this.sql.run(`
      CREATE TABLE IF NOT EXISTS email_drafts (
        id ${mysql ? "INT AUTO_INCREMENT PRIMARY KEY" : "INTEGER PRIMARY KEY AUTOINCREMENT"},
        thread_id VARCHAR(255) NOT NULL UNIQUE,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        job_title VARCHAR(255) NOT NULL,
        company VARCHAR(255) NULL,
        hr_email VARCHAR(255) NULL,
        subject VARCHAR(500) NOT NULL,
        body TEXT NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'pending',
        viewed INT NOT NULL DEFAULT 0,
        email_key CHAR(64) NULL UNIQUE,
        attempts INT NOT NULL DEFAULT 0,
        error VARCHAR(300) NULL
      )`);
    await this.sql.run(`
      CREATE TABLE IF NOT EXISTS email_send_days (
        send_day CHAR(10) NOT NULL PRIMARY KEY,
        used INT NOT NULL DEFAULT 0
      )`);
  }

  /** One draft per run. Adding the same run again returns the existing draft unchanged. */
  async add(d: NewDraft): Promise<EmailDraft> {
    try {
      await this.sql.run(
        `INSERT INTO email_drafts (thread_id, job_title, company, subject, body) VALUES (?, ?, ?, ?, ?)`,
        [d.thread_id, d.job_title, d.company, d.subject, d.body]);
    } catch (e) {
      if (!isDuplicate(e)) throw e;
    }
    const [row] = await this.sql.all<EmailDraft>(`SELECT * FROM email_drafts WHERE thread_id = ?`, [d.thread_id]);
    return row;
  }

  async get(id: number): Promise<EmailDraft | undefined> {
    return (await this.sql.all<EmailDraft>(`SELECT * FROM email_drafts WHERE id = ?`, [id]))[0];
  }

  async listOpen(): Promise<EmailDraft[]> {
    return this.sql.all<EmailDraft>(`SELECT * FROM email_drafts WHERE status IN ${OPEN} ORDER BY id DESC LIMIT 200`);
  }

  /** You opened the draft. Only viewed drafts can be approved. */
  async markViewed(id: number): Promise<void> {
    this.expectChange(await this.sql.run(`UPDATE email_drafts SET viewed = 1 WHERE id = ? AND status IN ${OPEN}`, [id]), id, "open");
  }

  async edit(id: number, e: DraftEdit): Promise<void> {
    this.expectChange(await this.sql.run(
      `UPDATE email_drafts SET hr_email = ?, subject = ?, body = ? WHERE id = ? AND status IN ('pending', 'failed')`,
      [e.hrEmail.trim() || null, e.subject.trim(), e.body.trim(), id]), id, "edit");
  }

  async approve(id: number): Promise<void> {
    const d = await this.get(id);
    if (!d) throw new DraftStateError(`Draft #${id} not found`);
    if (!d.viewed) throw new DraftStateError(`Open draft #${id} and read it before approving`);
    if (!d.hr_email) throw new DraftStateError(`Draft #${id} has no recruiter email`);
    let changed: number;
    try {
      // hr_email is compared again so that an edit made in between cannot be approved with the old key
      changed = await this.sql.run(
        `UPDATE email_drafts SET status = 'approved', email_key = ? WHERE id = ? AND status = 'pending' AND hr_email = ?`,
        [emailKey(d.hr_email, d.company, d.job_title), id, d.hr_email]);
    } catch (e) {
      if (isDuplicate(e)) throw new DuplicateEmailError(`An email to ${d.hr_email} for this job was already approved`);
      throw e;
    }
    this.expectChange(changed, id, "approve");
  }

  /** Reject a draft, or cancel an approved one before it is claimed. Frees its key. */
  async reject(id: number): Promise<void> {
    this.expectChange(await this.sql.run(
      `UPDATE email_drafts SET status = 'rejected', email_key = NULL WHERE id = ? AND status IN ${OPEN}`, [id]), id, "reject");
  }

  /** The run was decided outside the queue. Does nothing when the queue made the decision itself. */
  async close(threadId: string, status: "manual" | "rejected", hrEmail: string | null = null): Promise<void> {
    const [d] = await this.sql.all<EmailDraft>(`SELECT * FROM email_drafts WHERE thread_id = ?`, [threadId]);
    if (!d) return;
    const update = (key: string | null) => this.sql.run(
      `UPDATE email_drafts SET status = ?, hr_email = ?, email_key = ? WHERE id = ? AND status IN ${OPEN}`, [status, hrEmail, key, d.id]);
    try {
      await update(status === "manual" && hrEmail ? emailKey(hrEmail, d.company, d.job_title) : null);
    } catch (e) {
      if (!isDuplicate(e)) throw e;
      await update(null); // you decided to write to them again
    }
  }

  /**
   * Take an approved draft to save it in Gmail. Both steps are single conditional UPDATEs, so two workers
   * can never claim the same draft or go over the daily limit together.
   */
  async claim(id: number, limit = dailyLimit(), now = new Date()): Promise<"claimed" | "limit_reached" | "not_approved"> {
    const day = now.toISOString().slice(0, 10); // UTC day
    try {
      await this.sql.run(`INSERT INTO email_send_days (send_day, used) VALUES (?, 0)`, [day]);
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (!isDuplicate(e) && code !== "SQLITE_CONSTRAINT_PRIMARYKEY") throw e;
    }
    if (!(await this.sql.run(`UPDATE email_send_days SET used = used + 1 WHERE send_day = ? AND used < ?`, [day, limit]))) return "limit_reached";
    const claimed = await this.sql.run(
      `UPDATE email_drafts SET status = 'saving', attempts = attempts + 1, error = NULL WHERE id = ? AND status = 'approved'`, [id]);
    if (claimed) return "claimed";
    await this.sql.run(`UPDATE email_send_days SET used = used - 1 WHERE send_day = ?`, [day]); // give the slot back
    return "not_approved";
  }

  async markDrafted(id: number): Promise<void> {
    this.expectChange(await this.sql.run(`UPDATE email_drafts SET status = 'drafted' WHERE id = ? AND status = 'saving'`, [id]), id, "finish");
  }

  async markFailed(id: number, error: string): Promise<void> {
    this.expectChange(await this.sql.run(
      `UPDATE email_drafts SET status = 'failed', error = ? WHERE id = ? AND status = 'saving'`, [error.slice(0, 300), id]), id, "mark as failed");
  }

  /** Back to pending, so the draft can be edited and must be approved again. Never automatic. */
  async retry(id: number): Promise<void> {
    this.expectChange(await this.sql.run(
      `UPDATE email_drafts SET status = 'pending', email_key = NULL WHERE id = ? AND status = 'failed'`, [id]), id, "retry");
  }

  /** On server start: a draft still in "saving" was cut off by a crash. Only the web server claims drafts. */
  async recoverInterrupted(): Promise<void> {
    await this.sql.run(`UPDATE email_drafts SET status = 'failed', error = ? WHERE status = 'saving'`,
      ["The server stopped while saving. Check your Gmail Drafts before trying again."]);
  }

  private expectChange(changed: number, id: number, action: string): void {
    if (!changed) throw new DraftStateError(`Cannot ${action} draft #${id} in its current state`);
  }
}
