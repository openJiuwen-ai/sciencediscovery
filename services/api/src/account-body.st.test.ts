import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { apiFixture, ownedHttp } from "./http.fixture.js";

function bootstrapWithHost(origin: string, host: string) {
  // Fetch implementations may replace Host. The raw socket request makes the
  // rebinding negative control and each accepted Host an actual wire value.
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const request = httpRequest(`${origin}/api/bootstrap/local-token`, { method: "POST", headers: { host, authorization: "Bearer owned-account-token" } }, response => {
      let body = ""; response.setEncoding("utf8"); response.on("data", chunk => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode!, body }));
    });
    request.on("error", reject); request.end();
  });
}

test("R2-CAPI-001 account verification hands off a usable control token only to a loopback Host", async context => {
  const seen: Array<{ path?: string; authorization?: string }> = [];
  const accounts = await ownedHttp((request, response) => { seen.push({ path: request.url, authorization: request.headers.authorization }); response.writeHead(200, { "content-type": "application/json" }); response.end('{"id":"owned-user"}'); });
  context.after(accounts.close);
  const api = await apiFixture(context, { accountsBaseUrl: accounts.url });
  const headers = { authorization: "Bearer owned-account-token" };
  const hostile = await bootstrapWithHost(api.origin, "unrelated.example");
  assert.equal(hostile.status, 403); assert.equal(seen.length, 0);
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    const result = await bootstrapWithHost(api.origin, host);
    assert.equal(result.status, 200); const body = JSON.parse(result.body) as { token: string };
    assert.equal(body.token, api.config.authToken);
    assert.equal((await api.request("/api/projects", { headers: { authorization: `Bearer ${body.token}` } })).status, 200);
  }
  assert.deepEqual(seen, Array.from({ length: 3 }, () => ({ path: "/v1/me", authorization: headers.authorization })));
  assert.equal((await api.request("/api/projects", { headers })).status, 401);
});

test("R2-CAPI-002 verification refusal, outage and timeout disclose no token and recover on the same installation", async context => {
  let status = 401; let stall = false;
  const accounts = await ownedHttp((_request, response) => { if (stall) { return; } response.writeHead(status, { "content-type": "application/json" }); response.end('{}'); });
  context.after(accounts.close);
  const api = await apiFixture(context, { accountsBaseUrl: accounts.url });
  const call = () => api.request("/api/bootstrap/local-token", { method: "POST", headers: { authorization: "Bearer owned-account-token" } });
  for (status of [401, 403, 500]) {
    const response = await call(); assert.equal(response.status, status === 500 ? 503 : 401);
    const text = await response.text(); assert.ok(!text.includes(api.config.authToken)); assert.equal((JSON.parse(text) as { token?: string }).token, undefined);
  }
  stall = true; const started = Date.now(); const timeout = await call();
  assert.equal(timeout.status, 503); assert.ok(Date.now() - started < 7_000); assert.ok(!(await timeout.text()).includes(api.config.authToken));
  stall = false; status = 200;
  assert.equal((await (await call()).json() as { token: string }).token, api.config.authToken);
  assert.equal((await api.request("/api/projects")).status, 200);
  await api.stop(); api.config.accountsBaseUrl = ""; await api.start();
  const unconfigured = await call(); assert.equal(unconfigured.status, 503); assert.ok(!(await unconfigured.text()).includes(api.config.authToken));
});

test("R2-CAPI-003 UTF-8 JSON byte limit is enforced for fixed and chunked bodies without creating partial resources", async context => {
  const api = await apiFixture(context);
  const postBytes = (body: Buffer, chunked: boolean) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest(`${api.origin}/api/projects`, { method: "POST", headers: {
      authorization: `Bearer ${api.config.authToken}`, "content-type": "application/json",
      ...(chunked ? { "transfer-encoding": "chunked" } : { "content-length": String(body.length) }),
    } }, response => { let text = ""; response.setEncoding("utf8"); response.on("data", chunk => { text += chunk; }); response.on("end", () => resolve({ status: response.statusCode!, body: text })); });
    req.on("error", reject); req.setTimeout(10_000, () => req.destroy(new Error("owned request timed out")));
    if (chunked) { req.write(body.subarray(0, 750_000)); req.end(body.subarray(750_000)); } else req.end(body);
  });
  const baseline = await (await api.request("/api/projects")).json() as Array<{ id: string }>;
  const accepted: string[] = [];
  for (const chunked of [false, true]) for (const size of [1_499_999, 1_500_000, 1_500_001]) {
    const base = JSON.stringify({ name: `多字节-${chunked}-${size}`, padding: "" });
    const payload = Buffer.from(base.replace('"padding":""', `"padding":"${"x".repeat(size - Buffer.byteLength(base))}"`));
    assert.equal(payload.length, size);
    const response = await postBytes(payload, chunked);
    if (size > 1_500_000) { assert.equal(response.status, 413); assert.equal(JSON.parse(response.body).error, "Request body exceeds its size limit"); }
    else { assert.equal(response.status, 201, response.body); accepted.push(JSON.parse(response.body).id); }
  }
  const healthy = await api.json("/api/projects", { name: "after rejected body" }, "POST"); assert.equal(healthy.status, 201); accepted.push((await healthy.json() as { id: string }).id);
  const after = await (await api.request("/api/projects")).json() as Array<{ id: string }>;
  assert.deepEqual(after.map(row => row.id).sort(), [...baseline.map(row => row.id), ...accepted].sort());
  await api.stop(); await api.start();
  assert.deepEqual((await (await api.request("/api/projects")).json() as Array<{ id: string }>).map(row => row.id).sort(), after.map(row => row.id).sort());
});
