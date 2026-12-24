// Login for the UI. UI_PASSWORD set -> every page and API needs a session. Not set -> no login, and the
// server only listens on localhost (see server.ts).
// Sessions are stateless: "<expiry>.<HMAC>", signed with a key derived from the password. A restart keeps
// people logged in, and changing the password logs everyone out.
import { createHash, createHmac, scryptSync, timingSafeEqual } from "node:crypto";

export const COOKIE = "copilot_session";
export const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const WINDOW_MS = 15 * 60 * 1000;

const equal = (a: string, b: string) =>
  timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

export class Auth {
  private readonly key: Buffer | null;
  private failures = new Map<string, number[]>();

  constructor(private readonly password: string, private readonly maxFailures = 5) {
    this.key = password ? scryptSync(password, "career-copilot-session", 32) : null;
  }

  get enabled(): boolean {
    return this.key !== null;
  }

  private sign(expiry: string): string {
    return createHmac("sha256", this.key!).update(expiry).digest("base64url");
  }

  issue(now = Date.now()): string {
    const expiry = String(now + SESSION_MS);
    return `${expiry}.${this.sign(expiry)}`;
  }

  /** True when no login is needed, or the Cookie header holds a valid, unexpired session. */
  allows(cookieHeader: string | undefined, now = Date.now()): boolean {
    if (!this.enabled) return true;
    const raw = (cookieHeader ?? "").split(";").map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`));
    const [expiry = "", signature = ""] = (raw ?? "").slice(COOKIE.length + 1).split(".");
    return /^\d+$/.test(expiry) && equal(signature, this.sign(expiry)) && Number(expiry) > now;
  }

  /** "blocked" after too many wrong passwords from one address, even if the next one is right. */
  login(ip: string, attempt: string, now = Date.now()): "ok" | "wrong" | "blocked" {
    for (const [k, times] of this.failures) if (now - times.at(-1)! > WINDOW_MS) this.failures.delete(k);
    const recent = (this.failures.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
    if (recent.length >= this.maxFailures) return "blocked";
    if (equal(attempt, this.password)) {
      this.failures.delete(ip);
      return "ok";
    }
    this.failures.set(ip, [...recent, now]);
    return "wrong";
  }
}

export const sessionCookie = (value: string, secure: boolean) =>
  `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${value ? SESSION_MS / 1000 : 0}${secure ? "; Secure" : ""}`;
