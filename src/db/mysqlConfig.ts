import type { PoolOptions } from "mysql2/promise";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * Turn MYSQL_URL into mysql2 options.
 *
 * MySQL 8+ uses `caching_sha2_password`. On the first login, a client without TLS must
 * fetch the server's RSA public key. mysql2 blocks that by default, because on a network
 * someone in the middle could swap the key and steal the password.
 *   - localhost: no network in between -> safe to allow key retrieval (automatic)
 *   - remote DB (e.g. your Oracle VM): set MYSQL_SSL=true to use TLS instead
 *   - MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL=true forces it on (only for a trusted private network)
 */
export function mysqlConfig(url: string, opts: { withDatabase?: boolean } = {}): PoolOptions {
  const u = new URL(url);
  if (u.protocol !== "mysql:") throw new Error(`MYSQL_URL must start with mysql:// (got "${u.protocol}")`);

  const ssl = process.env.MYSQL_SSL === "true";
  const isLocal = LOCAL_HOSTS.has(u.hostname);
  const forceKey = process.env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL === "true";
  const database = decodeURIComponent(u.pathname.replace(/^\//, ""));

  return {
    host: u.hostname.replace(/^\[|\]$/g, ""),
    port: Number(u.port || 3306),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    ...(opts.withDatabase !== false && database ? { database } : {}),
    ...(ssl ? { ssl: { rejectUnauthorized: true } } : {}),
    allowPublicKeyRetrieval: !ssl && (isLocal || forceKey),
    supportBigNumbers: true,
  };
}

export const databaseName = (url: string) => decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
