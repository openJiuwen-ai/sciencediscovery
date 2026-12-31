// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/** The child API `run --serve` starts must find the checkout's MCP config and gateway like `start-stack` does, and a packaged payload must get its bundled interpreter like `serve` does. */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { runBootstrap } from "./bootstrap.js";
import { gatewayPythonIn, localApiEnvironment, localApiServiceDefinition, payloadGatewayPython, resolveApiCwd, resolveApiEntry, startLocalApi, type LocalApiPayload } from "./local-service.js";
import type { PayloadManifest } from "./payload-manifest.js";

const settings = { dataDir: "/tmp/owned-serve-data", host: "127.0.0.1", port: 4310 } as never;

/** A packaged payload's manifest, in the fields `--serve` reads. */
function manifest(extra: Partial<PayloadManifest> = {}): PayloadManifest {
  return {
    formatVersion: 1, product: "ScienceDiscovery", version: "1.0.0", architecture: "x86_64", runtimeArchitecture: "x64",
    node: { version: "22", path: "node/bin/node" },
    python: { version: "3.12", path: "python/bin/python3", sitePackages: "python/lib/python3.12/site-packages" },
    app: { root: "app", apiEntry: "app/services/api/dist/server.js", runnerEntry: "app/services/runner/dist/index.js", webDir: "app/web" },
    ...extra,
  };
}

const bootstrapManifest = () => manifest({
  formatVersion: 2,
  bootstrap: {
    uv: { version: "0.5", project: "uv", wheelFilename: "uv-0.5-py3-none-manylinux_2_17_x86_64.whl", wheelSha256: "a".repeat(64) },
    requirementsPath: "gateway/requirements.txt",
    gatewayWheelPath: "gateway/sciencediscovery_gateway-1.0-py3-none-any.whl",
  },
});

const payload = (root = "/opt/sd", extra: Partial<PayloadManifest> = {}): LocalApiPayload => ({ root, manifest: manifest(extra) });

async function temporary(t: { after: (fn: () => unknown) => void }, prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("a payload starts the API from the manifest's app root and entry, like serve", () => {
  assert.equal(resolveApiEntry(payload(), {}), resolve("/opt/sd", "app/services/api/dist/server.js"));
  assert.equal(resolveApiCwd(payload(), "/opt/sd/app/services/api/dist/server.js"), resolve("/opt/sd", "app"));
  // The app root is read from the manifest, not assumed to be called "app".
  const renamed = payload("/opt/sd", { app: { ...manifest().app, root: "application" } });
  assert.equal(resolveApiEntry(renamed, {}), resolve("/opt/sd", "app/services/api/dist/server.js"));
  assert.equal(resolveApiCwd(renamed, "/opt/sd/app/services/api/dist/server.js"), resolve("/opt/sd", "application"));
});

test("a checkout starts the API from the repository root, where extensions_config.json and the gateway venv live", async (t) => {
  const root = await temporary(t, "owned-serve-checkout-");
  await writeFile(join(root, "pnpm-workspace.yaml"), "");
  const entry = join(root, "services", "api", "dist", "server.js");
  await mkdir(join(root, "services", "api", "dist"), { recursive: true });
  await writeFile(entry, "");
  assert.equal(resolveApiCwd(undefined, entry), root);
  // An entry in a nested directory of the same checkout still lands on the
  // repository root, never on the directory the entry happens to sit in.
  assert.equal(resolveApiCwd(undefined, join(root, "elsewhere", "server.js")), root);

  // Outside any checkout, fall back to the entry's own service directory.
  const loose = await temporary(t, "owned-serve-loose-");
  const looseEntry = join(loose, "services", "api", "dist", "server.js");
  await mkdir(join(loose, "services", "api", "dist"), { recursive: true });
  await writeFile(looseEntry, "");
  assert.equal(resolveApiCwd(undefined, looseEntry), join(loose, "services", "api"));
});

test("a checkout is given its extensions config and gateway interpreter unless the operator set them", async (t) => {
  const root = await temporary(t, "owned-serve-env-");
  await writeFile(join(root, "extensions_config.json"), "{}");
  await mkdir(join(root, "services", "gateway", ".venv", "bin"), { recursive: true });
  await writeFile(join(root, "services", "gateway", ".venv", "bin", "python"), "");
  const venv = gatewayPythonIn(root);
  assert.equal(venv, join(root, "services", "gateway", ".venv", "bin", "python"));

  const env = localApiEnvironment(settings, {}, "token", root, venv);
  assert.equal(env.SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH, join(root, "extensions_config.json"));
  assert.equal(env.SCIENCE_AGENT_GATEWAY_PYTHON_PATH, venv);
  assert.equal(env.SCIENCE_AGENT_AUTH_TOKEN, "token");
  assert.equal(env.SCIENCE_AGENT_PORT, "4310");

  const overridden = localApiEnvironment(settings, { SCIENCE_AGENT_GATEWAY_PYTHON_PATH: "/usr/bin/python3" }, "token", root, venv);
  assert.equal(overridden.SCIENCE_AGENT_GATEWAY_PYTHON_PATH, "/usr/bin/python3", "an exported value wins");

  const bare = await temporary(t, "owned-serve-bare-");
  const bareEnv = localApiEnvironment(settings, {}, "token", bare, gatewayPythonIn(bare));
  assert.equal(bareEnv.SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH, undefined, "no config file: nothing is forced on the API");
  assert.equal(bareEnv.SCIENCE_AGENT_GATEWAY_PYTHON_PATH, undefined, "no venv: the API is left to its own probe");
});

test("a packaged payload hands the API its bundled interpreter although it has no gateway venv", async (t) => {
  const appRoot = await temporary(t, "owned-serve-payload-");
  assert.equal(gatewayPythonIn(appRoot), undefined, "a payload has no services/gateway/.venv under its app root");
  const python = join("/opt/sd", "python", "bin", "python3");
  const env = localApiEnvironment(settings, {}, "token", appRoot, python);
  assert.equal(env.SCIENCE_AGENT_GATEWAY_PYTHON_PATH, python, "the resolved interpreter is named explicitly instead of left to the API's probe");
  assert.equal(env.SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH, undefined, "a payload has no extensions_config.json either; nothing is forced on the API");
  const overridden = localApiEnvironment(settings, { SCIENCE_AGENT_GATEWAY_PYTHON_PATH: "/usr/bin/python3" }, "token", appRoot, python);
  assert.equal(overridden.SCIENCE_AGENT_GATEWAY_PYTHON_PATH, "/usr/bin/python3", "an exported value wins over the bundled interpreter");
});

test("an embedded-dependency payload runs its MCP tools on the bundled CPython", async () => {
  const python = await payloadGatewayPython(payload(), { dataDir: "/tmp/owned-serve-data", env: {}, cwd: "/opt/sd/app", log: () => {} });
  assert.equal(python, resolve("/opt/sd", "python/bin/python3"));
});

test("a format-version-2 payload provisions the gateway environment on first launch, as serve does", async () => {
  const calls: Array<{ dataDir: string; env: NodeJS.ProcessEnv; gatewayRuntime: { cwd: string; env: NodeJS.ProcessEnv }; manifest: PayloadManifest; payloadRoot: string }> = [];
  const provisioned = (async (context: Parameters<typeof runBootstrap>[0]) => {
    calls.push(context);
    return { gatewayPython: "/tmp/owned-serve-data/envs/gateway/bin/python", uvBinary: "/tmp/owned-serve-data/bin/uv" };
  }) as typeof runBootstrap;
  const manifestWithBootstrap = bootstrapManifest();
  const python = await payloadGatewayPython({ root: "/opt/sd", manifest: manifestWithBootstrap }, {
    dataDir: "/tmp/owned-serve-data", env: { HOME: "/home/dev" }, cwd: "/opt/sd/app", log: () => {}, bootstrap: provisioned,
  });
  assert.equal(python, "/tmp/owned-serve-data/envs/gateway/bin/python");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.payloadRoot, "/opt/sd");
  assert.equal(calls[0]!.dataDir, "/tmp/owned-serve-data");
  assert.equal(calls[0]!.manifest, manifestWithBootstrap, "the manifest's bootstrap section is what drives the provisioning");
  assert.deepEqual(calls[0]!.gatewayRuntime, { cwd: "/opt/sd/app", env: { HOME: "/home/dev" } }, "the probe runs from the payload's app root");
});

test("a signal stops waiting for the first-launch bootstrap without waiting for it", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  const never = (async () => new Promise<never>(() => undefined)) as unknown as typeof runBootstrap;
  const started = Date.now();
  await assert.rejects(
    payloadGatewayPython({ root: "/opt/sd", manifest: bootstrapManifest() }, {
      dataDir: "/tmp/owned-serve-data", env: {}, cwd: "/opt/sd/app", log: () => {}, bootstrap: never, signal: controller.signal,
    }),
    /interrupted/u,
  );
  assert.ok(Date.now() - started < 2_000, `waited ${Date.now() - started}ms for a bootstrap after the signal`);
});

test("an already-aborted signal does not start the first-launch bootstrap", async () => {
  const controller = new AbortController();
  controller.abort();
  let bootstraps = 0;
  const bootstrap = (async () => { bootstraps += 1; return { gatewayPython: "/never", uvBinary: "/uv" }; }) as typeof runBootstrap;
  await assert.rejects(
    payloadGatewayPython({ root: "/opt/sd", manifest: bootstrapManifest() }, {
      dataDir: "/tmp/owned-serve-data", env: {}, cwd: "/opt/sd/app", log: () => {}, bootstrap, signal: controller.signal,
    }),
    /interrupted/u,
  );
  assert.equal(bootstraps, 0, "an interrupt that already arrived must not start provisioning");
});

test("the signal reaches the bootstrap, which stops its own lock wait, downloads and child processes", async () => {
  const controller = new AbortController();
  let received: AbortSignal | undefined;
  const bootstrap = (async (context: Parameters<typeof runBootstrap>[0]) => {
    received = context.signal;
    return { gatewayPython: "/tmp/owned-serve-data/envs/gateway/bin/python", uvBinary: "/uv" };
  }) as typeof runBootstrap;
  const python = await payloadGatewayPython({ root: "/opt/sd", manifest: bootstrapManifest() }, {
    dataDir: "/tmp/owned-serve-data", env: {}, cwd: "/opt/sd/app", log: () => {}, bootstrap, signal: controller.signal,
  });
  assert.equal(python, "/tmp/owned-serve-data/envs/gateway/bin/python");
  assert.equal(received, controller.signal, "the bootstrap gets the signal rather than only the caller's wait ending");
});

test("the service definition runs the API from the resolved cwd", () => {
  const definition = localApiServiceDefinition(settings, {}, "/repo/services/api/dist/server.js", "/repo");
  assert.equal(definition.cwd, "/repo");
  assert.equal(definition.command, process.execPath);
  assert.equal(definition.stdout, "stderr");
});

/** A stand-in packaged payload whose API records the cwd and env it was started with and answers health. */
async function packagedPayload(t: { after: (fn: () => unknown) => void }): Promise<{ payload: LocalApiPayload; report: string; port: number }> {
  const root = await temporary(t, "owned-serve-packaged-");
  const report = join(root, "api-report");
  // The entry is resolved against the payload root; the app root is only the cwd.
  const entry = join(root, manifest().app.apiEntry);
  await mkdir(join(root, "application"), { recursive: true });
  await mkdir(dirname(entry), { recursive: true });
  await writeFile(entry, [
    "const http = require('node:http'); const fs = require('node:fs');",
    "fs.writeFileSync(process.env.OWNED_SERVE_REPORT, JSON.stringify({ python: process.env.SCIENCE_AGENT_GATEWAY_PYTHON_PATH, cwd: process.cwd(), token: process.env.SCIENCE_AGENT_AUTH_TOKEN }));",
    "http.createServer((request, response) => {",
    "  if (request.url === '/api/health') response.writeHead(200, { 'content-type': 'application/json' }).end('{\"status\":\"ok\"}');",
    "  else response.writeHead(404).end();",
    "}).listen(Number(process.env.SCIENCE_AGENT_PORT), '127.0.0.1');",
    "process.on('SIGTERM', () => process.exit(0));",
  ].join("\n"));
  const socket = createServer();
  const port: number = await new Promise((done) => socket.listen(0, "127.0.0.1", () => { const value = (socket.address() as AddressInfo).port; socket.close(() => done(value)); }));
  return {
    report,
    port,
    payload: { root, manifest: manifest({ formatVersion: 2, bootstrap: bootstrapManifest().bootstrap, app: { ...manifest().app, root: "application" } }) },
  };
}

test("a packaged payload is started from its app root with the provisioned interpreter exported and bootstrap called once", async (t) => {
  const { payload: packaged, report, port } = await packagedPayload(t);
  const provisioned = join("tmp", "owned-serve-data", "envs", "gateway", "bin", "python");
  let bootstraps = 0;
  const service = await startLocalApi(
    { dataDir: "/tmp/owned-serve-data", host: "127.0.0.1", port } as never,
    { OWNED_SERVE_REPORT: report }, "owned-token", () => {}, packaged,
    { bootstrap: (async () => { bootstraps += 1; return { gatewayPython: provisioned, uvBinary: "/uv" }; }) as typeof runBootstrap },
  );
  try {
    await service.ready;
    const recorded = JSON.parse(await readFile(report, "utf8")) as { python: string; cwd: string; token: string };
    assert.equal(recorded.cwd, join(packaged.root, "application"), "the API runs from the manifest's app root");
    assert.equal(recorded.python, provisioned, "the provisioned interpreter is exported, as serve does");
    assert.equal(recorded.token, "owned-token");
    assert.equal(bootstraps, 1);
  } finally {
    await service.stop();
  }
});

test("an operator-exported interpreter skips the first-launch bootstrap entirely", async (t) => {
  const { payload: packaged, report, port } = await packagedPayload(t);
  let bootstraps = 0;
  const service = await startLocalApi(
    { dataDir: "/tmp/owned-serve-data", host: "127.0.0.1", port } as never,
    { OWNED_SERVE_REPORT: report, SCIENCE_AGENT_GATEWAY_PYTHON_PATH: "/usr/bin/python3" }, "owned-token", () => {}, packaged,
    { bootstrap: (async () => { bootstraps += 1; return { gatewayPython: "/never", uvBinary: "/uv" }; }) as typeof runBootstrap },
  );
  try {
    await service.ready;
    const recorded = JSON.parse(await readFile(report, "utf8")) as { python: string };
    assert.equal(recorded.python, "/usr/bin/python3", "the exported value reaches the API untouched");
    assert.equal(bootstraps, 0, "nothing is provisioned for a run that already names its interpreter");
  } finally {
    await service.stop();
  }
});
