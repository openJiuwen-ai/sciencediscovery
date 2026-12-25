// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { SandboxNetworkAccess, ShellExecutionResult } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { executionOwner, observe, runnerProcess, systemEpoch } from "../../../test/helpers/runner-process.js";

const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap", "model:mock"] });
const policy = (revision: string, allowPrivateNetwork: boolean): SandboxNetworkAccess => ({
  mode: "open", allowedDomains: [], allowPrivateNetwork, revision, egressProxyPolicy: "none",
});
async function listen(server: Server, host = "127.0.0.1") {
  await new Promise<void>(done => server.listen(0, host, done));
  return (server.address() as AddressInfo).port;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(done => server.close(() => done()));
}

test("R2-SVC-019 equivalent mapped-loopback spellings cannot bypass private-network denial inside bwrap", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t);
  let targetRequests = 0;
  const target = createServer((_request, response) => { targetRequests++; response.end("owned target"); });
  const port = await listen(target, "::");
  t.after(() => close(target));
  for (const [index, address] of ["::ffff:127.0.0.1", "::ffff:7f00:1"].entries()) {
    const access = policy(`mapped-deny-${index}`, false);
    const response = await runner.request("/execute-shell", "POST", { ...executionOwner, executionId: `mapped-${index}`,
      workspaceRoot: runner.workspace, permissionEpoch: systemEpoch({ networkPolicy: "open", networkAccess: access }),
      code: `curl --noproxy '' -fsS --max-time 5 'http://[${address}]:${port}/private'` });
    assert.equal(response.status, 200);
    const result = await response.json() as ShellExecutionResult;
    assert.notEqual(result.exitCode, 0, JSON.stringify(result));
    assert.equal(result.sandbox, "bubblewrap");
    assert.equal(targetRequests, 0, "private address reached the host target");
  }
  const access = policy("mapped-explicit-private", true);
  const allowed = await runner.request("/execute-shell", "POST", { ...executionOwner, executionId: "mapped-allowed",
    workspaceRoot: runner.workspace, permissionEpoch: systemEpoch({ networkPolicy: "open", networkAccess: access }),
    code: `curl --noproxy '' -fsS --max-time 5 'http://[::ffff:127.0.0.1]:${port}/explicit'` });
  const result = await allowed.json() as ShellExecutionResult;
  assert.equal(result.exitCode, 0, JSON.stringify(result));
  assert.equal(result.stdout, "owned target");
  assert.equal(targetRequests, 1);
});

test("R2C-RUN-010 actual sandbox egress uses its authenticated upstream without exposing credentials to workload or origin", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t);
  const originHeaders: unknown[] = [];
  const target = createServer((request, response) => { originHeaders.push(request.headers); response.end("actual origin bytes"); });
  const targetPort = await listen(target);
  const authorizations: unknown[] = [];
  const proxy = createServer((request, response) => {
    authorizations.push(request.headers["proxy-authorization"]);
    if (request.headers["proxy-authorization"] !== "Basic b3duZWQ6c2VjcmV0") { response.writeHead(407); response.end(); return; }
    const destination = new URL(request.url!);
    const upstream = httpRequest({ hostname: "127.0.0.1", port: targetPort, path: destination.pathname, method: "GET" }, incoming => {
      response.writeHead(incoming.statusCode!); incoming.pipe(response);
    });
    upstream.on("error", error => response.destroy(error)); upstream.end();
  });
  const proxyPort = await listen(proxy);
  t.after(() => close(proxy)); t.after(() => close(target));
  const access = policy("authenticated-upstream", true);
  // Loopback targets bypass outbound proxies by design (#2817); TEST-NET-3 is
  // non-loopback, so the gateway must route this request through the proxy.
  const response = await runner.request("/execute-shell", "POST", { ...executionOwner, executionId: "authenticated-proxy",
    workspaceRoot: runner.workspace, permissionEpoch: systemEpoch({ networkPolicy: "open", networkAccess: access }),
    sandboxEgressProxy: { mode: "url", url: `http://owned:secret@127.0.0.1:${proxyPort}` },
    code: `env > environment.txt; curl --noproxy '' -fsS --max-time 5 http://203.0.113.7:${targetPort}/through` });
  const result = await response.json() as ShellExecutionResult;
  assert.equal(result.exitCode, 0, JSON.stringify(result));
  assert.equal(result.stdout, "actual origin bytes");
  assert.deepEqual(authorizations, ["Basic b3duZWQ6c2VjcmV0"]);
  assert.equal(originHeaders.length, 1);
  assert.equal((originHeaders[0] as Record<string, unknown>)["proxy-authorization"], undefined);
  assert.ok(!(await readFile(resolve(runner.workspace, "environment.txt"), "utf8")).includes("secret"));
  assert.ok(!JSON.stringify(result).includes("owned:secret"));
});

test("R2C-RUN-011 cancelling one live egress stream joins it and preserves the sibling execution gateway", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t);
  const active = new Set<string>();
  const sockets = new Set<Socket>();
  const target = createServer((request, response) => {
    const path = request.url!;
    if (path === "/once") { response.end("next"); return; }
    active.add(path); response.writeHead(200); response.write("started");
    const heartbeat = setInterval(() => response.write("."), 25);
    response.once("close", () => { clearInterval(heartbeat); active.delete(path); });
  });
  target.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  const port = await listen(target);
  t.after(async () => { for (const socket of sockets) socket.destroy(); await close(target); });
  const other = resolve(runner.root, "projects", "sibling", "sessions", "sibling", "workspace");
  await mkdir(other, { recursive: true });
  const access = policy("shared-base-revision", true);
  const permissionEpoch = systemEpoch({ networkPolicy: "open", networkAccess: access });
  for (const [name, workspaceRoot] of [["first", runner.workspace], ["sibling", other]]) {
    const response = await runner.submit(name!, `curl --noproxy '' -fsS --max-time 30 http://127.0.0.1:${port}/${name}`, { workspaceRoot, permissionEpoch });
    assert.equal(response.status, 202);
  }
  await observe(async () => active.size, size => size === 2, "two actual streaming target connections");
  const owner = new URLSearchParams(executionOwner);
  await runner.request(`/shell-executions/first/cancel?${owner}`, "POST", {});
  assert.equal((await runner.terminal("first")).state, "cancelled");
  await observe(async () => [...active], paths => paths.length === 1 && paths[0] === "/sibling", "cancelled connection closed, sibling remains");
  assert.equal((await runner.get("sibling")).state, "running");
  await runner.request(`/shell-executions/sibling/cancel?${owner}`, "POST", {});
  assert.equal((await runner.terminal("sibling")).state, "cancelled");
  await observe(async () => active.size, size => size === 0, "all cancelled streams closed");
  assert.equal((await runner.submit("next", `curl --noproxy '' -fsS --max-time 5 http://127.0.0.1:${port}/once`, { permissionEpoch })).status, 202);
  assert.equal((await runner.terminal("next")).result?.stdout, "next");
});
