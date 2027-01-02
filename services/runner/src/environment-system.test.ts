// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { boundPort, requireValue, responseJson } from "../../../test/helpers/st-assertions.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { STARTER_SETUP_TIMEOUT_MS } from "@sciencediscovery/schema";
import type { Environment, EnvironmentRevision, RunnerHealth, ScientificEnvironmentSetup, ScientificExecutionResult } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { observe, runnerProcess } from "../../../test/helpers/runner-process.js";

const { before, after, test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap", "status:external"] });
let root: string;
const provisioner = process.env.SCIENCE_AGENT_TEST_MICROMAMBA;
const channels = [process.env.SCIENCE_AGENT_TEST_CONDA_CHANNEL || "conda-forge"];
const starterEnv: NodeJS.ProcessEnv = {};
// Any selected case can be first to install the shared starter. Keep the case deadline static for tagged collection.
const environmentTestTimeout = 900_000;
const run = promisify(execFile);
before(async () => {
  assert.ok(provisioner, "provide actual pinned micromamba executable");
  root = await mkdtemp(resolve(tmpdir(), "sd-real-env-system-"));
  // All Runner processes reopen the same starter. Keep the archives available
  // for clones, without writing the post-link test's local channel to CI cache.
  const cache = process.env.SCIENCE_AGENT_TEST_STARTER_CACHE;
  if (cache && channels[0] === "conda-forge") {
    const packages = resolve(root, "starter-pkgs");
    await run("cp", ["-a", "--reflink=auto", "--", cache, packages]);
    starterEnv.CONDA_PKGS_DIRS = packages;
  }
});
after(async () => { if (root) await rm(root, { recursive: true, force: true }); });
async function awaitStarter(runner: Awaited<ReturnType<typeof runnerProcess>>) {
  const setup = await observe(async () => (await runner.request("/environment-setup")).json() as Promise<ScientificEnvironmentSetup>,
    value => ["ready", "failed", "disabled"].includes(value.state), "actual conda starter setup", STARTER_SETUP_TIMEOUT_MS, 1_000);
  assert.equal(setup.state, "ready", JSON.stringify(setup) + runner.output());
}
async function ready(t: TestContext, allowedChannels = channels) {
  const runner = await runnerProcess(t, { scientificEnvsEnabled: true, scientificAllowedChannels: allowedChannels, provisionerPath: provisioner }, root, undefined, starterEnv);
  await awaitStarter(runner);
  return runner;
}
async function task(runner: Awaited<ReturnType<typeof ready>>, name: string) {
  const response = await runner.request("/environments", "POST", { name, language: "python", baseEnvironmentId: "starter-python" });
  assert.equal(response.status, 201, await response.clone().text()); return await responseJson<Environment>(response);
}
async function wheel(runner: Awaited<ReturnType<typeof ready>>, version: string) {
  const filename = `owned_st_revision-${version}-py3-none-any.whl`;
  const source = `import sys,zipfile
path,version=sys.argv[1:];dist='owned_st_revision-'+version+'.dist-info/'
with zipfile.ZipFile(path,'w') as wheel:
 wheel.writestr('owned_st_revision.py','VALUE = '+repr(version)+'\\n')
 wheel.writestr(dist+'METADATA','Metadata-Version: 2.1\\nName: owned-st-revision\\nVersion: '+version+'\\n')
 wheel.writestr(dist+'WHEEL','Wheel-Version: 1.0\\nGenerator: owned-st\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n')
 wheel.writestr(dist+'RECORD','')
`;
  await run("python3", ["-c", source, resolve(runner.workspace, filename), version]); return filename;
}
async function install(runner: Awaited<ReturnType<typeof ready>>, environment: Environment, filename: string) {
  const response = await runner.request(`/environments/${environment.id}/install`, "POST", { manager: "pip", packages: [filename], workspaceRoot: runner.workspace });
  assert.equal(response.status, 201, await response.clone().text()); return await responseJson<EnvironmentRevision>(response);
}

test("R2-SVC-008 real pinned provisioner HTTP failures and retries agree with setup, runtime revision and restart", { timeout: environmentTestTimeout }, async t => {
  const bytes = await readFile(requireValue(provisioner, "provisioner")); let mode: "bad" | "transient" | "good" = "bad", requests = 0;
  const server = createServer((_request, response) => { requests++;
    if (mode === "bad") response.end("not the pinned executable");
    else if (mode === "transient" && requests <= 2) { response.writeHead(requests === 1 ? 503 : 429); response.end("owned temporary failure"); }
    else response.end(bytes);
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); });
  const config = { scientificEnvsEnabled: true, scientificAllowedChannels: channels };
  // Keep the provisioner HTTP checks and online solver.
  const environment = {
    ...starterEnv,
    SCIENCE_AGENT_MICROMAMBA_BASE_URL: `http://127.0.0.1:${boundPort(server)}`,
  };
  const runner = await runnerProcess(t, config, root, undefined, environment);
  const failed = await observe(async () => (await runner.request("/environment-setup")).json() as Promise<ScientificEnvironmentSetup>, value => value.state === "failed", "bad hash reaches real setup failure");
  assert.match(JSON.stringify(failed), /not the pinned release|SHA-256/u); assert.equal(requests, 1, "bad hash is single-shot");
  await assert.rejects(stat(resolve(root, "scientific-envs", "bin", "micromamba")), { code: "ENOENT" });
  const failedHealth = await responseJson<RunnerHealth>(await runner.request("/health")); assert.equal(failedHealth.scientificEnvs.available, false);
  mode = "transient"; requests = 0;
  assert.equal((await runner.request("/environment-setup", "POST", { confirmed: true })).status, 202);
  await awaitStarter(runner);
  assert.equal(requests, 3);
  const environments = await (await runner.request("/environments")).json() as Environment[];
  const revision = environments.find(value => value.id === "starter-python")!.currentRevisionId;
  const response = await runner.request("/execute", "POST", { sessionId: "system-session", agentId: "main", executionId: "managed-python-ready", workspaceRoot: runner.workspace,
    language: "python", code: "import numpy,pandas,scipy,matplotlib,socks; print('managed-runtime-ok')", environmentRevisionId: revision, permissionEpoch: runner.permissionEpoch });
  assert.equal(response.status, 200, await response.clone().text()); const result = await responseJson<ScientificExecutionResult>(response);
  assert.equal(result.exitCode, 0); assert.equal(result.environmentRevisionId, revision); assert.match(result.stdout, /managed-runtime-ok/u);
  await runner.stop(); mode = "good"; const beforeRestart = requests;
  const restarted = await runnerProcess(t, config, root, undefined, environment);
  const health = await responseJson<RunnerHealth>(await restarted.request("/health")); assert.equal(health.scientificEnvs.available, true);
  assert.equal((await (await restarted.request("/environments")).json() as Environment[]).find(value => value.id === "starter-python")!.currentRevisionId, revision);
  assert.equal(requests, beforeRestart, "restart validates installed provisioner without downloading again");
});

test("R2C-RUN-014 actual managed environment install waits for reader and later queued Shell uses committed revision", { timeout: environmentTestTimeout }, async t => {
  const runner = await ready(t), environment = await task(runner, "Reader writer real environment"), filename = await wheel(runner, "1.0.0");
  assert.equal((await runner.submit("env-reader", "echo entered > env-entered; while [ ! -e env-release ]; do sleep .05; done; python -c 'print(123)'", { environmentId: environment.id })).status, 202);
  await observe(() => readFile(resolve(runner.workspace, "env-entered"), "utf8").catch(() => ""), text => text === "entered\n", "actual managed reader holds prefix");
  let changed = false;
  const mutation = install(runner, environment, filename).then(value => { changed = true; return value; });
  assert.equal((await runner.submit("env-after", "python -c 'import owned_st_revision; print(owned_st_revision.VALUE)'", { environmentId: environment.id })).status, 202);
  await new Promise(done => setTimeout(done, 150)); assert.equal(changed, false); assert.equal((await runner.get("env-after")).state, "queued");
  const other = resolve(runner.root, "projects", "unrelated-env", "sessions", "safe", "workspace"); await mkdir(other, { recursive: true });
  assert.equal((await runner.submit("env-unrelated", "echo unaffected > result", { workspaceRoot: other })).status, 202);
  assert.equal((await runner.terminal("env-unrelated")).state, "completed");
  await writeFile(resolve(runner.workspace, "env-release"), "");
  const first = await runner.terminal("env-reader"); assert.equal(first.state, "completed"); assert.equal(first.result?.environmentRevisionId, environment.currentRevisionId);
  const revision = await mutation; assert.notEqual(revision.id, environment.currentRevisionId); assert.ok(revision.packages.includes("python:owned-st-revision==1.0.0"));
  const later = await runner.terminal("env-after"); assert.equal(later.state, "completed", JSON.stringify(later));
  assert.equal(later.result?.environmentRevisionId, revision.id); assert.equal(later.result?.stdout, "1.0.0\n");
});

test("a real Conda uninstall publishes a revision without the dependency and retains the former lock after restart", { timeout: environmentTestTimeout }, async t => {
  const runner = await ready(t);
  const environment = await task(runner, "Uninstall managed dependency");
  const beforePath = `/environment-revisions/${environment.currentRevisionId}/snapshot`;
  const baseline = await runner.request(beforePath);
  assert.equal(baseline.status, 200);
  const oldLock = await baseline.text();
  assert.match(oldLock, /pysocks/i);

  const usePython = async (active: typeof runner, id: string, expected: string) => {
    const accepted = await active.submit(id, "python -c 'import importlib.util; print(importlib.util.find_spec(\"socks\") is not None)'", { environmentId: environment.id });
    assert.equal(accepted.status, 202, await accepted.text());
    const settled = await active.terminal(id);
    assert.equal(settled.state, "completed", JSON.stringify(settled));
    assert.equal(settled.result?.stdout, expected);
    return settled.result?.environmentRevisionId;
  };
  assert.equal(await usePython(runner, "socks-before-uninstall", "True\n"), environment.currentRevisionId);
  const removed = await runner.request(`/environments/${environment.id}/uninstall`, "POST", { packages: ["pysocks"] });
  assert.equal(removed.status, 201, await removed.clone().text());
  const revision = await removed.json() as EnvironmentRevision;
  assert.notEqual(revision.id, environment.currentRevisionId);
  assert.ok(!revision.packages.some(value => /^(?:python:)?pysocks=/i.test(value)));
  const lock = await runner.request(`/environment-revisions/${revision.id}/snapshot`);
  assert.equal(lock.status, 200);
  const snapshot = await lock.json() as { requestedChanges: string[] };
  assert.deepEqual(snapshot.requestedChanges, ["conda:remove:pysocks"]);
  assert.equal(await usePython(runner, "socks-after-uninstall", "False\n"), revision.id);

  await runner.stop();
  const reopened = await ready(t);
  assert.equal(await (await reopened.request(beforePath)).text(), oldLock);
  assert.equal(await usePython(reopened, "socks-after-restart", "False\n"), revision.id);
});

test("R2C-RUN-013 actual managed revision drift refuses old recovery continuation before user code", { timeout: environmentTestTimeout }, async t => {
  const runner = await ready(t), environment = await task(runner, "Recovery actual environment");
  await copyFile(new URL("../workloads/recovery-fixture.py", import.meta.url), resolve(runner.workspace, "recovery-fixture.py"));
  await writeFile(resolve(runner.workspace, "input.json"), "[3,5,7,11]\n"); await writeFile(resolve(runner.workspace, "config.json"), '{"multiplier":2}\n');
  assert.equal((await runner.submit("env-failed-parent", "python3 recovery-fixture.py initial", { environmentId: environment.id, recoveryMetadataPath: "recovery.json" })).status, 202);
  const parent = await runner.terminal("env-failed-parent"); assert.equal(parent.state, "completed"); assert.equal(parent.outcome, "command-failed"); assert.equal(parent.result?.exitCode, 7); assert.ok(parent.recovery?.manifestRef);
  const evidence = JSON.stringify(parent), checkpoint = await readFile(resolve(runner.workspace, "checkpoint.json")), units = await readFile(resolve(runner.workspace, "executed-units.jsonl"));
  const revision = await install(runner, environment, await wheel(runner, "2.0.0")); assert.notEqual(revision.id, parent.result?.environmentRevisionId);
  assert.equal((await runner.submit("env-old-continuation", "python3 recovery-fixture.py resume", { environmentId: environment.id, recoveryMetadataPath: "recovery.json",
    recoveryContext: { parentExecutionId: parent.id, recoveryPointId: "continue-units", manifestDigest: parent.recovery.manifestRef.objectId, attemptToken: "env-old-continuation" } })).status, 202);
  const rejected = await runner.terminal("env-old-continuation"); assert.equal(rejected.state, "failed"); assert.match(rejected.error ?? "", /RECOVERY_ENVIRONMENT_CHANGED/u); assert.equal(rejected.result, undefined);
  assert.deepEqual(await readFile(resolve(runner.workspace, "checkpoint.json")), checkpoint); assert.deepEqual(await readFile(resolve(runner.workspace, "executed-units.jsonl")), units);
  assert.equal(JSON.stringify(await runner.get(parent.id)), evidence);
});

test("R2C-RUN-015 actual micromamba post-link mutation interrupted by SIGKILL stays failed after restart until repair", { timeout: environmentTestTimeout }, async t => {
  const packageRoot = resolve(root, "owned-conda-package"), entered = resolve(root, "post-link-entered"), release = resolve(root, "post-link-release");
  await mkdir(resolve(packageRoot, "info"), { recursive: true }); await mkdir(resolve(packageRoot, "bin"));
  const name = "owned-st-mutation", filename = `${name}-1.0-0.tar.bz2`;
  const metadata = { name, version: "1.0", build: "0", build_number: 0, depends: [], subdir: "noarch", noarch: "generic" };
  await writeFile(resolve(packageRoot, "info", "index.json"), JSON.stringify(metadata));
  await writeFile(resolve(packageRoot, "info", "files"), `owned-mutation.txt\nbin/.${name}-post-link.sh\n`);
  await writeFile(resolve(packageRoot, "owned-mutation.txt"), "actual conda package installed\n");
  const postLink = resolve(packageRoot, "bin", `.${name}-post-link.sh`);
  await writeFile(postLink, `#!/bin/sh\nset -eu\necho actual-prefix-mutated > "$PREFIX/owned-mutated"\nprintf '%s' "$PREFIX" > '${entered}'\nwhile [ ! -e '${release}' ]; do sleep .05; done\n`); await chmod(postLink, 0o755);
  const archive = resolve(root, filename); await run("python3", ["-c", "import sys,tarfile; archive=tarfile.open(sys.argv[1],'w:bz2');archive.add(sys.argv[2],arcname='.');archive.close()", archive, packageRoot]);
  const bytes = await readFile(archive), packageRecord = { ...metadata, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), md5: createHash("md5").update(bytes).digest("hex") };
  const server = createServer((request, response) => {
    if (request.url === `/noarch/${filename}`) response.end(bytes);
    else if (request.url?.endsWith("/repodata.json")) { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ info: { subdir: request.url.startsWith("/noarch/") ? "noarch" : "linux-64" }, packages: request.url.startsWith("/noarch/") ? { [filename]: packageRecord } : {}, "packages.conda": {}, repodata_version: 1 })); }
    else { response.writeHead(404); response.end(); }
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  t.after(async () => { await writeFile(release, "").catch(() => undefined); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); });
  const origin = `http://127.0.0.1:${boundPort(server)}`, allowed = [...channels, origin];
  const runner = await ready(t, allowed), environment = await task(runner, "Interrupted real postlink environment");
  const historyPath = `/environment-revisions/${environment.currentRevisionId}/snapshot`;
  const oldSnapshot = await (await runner.request(historyPath)).text(); assert.ok(oldSnapshot.includes(environment.currentRevisionId));
  const mutation = runner.request(`/environments/${environment.id}/install`, "POST", { manager: "conda", packages: [name], channels: [origin] }).then(response => ({ response }), error => ({ error }));
  const prefix = await observe(() => readFile(entered, "utf8").catch(() => ""), Boolean, "actual micromamba post-link mutates and waits", 60_000);
  assert.equal(await readFile(resolve(prefix, "owned-mutated"), "utf8"), "actual-prefix-mutated\n");
  const catalog = JSON.parse(await readFile(resolve(root, "scientific-envs", "catalog.json"), "utf8"));
  assert.equal(catalog.environments.find((value: Environment) => value.id === environment.id).status, "updating");
  const childPids = (await readFile(`/proc/${runner.child.pid}/task/${runner.child.pid}/children`, "utf8")).trim().split(/\s+/u).filter(Boolean);
  await runner.stop("SIGKILL"); await mutation;
  const restarted = await ready(t, allowed);
  restarted.beforeStop.unshift(async () => { await writeFile(release, ""); for (const pid of childPids) { try { process.kill(Number(pid), "SIGTERM"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; } } });
  const restored = (await (await restarted.request("/environments")).json() as Environment[]).find(value => value.id === environment.id)!;
  assert.equal(restored.status, "failed"); assert.equal(restored.currentRevisionId, environment.currentRevisionId);
  assert.equal(await (await restarted.request(historyPath)).text(), oldSnapshot);
  assert.equal((await restarted.submit("interrupted-env-forbidden", "echo wrong > forbidden-env", { environmentId: environment.id })).status, 202);
  const refused = await restarted.terminal("interrupted-env-forbidden"); assert.equal(refused.state, "failed"); assert.match(refused.error ?? "", /failed; repair/u);
  await assert.rejects(stat(resolve(restarted.workspace, "forbidden-env")), { code: "ENOENT" });
  await writeFile(release, "");
  await observe(async () => Promise.all(childPids.map(pid => readFile(`/proc/${pid}/stat`, "utf8").then(value => value.split(" ")[2], () => "gone"))), values => values.every(value => value === "gone" || value === "Z"), "owned interrupted provisioner exits after release");
  const repaired = await install(restarted, environment, await wheel(restarted, "3.0.0"));
  assert.notEqual(repaired.id, environment.currentRevisionId);
  assert.equal((await restarted.submit("repaired-env", "python -c 'import owned_st_revision; print(owned_st_revision.VALUE)'", { environmentId: environment.id })).status, 202);
  assert.equal((await restarted.terminal("repaired-env")).result?.stdout, "3.0.0\n");
  assert.equal(await (await restarted.request(historyPath)).text(), oldSnapshot, "repair retains immutable prior evidence");
});
