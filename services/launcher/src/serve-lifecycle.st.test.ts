// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import { boundPort } from "../../../test/helpers/st-assertions.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import type { TestContext } from "node:test";
import { repositoryRoot, repositoryUrl } from "../../../test/helpers/repository.js";
import { observe } from "../../../test/helpers/runner-process.js";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { PayloadManifest } from "./payload-manifest.js";

const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "model:none"] });

type Service = "api" | "runner" | "memory";
type Mode = "healthy" | "held" | "startup-exit";
type Endpoint = { status: string; service: Service; pid: number };

const manifest: PayloadManifest = {
  product: "sciencediscovery", version: "0.0.0", architecture: process.arch === "arm64" ? "aarch64" : "x86_64",
  runtimeArchitecture: process.arch === "arm64" ? "arm64" : "x64", formatVersion: 1,
  app: { apiEntry: "app/api.cjs", root: "app", runnerEntry: "app/runner.cjs", webDir: "app/unneeded-static" },
  node: { path: "node/bin/node", version: "v22.19.0" },
  python: { path: "python/bin/python3", sitePackages: "python/site-packages", version: "3.12.13" },
  memoryGraph: { sitePackages: "memory/site-packages" },
};

/* These children stand in at the managed-process boundary. The actual launcher
 * owns the OS processes, authenticating configuration, sockets and signals. */
const managedProcess = `
const http = require('node:http');
const fs = require('node:fs');
const { resolve } = require('node:path');
const name = process.argv[2] || (process.argv[1].endsWith('/api.cjs') ? 'api' : 'runner');
const data = process.env.SCIENCE_AGENT_DATA_DIR;
const prefix = { api: 'SCIENCE_AGENT', runner: 'SCIENCE_AGENT_RUNNER', memory: 'SCIENCE_AGENT_MEMORY_GRAPH' }[name];
const mode = process.env['OWNED_MODE_' + name] || 'healthy';
fs.writeFileSync(resolve(data, name + '.pid'), String(process.pid));
if (mode === 'startup-exit') process.exit(17);
if (name === 'api') fs.writeFileSync(resolve(data, 'api-env.json'), JSON.stringify({
  mode: process.env.SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE,
  url: process.env.SCIENCE_AGENT_MEMORY_GRAPH_URL,
  runnerUrl: process.env.SCIENCE_AGENT_RUNNER_URL,
  tokenMatches: process.env.SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN === process.env.OWNED_EXTERNAL_TOKEN,
  runnerToken: process.env.SCIENCE_AGENT_RUNNER_TOKEN,
}));
if (name === 'runner') fs.writeFileSync(resolve(data, 'runner-env.json'), JSON.stringify({
  token: process.env.SCIENCE_AGENT_RUNNER_TOKEN,
  managed: process.env.SCIENTIFIC_ENVS,
}));
let healthy = mode !== 'held';
const server = http.createServer((request, response) => {
  const { pathname, searchParams } = new URL(request.url, 'http://127.0.0.1');
  if (request.method === 'POST' && pathname === '/owned/health') {
    healthy = true;
    response.writeHead(204).end();
  } else if (request.method === 'POST' && pathname === '/owned/exit') {
    response.writeHead(204).end(() => setImmediate(() => process.exit(Number(searchParams.get('code')))));
  } else if (pathname === '/health' || pathname === '/api/health') {
    fs.appendFileSync(resolve(data, name + '.health'), healthy ? 'ready\\n' : 'not-ready\\n');
    response.writeHead(healthy ? 200 : 503, { 'content-type': 'application/json' }).end(JSON.stringify({
      status: healthy ? 'healthy' : 'starting', service: name, pid: process.pid,
    }));
  } else {
    response.writeHead(404).end();
  }
});
server.listen(Number(process.env[prefix + '_PORT']), '127.0.0.1');
process.on('SIGTERM', () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
`;

async function takePorts(t: TestContext, modes: Partial<Record<Service, Mode>>) {
  const services = ["api", "runner", "memory"] as const;
  // A startup-exit child never binds its port. Keep it reserved and unhealthy
  // so a parallel worker cannot answer the launcher's first probe with 200.
  const reserve = () => createServer((_request, response) => response.writeHead(503, { connection: "close" }).end());
  const sockets = { api: reserve(), runner: reserve(), memory: reserve() };
  const release = async (name: Service) => {
    const socket = sockets[name];
    if (socket.listening) await new Promise<void>(done => socket.close(() => done()));
  };
  t.after(async () => { await Promise.all(services.map(release)); });
  await Promise.all(services.map(name => new Promise<void>(done => sockets[name].listen(0, "127.0.0.1", done))));
  const ports = { api: boundPort(sockets.api), runner: boundPort(sockets.runner), memory: boundPort(sockets.memory) };
  await Promise.all(services.filter(name => modes[name] !== "startup-exit").map(release));
  return { ports, release };
}

async function launch(
  t: TestContext,
  modes: Partial<Record<Service, Mode>> = {},
  baseOverrides: NodeJS.ProcessEnv = {},
  options: { dataDir?: string } = {},
) {
  const { ports, release } = await takePorts(t, modes);
  const root = await mkdtemp(resolve(tmpdir(), "sd-launcher-lifecycle-"));
  const data = options.dataDir ?? resolve(root, "data");
  let stop = async () => {};
  t.after(async () => { try { await stop(); } finally { await rm(root, { recursive: true, force: true }); } });
  for (const path of [manifest.app.apiEntry, manifest.node.path, manifest.python.path, "memory/site-packages/unused"]) {
    await mkdir(dirname(resolve(root, path)), { recursive: true });
  }
  for (const path of [manifest.app.apiEntry, manifest.app.runnerEntry, "app/memory.cjs"]) {
    await writeFile(resolve(root, path), managedProcess);
  }
  await symlink(process.execPath, resolve(root, manifest.node.path));
  const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
  await writeFile(resolve(root, manifest.python.path), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(resolve(root, "app/memory.cjs"))} memory\n`, { mode: 0o755 });
  const baseEnv = { ...process.env,
    SCIENCE_AGENT_SANDBOX_PROVIDER: "none", SCIENCE_AGENT_AUTH_TOKEN: "owned-launcher-token",
    SCIENCE_AGENT_EVOLVE_URL: "http://127.0.0.1:1", SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE: "1",
    SCIENCE_AGENT_MEMORY_GRAPH_URL: undefined, SCIENCE_AGENT_MEMORY_GRAPH_PORT: String(ports.memory),
    SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN: undefined,
    ...Object.fromEntries(Object.entries(modes).map(([name, mode]) => [`OWNED_MODE_${name}`, mode])), ...baseOverrides,
  };
  const invocation = `
    import { serve } from ${JSON.stringify(repositoryUrl("services/launcher/src/serve.ts"))};
    import { defaultSettings } from ${JSON.stringify(repositoryUrl("services/launcher/src/cli-options.ts"))};
    const baseEnv = process.env;
    const root = ${JSON.stringify(root)};
    const settings = { ...defaultSettings(baseEnv, root), dataDir: ${JSON.stringify(data)},
      host: '127.0.0.1', port: ${ports.api}, runnerPort: ${ports.runner}, executor: 'native', scientificEnvironments: false };
    try {
      const result = await serve({ baseEnv, manifest: ${JSON.stringify(manifest)}, payloadRoot: root, settings }, console.log);
      process.stdout.write('', () => process.exit(result.exitCode));
    } catch (error) { process.stderr.write(error.message + '\\n', () => process.exit(1)); }`;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", invocation], {
    cwd: repositoryRoot, stdio: ["ignore", "pipe", "pipe"], env: baseEnv,
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", data => {
    output += String(data);
  });
  const log = () => output.replaceAll("owned-launcher-token", "[fixture-token]");
  const ended = once(child, "close");
  stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 5_000);
      try { await ended; } finally { clearTimeout(force); }
    }
    // If the outer process was force-killed, reclaim only our own captured children.
    for (const service of ["api", "runner", "memory"] as const) {
      const value = await readFile(resolve(data, `${service}.pid`), "utf8").catch(() => "");
      if (!/^\d+$/.test(value)) continue;
      const command = await readFile(`/proc/${value}/cmdline`, "utf8").catch(() => "");
      if (!command.split("\0").includes(resolve(root, `app/${service}.cjs`))) continue;
      try { process.kill(Number(value), "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
  };
  const url = (name: Service, path = "/health") => `http://127.0.0.1:${ports[name]}${path}`;
  const call = (name: Service, path?: string, method = "GET") => fetch(url(name, path), { method, signal: AbortSignal.timeout(2_000) });
  const health = async (name: Service) => {
    const result = await call(name);
    assert.equal(result.status, 200, log());
    return await result.json() as Endpoint;
  };
  const untilLog = (pattern: RegExp) => observe(async () => log(), text => pattern.test(text) || child.exitCode !== null, `launcher reaches ${pattern}`);
  const ready = async () => {
    const banner = await untilLog(/ScienceDiscovery Desktop client is available/);
    assert.match(banner, /ScienceDiscovery Desktop client is available/);
  };
  const env = async () => JSON.parse(await readFile(resolve(data, "api-env.json"), "utf8")) as {
    mode: string; url?: string; runnerUrl: string; tokenMatches: boolean; runnerToken: string;
  };
  const terminate = async (name: Service, code: number) => assert.equal((await call(name, `/owned/exit?code=${code}`, "POST")).status, 204);
  const gone = async (name: Service) => {
    await release(name);
    await observe(() => call(name).then(() => false, () => true), stopped => stopped, `${name} stops accepting HTTP`);
  };
  const awaitUnhealthyProbe = (name: Service) => observe(() => readFile(resolve(data, `${name}.health`), "utf8").catch(() => ""),
    text => text.includes("not-ready"), `Launcher probes the not-ready ${name}`);
  const markReady = async (name: Service) => assert.equal((await call(name, "/owned/health", "POST")).status, 204);
  return { log, data, child, ended, ready, health, awaitUnhealthyProbe, markReady, untilLog, env, terminate, gone, url };
}

test("a second launcher on the same dataDir is refused explicitly before starting children", { timeout: 60_000 }, async t => {
  const first = await launch(t);
  await first.ready();
  const apiBefore = await first.health("api");
  const apiPidBefore = await readFile(resolve(first.data, "api.pid"), "utf8");
  const runnerPidBefore = await readFile(resolve(first.data, "runner.pid"), "utf8");

  const second = await launch(t, {}, {}, { dataDir: first.data });
  const [code] = await second.ended;
  assert.equal(code, 1, second.log());
  assert.match(second.log(), /dataDir is already in use \(dataDir lock busy\)/i, second.log());
  assert.doesNotMatch(second.log(), /Starting the sandbox runner|Starting the control API|ScienceDiscovery Desktop client is available/i);
  await assert.rejects(fetch(second.url("api"), { signal: AbortSignal.timeout(1_000) }));

  // The first stack and its children are untouched and still healthy.
  assert.deepEqual(await first.health("api"), apiBefore);
  assert.equal(await readFile(resolve(first.data, "api.pid"), "utf8"), apiPidBefore);
  assert.equal(await readFile(resolve(first.data, "runner.pid"), "utf8"), runnerPidBefore);

  // Stopping the owner releases the OS lock for the next launcher.
  first.child.kill("SIGTERM");
  await first.ended;
  const third = await launch(t, {}, {}, { dataDir: first.data });
  await third.ready();
  assert.equal((await third.health("api")).service, "api");
});

test("Launcher keeps the API and graph alive when its previously healthy Runner exits", { timeout: 60_000 }, async t => {
  const stack = await launch(t);
  await stack.ready();
  const api = await stack.health("api");
  const graph = await stack.health("memory");
  await stack.terminate("runner", 19);
  await stack.gone("runner");
  assert.match(await stack.untilLog(/Local Runner exited/), /workbench remains available/);
  assert.deepEqual(await stack.health("api"), api);
  assert.deepEqual(await stack.health("memory"), graph);
  assert.equal(stack.child.exitCode, null);
});

test("Launcher keeps the same API and Runner after the optional memory child exits", { timeout: 60_000 }, async t => {
  const stack = await launch(t);
  await stack.ready();
  const api = await stack.health("api");
  const runner = await stack.health("runner");
  await stack.terminate("memory", 21);
  await stack.gone("memory");
  assert.match(await stack.untilLog(/Memory graph exited/), /conversations remain available/);
  assert.deepEqual(await stack.health("api"), api);
  assert.deepEqual(await stack.health("runner"), runner);
});

test("real memory child exit during startup yields an explicitly disabled API feature", { timeout: 60_000 }, async t => {
  const stack = await launch(t, { memory: "startup-exit" });
  await stack.ready();
  await stack.health("api");
  await stack.health("runner");
  assert.equal((await stack.env()).mode, "0");
  assert.match(stack.log(), /Memory graph unavailable: .*exited before becoming healthy/);
  await stack.gone("memory");
});

test("Launcher waits while the memory child responds 503, then passes the live URL to the new API", { timeout: 60_000 }, async t => {
  const stack = await launch(t, { memory: "held" });
  await stack.awaitUnhealthyProbe("memory");
  await assert.rejects(access(resolve(stack.data, "api.pid")), { code: "ENOENT" });
  await stack.markReady("memory");
  await stack.ready();
  assert.equal((await stack.env()).url, stack.url("memory", ""));
  assert.equal((await stack.env()).mode, "1");
  await stack.health("api");
});

test("a live control API exit becomes the Launcher exit code and drains both owned sidecars", { timeout: 60_000 }, async t => {
  const stack = await launch(t);
  await stack.ready();
  await stack.health("runner");
  await stack.health("memory");
  await stack.terminate("api", 23);
  assert.deepEqual(await stack.ended, [23, null]);
  assert.match(stack.log(), /control API and Desktop client exited \(status 23\)/);
  await Promise.all([stack.gone("api"), stack.gone("runner"), stack.gone("memory")]);
});

test("a control API that exits before health stops already-started children and reports no ready banner", { timeout: 60_000 }, async t => {
  const stack = await launch(t, { api: "startup-exit" });
  assert.deepEqual(await stack.ended, [1, null], stack.log());
  assert.match(stack.log(), /control API and Desktop client exited before becoming healthy \(status 17\)/);
  assert.doesNotMatch(stack.log(), /ScienceDiscovery Desktop client is available/);
  await access(resolve(stack.data, "runner.health"));
  await access(resolve(stack.data, "memory.health"));
  await Promise.all([stack.gone("runner"), stack.gone("memory")]);
});

test("an operator-owned memory endpoint survives Launcher shutdown and receives no bundled competitor", { timeout: 60_000 }, async t => {
  const external = createServer((_request, response) => response.end("owned external graph"));
  await new Promise<void>(done => external.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>(done => { external.closeAllConnections(); external.close(() => done()); }));
  const url = `http://127.0.0.1:${boundPort(external)}`;
  const token = "owned-operator-memory-token";
  const stack = await launch(t, {}, {
    SCIENCE_AGENT_MEMORY_GRAPH_URL: url, SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN: token, OWNED_EXTERNAL_TOKEN: token,
  });
  await stack.ready();
  const config = await stack.env();
  assert.equal(config.mode, "1");
  assert.equal(config.url, url);
  assert.equal(config.tokenMatches, true);
  assert.equal(config.runnerUrl, stack.url("runner", ""));
  await assert.rejects(access(resolve(stack.data, "memory.pid")), { code: "ENOENT" });
  stack.child.kill("SIGTERM");
  assert.deepEqual(await stack.ended, [0, null]);
  assert.equal(await (await fetch(url)).text(), "owned external graph");
  await Promise.all([stack.gone("api"), stack.gone("runner")]);
});

test("Runner exit during startup opens the API in management-only mode without taking down memory", { timeout: 60_000 }, async t => {
  const stack = await launch(t, { runner: "startup-exit" });
  await stack.ready();
  await Promise.all([stack.health("api"), stack.health("memory"), stack.gone("runner")]);
  assert.match(stack.log(), /Local compute is unavailable: .*status 17/);
  assert.match(stack.log(), /Local Runner is unavailable; analyses cannot run/);
  assert.equal(stack.child.exitCode, null);
});

test("Runner readiness delays starting both the memory sidecar and the API", { timeout: 60_000 }, async t => {
  const stack = await launch(t, { runner: "held" });
  await stack.awaitUnhealthyProbe("runner");
  await assert.rejects(access(resolve(stack.data, "memory.pid")), { code: "ENOENT" });
  await assert.rejects(access(resolve(stack.data, "api.pid")), { code: "ENOENT" });
  assert.doesNotMatch(stack.log(), /Desktop client is available/);
  await stack.markReady("runner");
  await stack.ready();
  await Promise.all([stack.health("runner"), stack.health("memory"), stack.health("api")]);
});

test("API 503 holds the ready banner while already healthy dependencies stay reachable", { timeout: 60_000 }, async t => {
  const stack = await launch(t, { api: "held" });
  await stack.awaitUnhealthyProbe("api");
  assert.doesNotMatch(stack.log(), /Desktop client is available/);
  const runner = await stack.health("runner");
  const memory = await stack.health("memory");
  await stack.markReady("api");
  await stack.ready();
  await stack.health("api");
  assert.deepEqual(await stack.health("runner"), runner);
  assert.deepEqual(await stack.health("memory"), memory);
});

test("explicitly disabled memory leaves the bundled sidecar unstarted and the API feature disabled", { timeout: 60_000 }, async t => {
  const stack = await launch(t, {}, { SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE: "0" });
  await stack.ready();
  await Promise.all([stack.health("api"), stack.health("runner")]);
  assert.equal((await stack.env()).mode, "0");
  await assert.rejects(access(resolve(stack.data, "memory.pid")), { code: "ENOENT" });
  assert.match(stack.log(), /Memory graph is unavailable or explicitly disabled/);
});

test("the spawned API and Runner receive the same trimmed operator Runner credential", { timeout: 60_000 }, async t => {
  const token = "owned-runner-credential";
  const stack = await launch(t, {}, { SCIENCE_AGENT_RUNNER_TOKEN: ` ${token} ` });
  await stack.ready();
  const runner = JSON.parse(await readFile(resolve(stack.data, "runner-env.json"), "utf8"));
  assert.deepEqual(runner, { token, managed: "0" });
  assert.equal((await stack.env()).runnerToken, token);
  assert.equal((await stack.env()).runnerUrl, stack.url("runner", ""));
});

test("stopping while waiting for API health drains every child without announcing readiness", { timeout: 60_000 }, async t => {
  const stack = await launch(t, { api: "held" });
  await stack.awaitUnhealthyProbe("api");
  stack.child.kill("SIGTERM");
  assert.deepEqual(await stack.ended, [0, null]);
  assert.match(stack.log(), /Received SIGTERM; stopping the ScienceDiscovery stack/);
  assert.doesNotMatch(stack.log(), /Desktop client is available/);
  await Promise.all([stack.gone("api"), stack.gone("runner"), stack.gone("memory")]);
});
