import type { Sql } from "./sql.js";

export type ApplicationStatus =
  | "approved"            // you approved the outreach email
  | "rejected_by_user"    // you rejected it
  | "skipped_low_fit"     // score below threshold, nothing drafted
  | "skipped_blocked"     // company is on your blocked list (Phase 4 preferences)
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

export type RunStats = { calls: number; promptTokens: number; completionTokens: number; latencyMs: number; errors: number;
  byNode: { node: string; calls: number; tokens: number; latencyMs: number }[] };

export type Preferences = { fitThreshold: number; blockedCompanies: string[] };
export type SkillJudgment = { jdSkill: string; resumeSkill: string; equivalent: boolean; source: string };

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
    // Phase 4: long-term memory
    await this.sql.run(`
      CREATE TABLE IF NOT EXISTS preferences (
        k ${key} NOT NULL PRIMARY KEY,
        v ${text} NOT NULL
      )`);
    await this.sql.run(`
      CREATE TABLE IF NOT EXISTS skill_matches (
        jd_skill ${key} NOT NULL,
        resume_skill ${key} NOT NULL,
        equivalent ${this.sql.dialect === "mysql" ? "TINYINT(1)" : "INTEGER"} NOT NULL,
        source VARCHAR(32) NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (jd_skill, resume_skill)
      )`);
    // Phase 5: observability, one row per LLM call
    await this.sql.run(`
      CREATE TABLE IF NOT EXISTS llm_calls (
        id ${id},
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        thread_id ${key} NOT NULL,
        node VARCHAR(64) NOT NULL,
        model VARCHAR(128) NOT NULL,
        prompt_tokens INT NOT NULL,
        completion_tokens INT NOT NULL,
        latency_ms INT NOT NULL,
        ok ${this.sql.dialect === "mysql" ? "TINYINT(1)" : "INTEGER"} NOT NULL,
        error VARCHAR(300) NULL
      )`);
    if (this.sql.dialect === "mysql") {
      try { await this.sql.run(`CREATE INDEX idx_llm_calls_thread ON llm_calls (thread_id)`); } catch { /* exists */ }
    } else {
      await this.sql.run(`CREATE INDEX IF NOT EXISTS idx_llm_calls_thread ON llm_calls (thread_id)`);
    }
  }

  // ---------- observability (Phase 5) ----------
  async saveLlmCall(c: { threadId: string; node: string; model: string; promptTokens: number; completionTokens: number; latencyMs: number; ok: boolean; error: string | null }): Promise<void> {
    await this.sql.run(
      `INSERT INTO llm_calls (thread_id, node, model, prompt_tokens, completion_tokens, latency_ms, ok, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [c.threadId, c.node, c.model, c.promptTokens, c.completionTokens, c.latencyMs, c.ok ? 1 : 0, c.error],
    );
  }

  async runStats(threadId: string): Promise<RunStats> {
    const rows = await this.sql.all<{ node: string; calls: number; pt: number; ct: number; lat: number; errors: number }>(
      `SELECT node, COUNT(*) AS calls, SUM(prompt_tokens) AS pt, SUM(completion_tokens) AS ct, SUM(latency_ms) AS lat,
              SUM(CASE WHEN ok = 1 THEN 0 ELSE 1 END) AS errors
       FROM llm_calls WHERE thread_id = ? GROUP BY node ORDER BY SUM(latency_ms) DESC`, [threadId]);
    const n = (x: unknown) => Number(x ?? 0);
    return {
      calls: rows.reduce((a, r) => a + n(r.calls), 0),
      promptTokens: rows.reduce((a, r) => a + n(r.pt), 0),
      completionTokens: rows.reduce((a, r) => a + n(r.ct), 0),
      latencyMs: rows.reduce((a, r) => a + n(r.lat), 0),
      errors: rows.reduce((a, r) => a + n(r.errors), 0),
      byNode: rows.map((r) => ({ node: r.node, calls: n(r.calls), tokens: n(r.pt) + n(r.ct), latencyMs: n(r.lat) })),
    };
  }

  async recentRuns(limit = 20): Promise<{ thread_id: string; calls: number; tokens: number; latency_ms: number; started: string }[]> {
    return this.sql.all(
      `SELECT thread_id, COUNT(*) AS calls, SUM(prompt_tokens + completion_tokens) AS tokens, SUM(latency_ms) AS latency_ms, MIN(created_at) AS started
       FROM llm_calls GROUP BY thread_id ORDER BY MIN(id) DESC LIMIT ${Math.max(1, Math.min(200, Math.floor(limit)))}`);
  }

  private upsertSql(table: string, cols: string[], keyCols: string[]): string {
    const ph = cols.map(() => "?").join(", ");
    const upd = cols.filter((c) => !keyCols.includes(c));
    return this.sql.dialect === "mysql"
      ? `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${ph}) ON DUPLICATE KEY UPDATE ${upd.map((c) => `${c} = VALUES(${c})`).join(", ")}`
      : `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${ph}) ON CONFLICT(${keyCols.join(", ")}) DO UPDATE SET ${upd.map((c) => `${c} = excluded.${c}`).join(", ")}`;
  }

  // ---------- preferences (what YOU told the agent) ----------
  async getPrefs(): Promise<Preferences> {
    const rows = await this.sql.all<{ k: string; v: string }>(`SELECT k, v FROM preferences`);
    const m = Object.fromEntries(rows.map((r) => [r.k, JSON.parse(r.v)]));
    return {
      fitThreshold: typeof m.fitThreshold === "number" ? m.fitThreshold : Number(process.env.FIT_THRESHOLD ?? 60),
      blockedCompanies: Array.isArray(m.blockedCompanies) ? m.blockedCompanies : [],
    };
  }

  async setPref<K extends keyof Preferences>(k: K, v: Preferences[K]): Promise<void> {
    await this.sql.run(this.upsertSql("preferences", ["k", "v"], ["k"]), [k, JSON.stringify(v)]);
  }

  // ---------- skill memory (what the agent LEARNED) ----------
  async getSkillJudgments(jdSkills: string[]): Promise<SkillJudgment[]> {
    if (!jdSkills.length) return [];
    const ph = jdSkills.map(() => "?").join(", ");
    const rows = await this.sql.all<{ jd_skill: string; resume_skill: string; equivalent: number; source: string }>(
      `SELECT jd_skill, resume_skill, equivalent, source FROM skill_matches WHERE jd_skill IN (${ph})`, jdSkills);
    return rows.map((r) => ({ jdSkill: r.jd_skill, resumeSkill: r.resume_skill, equivalent: Boolean(r.equivalent), source: r.source }));
  }

  async saveSkillJudgments(rows: SkillJudgment[]): Promise<void> {
    const sql = this.upsertSql("skill_matches", ["jd_skill", "resume_skill", "equivalent", "source"], ["jd_skill", "resume_skill"]);
    for (const r of rows) await this.sql.run(sql, [r.jdSkill, r.resumeSkill, r.equivalent ? 1 : 0, r.source]);
  }

  async listSkillMatches(): Promise<SkillJudgment[]> {
    const rows = await this.sql.all<{ jd_skill: string; resume_skill: string; equivalent: number; source: string }>(
      `SELECT jd_skill, resume_skill, equivalent, source FROM skill_matches WHERE equivalent = 1 ORDER BY jd_skill`);
    return rows.map((r) => ({ jdSkill: r.jd_skill, resumeSkill: r.resume_skill, equivalent: true, source: r.source }));
  }

  async forgetSkillMatch(jdSkill: string, resumeSkill: string): Promise<void> {
    await this.sql.run(`DELETE FROM skill_matches WHERE jd_skill = ? AND resume_skill = ?`, [jdSkill, resumeSkill]);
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
