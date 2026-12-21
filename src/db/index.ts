import "dotenv/config";
import Database from "better-sqlite3";
import mysql from "mysql2/promise";
import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";
import { MySQLSaver } from "./mysqlSaver.js";
import { mysqlConfig } from "./mysqlConfig.js";
import { mysqlSql, sqliteSql, type Sql } from "./sql.js";
import { AppStore } from "./appStore.js";

export type Db = {
  kind: "mysql" | "sqlite";
  saver: BaseCheckpointSaver; // LangGraph checkpoints (graph state after every node)
  store: AppStore;            // our own app tables (applications, ...)
  sql: Sql;
  close: () => Promise<void>;
};

/**
 * One place that opens the database.
 * MYSQL_URL set -> MySQL for everything (main). Otherwise -> one local SQLite file (fallback).
 */
export async function openDb(): Promise<Db> {
  const url = process.env.MYSQL_URL;
  if (url) {
    const pool = mysql.createPool({ ...mysqlConfig(url), connectionLimit: 5 });
    const saver = new MySQLSaver(pool);
    await saver.setup(); // fails fast if MySQL is unreachable
    const sql = mysqlSql(pool);
    const store = new AppStore(sql);
    await store.migrate();
    return { kind: "mysql", saver, store, sql, close: () => pool.end() };
  }
  const file = new Database(process.env.CHECKPOINT_DB ?? "checkpoints.sqlite");
  const saver = new SqliteSaver(file);
  const sql = sqliteSql(file);
  const store = new AppStore(sql);
  await store.migrate();
  return { kind: "sqlite", saver, store, sql, close: async () => { file.close(); } };
}
