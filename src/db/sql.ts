import type { Pool } from "mysql2/promise";
import type BetterSqlite3 from "better-sqlite3";

/**
 * Tiny SQL adapter so app tables work on MySQL (main) and SQLite (fallback).
 * Both drivers use "?" placeholders, so most queries are identical; where syntax
 * differs (auto-increment, upsert) the caller branches on `dialect`.
 */
export interface Sql {
  dialect: "mysql" | "sqlite";
  /** Returns the number of rows the statement matched. */
  run(sql: string, args?: unknown[]): Promise<number>;
  all<T>(sql: string, args?: unknown[]): Promise<T[]>;
}

export function mysqlSql(pool: Pool): Sql {
  return {
    dialect: "mysql",
    async run(sql, args = []) {
      const [result] = await pool.query(sql, args);
      return (result as { affectedRows?: number }).affectedRows ?? 0;
    },
    async all<T>(sql: string, args: unknown[] = []) {
      const [rows] = await pool.query(sql, args);
      return rows as T[];
    },
  };
}

export function sqliteSql(db: BetterSqlite3.Database): Sql {
  const norm = (args: unknown[]) => args.map((a) => (typeof a === "boolean" ? Number(a) : a));
  return {
    dialect: "sqlite",
    async run(sql, args = []) {
      return db.prepare(sql).run(...norm(args)).changes;
    },
    async all<T>(sql: string, args: unknown[] = []) {
      return db.prepare(sql).all(...norm(args)) as T[];
    },
  };
}
