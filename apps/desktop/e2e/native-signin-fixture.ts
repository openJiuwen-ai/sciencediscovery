import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { test as nativeTest, expect } from "./native-fixture.js";

type Accounts = { origin: string; starts: string[]; exchanged: string[]; ticket: string; accessToken: string; refreshToken: string };
export const test = nativeTest.extend<{}, { accounts: Accounts }>({
  accounts: [async ({ browserName: _browserName }, use) => {
    const accessToken = `owned-access-${randomUUID()}`, refreshToken = `owned-refresh-${randomUUID()}`, ticket = `owned-ticket-${randomUUID()}`;
    const starts: string[] = [], exchanged: string[] = [];
    const stamp = new Date().toISOString();
    const user = { id: 314, openid: "owned-native-openid", openidTail: "openid", displayName: "Owned native account", avatarUrl: null, email: null, status: 0, createdAt: stamp, lastLoginAt: stamp };
    const credit = { balance: 42000, balanceCredits: 42, frozen: 0, frozenCredits: 0, totalEarned: 42000, totalEarnedCredits: 42, totalSpent: 0, totalSpentCredits: 0, updatedAt: stamp };
    const server = createServer(async (request, response) => {
      const url = new URL(request.url!, "http://127.0.0.1");
      response.setHeader("access-control-allow-origin", "*");
      response.setHeader("access-control-allow-headers", "authorization,content-type");
      response.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
      if (request.method === "OPTIONS") { response.writeHead(204); response.end(); return; }
      response.setHeader("content-type", "application/json");
      if (url.pathname === "/v1/auth/huawei/start") {
        starts.push(url.searchParams.get("returnUrl")!);
        response.setHeader("content-type", "text/html");
        response.end("<!doctype html><title>Owned native sign-in protocol</title><p>Owned account protocol is waiting for the test-controlled ticket.</p>"); return;
      }
      if (url.pathname === "/v1/auth/ticket" && request.method === "POST") {
        let raw = ""; for await (const bytes of request) raw += bytes;
        const value = JSON.parse(raw).ticket; exchanged.push(value);
        if (value !== ticket || exchanged.length !== 1) { response.writeHead(401); response.end('{"error":{"message":"Invalid owned ticket"}}'); return; }
        response.end(JSON.stringify({ accessToken, refreshToken, accessExpiresIn: 3600, refreshExpiresAt: new Date(Date.now() + 86400_000).toISOString(), isNewUser: false, user, credit })); return;
      }
      if (url.pathname === "/v1/models") { response.end(JSON.stringify({ data: [{ id: "owned-credit-model" }] })); return; }
      if (request.headers.authorization !== `Bearer ${accessToken}`) { response.writeHead(401); response.end('{"error":{"message":"Unauthorized"}}'); return; }
      if (url.pathname === "/v1/me") { response.end(JSON.stringify({ user, credit, checkins: { total: 0, lastDate: null }, onlineSessions: 1, activeSessions: 1, currentSessionId: "owned-native-session" })); return; }
      if (url.pathname === "/v1/me/sessions") { response.end(JSON.stringify({ currentSessionId: "owned-native-session", items: [] })); return; }
      if (url.pathname === "/v1/credits/ledger") { response.end('{"items":[],"nextBeforeId":null}'); return; }
      if (url.pathname === "/v1/me/usage") { response.end('{"days":[],"records":[]}'); return; }
      response.writeHead(404); response.end('{"error":{"message":"Unknown owned account protocol route"}}');
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try { await use({ origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, starts, exchanged, ticket, accessToken, refreshToken }); }
    finally { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
  }, { scope: "worker" }],
  productEnvironment: [async ({ accounts }, use) => { await use({ ROUND2_ACCOUNTS_URL: accounts.origin }); }, { scope: "worker" }],
});
export { expect };
