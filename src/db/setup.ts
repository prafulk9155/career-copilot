// One-time DB setup: npm run db:setup
// Creates the database (if your MySQL user is allowed to) and all tables.
import "dotenv/config";
import mysql from "mysql2/promise";
import { databaseName, mysqlConfig } from "./mysqlConfig.js";
import { openDb } from "./index.js";

const url = process.env.MYSQL_URL;
if (!url) {
  console.error("✗ MYSQL_URL is not set in .env, e.g. mysql://root:password@localhost:3306/career_copilot");
  process.exit(1);
}

const dbName = databaseName(url);
if (!/^[A-Za-z0-9_]+$/.test(dbName)) {
  console.error(`✗ Invalid database name "${dbName}" (letters, digits, underscore only)`);
  process.exit(1);
}

try {
  // connect WITHOUT a database first, so we can create it
  const conn = await mysql.createConnection(mysqlConfig(url, { withDatabase: false }));
  try {
    await conn.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    console.log(`✓ Database "${dbName}" ready`);
  } catch (e) {
    // A user limited to one database (e.g. created by Docker's MYSQL_USER) may not create databases: fine if it exists.
    const code = (e as { code?: string }).code;
    if (code !== "ER_DBACCESS_DENIED_ERROR" && code !== "ER_ACCESS_DENIED_ERROR") throw e;
    console.log(`• No permission to create databases; using existing "${dbName}"`);
  } finally {
    await conn.end();
  }

  const db = await openDb(); // creates every table that is missing
  const tables = await db.sql.all<Record<string, string>>("SHOW TABLES");
  console.log(`✓ Tables ready: ${tables.map((t) => Object.values(t)[0]).join(", ")}`);
  await db.close();
} catch (e) {
  console.error("✗ MySQL setup failed:", e instanceof Error ? e.message : e);
  console.error("  Check that MySQL is running and the user/password in MYSQL_URL are correct.");
  console.error("  Remote MySQL (not localhost)? Set MYSQL_SSL=true in .env.");
  process.exit(1);
}
