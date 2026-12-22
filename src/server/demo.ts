// DEMO_MODE=true: safe settings for a public, login-free copy of the UI.
//   - only the bundled sample resume and job (no uploads, so no personal data is stored)
//   - a few runs per visitor per hour and a daily total, so the free LLM quota can't be drained
//   - the application tracker is hidden
import type http from "node:http";

export const DEMO = process.env.DEMO_MODE === "true";

const HOUR = 60 * 60 * 1000;
const positive = (v: string | undefined, fallback: number) => (Number(v) > 0 ? Number(v) : fallback);

export class DemoLimitError extends Error {}

export class DemoLimiter {
  private perIp = new Map<string, number[]>();
  private day = "";
  private today = 0;

  constructor(private readonly hourly: number, private readonly daily: number) {}

  /** Counts one run, or throws DemoLimitError. */
  take(ip: string, now = Date.now()): void {
    const day = new Date(now).toISOString().slice(0, 10);
    if (day !== this.day) {
      this.day = day;
      this.today = 0;
      this.perIp.clear();
    }
    if (this.today >= this.daily) throw new DemoLimitError("The live demo has reached its limit for today. Please come back tomorrow, or run it locally.");
    const recent = (this.perIp.get(ip) ?? []).filter((t) => now - t < HOUR);
    if (recent.length >= this.hourly) throw new DemoLimitError(`The live demo allows ${this.hourly} runs per hour. Please try again later.`);
    this.perIp.set(ip, [...recent, now]);
    this.today += 1;
  }
}

export const demoLimiter = new DemoLimiter(positive(process.env.DEMO_RUNS_PER_HOUR, 3), positive(process.env.DEMO_RUNS_PER_DAY, 60));

/** Behind one reverse proxy (TRUST_PROXY=true), the last X-Forwarded-For entry is the one the proxy added. */
export function clientIp(req: http.IncomingMessage): string {
  const forwarded = process.env.TRUST_PROXY === "true" ? String(req.headers["x-forwarded-for"] ?? "").split(",").at(-1)?.trim() : "";
  return forwarded || req.socket.remoteAddress || "unknown";
}
