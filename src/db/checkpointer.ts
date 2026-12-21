import "dotenv/config";
import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";
import { MySQLSaver } from "./mysqlSaver.js";

export type Checkpointer = { saver: BaseCheckpointSaver; kind: "mysql" | "sqlite"; close: () => Promise<void> };

/**
 * MySQL is the main database (set MYSQL_URL in .env).
 * SQLite is only a fallback so you can try the project without a DB server.
 */
export async function createCheckpointer(): Promise<Checkpointer> {
  const url = process.env.MYSQL_URL;
  if (url) {
    const saver = MySQLSaver.fromUrl(url);
    await saver.setup(); // creates tables if missing; fails fast if MySQL is unreachable
    return { saver, kind: "mysql", close: () => saver.end() };
  }
  const saver = SqliteSaver.fromConnString(process.env.CHECKPOINT_DB ?? "checkpoints.sqlite");
  return { saver, kind: "sqlite", close: async () => {} };
}
