import mysql, { type Pool, type RowDataPacket } from "mysql2/promise";
import type { RunnableConfig } from "@langchain/core/runnables";
import {
  BaseCheckpointSaver,
  WRITES_IDX_MAP,
  compareWritesSortKeys,
  copyCheckpoint,
  writesSortKey,
  type ChannelVersions,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointPendingWrite,
  type CheckpointTuple,
  type PendingWrite,
  type SerializerProtocol,
} from "@langchain/langgraph-checkpoint";
import { mysqlConfig } from "./mysqlConfig.js";

/**
 * LangGraph checkpointer backed by MySQL (there is no official one; Postgres and SQLite exist).
 * Ported from the official SqliteSaver, with the same tables and contract:
 *   - checkpoints: one row per saved graph state (after every node)
 *   - writes:      pending writes of tasks that ran on top of a checkpoint
 * IDs are ASCII + binary collation, so "ORDER BY checkpoint_id DESC" = newest first
 * (checkpoint ids are time-ordered UUIDv6).
 * Works with MySQL 8+ and MariaDB 10.5+ (only portable SQL is used).
 */

const ID = "VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin";

type CheckpointRow = RowDataPacket & {
  thread_id: string;
  checkpoint_ns: string;
  checkpoint_id: string;
  parent_checkpoint_id: string | null;
  type: string | null;
  checkpoint: Buffer;
  metadata: Buffer;
};
type WriteRow = RowDataPacket & {
  task_id: string;
  task_path: string;
  idx: number;
  channel: string;
  type: string | null;
  value: Buffer | null;
};

export class MySQLSaver extends BaseCheckpointSaver {
  private isSetup = false;

  constructor(private pool: Pool, serde?: SerializerProtocol) {
    super(serde);
  }

  /** e.g. mysql://user:password@localhost:3306/career_copilot */
  static fromUrl(url: string): MySQLSaver {
    return new MySQLSaver(mysql.createPool({ ...mysqlConfig(url), connectionLimit: 5 }));
  }

  async setup(): Promise<void> {
    if (this.isSetup) return;
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS checkpoints (
        thread_id ${ID} NOT NULL,
        checkpoint_ns ${ID} NOT NULL DEFAULT '',
        checkpoint_id ${ID} NOT NULL,
        parent_checkpoint_id ${ID} NULL,
        type VARCHAR(32) NULL,
        checkpoint LONGBLOB NOT NULL,
        metadata LONGBLOB NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
      ) ENGINE=InnoDB`);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS writes (
        thread_id ${ID} NOT NULL,
        checkpoint_ns ${ID} NOT NULL DEFAULT '',
        checkpoint_id ${ID} NOT NULL,
        task_id ${ID} NOT NULL,
        task_path VARCHAR(1024) NOT NULL DEFAULT '',
        idx INT NOT NULL,
        channel VARCHAR(255) NOT NULL,
        type VARCHAR(32) NULL,
        value LONGBLOB NULL,
        PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
      ) ENGINE=InnoDB`);
    this.isSetup = true;
  }

  /** Close the connection pool (lets a CLI process exit). */
  async end(): Promise<void> {
    await this.pool.end();
  }

  private async loadPendingWrites(threadId: string, ns: string, checkpointId: string): Promise<CheckpointPendingWrite[]> {
    const [rows] = await this.pool.query<WriteRow[]>(
      `SELECT task_id, task_path, idx, channel, type, value FROM writes
       WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?`,
      [threadId, ns, checkpointId],
    );
    // Sort in JS (not SQL) so order never depends on DB collation: same rule as official savers.
    const sorted = rows
      .map((r) => ({ key: writesSortKey(r.task_path ?? "", r.task_id, r.idx ?? 0), r }))
      .sort((a, b) => compareWritesSortKeys(a.key, b.key))
      .map(({ r }) => r);
    return Promise.all(
      sorted.map(async (w): Promise<CheckpointPendingWrite> => [
        w.task_id,
        w.channel,
        await this.serde.loadsTyped(w.type ?? "json", w.value ?? ""),
      ]),
    );
  }

  private async rowToTuple(row: CheckpointRow): Promise<CheckpointTuple> {
    const type = row.type ?? "json";
    return {
      config: {
        configurable: { thread_id: row.thread_id, checkpoint_ns: row.checkpoint_ns, checkpoint_id: row.checkpoint_id },
      },
      checkpoint: (await this.serde.loadsTyped(type, row.checkpoint)) as Checkpoint,
      metadata: (await this.serde.loadsTyped(type, row.metadata)) as CheckpointMetadata,
      parentConfig: row.parent_checkpoint_id
        ? { configurable: { thread_id: row.thread_id, checkpoint_ns: row.checkpoint_ns, checkpoint_id: row.parent_checkpoint_id } }
        : undefined,
      pendingWrites: await this.loadPendingWrites(row.thread_id, row.checkpoint_ns, row.checkpoint_id),
    };
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    await this.setup();
    const { thread_id, checkpoint_ns = "", checkpoint_id } = config.configurable ?? {};
    if (!thread_id) return undefined;
    const sql = checkpoint_id
      ? `SELECT * FROM checkpoints WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?`
      : `SELECT * FROM checkpoints WHERE thread_id = ? AND checkpoint_ns = ? ORDER BY checkpoint_id DESC LIMIT 1`;
    const args = checkpoint_id ? [thread_id, checkpoint_ns, checkpoint_id] : [thread_id, checkpoint_ns];
    const [rows] = await this.pool.query<CheckpointRow[]>(sql, args);
    return rows[0] ? this.rowToTuple(rows[0]) : undefined;
  }

  async *list(config: RunnableConfig, options?: CheckpointListOptions): AsyncGenerator<CheckpointTuple> {
    await this.setup();
    const { limit, before, filter } = options ?? {};
    const where: string[] = [];
    const args: unknown[] = [];
    const threadId = config.configurable?.thread_id;
    const ns = config.configurable?.checkpoint_ns;
    if (threadId) { where.push("thread_id = ?"); args.push(threadId); }
    if (ns !== undefined && ns !== null) { where.push("checkpoint_ns = ?"); args.push(ns); }
    if (before?.configurable?.checkpoint_id) { where.push("checkpoint_id < ?"); args.push(before.configurable.checkpoint_id); }

    const sql = `SELECT * FROM checkpoints ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY checkpoint_id DESC`;
    const [rows] = await this.pool.query<CheckpointRow[]>(sql, args);

    // Metadata filter is applied in JS so it works the same on MySQL and MariaDB.
    const wanted = Object.entries(filter ?? {}).filter(([, v]) => v !== undefined);
    let yielded = 0;
    for (const row of rows) {
      if (limit !== undefined && yielded >= limit) return;
      const tuple = await this.rowToTuple(row);
      const meta = tuple.metadata as Record<string, unknown> | undefined;
      if (wanted.some(([k, v]) => JSON.stringify(meta?.[k]) !== JSON.stringify(v))) continue;
      yielded++;
      yield tuple;
    }
  }

  async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    _newVersions: ChannelVersions,
  ): Promise<RunnableConfig> {
    await this.setup();
    const thread_id = config.configurable?.thread_id;
    const checkpoint_ns = config.configurable?.checkpoint_ns ?? "";
    const parent_checkpoint_id = config.configurable?.checkpoint_id ?? null;
    if (!thread_id) throw new Error(`Missing "thread_id" field in passed "config.configurable".`);

    const [[type1, cp], [type2, meta]] = await Promise.all([
      this.serde.dumpsTyped(copyCheckpoint(checkpoint)),
      this.serde.dumpsTyped(metadata),
    ]);
    if (type1 !== type2) throw new Error("Failed to serialize checkpoint and metadata to the same type.");

    await this.pool.query(
      `INSERT INTO checkpoints (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE parent_checkpoint_id = VALUES(parent_checkpoint_id), type = VALUES(type),
         checkpoint = VALUES(checkpoint), metadata = VALUES(metadata)`,
      [thread_id, checkpoint_ns, checkpoint.id, parent_checkpoint_id, type1, Buffer.from(cp), Buffer.from(meta)],
    );
    return { configurable: { thread_id, checkpoint_ns, checkpoint_id: checkpoint.id } };
  }

  async putWrites(config: RunnableConfig, writes: PendingWrite[], taskId: string, taskPath?: string): Promise<void> {
    await this.setup();
    const c = config.configurable;
    if (!c?.thread_id) throw new Error("Missing thread_id field in config.configurable.");
    if (!c?.checkpoint_id) throw new Error("Missing checkpoint_id field in config.configurable.");

    // Special channels (errors, interrupts...) overwrite; normal writes are kept as first written.
    const verb = writes.every(([channel]) => channel in WRITES_IDX_MAP) ? "REPLACE" : "INSERT IGNORE";
    const rows = await Promise.all(
      writes.map(async ([channel, value], idx) => {
        const [type, data] = await this.serde.dumpsTyped(value);
        return [c.thread_id, c.checkpoint_ns ?? "", c.checkpoint_id, taskId, taskPath ?? "",
          WRITES_IDX_MAP[channel] ?? idx, channel, type, Buffer.from(data)];
      }),
    );
    if (rows.length === 0) return;

    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      for (const r of rows) {
        await conn.query(
          `${verb} INTO writes (thread_id, checkpoint_ns, checkpoint_id, task_id, task_path, idx, channel, type, value)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          r,
        );
      }
      await conn.commit();
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
  }

  async deleteThread(threadId: string): Promise<void> {
    await this.setup();
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(`DELETE FROM writes WHERE thread_id = ?`, [threadId]);
      await conn.query(`DELETE FROM checkpoints WHERE thread_id = ?`, [threadId]);
      await conn.commit();
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
  }
}
