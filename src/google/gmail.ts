import "dotenv/config";
import { readFileSync } from "node:fs";

export const TOKEN_FILE = ".gmail-token.json"; // written by `npm run gmail:auth`, ignored by Git and Docker

// GOOGLE_TEST_URL points the tests at a fake Google.
const test = process.env.GOOGLE_TEST_URL;
export const TOKEN_URL = test ? `${test}/token` : "https://oauth2.googleapis.com/token";
const DRAFTS_URL = `${test ?? "https://gmail.googleapis.com"}/gmail/v1/users/me/drafts`;

const RECONNECT = "Run `npm run gmail:auth` to connect it again.";

/** RFC 2047: headers are ASCII only, in encoded words of at most 75 characters. */
export function encodeHeader(value: string): string {
  const clean = value.replace(/[\x00-\x1f\x7f]+/g, " ").trim(); // no line breaks: they would add headers
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  const words: string[] = [];
  let chunk = "";
  for (const ch of clean) {
    if (Buffer.byteLength(chunk + ch) > 45) { words.push(chunk); chunk = ""; }
    chunk += ch;
  }
  words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString("base64")}?=`).join("\r\n ");
}

export function buildMessage(m: { to: string; subject: string; body: string }): string {
  const body = Buffer.from(m.body.replace(/\r?\n/g, "\r\n")).toString("base64").replace(/.{76}(?=.)/g, "$&\r\n");
  return [
    `To: ${m.to.replace(/[\r\n]/g, "")}`,
    `Subject: ${encodeHeader(m.subject)}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    body,
  ].join("\r\n");
}

/** Creates Gmail drafts. There is deliberately no method that sends. */
export class Gmail {
  private cached: { token: string; expires: number } | null = null;

  constructor(
    private readonly clientId = process.env.GMAIL_CLIENT_ID ?? "",
    private readonly clientSecret = process.env.GMAIL_CLIENT_SECRET ?? "",
    private readonly tokenFile = process.env.GMAIL_TOKEN_FILE ?? TOKEN_FILE,
  ) {}

  /** Read from disk every time, so connecting again needs no server restart. */
  private refreshToken(): string {
    try {
      return (JSON.parse(readFileSync(this.tokenFile, "utf8")) as { refresh_token?: string }).refresh_token ?? "";
    } catch {
      return "";
    }
  }

  get configured(): boolean {
    return Boolean(this.clientId && this.clientSecret && this.refreshToken());
  }

  async accessToken(): Promise<string> {
    if (this.cached && this.cached.expires > Date.now()) return this.cached.token;
    const refresh_token = this.refreshToken();
    if (!this.clientId || !this.clientSecret || !refresh_token) throw new Error(`Gmail is not connected. ${RECONNECT}`);
    const res = await fetch(TOKEN_URL, {
      method: "POST",
      body: new URLSearchParams({ client_id: this.clientId, client_secret: this.clientSecret, refresh_token, grant_type: "refresh_token" }),
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
    if (data.error === "invalid_grant") throw new Error(`The Gmail connection has expired. ${RECONNECT}`);
    if (!res.ok || !data.access_token) throw new Error(`Google sign-in failed (${data.error ?? res.status})`);
    this.cached = { token: data.access_token, expires: Date.now() + ((data.expires_in ?? 3600) - 60) * 1000 };
    return data.access_token;
  }

  async createDraft(m: { to: string; subject: string; body: string }): Promise<void> {
    const token = await this.accessToken();
    const unsure = "Check your Gmail Drafts before trying again.";
    let res: Response;
    try {
      res = await fetch(DRAFTS_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ message: { raw: Buffer.from(buildMessage(m)).toString("base64url") } }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new Error(`Gmail did not answer. ${unsure}`);
    }
    if (res.ok) return;
    if (res.status === 401) this.cached = null;
    const data = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new Error(`Gmail refused the draft (${res.status}): ${data.error?.message ?? "no details"}.${res.status >= 500 ? ` ${unsure}` : ""}`);
  }
}
