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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { after, before, describe, test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";


import type { ServeCredentials } from "./bootstrap-tokens.js";
import { defaultSettings } from "./cli-options.js";
import { startMemoryGraph } from "./memory-graph.js";
import type { PayloadManifest } from "./payload-manifest.js";
import { API_HEAP_BUDGET_ENV, DEFAULT_API_HEAP_BUDGET_MB, apiHeapBudgetMb, mcpProbeRuntime, planServices, seedProvisioner, type ServeContext, type ServicePlanContext } from "./serve.js";

const manifest: PayloadManifest = {
  app: {
    apiEntry: "app/services/api/dist/server.js",
    root: "app",
    runnerEntry: "app/services/runner/dist/server.js",
    webDir: "app/apps/desktop/dist",
  },
  architecture: "x86_64",
  formatVersion: 1,
  micromamba: { path: "provisioner/micromamba", version: "2.8.1-0" },
  node: { path: "node/bin/node", version: "v22.19.0" },
  product: "sciencediscovery",
  python: { path: "python/bin/python3", sitePackages: "python/lib/python3.12/site-packages", version: "3.12.13" },
  runtimeArchitecture: "x64",
  version: "0.0.0",
};

// Fixed stand-ins for what `serve` resolves from `<dataDir>/secrets`; the
// resolution chain itself is covered by bootstrap-tokens.test.ts, and keeping
// them literal here means planning a topology never touches the disk.
const credentials: ServeCredentials = {
  authToken: { source: "generated", token: "generated-access-token" },
};

function contextFor(overrides: Partial<ServicePlanContext> = {}): ServicePlanContext {
  return {
    baseEnv: {},
    credentials,
    manifest,
    payloadRoot: "/cache/payload/abc",
    // The release binary now defaults to JiuwenSwarm; most tests below are
    // about the native-mode topology, so this fixture opts back out and the
    // "jiuwenswarm mode" tests turn it on explicitly where they mean to.
    settings: { ...defaultSettings({}, "/opt/sciencediscovery"), executor: "native" },
    ...overrides,
  };
}

describe("serve topology", () => {
  test("bundles a loopback memory service with shared credentials in both executors", () => {
    for (const jiuwenswarm of [false, true]) {
      const context = contextFor({ manifest: { ...manifest, memoryGraph: { sitePackages: "memory-graph/site-packages" } } });
      context.settings.executor = jiuwenswarm ? "jiuwenswarm" : "native";
      const [, api, memory] = planServices(context);
      assert.equal(memory?.command, "/cache/payload/abc/python/bin/python3");
      assert.deepEqual(memory?.args, ["-m", "sciencediscovery_memory_graph.server"]);
      assert.equal(memory?.env.PYTHONPATH, "/cache/payload/abc/memory-graph/site-packages");
      assert.equal(memory?.env.SCIENCE_AGENT_MEMORY_GRAPH_HOST, "127.0.0.1");
      assert.equal(memory?.env.SCIENCE_AGENT_MEMORY_GRAPH_DATA_DIR, join(context.settings.dataDir, "memory-graph"));
      assert.equal(api?.env.SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE, "1");
      assert.equal(api?.env.SCIENCE_AGENT_MEMORY_GRAPH_URL, "http://127.0.0.1:17674");
      assert.equal(api?.env.SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN, memory?.env.SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN);
      assert.match(memory!.env.SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN!, /^[a-f0-9]{64}$/);
    }
  });

  test("honors disable, external service and local overrides without spawning duplicates", () => {
    const context = contextFor({ manifest: { ...manifest, memoryGraph: { sitePackages: "memory-graph/site-packages" } } });
    context.baseEnv = { SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE: "0" };
    assert.equal(planServices(context).length, 2);
    context.baseEnv = { SCIENCE_AGENT_MEMORY_GRAPH_URL: "http://127.0.0.1:19999", SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN: "external" };
    const external = planServices(context);
    assert.equal(external.length, 2);
    assert.equal(external[1]?.env.SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE, "1");
    assert.equal(external[1]?.env.SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN, "external");
    context.baseEnv = { SCIENCE_AGENT_MEMORY_GRAPH_PORT: "19999", SCIENCE_AGENT_MEMORY_GRAPH_DATA_DIR: "/persist/old-graph", SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN: "local" };
    const [, api, memory] = planServices(context);
    assert.equal(memory?.healthUrl, "http://127.0.0.1:19999/health");
    assert.equal(memory?.env.SCIENCE_AGENT_MEMORY_GRAPH_DATA_DIR, "/persist/old-graph");
    assert.equal(api?.env.SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN, "local");
    context.baseEnv.SCIENCE_AGENT_MEMORY_GRAPH_PORT = "not-a-port";
    assert.throws(() => planServices(context), /MEMORY_GRAPH_PORT/);
  });

  test("optional memory startup failure disables the API feature and cleans the sidecar", async () => {
    const context = contextFor({ manifest: { ...manifest, memoryGraph: { sitePackages: "memory-graph/site-packages" } } });
    const [, api, memory] = planServices(context);
    let stopped = false;
    const logs: string[] = [];
    const ready = await startMemoryGraph({
      start: async () => { throw new Error("port already in use"); },
      stop: async () => { stopped = true; },
    }, memory!, api!, (line) => logs.push(line));
    assert.equal(ready, false);
    assert.equal(stopped, true);
    assert.equal(api?.env.SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE, "0");
    assert.match(logs.join("\n"), /Continuing without it/);
  });

  test("starts the runner, then the API, each health gated — no Python service", () => {
    const services = planServices(contextFor());
    // The agent loop, the MCP client and the web providers all run inside the
    // API process. Supervising a Python service here would gate startup on a
    // health endpoint nothing serves.
    assert.deepEqual(services.map((service) => service.name), [
      "sandbox runner",
      "control API and Desktop client",
    ]);
    assert.deepEqual(services.map((service) => service.healthUrl), [
      "http://127.0.0.1:4311/health",
      "http://127.0.0.1:4310/health",
    ]);
    assert.ok(
      services.every((service) => !service.command.includes("python")),
      "no supervised service may be a Python process",
    );
  });

  test("runs every process from the payload, never from the host", () => {
    const services = planServices(contextFor());
    assert.deepEqual(
      services.map((service) => [service.command, ...service.args]),
      [
        ["/cache/payload/abc/node/bin/node", "/cache/payload/abc/app/services/runner/dist/server.js"],
        // The API runs under an explicit old-space budget; V8's default is what
        // the run in #1011 died of. See apiHeapBudgetMb in serve.ts.
        ["/cache/payload/abc/node/bin/node", "--max-old-space-size=3072", "/cache/payload/abc/app/services/api/dist/server.js"],
      ],
    );
    // repositoryRoot inside the API resolves four levels up from dist/http,
    // which must land on the payload's app root for the Web assets to load.
    assert.ok(services.every((service) => service.cwd === "/cache/payload/abc/app"));
  });

  test("the API heap budget honours the environment override and refuses nonsense", () => {
    assert.equal(apiHeapBudgetMb({}), DEFAULT_API_HEAP_BUDGET_MB);
    assert.equal(apiHeapBudgetMb({ [API_HEAP_BUDGET_ENV]: " 4096 " }), 4096);
    for (const raw of ["0", "abc", "1.5", "255", "32769"]) {
      assert.throws(() => apiHeapBudgetMb({ [API_HEAP_BUDGET_ENV]: raw }), /SCIENCE_AGENT_API_MAX_OLD_SPACE_MB/, raw);
    }
    const services = planServices(contextFor({ baseEnv: { [API_HEAP_BUDGET_ENV]: "2048" } }));
    assert.ok(services[1]!.args.includes("--max-old-space-size=2048"));
  });

  test("the API is told which interpreter starts the bundled stdio MCP servers", () => {
    // `resolveMcpPython()` otherwise searches repository-shaped paths relative
    // to the process cwd, which here is inside the payload cache.
    const [, embedded] = planServices(contextFor());
    assert.equal(embedded?.env.SCIENCE_AGENT_GATEWAY_PYTHON_PATH, "/cache/payload/abc/python/bin/python3");

    const [, provisioned] = planServices(contextFor({ gatewayPythonPath: "/data/envs/gateway/bin/python" }));
    assert.equal(provisioned?.env.SCIENCE_AGENT_GATEWAY_PYTHON_PATH, "/data/envs/gateway/bin/python");
    // The interpreter is a spawn target, not a supervised process.
    assert.deepEqual(
      planServices(contextFor({ gatewayPythonPath: "/data/envs/gateway/bin/python" })).map((s) => s.command),
      ["/cache/payload/abc/node/bin/node", "/cache/payload/abc/node/bin/node"],
    );
  });

  test("does not rely on PYTHONPATH for the bundled MCP servers' package", () => {
    // The API starts those servers through the MCP SDK, which forwards only an
    // allow-listed environment. PYTHONPATH would be dropped there, so the
    // payload installs into the interpreter's own site-packages instead.
    for (const service of planServices(contextFor())) {
      assert.equal(service.env.PYTHONPATH, undefined);
    }
  });

  test("the bootstrap probe runs in the app root and keeps an operator URL config", () => {
    const runtime = mcpProbeRuntime(contextFor({
      baseEnv: { SCIENCE_AGENT_EXTERNAL_URLS_PATH: "/srv/sciencediscovery/external-urls.json" },
    }));
    assert.equal(runtime.cwd, "/cache/payload/abc/app");
    assert.equal(runtime.env.SCIENCE_AGENT_EXTERNAL_URLS_PATH, "/srv/sciencediscovery/external-urls.json");
  });

  test("no service carries the retired vendor state directory", () => {
    // DEER_FLOW_HOME only existed to keep the vendor harness from writing
    // `.deer-flow/` into the payload cache. The harness is gone, so injecting
    // it would create an empty directory nothing reads.
    for (const service of planServices(contextFor())) {
      assert.equal(service.env.DEER_FLOW_HOME, undefined);
    }
  });

  test("shares one runner token between the runner and the API", () => {
    const [runner, api] = planServices(contextFor());
    assert.equal(runner?.env.SCIENCE_AGENT_RUNNER_TOKEN, "sciencediscovery-runner-local");
    assert.equal(api?.env.SCIENCE_AGENT_RUNNER_TOKEN, runner?.env.SCIENCE_AGENT_RUNNER_TOKEN);
    assert.equal(api?.env.SCIENCE_AGENT_RUNNER_URL, "http://127.0.0.1:4311");
  });

  test("no service is pointed at the retired gateway HTTP endpoint", () => {
    // The API drives the loop itself; handing it a URL and an internal token
    // for a service nobody starts would only invite one to be started again.
    for (const service of planServices(contextFor())) {
      assert.equal(service.env.SCIENCE_AGENT_GATEWAY_URL, undefined);
      assert.equal(service.env.SCIENCE_AGENT_GATEWAY_INTERNAL_TOKEN, undefined);
      assert.equal(service.env.SCIENCE_AGENT_GATEWAY_PORT, undefined);
    }
  });

  test("hands the printed access token to the API", () => {
    const [, api] = planServices(contextFor());
    // The API must receive the token `serve` prints, so it never generates one
    // of its own that the user was never shown.
    assert.equal(api?.env.SCIENCE_AGENT_AUTH_TOKEN, "generated-access-token");
  });

  test("points the API at the public account service unless the operator disables it", () => {
    const [, api] = planServices(contextFor());
    assert.equal(api?.env.SCIENCE_AGENT_ACCOUNTS_URL, "https://sciencediscovery.openjiuwen.com/accounts");

    const [, configured] = planServices(contextFor({
      baseEnv: { SCIENCE_AGENT_ACCOUNTS_URL: "https://accounts.example.test/accounts" },
    }));
    assert.equal(configured?.env.SCIENCE_AGENT_ACCOUNTS_URL, "https://accounts.example.test/accounts");

    // The documented opt-out: an explicit empty value disables sign-in.
    const [, disabled] = planServices(contextFor({ baseEnv: { SCIENCE_AGENT_ACCOUNTS_URL: "" } }));
    assert.equal(disabled?.env.SCIENCE_AGENT_ACCOUNTS_URL, "");
  });

  test("passes an operator-configured token through unchanged", () => {
    const [, api] = planServices(contextFor({
      credentials: { authToken: { source: "environment", token: "chosen-access" } },
    }));
    assert.equal(api?.env.SCIENCE_AGENT_AUTH_TOKEN, "chosen-access");
  });

  test("ships no fixed default credential in the process plan", () => {
    const plan = JSON.stringify(planServices(contextFor()));
    assert.ok(!plan.includes("science-agent-local"), "no fixed access token may remain");
  });

  test("forwards operator runner tuning and the bubblewrap path", () => {
    const context = contextFor({
      baseEnv: { SCIENCE_AGENT_EXEC_TIMEOUT_MS: "60000", SCIENCE_AGENT_SCIENTIFIC_CHANNELS: "conda-forge", SCIENCE_AGENT_PYPI_INDEX: "https://mirror.example/simple" },
    });
    context.settings.bwrapPath = "/usr/local/bin/bwrap";
    const [runner] = planServices(context);
    assert.equal(runner?.env.SCIENCE_AGENT_EXEC_TIMEOUT_MS, "60000");
    assert.equal(runner?.env.SCIENCE_AGENT_PYPI_INDEX, "https://mirror.example/simple");
    assert.equal(runner?.env.SCIENCE_AGENT_SCIENTIFIC_CHANNELS, "conda-forge");
    assert.equal(runner?.env.SCIENCE_AGENT_BWRAP_PATH, "/usr/local/bin/bwrap");
  });

  test("forwards the resolved sdbox path to the runner without pinning a provider", () => {
    // Windows 原生沙箱（issue #1690，层 1 inert 口径）：launcher 只负责把
    // 已解析的 sdbox 绝对路径转交 runner（SCIENCE_AGENT_SDBOX_PATH），
    // provider 值本身仍四选一（appcontainer 的 opt-in 在 cli-options 被拒，
    // 留给层 2 issue #2885 接入）。路径转发与 provider 互不干涉：设了路径
    // 的计划不因此多转发 provider，不设路径的计划不残留旧值。
    const context = contextFor();
    context.settings.sandboxProvider = "none";
    context.settings.sdboxPath = "/opt/sciencediscovery/sdbox.exe";
    const [runner] = planServices(context);
    assert.equal(runner?.env.SCIENCE_AGENT_SANDBOX_PROVIDER, "none");
    assert.equal(runner?.env.SCIENCE_AGENT_SDBOX_PATH, "/opt/sciencediscovery/sdbox.exe");
    // A plan without an sdbox path must not pin the runner to a stale value.
    const bare = contextFor();
    bare.settings.sdboxPath = undefined;
    const [bareRunner] = planServices(bare);
    assert.equal(bareRunner?.env.SCIENCE_AGENT_SANDBOX_PROVIDER, "auto");
    assert.equal(bareRunner?.env.SCIENCE_AGENT_SDBOX_PATH, undefined);
  });

  test("disables scientific environments when the operator asked", () => {
    const context = contextFor();
    context.settings.scientificEnvironments = false;
    const [runner] = planServices(context);
    assert.equal(runner?.env.SCIENTIFIC_ENVS, "0");
  });

  test("health checks a 0.0.0.0 bind over loopback", () => {
    const context = contextFor();
    context.settings.host = "0.0.0.0";
    const services = planServices(context);
    assert.equal(services.at(-1)?.healthUrl, "http://127.0.0.1:4310/health");
  });

  test("never references Docker in the process plan", () => {
    const plan = JSON.stringify(planServices(contextFor({ baseEnv: {} })));
    assert.ok(!/docker/i.test(plan), "the binary serve path must not invoke Docker");
  });
});

describe("jiuwenswarm mode", () => {
  test("native mode sets the native executor and the API keeps the public port", () => {
    const [, api] = planServices(contextFor());
    assert.equal(api?.env.SCIENCE_AGENT_PORT, "4310");
    assert.equal(api?.env.SCIENCE_AGENT_EXECUTOR, "native");
    assert.equal(api?.env.SCIENCE_AGENT_ADAPTER_URL, undefined);
    assert.equal(api?.env.SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE, "0");
    assert.equal(api?.healthUrl, "http://127.0.0.1:4310/health");
  });

  test("a Hyperbot payload starts the API with Hyperbot on the public port", () => {
    const context = contextFor();
    delete context.settings.executor;
    context.manifest.agentBackend = "hyperbot";
    const [, api] = planServices(context);
    assert.equal(api?.env.SCIENCE_AGENT_EXECUTOR, "hyperbot");
    assert.equal(api?.env.SCIENCE_AGENT_ADAPTER_URL, undefined);
    assert.equal(api?.healthUrl, "http://127.0.0.1:4310/health");
  });

  test("moves the API to port + 100 and points it at the adapter on the public port", () => {
    const context = contextFor();
    context.settings.executor = "jiuwenswarm";
    const [, api] = planServices(context);
    assert.equal(api?.env.SCIENCE_AGENT_PORT, "4410");
    assert.equal(api?.env.SCIENCE_AGENT_EXECUTOR, "jiuwenswarm");
    assert.equal(api?.env.SCIENCE_AGENT_ADAPTER_URL, "http://127.0.0.1:4310");
    assert.equal(api?.healthUrl, "http://127.0.0.1:4410/health");
  });

  test("only planServices' two services are the API and runner; the adapter and JiuwenSwarm are started separately by serve() once ports are known", () => {
    const context = contextFor();
    context.settings.executor = "jiuwenswarm";
    assert.deepEqual(planServices(context).map((service) => service.name), [
      "sandbox runner",
      "control API and Desktop client",
    ]);
  });

  test("respects a custom port for the shift", () => {
    const context = contextFor();
    context.settings.executor = "jiuwenswarm";
    context.settings.port = 8080;
    const [, api] = planServices(context);
    assert.equal(api?.env.SCIENCE_AGENT_PORT, "8180");
    assert.equal(api?.env.SCIENCE_AGENT_ADAPTER_URL, "http://127.0.0.1:8080");
  });
});

describe("micromamba seeding", () => {
  let workspace = "";

  before(async () => {
    workspace = await mkdtemp(join(tmpdir(), "sciencediscovery-seed-"));
  });

  after(async () => {
    await rm(workspace, { force: true, recursive: true });
  });

  async function payloadWithProvisioner(name: string): Promise<ServeContext> {
    const payloadRoot = join(workspace, name, "payload");
    const dataDir = join(workspace, name, "data");
    await rm(join(workspace, name), { force: true, recursive: true });
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(payloadRoot, "provisioner"), { recursive: true });
    await writeFile(join(payloadRoot, "provisioner", "micromamba"), "#!/bin/sh\nexit 0\n");
    const context = contextFor({ payloadRoot });
    context.settings.dataDir = dataDir;
    return context;
  }

  test("seeds the runner's managed provisioner path and marks it executable", async () => {
    const context = await payloadWithProvisioner("seed");
    const seeded = await seedProvisioner(context);
    assert.equal(seeded, join(context.settings.dataDir, "scientific-envs", "bin", "micromamba"));
    await access(seeded as string, constants.X_OK);
  });

  test("leaves an existing provisioner in place", async () => {
    const context = await payloadWithProvisioner("existing");
    const target = await seedProvisioner(context) as string;
    await writeFile(target, "#!/bin/sh\necho operator copy\n");
    await seedProvisioner(context);
    assert.match(await readFile(target, "utf8"), /operator copy/);
  });

  test("defers to an administrator-configured provisioner", async () => {
    const context = await payloadWithProvisioner("configured");
    context.baseEnv = { SCIENCE_AGENT_PROVISIONER_PATH: "/opt/micromamba" };
    assert.equal(await seedProvisioner(context), undefined);
  });

  test("does not touch the data directory when scientific environments are off", async () => {
    const context = await payloadWithProvisioner("disabled");
    context.settings.scientificEnvironments = false;
    assert.equal(await seedProvisioner(context), undefined);
  });
});

for (const mode of ["owned", "operator", "runner-unavailable", "abort-startup", "fail-startup"] as const) {
test(`serve ${mode} preserves ownership and cleans up on shutdown or interrupted startup`, { timeout: 15_000 }, async () => {
  const { createServer } = await import("node:http");
  const { mkdir, symlink } = await import("node:fs/promises");
  const { serve } = await import("./serve.js");
  const root = await mkdtemp(join(tmpdir(), "serve-evolve-boundary-"));
  const reservations = [createServer(), createServer()];
  await Promise.all(reservations.map(server => new Promise<void>(done => server.listen(0, "127.0.0.1", done))));
  const ports = reservations.map(server => (server.address() as { port: number }).port);
  await Promise.all(reservations.map(server => new Promise<void>(done => server.close(() => done()))));
  const fixture = `const fs=require('node:fs'),http=require('node:http');
const runner=process.argv[1].includes('/runner/');
if(runner && ${JSON.stringify(mode === "runner-unavailable")})process.exit(1);
if(runner)fs.writeFileSync(process.env.SCIENCE_AGENT_DATA_DIR+'/runner.pid',String(process.pid));
if(!runner)fs.writeFileSync(process.env.SCIENCE_AGENT_DATA_DIR+'/control-observation.json',JSON.stringify({url:process.env.SCIENCE_AGENT_EVOLVE_CONTROL_URL,hasPrivateCredential:Boolean(process.env.SCIENCE_AGENT_EVOLVE_CONTROL_TOKEN),hasImplicitEndpoint:Boolean(process.env.SCIENCE_AGENT_EVOLVE_URL)}));
http.createServer((req,res)=>{res.setHeader('content-type','application/json');res.end('{"status":"ok"}');}).listen(Number(runner?process.env.SCIENCE_AGENT_RUNNER_PORT:process.env.SCIENCE_AGENT_PORT),'127.0.0.1');`;
  try {
    await mkdir(join(root, "node/bin"), { recursive: true }); await symlink(process.execPath, join(root, manifest.node.path));
    for (const entry of [manifest.app.apiEntry, manifest.app.runnerEntry]) {
      const { dirname } = await import("node:path"); await mkdir(dirname(join(root, entry)), { recursive: true }); await writeFile(join(root, entry), fixture);
    }
    const context = contextFor({ payloadRoot: root,
      baseEnv: { SCIENCE_AGENT_AUTH_TOKEN: "synthetic-launcher-access", ...(mode === "operator" ? { SCIENCE_AGENT_EVOLVE_URL: "http://explicit-operator.invalid", SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN: "synthetic-operator" } : {}) },
      settings: { ...defaultSettings({}, root), dataDir: join(root, "data"), scientificEnvironments: false, executor: "native",
        bwrapPath: mode === "runner-unavailable" ? "/bin/true" : "/nonexistent/bwrap-fixture", port: ports[0]!, runnerPort: ports[1]! } });
    let ready: () => void; const becameReady = new Promise<void>(done => { ready = done; });
    const logs: string[] = [];
    const signals = process.listenerCount("SIGTERM");
    const running = serve(context, message => {
      logs.push(message);
      if ((mode === "abort-startup" || mode === "fail-startup") && message.includes("Starting control API")) {
        if (mode === "abort-startup") process.emit("SIGTERM", "SIGTERM");
        throw new Error("fixture startup interruption");
      }
      if (message.includes("ScienceDiscovery Desktop client is available at")) ready!();
    });
    if (mode === "abort-startup" || mode === "fail-startup") {
      if (mode === "abort-startup") assert.equal((await running).exitCode, 0);
      else await assert.rejects(running, /fixture startup interruption/);
      const pid = Number(await readFile(join(root, "data/runner.pid"), "utf8"));
      // SIGTERM starts asynchronous Supervisor cleanup; observe actual exit rather than
      // assuming OS reaping has happened in the same microtask as serve's return.
      const { setTimeout: delay } = await import("node:timers/promises");
      for (let attempt = 0; attempt < 100; attempt++) {
        try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") break; throw error; }
        await delay(20);
      }
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      assert.equal(process.listenerCount("SIGTERM"), signals);
      return;
    }
    await becameReady;
    if (mode === "runner-unavailable") {
      assert.match(logs.join("\n"), /Local Runner is unavailable; analyses cannot run on it/);
      assert.doesNotMatch(logs.join("\n"), /Local sandbox is unavailable/);
      assert.equal((await fetch(`http://127.0.0.1:${ports[0]}/health`)).status, 200);
    } else {
      assert.match(logs.join("\n"), /Local sandbox is unavailable; sandboxed analyses cannot run/);
    }
    assert.doesNotMatch(logs.join("\n"), /ScienceDiscovery is ready at/);
    const observed = JSON.parse(await readFile(join(root, "data/control-observation.json"), "utf8"));
    if (mode === "operator") {
      assert.equal(observed.hasPrivateCredential, false); assert.equal(observed.hasImplicitEndpoint, true);
      assert.equal(observed.url, undefined);
      process.emit("SIGTERM", "SIGTERM"); assert.equal((await running).exitCode, 0);
      await assert.rejects(access(join(root, "data/evolve")), { code: "ENOENT" });
      assert.equal(process.listenerCount("SIGTERM"), signals); return;
    }
    assert.equal(observed.hasPrivateCredential, true); assert.equal(observed.hasImplicitEndpoint, false);
    assert.equal((await fetch(`${observed.url}/status`)).status, 401);
    process.emit("SIGTERM", "SIGTERM");
    assert.equal((await running).exitCode, 0);
    await assert.rejects(fetch(`${observed.url}/status`));
    assert.equal((await (await import("node:fs/promises")).readdir(join(root, "data/evolve"))).some(name => name.startsWith(".install-")), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

}
