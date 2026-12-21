// One-time DB setup: npm run db:setup
// Creates the database (if your MySQL user is allowed to) and the checkpoint tables.
import "dotenv/config";
import mysql from "mysql2/promise";
import { MySQLSaver } from "./mysqlSaver.js";

const url = process.env.MYSQL_URL;
if (!url) {
  console.error("✗ MYSQL_URL is not set in .env, e.g. mysql://root:password@localhost:3306/career_copilot");
  process.exit(1);
}

const u = new URL(url);
const dbName = decodeURIComponent(u.pathname.replace(/^\//, ""));
if (!/^[A-Za-z0-9_]+$/.test(dbName)) {
  console.error(`✗ Invalid database name "${dbName}" (letters, digits, underscore only)`);
  process.exit(1);
}

try {
  // connect WITHOUT a database first, so we can create it
  const conn = await mysql.createConnection({
    host: u.hostname,
    port: Number(u.port || 3306),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
  });
  await conn.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await conn.end();
  console.log(`✓ Database "${dbName}" ready`);

  const saver = MySQLSaver.fromUrl(url);
  await saver.setup();
  await saver.end();
  console.log("✓ Tables ready: checkpoints, writes");
} catch (e) {
  console.error("✗ MySQL setup failed:", e instanceof Error ? e.message : e);
  console.error("  Check that MySQL is running and the user/password in MYSQL_URL are correct.");
  process.exit(1);
}
