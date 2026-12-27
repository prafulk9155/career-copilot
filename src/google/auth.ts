// Connect your Gmail account: npm run gmail:auth
// OAuth for desktop apps: the browser returns to a one-time server on this computer (PKCE + state).
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { TOKEN_FILE, TOKEN_URL } from "./gmail.js";

const client_id = process.env.GMAIL_CLIENT_ID;
const client_secret = process.env.GMAIL_CLIENT_SECRET;
if (!client_id || !client_secret) {
  console.error('✗ Set GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET in .env first (README, "Gmail Drafts").');
  process.exit(1);
}

const file = process.env.GMAIL_TOKEN_FILE ?? TOKEN_FILE;
const state = randomBytes(24).toString("base64url");
const code_verifier = randomBytes(48).toString("base64url");
let redirect_uri = "";

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname !== "/" || url.searchParams.get("state") !== state) return void res.writeHead(404).end();
  let message = "Gmail is connected. You can close this tab.";
  try {
    const code = url.searchParams.get("code");
    if (!code) throw new Error(`Access was not given (${url.searchParams.get("error") ?? "no code"})`);
    const r = await fetch(TOKEN_URL, {
      method: "POST",
      body: new URLSearchParams({ client_id, client_secret, code, code_verifier, redirect_uri, grant_type: "authorization_code" }),
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await r.json().catch(() => ({}))) as { refresh_token?: string; error?: string };
    if (!data.refresh_token) throw new Error(`Google gave no refresh token (${data.error ?? r.status})`);
    writeFileSync(file, JSON.stringify({ refresh_token: data.refresh_token }), { mode: 0o600 });
    chmodSync(file, 0o600); // `mode` only applies to a new file
    console.log(`✓ Gmail connected. Token saved in ${file} (keep it private).`);
  } catch (e) {
    message = "Gmail was not connected. See the terminal.";
    console.error(`✗ ${e instanceof Error ? e.message : e}`);
    process.exitCode = 1;
  }
  res.writeHead(200, { "content-type": "text/plain; charset=utf-8", connection: "close" }).end(message);
  server.close();
});

server.listen(0, "127.0.0.1", () => {
  redirect_uri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const q = new URLSearchParams({
    client_id, redirect_uri, response_type: "code", state,
    scope: "https://www.googleapis.com/auth/gmail.compose",
    code_challenge: createHash("sha256").update(code_verifier).digest("base64url"), code_challenge_method: "S256",
    access_type: "offline", prompt: "consent",
  });
  console.log(`\nOpen this link in a browser on this computer:\n\nhttps://accounts.google.com/o/oauth2/v2/auth?${q}\n`);
});
