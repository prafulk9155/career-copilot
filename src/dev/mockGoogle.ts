import http from "node:http";
import type { AddressInfo } from "node:net";

/** A fake Google for tests: the token endpoint and drafts.create. Any other call is a 404 and is recorded. */
export async function startMockGoogle() {
  const mock = { url: "", drafts: [] as string[], tokenCalls: [] as URLSearchParams[], other: [] as string[],
    tokenError: "", failNext: 0, close: async () => {} };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const reply = (status: number, o: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(o));
      if (req.url === "/token") {
        mock.tokenCalls.push(new URLSearchParams(body));
        return mock.tokenError ? reply(400, { error: mock.tokenError }) : reply(200, { access_token: "at", expires_in: 3600, refresh_token: "rt" });
      }
      if (req.method === "POST" && req.url === "/gmail/v1/users/me/drafts" && req.headers.authorization === "Bearer at") {
        if (mock.failNext) { const status = mock.failNext; mock.failNext = 0; return reply(status, { error: { message: "simulated" } }); }
        mock.drafts.push(Buffer.from((JSON.parse(body) as { message: { raw: string } }).message.raw, "base64url").toString("utf8"));
        return reply(200, { id: "d1" });
      }
      mock.other.push(`${req.method} ${req.url}`);
      reply(404, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  mock.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mock.close = () => new Promise<void>((r) => server.close(() => r()));
  return mock;
}
