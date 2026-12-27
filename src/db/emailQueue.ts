import { createHash } from "node:crypto";
import type { Sql } from "./sql.js";

/*
  pending --approve--> approved --claim--> sending --+--> sent
     |                    |  ^                       |
     +------reject--------+  +-------retry------ failed
              v
           rejected

  A draft stuck in "sending" (crash mid-send) is never retried by code: the email may already be out.
  This file only tracks state. Nothing here sends email.
*/
export type DraftStatus = "pending" | "approved" | "sending" | "sent" | "failed" | "rejected";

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
  send_key: string | null;
  attempts: number;
  error: string | null;
};

export type NewDraft = Pick<EmailDraft, "thread_id" | "job_title" | "company" | "subject" | "body">;
export type Approval = { hrEmail: string; subject?: string; body?: string };

export class DuplicateEmailError extends Error {}
export class DraftStateError extends Error {}

/** EMAIL_DAILY_LIMIT: 0 stops all sending; empty or invalid values fall back to 20. */
export function dailyLimit(raw = process.env.EMAIL_DAILY_LIMIT): number {
  return raw && /^\d+$/.test(raw.trim()) ? Number(raw) : 20;
}

/** Same recruiter + same job = same email, even when it was drafted by two different runs. */
export function sendKey(hrEmail: string, company: string | null, jobTitle: string): string {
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
        send_key CHAR(64) NULL UNIQUE,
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

  async list(status: DraftStatus): Promise<EmailDraft[]> {
    return this.sql.all<EmailDraft>(`SELECT * FROM email_drafts WHERE status = ? ORDER BY id LIMIT 200`, [status]);
  }

  async approve(id: number, a: Approval): Promise<void> {
    const d = await this.get(id);
    if (!d) throw new DraftStateError(`Draft #${id} not found`);
    const hrEmail = a.hrEmail.trim();
    if (!hrEmail) throw new Error("Recruiter email is required");
    let changed: number;
    try {
      changed = await this.sql.run(
        `UPDATE email_drafts SET status = 'approved', hr_email = ?, subject = ?, body = ?, send_key = ? WHERE id = ? AND status = 'pending'`,
        [hrEmail, a.subject?.trim() || d.subject, a.body?.trim() || d.body, sendKey(hrEmail, d.company, d.job_title), id]);
    } catch (e) {
      if (isDuplicate(e)) throw new DuplicateEmailError(`An email to ${hrEmail} for this job is already in the queue or sent`);
      throw e;
    }
    this.expectChange(changed, id, "approve");
  }

  /** Reject a pending draft, or cancel an approved one before it is claimed. Frees its send key. */
  async reject(id: number): Promise<void> {
    this.expectChange(await this.sql.run(
      `UPDATE email_drafts SET status = 'rejected', send_key = NULL WHERE id = ? AND status IN ('pending', 'approved')`, [id]), id, "reject");
  }

  /**
   * Take an approved draft for sending. Both steps are single conditional UPDATEs, so two workers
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
      `UPDATE email_drafts SET status = 'sending', attempts = attempts + 1, error = NULL WHERE id = ? AND status = 'approved'`, [id]);
    if (claimed) return "claimed";
    await this.sql.run(`UPDATE email_send_days SET used = used - 1 WHERE send_day = ?`, [day]); // give the slot back
    return "not_approved";
  }

  async markSent(id: number): Promise<void> {
    this.expectChange(await this.sql.run(`UPDATE email_drafts SET status = 'sent' WHERE id = ? AND status = 'sending'`, [id]), id, "mark as sent");
  }

  /** Only for a definite refusal. After a timeout the email may be out, so leave the draft in "sending". */
  async markFailed(id: number, error: string): Promise<void> {
    this.expectChange(await this.sql.run(
      `UPDATE email_drafts SET status = 'failed', error = ? WHERE id = ? AND status = 'sending'`, [error.slice(0, 300), id]), id, "mark as failed");
  }

  async retry(id: number): Promise<void> {
    this.expectChange(await this.sql.run(`UPDATE email_drafts SET status = 'approved' WHERE id = ? AND status = 'failed'`, [id]), id, "retry");
  }

  private expectChange(changed: number, id: number, action: string): void {
    if (!changed) throw new DraftStateError(`Cannot ${action} draft #${id} in its current state`);
  }
}
