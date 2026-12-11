// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { boundPort } from "../../../test/helpers/st-assertions.js";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { createServer } from "node:net";
import { zstdCompressSync } from "node:zlib";
import { build } from "esbuild";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { observe, runnerSignatureHeaders } from "../../../test/helpers/runner-process.js";
import { repositoryPath, repositoryUrl } from "../../../test/helpers/repository.js";
import { encodePayloadFooter } from "./payload-container.js";
import { verifySwarmRuntime } from "../../../test/api/swarm-runtime.fixture.js";

const { before, after, test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "model:mock"] });
const run = promisify(execFile);
const require = createRequire(import.meta.url);
let fixture: { root: string; binary: string; compressed: Buffer; id: string; count: number };
let preparationRoot: string;
before(async () => {
  const root = await mkdtemp(resolve(tmpdir(), "sd-sea-payload-system-"));
  preparationRoot = root;
  const nodeExecutable = process.env.SCIENCE_AGENT_TEST_SEA_NODE || process.execPath;
  const nodeVersion = (await run(nodeExecutable, ["-p", "process.version"])).stdout.trim();
  const bundle = resolve(root, "launcher.cjs"), blob = resolve(root, "launcher.blob"), binary = resolve(root, "launcher");
  await build({ entryPoints: [repositoryPath("services/launcher/src/main.ts")], outfile: bundle, bundle: true, platform: "node", target: "node22", format: "cjs", logLevel: "silent" });
  const sea = resolve(root, "sea.json");
  await writeFile(sea, JSON.stringify({ main: bundle, output: blob, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false }));
  await run(nodeExecutable, ["--experimental-sea-config", sea]);
  await copyFile(nodeExecutable, binary); await chmod(binary, 0o700);
  await run(process.execPath, [require.resolve("postject/dist/cli.js"), binary, "NODE_SEA_BLOB", blob,
    "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"], { maxBuffer: 8_000_000 });
  const payload = resolve(root, "payload"); await mkdir(resolve(payload, "runtime"), { recursive: true });
  await writeFile(resolve(payload, "manifest.json"), JSON.stringify({ formatVersion: 1, product: "sciencediscovery", version: "owned-system-1",
    architecture: process.arch === "arm64" ? "aarch64" : "x86_64", runtimeArchitecture: process.arch,
    node: { path: "runtime/node", version: nodeVersion }, python: { path: "runtime/python", version: "3.12", sitePackages: "site" },
    app: { root: "app", apiEntry: "app/api.mjs", runnerEntry: "app/runner.mjs", webDir: "app/web" } }));
  // Real executable bytes, not sentinel stand-ins for a runtime interpreter.
  await copyFile(nodeExecutable, resolve(payload, "runtime/node"));
  await copyFile("/usr/bin/python3", resolve(payload, "runtime/python"));
  await mkdir(resolve(payload, "app"));
  // A mounted development checkout can make the real API's large ESM graph
  // exceed the production supervisor's 60s budget. A prepared production
  // dependency tree goes inside the actual compressed payload, as in releases;
  // it never changes the health budget or substitutes a service implementation.
  const deployedApp = process.env.SCIENCE_AGENT_TEST_DEPLOYED_APP;
  if (deployedApp) await run("cp", ["-a", deployedApp, resolve(payload, "app/runtime-app")]);
  const apiModule = deployedApp ? "./runtime-app/services/api/dist/server.js" : repositoryUrl("services/api/dist/server.js");
  const runnerModule = deployedApp ? "./runtime-app/services/runner/dist/server.js" : repositoryUrl("services/runner/dist/server.js");
  await writeFile(resolve(payload, "app/api.mjs"), `import{startApiServer,closeApiServer}from ${JSON.stringify(apiModule)};
import{existsSync}from'node:fs';const server=await startApiServer();
process.once('SIGTERM',()=>{void closeApiServer(server).then(()=>process.exit(0))});
setInterval(()=>{if(process.env.SD_OWNED_API_EXIT_FILE&&existsSync(process.env.SD_OWNED_API_EXIT_FILE))process.exit(7)},25).unref();`);
  await writeFile(resolve(payload, "app/runner.mjs"), `import{startRunnerServer}from ${JSON.stringify(runnerModule)};
const server=await startRunnerServer();process.once('SIGTERM',()=>{server.close();server.closeAllConnections()});`);
  const count = 1200;
  for (let index = 0; index < count; index++) await writeFile(resolve(payload, "app", `entry-${index}.txt`), `file ${index}\n`);
  const tar = resolve(root, "payload.tar");
  await run("tar", ["--create", "--format=gnu", "--file", tar, "--directory", payload, "."]);
  const compressed = zstdCompressSync(await readFile(tar));
  fixture = { root, binary, compressed, id: createHash("sha256").update(compressed).digest("hex").slice(0, 32), count: count + 2 + (deployedApp ? 1 : 0) };
}, { timeout: 90_000 });
after(async () => { if (preparationRoot) await rm(preparationRoot, { recursive: true, force: true }); });

async function container(directory: string, bytes = fixture.compressed) {
  const binary = resolve(directory, "ScienceDiscovery"); await copyFile(fixture.binary, binary); await chmod(binary, 0o700);
  const offset = (await stat(binary)).size;
  await appendFile(binary, bytes);
  await appendFile(binary, encodePayloadFooter({ offset, size: bytes.length, id: fixture.id }));
  return binary;
}
async function isolated(t: import("node:test").TestContext) {
  const root = await mkdtemp(resolve(tmpdir(), "sd-payload-case-"));
  const children: ReturnType<typeof spawn>[] = [];
  t.after(async () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) { const done = once(child, "close"); child.kill("SIGTERM"); const timer = setTimeout(() => child.kill("SIGKILL"), 5000); await done; clearTimeout(timer); }
    await rm(root, { recursive: true, force: true });
  });
  const binary = await container(root), cache = resolve(root, "cache");
  const invoke = (environment: NodeJS.ProcessEnv = {}, args = ["version"]) => {
    const child = spawn(binary, args, { cwd: root, env: { PATH: process.env.PATH, HOME: root, SCIENCE_DISCOVERY_PAYLOAD_CACHE_DIR: cache, ...environment }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child); let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
    return { child, output: () => stdout + stderr, done: once(child, "close").then(([code, signal]) => ({ code, signal, stdout, stderr })) };
  };
  return { root, binary, cache, invoke };
}
async function unusedPort(): Promise<number> {
  const server = createServer(); await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const port = boundPort(server);
  await new Promise<void>(done => server.close(() => done())); return port;
}
async function served(t: import("node:test").TestContext, system: Awaited<ReturnType<typeof isolated>>) {
  await verifySwarmRuntime();
  const apiPort = await unusedPort(), runnerPort = await unusedPort();
  const extensions = resolve(system.root, "empty-extensions.json"); await writeFile(extensions, '{"mcpServers":{}}');
  const exitFile = resolve(system.root, "exit-api");
  // The fixture archive contains API and Runner only. Those packaged processes
  // use the tagged runner's real SDK and Adapter instead of spawning a second pair.
  const child = system.invoke({ SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH: extensions, SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE: "0",
    SCIENCE_AGENT_EXECUTOR: "jiuwenswarm", SCIENCE_AGENT_ADAPTER_URL: process.env.SCIENCE_AGENT_ADAPTER_URL,
    SCIENCE_AGENT_ADAPTER_TOKEN: process.env.SCIENCE_AGENT_ADAPTER_TOKEN,
    SCIENCE_AGENT_AUTH_TOKEN: "owned-payload-token", SCIENCE_AGENT_RUNNER_TOKEN: "owned-payload-token", SD_OWNED_API_EXIT_FILE: exitFile },
    ["serve", "--no-jiuwenswarm", "--no-scientific-envs", "--data-dir", resolve(system.root, "data"), "--port", String(apiPort), "--runner-port", String(runnerPort)]);
  t.after(async () => { if (child.child.exitCode === null && child.child.signalCode === null) { child.child.kill("SIGTERM"); await child.done; } });
  await observe(async () => child.output(), output => output.includes("Web UI is available") || child.child.exitCode !== null,
    "actual packaged serve ready", 90_000);
  assert.equal(child.child.exitCode, null, child.output());
  const settings = await fetch(`http://127.0.0.1:${apiPort}/api/web/settings`, {
    headers: { authorization: "Bearer owned-payload-token" },
  });
  assert.equal(settings.status, 200, await settings.clone().text());
  const webSettings = await settings.json() as { backend?: string };
  assert.equal(webSettings.backend, "jiuwenswarm");
  return { ...child, apiPort, runnerPort, exitFile };
}

test("R2C-LAUNCH-001 cold actual SEA CLI extracts a complete zstd runtime and reuses its cache", { timeout: 90_000, tags: ["swarm:required"] }, async t => {
  if (!process.env.SCIENCE_AGENT_ADAPTER_URL) return t.skip("requires the tagged JiuwenSwarm runner or scripts/with-jiuwenswarm.sh");
  const system = await isolated(t);
  const first = await system.invoke().done;
  assert.equal(first.code, 0, first.stderr); assert.match(first.stdout, /owned-system-1/);
  const selected = resolve(system.cache, fixture.id);
  assert.equal((await readdir(resolve(selected, "app"))).length, fixture.count);
  assert.equal(await readFile(resolve(selected, "app/entry-1199.txt"), "utf8"), "file 1199\n");
  assert.equal((await run(resolve(selected, "runtime/node"), ["-p", "6*7"])).stdout.trim(), "42");
  const inode = (await stat(resolve(selected, "runtime/node"))).ino;
  const second = await system.invoke().done;
  assert.equal(second.code, 0, second.stderr); assert.ok(!second.stderr.includes("Unpacking"));
  assert.equal((await stat(resolve(selected, "runtime/node"))).ino, inode);
  assert.deepEqual(await readdir(system.cache), [fixture.id]);
  const stack = await served(t, system);
  const health = await (await fetch(`http://127.0.0.1:${stack.runnerPort}/health`, { headers: { authorization: "Bearer owned-payload-token" } })
    .catch(error => { throw new Error(stack.output(), { cause: error }); })).json() as { sandbox: string };
  assert.equal(health.sandbox, "bubblewrap");
  const workspace = resolve(system.root, "data/projects/p/sessions/s/workspace"); await mkdir(workspace, { recursive: true });
  const body = JSON.stringify({ agentId: "main", executionId: "cold-payload", workspaceRoot: workspace,
    code: "printf 'packaged and isolated'", permissionEpoch: { id: "e", sessionId: "s", createdAt: "2026-01-01T00:00:00Z", environmentRevisionId: "system-shell",
      networkPolicy: "none", secretRefs: [], mounts: [{ mode: "read-write", source: "workspace" }], reason: "owned payload" } });
  const executed = await fetch(`http://127.0.0.1:${stack.runnerPort}/execute-shell`, { method: "POST", body,
    headers: { authorization: "Bearer owned-payload-token", ...runnerSignatureHeaders("owned-payload-token", body) } });
  const result = await executed.json() as { exitCode: number; stdout: string };
  assert.equal(result.exitCode, 0, JSON.stringify(result)); assert.equal(result.stdout, "packaged and isolated");
});

test("R2C-LAUNCH-002 independent cold SEA processes promote one complete digest cache without staging residue", { timeout: 90_000 }, async t => {
  const system = await isolated(t);
  const outputs = await Promise.all(Array.from({ length: 3 }, () => system.invoke().done));
  for (const output of outputs) assert.equal(output.code, 0, output.stderr);
  const selected = resolve(system.cache, fixture.id);
  assert.equal((await readdir(resolve(selected, "app"))).length, fixture.count);
  assert.equal((await run(resolve(selected, "runtime/node"), ["-p", "'concurrent runtime usable'"])).stdout.trim(), "concurrent runtime usable");
  assert.deepEqual(await readdir(system.cache), [fixture.id]);
});

test("R2C-LAUNCH-003 actual extraction SIGKILL leaves no trusted half-runtime and retry completes", { timeout: 90_000 }, async t => {
  const system = await isolated(t);
  const first = system.invoke();
  await observe(async () => first.output(), output => output.includes("Unpacking"), "actual extraction started");
  const ended = once(first.child, "exit"); first.child.kill("SIGKILL"); await ended;
  await assert.rejects(stat(resolve(system.cache, fixture.id)), { code: "ENOENT" });
  const retried = await system.invoke().done;
  assert.equal(retried.code, 0, retried.stderr);
  assert.equal((await readdir(resolve(system.cache, fixture.id, "app"))).length, fixture.count);
  assert.equal((await run(resolve(system.cache, fixture.id, "runtime/node"), ["-p", "'retry usable'"])).stdout.trim(), "retry usable");
});

test("R2C-LAUNCH-004 corrupt compressed container or invalid cached manifest refuses the actual CLI", { timeout: 90_000 }, async t => {
  const system = await isolated(t);
  const intact = await readFile(system.binary);
  await writeFile(system.binary, intact.subarray(0, intact.length - 7));
  const truncated = await system.invoke().done;
  assert.equal(truncated.code, 1); assert.match(truncated.stderr, /no embedded|truncated|corrupt/iu);
  await writeFile(system.binary + ".restored", intact, { mode: 0o700 });
  await rename(system.binary + ".restored", system.binary);
  assert.equal((await system.invoke().done).code, 0);
  await writeFile(resolve(system.cache, fixture.id, "manifest.json"), '{"formatVersion":999}');
  const invalid = await system.invoke().done;
  assert.equal(invalid.code, 1); assert.match(invalid.stderr, /format version 999/iu);
});

test("R2C-LAUNCH-005 actual CLI migrates legacy digest cache and preserves an existing current winner", { timeout: 90_000 }, async t => {
  const system = await isolated(t);
  assert.equal((await system.invoke().done).code, 0);
  const xdg = resolve(system.root, "xdg"); await mkdir(resolve(xdg, "science-agent"), { recursive: true });
  await run("cp", ["-a", system.cache, resolve(xdg, "science-agent", "payload")]);
  const legacy = await system.invoke({ SCIENCE_DISCOVERY_PAYLOAD_CACHE_DIR: "", XDG_CACHE_HOME: xdg }).done;
  assert.equal(legacy.code, 0, legacy.stderr); assert.match(legacy.stderr, /Imported legacy payload cache/iu);
  const current = resolve(xdg, "science-discovery", "payload", fixture.id);
  assert.equal((await readdir(resolve(current, "app"))).length, fixture.count);
  await mkdir(resolve(xdg, "science-agent", "payload", fixture.id), { recursive: true });
  await writeFile(resolve(xdg, "science-agent", "payload", fixture.id, "manifest.json"), '{"formatVersion":999}');
  const winner = await system.invoke({ SCIENCE_DISCOVERY_PAYLOAD_CACHE_DIR: "", XDG_CACHE_HOME: xdg }).done;
  assert.equal(winner.code, 0, winner.stderr); assert.match(winner.stdout, /owned-system-1/);
  assert.equal((await readdir(resolve(current, "app"))).length, fixture.count);
});

test("R2C-LAUNCH-012 actual packaged API exits7 after ready and supervisor drains its owned Runner", { timeout: 150_000, tags: ["swarm:required"] }, async t => {
  if (!process.env.SCIENCE_AGENT_ADAPTER_URL) return t.skip("requires the tagged JiuwenSwarm runner or scripts/with-jiuwenswarm.sh");
  const system = await isolated(t);
  const stack = await served(t, system);
  assert.equal((await fetch(`http://127.0.0.1:${stack.apiPort}/api/health`)).status, 200);
  await writeFile(stack.exitFile, "exit7");
  const final = await stack.done;
  assert.equal(final.code, 7, final.stderr);
  await assert.rejects(fetch(`http://127.0.0.1:${stack.runnerPort}/health`));
  assert.match(final.stderr, /stopping the stack/);
});

async function stagedManifest(
  system: Awaited<ReturnType<typeof isolated>>,
  directory: string,
  update: Record<string, unknown> = {},
) {
  const root = resolve(system.root, directory);
  const original = JSON.parse(await readFile(resolve(fixture.root, "payload", "manifest.json"), "utf8"));
  await mkdir(root, { recursive: true });
  await writeFile(resolve(root, "manifest.json"), JSON.stringify({ ...original, ...update }));
  return root;
}

test("ST-LAUNCH-PAYLOAD-EXTRACT published extract writes the chosen directory without populating the runtime cache", async t => {
  const system = await isolated(t);
  const output = await system.invoke({}, ["extract", "--to", "owned μ runtime"]).done;
  assert.equal(output.code, 0, output.stderr);
  assert.match(output.stderr, /Unpacked the runtime payload/);
  const dest = resolve(system.root, "owned μ runtime");
  assert.equal(await readFile(resolve(dest, "app/entry-1199.txt"), "utf8"), "file 1199\n");
  const node = await run(resolve(dest, "runtime/node"), ["-p", "'extracted executable'"]);
  assert.equal(node.stdout.trim(), "extracted executable");
  await assert.rejects(stat(system.cache), { code: "ENOENT" });
});

test("ST-LAUNCH-PAYLOAD-EXTRACT-OVERLAY extracting into an existing directory preserves unrelated files", async t => {
  const system = await isolated(t);
  const dest = resolve(system.root, "existing");
  await mkdir(resolve(dest, "app"), { recursive: true });
  await writeFile(resolve(dest, "app/entry-1199.txt"), "stale extracted copy");
  await writeFile(resolve(dest, "app/operator-note.txt"), "operator text");
  const output = await system.invoke({}, ["extract", "--to", dest]).done;
  assert.equal(output.code, 0, output.stderr);
  assert.equal(await readFile(resolve(dest, "app/entry-1199.txt"), "utf8"), "file 1199\n");
  assert.equal(await readFile(resolve(dest, "app/operator-note.txt"), "utf8"), "operator text");
});

test("ST-LAUNCH-PAYLOAD-EXTRACT-RETRY a file at the extraction destination is preserved and a new destination works", async t => {
  const system = await isolated(t);
  const blocked = resolve(system.root, "occupied");
  await writeFile(blocked, "keep the chosen file");
  const refused = await system.invoke({}, ["extract", "--to", blocked]).done;
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /EEXIST|ENOTDIR/);
  assert.equal(await readFile(blocked, "utf8"), "keep the chosen file");
  const dest = resolve(system.root, "retry");
  const retried = await system.invoke({}, ["extract", "--to", dest]).done;
  assert.equal(retried.code, 0, retried.stderr);
  assert.equal(await readFile(resolve(dest, "app/entry-47.txt"), "utf8"), "file 47\n");
  await assert.rejects(stat(system.cache), { code: "ENOENT" });
});

test("ST-LAUNCH-PAYLOAD-PREEXTRACTED version reads an explicit pre-extracted runtime and its bundled component versions", async t => {
  const system = await isolated(t);
  const payload = await stagedManifest(system, "offline-runtime", {
    version: "owned-pre-extracted", micromamba: { path: "runtime/micromamba", version: "owned-micromamba-1" },
  });
  const output = await system.invoke({ SCIENCE_DISCOVERY_PAYLOAD_DIR: payload }).done;
  assert.equal(output.code, 0, output.stderr);
  assert.match(output.stdout, /ScienceDiscovery owned-pre-extracted/);
  assert.match(output.stdout, /micromamba  owned-micromamba-1/);
  assert.ok(output.stdout.includes(payload));
  await assert.rejects(stat(system.cache), { code: "ENOENT" });
});

test("ST-LAUNCH-PAYLOAD-EXPLICIT-RETRY an invalid explicit runtime errors without silently using the embedded payload", async t => {
  const system = await isolated(t);
  const selection = resolve(system.root, "must-be-a-directory");
  await writeFile(selection, "file used where a directory was required");
  const invalid = await system.invoke({ SCIENCE_DISCOVERY_PAYLOAD_DIR: selection }).done;
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /SCIENCE_DISCOVERY_PAYLOAD_DIR.*not a directory/);
  assert.equal(invalid.stdout, "");
  await assert.rejects(stat(system.cache), { code: "ENOENT" });
  const embedded = await system.invoke().done;
  assert.equal(embedded.code, 0, embedded.stderr);
  assert.match(embedded.stdout, /owned-system-1/);
});

test("ST-LAUNCH-PAYLOAD-LEGACY-FALLBACK an old payload override is read with a migration hint", async t => {
  const system = await isolated(t);
  const legacy = await stagedManifest(system, "legacy", { version: "owned-legacy-payload" });
  const output = await system.invoke({ SCIENCE_AGENT_PAYLOAD_DIR: legacy }).done;
  assert.equal(output.code, 0, output.stderr);
  assert.match(output.stdout, /owned-legacy-payload/);
  assert.match(output.stderr, /SCIENCE_AGENT_PAYLOAD_DIR.*SCIENCE_DISCOVERY_PAYLOAD_DIR/);
  await assert.rejects(stat(system.cache), { code: "ENOENT" });
});

test("ST-LAUNCH-PAYLOAD-DOTENV the working directory dotenv selects a runtime path with spaces and Unicode", async t => {
  const system = await isolated(t);
  const payload = await stagedManifest(system, "offline 校准", { version: "owned-dotenv" });
  await writeFile(resolve(system.root, ".env"), "SCIENCE_DISCOVERY_PAYLOAD_DIR='offline 校准'\r\n");
  const output = await system.invoke().done;
  assert.equal(output.code, 0, output.stderr);
  assert.match(output.stdout, /owned-dotenv/);
  assert.ok(output.stdout.includes(payload));
  await assert.rejects(stat(system.cache), { code: "ENOENT" });
});

test("ST-LAUNCH-PAYLOAD-ENV-OVERRIDE an explicitly selected env file suppresses a conflicting local dotenv", async t => {
  const system = await isolated(t);
  const payload = await stagedManifest(system, "alternate", { version: "owned-explicit-env" });
  await mkdir(resolve(system.root, "config files"));
  await writeFile(resolve(system.root, ".env"), "SCIENCE_DISCOVERY_PAYLOAD_DIR=must-not-read\n");
  await writeFile(resolve(system.root, "config files", "payload.env"), "SCIENCE_DISCOVERY_PAYLOAD_DIR=alternate\n");
  const output = await system.invoke({}, ["version", "--env-file", "config files/payload.env"]).done;
  assert.equal(output.code, 0, output.stderr);
  assert.match(output.stdout, /owned-explicit-env/);
  assert.ok(output.stdout.includes(payload));
  assert.doesNotMatch(output.stderr, /must-not-read/);
});

test("ST-LAUNCH-PAYLOAD-EXPORTED-ENV an inherited runtime setting wins over the same setting in dotenv", async t => {
  const system = await isolated(t);
  const exported = await stagedManifest(system, "exported", { version: "owned-exported-runtime" });
  await stagedManifest(system, "dotenv", { version: "owned-file-runtime" });
  await writeFile(resolve(system.root, ".env"), "SCIENCE_DISCOVERY_PAYLOAD_DIR=dotenv\n");
  const output = await system.invoke({ SCIENCE_DISCOVERY_PAYLOAD_DIR: exported }).done;
  assert.equal(output.code, 0, output.stderr);
  assert.match(output.stdout, /owned-exported-runtime/);
  assert.doesNotMatch(output.stdout, /owned-file-runtime/);
});

test("ST-LAUNCH-PAYLOAD-V2 the process handles a complete bootstrap manifest and rejects an incomplete pin", async t => {
  const system = await isolated(t);
  const bootstrap = {
    uv: { project: "owned-uv", version: "owned-version", wheelFilename: "owned.whl", wheelSha256: "a".repeat(64) },
    requirementsPath: "bootstrap/requirements.txt", gatewayWheelPath: "bootstrap/gateway.whl",
  };
  const payload = await stagedManifest(system, "provisioned", {
    version: "owned-v2", formatVersion: 2, bootstrap: { ...bootstrap, uv: { ...bootstrap.uv, wheelSha256: "" } },
  });
  const environment = { SCIENCE_DISCOVERY_PAYLOAD_DIR: payload };
  const refused = await system.invoke(environment).done;
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /missing the bootstrap uv wheel pin/);
  await stagedManifest(system, "provisioned", { version: "owned-v2", formatVersion: 2, bootstrap });
  const accepted = await system.invoke(environment).done;
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.match(accepted.stdout, /owned-v2/);
});

test("ST-LAUNCH-PAYLOAD-MEMORY-DESCRIPTOR the real launcher rejects an incomplete optional memory runtime until corrected", async t => {
  const system = await isolated(t);
  const payload = await stagedManifest(system, "with-memory", { memoryGraph: { sitePackages: "" } });
  const environment = { SCIENCE_DISCOVERY_PAYLOAD_DIR: payload };
  const refused = await system.invoke(environment).done;
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /missing the memoryGraph sitePackages path/);
  await stagedManifest(system, "with-memory", { memoryGraph: { sitePackages: "runtime/memory/site-packages" } });
  const accepted = await system.invoke(environment).done;
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.match(accepted.stdout, /owned-system-1/);
});

test("ST-LAUNCH-PAYLOAD-ENV-READ-FAILURE a required missing env file fails before using the runtime", async t => {
  const system = await isolated(t);
  const output = await system.invoke({}, ["version", "--env-file", "missing settings.env"]).done;
  assert.ok(output.code !== null && output.code > 0, output.stderr);
  assert.equal(output.stdout, "");
  assert.match(output.stderr, /missing settings\.env/);
  assert.match(output.stderr, /not found|could not read|no such file/i);
  await assert.rejects(stat(system.cache), { code: "ENOENT" });
});
