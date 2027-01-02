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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap"] });
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";


import { PathBudgetExceededError } from "./environment-paths.js";
import {
  EnvironmentStore,
  type EnvironmentStoreConfig,
  executeEnvironmentCommand,
  describeFetchFailure,
  installManagedMicromamba,
  installManagedProvisioner,
  MANAGED_MICROMAMBA_ARCHITECTURE_RELEASES,
  managedMicromambaBaseUrl,
  managedMicromambaRelease,
  ManagedProvisionerError,
  type ProvisionerExecutor,
} from "./environment-store.js";

async function fixture(
  context: { after: (callback: () => Promise<void>) => void },
  options: {
    beforeCommand?: (arguments_: string[]) => Promise<void> | void;
    listOutput?: "array" | "micromamba";
    platform?: string;
    root?: string;
  } = {},
) {
  const root = options.root ?? resolve(process.cwd(), ".tmp", `environment-store-${process.pid}-${Date.now()}-${Math.random()}`);
  const provisionerPath = resolve(root, "micromamba-test");
  await mkdir(root, { recursive: true });
  await writeFile(provisionerPath, "#!/bin/sh\nexit 0\n");
  await chmod(provisionerPath, 0o755);
  if (!options.root) context.after(() => rm(root, { force: true, recursive: true }));

  const installed = new Map<string, string[]>();
  const pipInstalled = new Map<string, Array<{ name: string; version: string; installer: string }>>();
  const commands: string[][] = [];
  const timeline: string[] = [];
  const executions: Array<{ arguments: string[]; environment?: NodeJS.ProcessEnv; executable: string }> = [];
  const executor: ProvisionerExecutor = async (actualProvisionerPath, arguments_, jobId, environment) => {
    if (jobId) timeline.push(jobId);
    executions.push({ arguments: arguments_, environment, executable: actualProvisionerPath });
    if (actualProvisionerPath !== provisionerPath) {
      assert.match(actualProvisionerPath, /[\\/]bin[\\/](?:python|R)$/);
      const prefix = dirname(dirname(actualProvisionerPath));
      // A real interpreter fails `import socks` unless the package was
      // provisioned; simulate that contract for the PySocks probe.
      if (arguments_.includes("import socks")) {
        const known = new Set((installed.get(prefix) ?? []).map((value) => value.split(/[<>=!~]/, 1)[0]!.toLowerCase()));
        if (!known.has("pysocks")) throw new Error("ModuleNotFoundError: No module named 'socks'");
        return "";
      }
      if (arguments_.includes("import importlib.metadata as m,json; print(json.dumps(sorted([{'name':d.metadata['Name'],'version':d.version,'installer':(d.read_text('INSTALLER') or '').strip()} for d in m.distributions()],key=lambda d:d['name'] or '')))")) {
        return JSON.stringify(pipInstalled.get(prefix) ?? []);
      }
      if (arguments_.includes("pip") && arguments_.includes("install")) {
        const index = Math.max(arguments_.indexOf("--index-url"), arguments_.indexOf("--find-links"));
        const packages = arguments_.slice(index + 2).map((value) => {
          const [name, version = "1.0"] = value.endsWith(".whl") ? basename(value).split("-") : value.split("==");
          return { name: name!, version, installer: "pip" };
        });
        pipInstalled.set(prefix, [...(pipInstalled.get(prefix) ?? []), ...packages]);
      }
      return "";
    }
    commands.push(arguments_);
    await options.beforeCommand?.(arguments_);
    const command = arguments_[1];
    const prefixIndex = arguments_.indexOf("--prefix");
    const prefix = prefixIndex >= 0 ? arguments_[prefixIndex + 1]! : "";
    if (command === "create") {
      const cloneIndex = arguments_.indexOf("--clone");
      const packages = cloneIndex >= 0
        ? [...(installed.get(arguments_[cloneIndex + 1]!) ?? [])]
        : arguments_.filter((argument) => /^[a-zA-Z0-9_.+-]+=/.test(argument));
      installed.set(prefix, packages);
      await mkdir(resolve(prefix, "bin"), { recursive: true });
      await writeFile(resolve(prefix, "bin", "python"), "test python");
      await writeFile(resolve(prefix, "bin", "R"), "test R");
      await chmod(resolve(prefix, "bin", "python"), 0o755);
      await chmod(resolve(prefix, "bin", "R"), 0o755);
      return "";
    }
    if (command === "install") {
      const packages = arguments_.filter((argument) => /^[a-zA-Z0-9_.+-]+=/.test(argument));
      if (packages.some((item) => item.startsWith("conflict="))) throw new Error("dependency conflict");
      installed.set(prefix, [...(installed.get(prefix) ?? []), ...packages]);
      return "";
    }
    if (command === "remove") {
      const prefixIndex = arguments_.indexOf("--prefix");
      const requested = new Set(arguments_.slice(prefixIndex + 2).map((item) => item.split(/[<>=!~]/, 1)[0]));
      installed.set(prefix, (installed.get(prefix) ?? []).filter((item) => !requested.has(item.split(/[<>=!~]/, 1)[0])));
      return "";
    }
    if (command === "list") {
      const packages = (installed.get(prefix) ?? []).map((specification) => {
        const [name, version = "unknown"] = specification.split("=");
        return { build_string: "test_0", name, version };
      });
      return options.listOutput === "micromamba" ? JSON.stringify({ packages }) : JSON.stringify(packages);
    }
    throw new Error(`Unexpected provisioner command: ${command}`);
  };

  const store = new EnvironmentStore({
    allowedChannels: ["conda-forge"],
    enabled: true,
    ...(options.platform ? { platform: options.platform } : {}),
    provisionerPath,
    root: resolve(root, "envs"),
    runnerVersion: "test-runner",
  }, executor);
  return { commands, executions, executor, installed, provisionerPath, root, store, timeline };
}

/** Drop a package from the fake provisioner's recorded prefix state — the
 * in-memory record stands in for the environment the prefix actually holds,
 * so tests can rewind a package the starter contract grew after the clone. */
function removeRecordedPackage(installed: Map<string, string[]>, environmentId: string, packageName: string): void {
  for (const [prefix, packages] of installed) {
    if (prefix.split(/[\\/]/).includes(environmentId)) {
      installed.set(prefix, packages.filter((value) => !value.startsWith(packageName)));
    }
  }
}

test("environment operations apply scoped proxy policy without changing process environment", async (context) => {
  const { store, executions } = await fixture(context);
  const original = process.env.HTTPS_PROXY;
  await store.initialize();
  await store.withNetworkProxy({ mode: "url", url: "http://proxy.example.test:8080", noProxy: "internal.test" }, () => store.setupManagedEnvironments());
  assert.ok(executions.length > 0);
  assert.ok(executions.every(item => item.environment?.HTTPS_PROXY === "http://proxy.example.test:8080"));
  assert.ok(executions.every(item => item.environment?.NO_PROXY?.includes("localhost")));
  // Consumers match NO_PROXY against a bare hostname, so the bracket form the URL
  // uses would never match and IPv6 loopback traffic would keep using the proxy.
  assert.ok(executions.every(item => item.environment?.NO_PROXY?.includes("::1") && !item.environment?.NO_PROXY?.includes("[::1]")));
  assert.ok(executions.every(item => item.environment?.NO_PROXY?.includes("internal.test")));
  executions.length = 0;
  await store.withNetworkProxy({ mode: "direct" }, () => store.createTask("direct-task", "python"));
  assert.ok(executions.length > 0);
  assert.ok(executions.every(item => item.environment?.HTTPS_PROXY === undefined));
  assert.equal(process.env.HTTPS_PROXY, original);
});

test("scientific environment lifecycle advances immutable revisions only after success", async (context) => {
  const { store } = await fixture(context);
  await store.initialize();
  assert.equal(store.setup.state, "not-configured");
  assert.equal(store.capability.available, false);
  await store.setupManagedEnvironments();
  assert.deepEqual(store.capability.languages, ["python"]);
  assert.equal(store.capability.startersReady, true);
  assert.deepEqual(store.list().map((environment) => environment.id), ["starter-python"]);

  const task = await store.createTask("single-cell", "python");
  assert.equal(task.kind, "task");
  const initialRevisionId = task.currentRevisionId;
  const installed = await store.install(task.id, ["scanpy=1.10"], ["conda-forge"]);
  assert.notEqual(installed.id, initialRevisionId);
  assert.equal(store.list().find((environment) => environment.id === task.id)?.currentRevisionId, installed.id);
  assert.ok(installed.packages.some((item) => item.startsWith("scanpy=1.10")));
  const uninstalled = await store.uninstall(task.id, ["scanpy"]);
  assert.notEqual(uninstalled.id, installed.id);
  assert.equal(uninstalled.packages.some((item) => item.startsWith("scanpy=")), false);
  const snapshot = await store.snapshotBytes(installed.id);
  assert.equal(createHash("sha256").update(snapshot).digest("hex"), installed.snapshot.hash);

  await assert.rejects(store.install(task.id, ["conflict=1"], ["conda-forge"]), /dependency conflict/);
  assert.equal(store.list().find((environment) => environment.id === task.id)?.currentRevisionId, uninstalled.id);
  await assert.rejects(store.install("starter-python", ["scanpy=1.10"]), { code: "ENVIRONMENT_READ_ONLY" });
  await assert.rejects(store.uninstall("starter-python", ["numpy"]), /read-only/);
  await assert.rejects(store.deleteTask("starter-python"), /cannot be deleted/);

  await Promise.all([
    store.install(task.id, ["anndata=0.10"]),
    store.install(task.id, ["leidenalg=0.10"]),
  ]);
  const currentRevisionId = store.list().find((environment) => environment.id === task.id)!.currentRevisionId;
  const currentRevision = store.listRevisions().find((revision) => revision.id === currentRevisionId)!;
  assert.ok(currentRevision.packages.some((item) => item.startsWith("anndata=0.10")));
  assert.ok(currentRevision.packages.some((item) => item.startsWith("leidenalg=0.10")));

  await store.deleteTask(task.id);
  assert.equal(store.list().some((environment) => environment.id === task.id), false);
  assert.ok(store.getRevision(installed.id), "deleting runtime retains past revision metadata");
  assert.deepEqual(await store.snapshotBytes(installed.id), snapshot);
  await assert.rejects(store.withRuntime(task.id, async () => undefined), /Unknown scientific environment/);
});

test("unknown environment errors list usable ids and explain display names", async (context) => {
  const { store } = await fixture(context);
  await store.initialize();
  await store.setupManagedEnvironments();
  const task = await store.createTask("My Analysis", "python");
  await assert.rejects(store.withRuntime("not-an-id", async () => undefined), (error: Error) => {
    assert.match(error.message, /Unknown scientific environment: not-an-id/);
    assert.match(error.message, /Available: .*"starter-python"/);
    assert.match(error.message, new RegExp(`"${task.id}"`));
    return true;
  });
  await assert.rejects(store.withRuntime("My Analysis", async () => undefined), (error: Error) => {
    assert.match(error.message, new RegExp(`Did you mean id="${task.id}"\\?`));
    assert.match(error.message, /name is display-only/);
    assert.match(error.message, /Available: .*"starter-python"/);
    return true;
  });
  await assert.rejects(store.withRuntime("Starter Python", async () => undefined), (error: Error) => {
    assert.match(error.message, /Did you mean id="starter-python"\?/);
    assert.match(error.message, /name is display-only/);
    return true;
  });
});

test("new task prefixes use compact directory names while public ids stay full", async (context) => {
  const { store, root } = await fixture(context);
  await store.initialize();
  await store.setupManagedEnvironments();
  const task = await store.createTask("compact-layout", "python");
  assert.match(task.id, /^task-[a-f0-9-]+$/);
  assert.match(task.currentRevisionId, /^rev-[a-f0-9-]+$/);

  const runtime = store.resolveRuntime(task.currentRevisionId, "python");
  assert.match(basename(dirname(runtime.prefixPath)), /^task-[a-f0-9]{12}$/);
  assert.match(basename(runtime.prefixPath), /^rev-[a-f0-9]{12}$/);
  const legacy = resolve(root, "envs", "revisions", task.id, task.currentRevisionId);
  assert.ok(runtime.prefixPath.length < legacy.length,
    `compact prefix ${runtime.prefixPath.length} should be shorter than full-id ${legacy.length}`);
});

test("persisted full-id prefixes are resolved and updated in place, never renamed", async (context) => {
  const { store, root, executor, provisionerPath, commands } = await fixture(context);
  await store.initialize();
  await store.setupManagedEnvironments();
  const task = await store.createTask("legacy-layout", "python");
  const compact = store.resolveRuntime(task.currentRevisionId, "python").prefixPath;
  const legacy = resolve(root, "envs", "revisions", task.id, task.currentRevisionId);
  await mkdir(dirname(legacy), { recursive: true });
  await rename(compact, legacy);
  // The old layout never had the compact parent at all; remove the empty one
  // our rename left behind so this reconstructs a real pre-upgrade directory.
  await rm(dirname(compact), { recursive: true, force: true });

  const reopened = new EnvironmentStore({
    allowedChannels: ["conda-forge"], enabled: true, provisionerPath,
    root: resolve(root, "envs"), runnerVersion: "test-runner",
  }, executor);
  await reopened.initialize();
  assert.equal(reopened.resolveRuntime(task.currentRevisionId, "python").prefixPath, legacy,
    "an installation created by the full-id layout keeps its prefix");

  const installed = await reopened.install(task.id, ["newpkg=1"]);
  const update = commands.findLast((command) => command[1] === "install" && command.includes("newpkg=1"));
  assert.ok(update);
  assert.equal(update[update.indexOf("--prefix") + 1], legacy, "in-place update targets the existing prefix");
  assert.equal(reopened.resolveRuntime(installed.id, "python").prefixPath, legacy,
    "a new audit revision still resolves the one physical prefix");
  assert.equal(existsSync(legacy), true, "the environment was not relocated");

  await reopened.deleteTask(task.id);
  assert.equal(existsSync(legacy), false);
  assert.equal(existsSync(resolve(root, "envs", "revisions", basename(dirname(compact)))), false,
    "deleting an environment clears both possible directory layouts");
});

test("a too-deep custom data directory fails before any provisioning command", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `environment-store-deep-${"d".repeat(90)}`);
  context.after(() => rm(root, { force: true, recursive: true }));
  const { store, commands } = await fixture(context, { platform: "win32", root });
  await store.initialize();
  await assert.rejects(store.setupManagedEnvironments(), (error: unknown) => {
    assert.ok(error instanceof PathBudgetExceededError);
    assert.match(error.message, /Environment prefix/);
    assert.match(error.message, /Move the Runner data directory at least \d+ characters shallower/);
    return true;
  });
  assert.equal(commands.length, 0, "the path budget is checked before micromamba runs");
});

test("scientific environments accept micromamba's package-list envelope", async (context) => {
  const { store } = await fixture(context, { listOutput: "micromamba" });
  await store.initialize();
  await store.setupManagedEnvironments();

  assert.equal(store.setup.state, "ready");
  const starter = store.list().find((environment) => environment.id === "starter-python");
  assert.ok(starter);
  const revision = store.getRevision(starter.currentRevisionId);
  assert.ok(revision?.packages.some((item) => item.startsWith("python=3.12")));
});

test("startup upgrades a persisted starter when the required package contract grows", async (context) => {
  const { commands, executor, provisionerPath, root, store } = await fixture(context);
  await store.initialize();
  await store.setupManagedEnvironments();
  const before = store.list().find((environment) => environment.id === "starter-python")!;
  const catalogPath = resolve(root, "envs", "catalog.json");
  const catalog = JSON.parse(await readFile(catalogPath, "utf8"));
  const revision = catalog.revisions.find((candidate: { id: string }) => candidate.id === before.currentRevisionId);
  revision.packages = revision.packages.filter((value: string) => !value.startsWith("numpy="));
  await writeFile(catalogPath, JSON.stringify(catalog));

  const reloaded = new EnvironmentStore({
    allowedChannels: ["conda-forge"], enabled: true, provisionerPath,
    root: resolve(root, "envs"), runnerVersion: "test-runner",
  }, executor);
  await reloaded.initialize();

  const after = reloaded.list().find((environment) => environment.id === "starter-python")!;
  assert.notEqual(after.currentRevisionId, before.currentRevisionId);
  const upgrade = commands.findLast((command) => command[1] === "install");
  assert.ok(upgrade?.includes("numpy=2.0"));
  assert.equal(after.status, "ready");
  assert.ok(reloaded.getRevision(before.currentRevisionId), "the prior starter revision remains auditable");
});

test("updates retain one runtime prefix, preserve untracked files, and reject historical runtime selection", async (context) => {
  const { store, commands } = await fixture(context);
  await store.initialize(); await store.setupManagedEnvironments();
  const task = await store.createTask("in-place", "python");
  const original = store.resolveRuntime(task.currentRevisionId, "python");
  const extra = resolve(original.prefixPath, "pip-installed-marker");
  await writeFile(extra, "non-conda dependency");
  const start = commands.length;
  const installed = await store.install(task.id, ["new-package=1"]);
  await store.uninstall(task.id, ["new-package"]);
  assert.equal(commands.slice(start).some((args) => args.includes("--clone")), false);
  await store.withRuntime(task.id, async (runtime) => {
    assert.equal(runtime.prefixPath, original.prefixPath);
    assert.notEqual(runtime.revision.id, original.revision.id);
  });
  assert.equal(await readFile(extra, "utf8"), "non-conda dependency");
  assert.throws(() => store.resolveRuntime(installed.id, "python"), /audit-only/);
  assert.ok(await store.snapshotBytes(task.currentRevisionId));
  assert.ok(await store.snapshotBytes(installed.id));
});

test("failed in-place update never deletes runtime or presents the previous revision as executable", async (context) => {
  const { store } = await fixture(context);
  await store.initialize(); await store.setupManagedEnvironments();
  const task = await store.createTask("repair", "python");
  const prefix = store.resolveRuntime(task.currentRevisionId, "python").prefixPath;
  await assert.rejects(store.install(task.id, ["conflict=1"]), /dependency conflict/);
  assert.ok((await stat(prefix)).isDirectory());
  assert.equal(store.list().find((env) => env.id === task.id)?.status, "failed");
  await assert.rejects(store.withRuntime(task.id, async () => undefined), /is failed/);
  await store.install(task.id, ["repaired=1"]);
  await store.withRuntime(task.id, async (runtime) => assert.equal(runtime.environment.status, "ready"));
});

test("environment update waits for active execution and later execution resolves the new revision", async (context) => {
  const { store } = await fixture(context);
  await store.initialize(); await store.setupManagedEnvironments();
  const task = await store.createTask("leased", "python");
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const running = store.withRuntime(task.id, async (runtime) => {
    assert.equal(runtime.revision.id, task.currentRevisionId);
    started.resolve(); await finish.promise;
  });
  await started.promise;
  const updating = store.install(task.id, ["new-package=1"]);
  const later = store.withRuntime(task.id, async (runtime) => runtime.revision.id);
  assert.equal(store.list().find((env) => env.id === task.id)?.currentRevisionId, task.currentRevisionId);
  finish.resolve(); await running;
  assert.equal(await later, (await updating).id);
});

test("restart after interrupted in-place mutation blocks execution without deleting historical snapshots", async (context) => {
  const { store, root, provisionerPath, executor } = await fixture(context);
  await store.initialize(); await store.setupManagedEnvironments();
  const task = await store.createTask("interrupted", "python");
  const catalogPath = resolve(root, "envs", "catalog.json");
  const catalog = JSON.parse(await readFile(catalogPath, "utf8"));
  catalog.environments.find((env: { id: string }) => env.id === task.id).status = "updating";
  await writeFile(catalogPath, JSON.stringify(catalog));
  const reloaded = new EnvironmentStore({
    allowedChannels: ["conda-forge"], enabled: true, provisionerPath,
    root: resolve(root, "envs"), runnerVersion: "test-runner",
  }, executor);
  await reloaded.initialize();
  assert.equal(reloaded.list().find((env) => env.id === task.id)?.status, "failed");
  await assert.rejects(reloaded.withRuntime(task.id, async () => undefined), /is failed/);
  assert.ok(await reloaded.snapshotBytes(task.currentRevisionId));
});

test("trusted provisioning uses fixed channels while agent runtimes remain a separate no-network path", async (context) => {
  const { commands, store } = await fixture(context);
  await store.initialize();
  await store.setupManagedEnvironments();
  const task = await store.createTask("online-task", "python");
  await store.install(task.id, ["scanpy=1.10"]);
  assert.ok(commands.every((command) => command[0] === "--no-rc"));
  assert.ok(commands.every((command) => !command.includes("--offline")));
  const install = commands.find((command) => command[1] === "install");
  assert.ok(install?.includes("--override-channels"));
  assert.deepEqual(install?.slice(install.indexOf("--channel"), install.indexOf("--channel") + 2), ["--channel", "conda-forge"]);
});

test("task environments support structured pip sources, CRAN, and Bioconductor workflows without root", async (context) => {
  const { executions, store } = await fixture(context);
  const previousPythonEnvironment = {
    PYTHONHOME: process.env.PYTHONHOME,
    PYTHONPATH: process.env.PYTHONPATH,
    PYTHONUSERBASE: process.env.PYTHONUSERBASE,
  };
  process.env.PYTHONHOME = "/host/python-home";
  process.env.PYTHONPATH = "/host/python-path";
  process.env.PYTHONUSERBASE = "/host/python-user-base";
  context.after(async () => {
    for (const [name, value] of Object.entries(previousPythonEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  await store.initialize();
  await store.setupManagedEnvironments();
  const python = await store.createTask("pip-task", "python");
  const pipRevision = await store.install(
    python.id,
    ["torch", "torchvision"],
    undefined,
    "pip",
    undefined,
    "https://download.pytorch.org/whl/cpu",
  );
  assert.ok(pipRevision.packages.includes("python:torch==1.0"));
  assert.ok(pipRevision.packages.includes("python:torchvision==1.0"));
  assert.deepEqual(pipRevision.channels, ["https://download.pytorch.org/whl/cpu"]);
  const pip = executions.find((execution) => execution.arguments.includes("pip"));
  assert.equal(pip?.environment?.PYTHONHOME, undefined);
  assert.equal(pip?.environment?.PYTHONPATH, undefined);
  assert.equal(pip?.environment?.PYTHONUSERBASE, undefined);
  assert.deepEqual(pip?.arguments.slice(0, 7), ["-I", "-m", "pip", "install", "--disable-pip-version-check", "--no-input", "--index-url"]);
  assert.deepEqual(pip?.arguments.slice(7), [
    "https://download.pytorch.org/whl/cpu",
    "torch",
    "torchvision",
  ]);
  await assert.rejects(
    store.install(python.id, ["numpy"], undefined, "pip", undefined, "http://mirror.example/simple"),
    /must use HTTPS/,
  );
  await assert.rejects(
    store.install(python.id, ["--extra-index-url=https://attacker.example"], undefined, "pip"),
    /Invalid package specification/,
  );

  const r = await store.createTask("r-packages", "r");
  assert.equal(store.list().some((environment) => environment.id === "starter-r"), true);
  const cranRevision = await store.install(r.id, ["survival"], undefined, "cran");
  assert.deepEqual(JSON.parse((await store.snapshotBytes(cranRevision.id)).toString()).requestedChanges, ["cran:survival"]);
  const biocRevision = await store.install(r.id, ["DESeq2"], undefined, "bioconductor");
  assert.deepEqual(JSON.parse((await store.snapshotBytes(biocRevision.id)).toString()).requestedChanges, ["bioconductor:DESeq2"]);
  const rExecutions = executions.filter((execution) => /[\\/]bin[\\/]R$/.test(execution.executable) && !execution.arguments.at(-1)?.includes("installed.packages"));
  assert.match(rExecutions[0]?.arguments.at(-1) ?? "", /cloud\.r-project\.org/);
  assert.match(rExecutions[1]?.arguments.at(-1) ?? "", /BiocManager::install/);
  assert.equal(executions.some((execution) => execution.executable === "/usr/bin/apt" || execution.arguments.includes("sudo")), false);
});

test("built-in conda mirror channels are governed without changing the upstream default", async (context) => {
  const { commands, store } = await fixture(context);
  await store.initialize();
  await store.setupManagedEnvironments();
  const task = await store.createTask("conda-mirror", "python");
  await store.install(task.id, ["numpy"], [
    "https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud/conda-forge",
  ]);
  const install = commands.findLast((command) => command[1] === "install");
  assert.ok(install);
  assert.deepEqual(
    install.slice(install.indexOf("--channel"), install.indexOf("--channel") + 2),
    ["--channel", "https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud/conda-forge"],
  );
  await assert.rejects(
    store.install(task.id, ["numpy"], ["https://attacker.example/conda"]),
    /Package channels are not allowed/,
  );
});

test("pip installs PyPI specs and retains local wheels by content hash in the revision snapshot", async (context) => {
  const { executions, provisionerPath, root, store } = await fixture(context);
  await store.initialize();
  await store.setupManagedEnvironments();
  const environment = await store.createTask("wheel-audit", "python");
  const initialRevisionId = environment.currentRevisionId;

  const pypiRevision = await store.install(environment.id, ["mindspore==2.7.0"], undefined, "pip");
  assert.notEqual(pypiRevision.id, initialRevisionId);
  assert.ok(pypiRevision.packages.includes("python:mindspore==2.7.0"));

  const workspaceRoot = resolve(root, "workspace");
  const relativeWheel = "wheels/example_pkg-1.2.3-py3-none-any.whl";
  const wheelBytes = Buffer.from("local wheel bytes for audit");
  await mkdir(resolve(workspaceRoot, "wheels"), { recursive: true });
  await writeFile(resolve(workspaceRoot, relativeWheel), wheelBytes);
  const wheelRevision = await store.install(environment.id, [relativeWheel], undefined, "pip", workspaceRoot);
  assert.notEqual(wheelRevision.id, pypiRevision.id);
  const wheel = wheelRevision.localWheels?.[0];
  assert.ok(wheel);
  assert.deepEqual(wheel, {
    content: { hash: createHash("sha256").update(wheelBytes).digest("hex"), size: wheelBytes.length },
    distribution: "example-pkg",
    filename: "example_pkg-1.2.3-py3-none-any.whl",
    manager: "pip",
    sourcePath: relativeWheel,
    version: "1.2.3",
  });
  assert.ok(wheelRevision.packages.includes("python:example_pkg==1.2.3"));

  const persistedWheel = resolve(root, "envs", "wheels", wheel.content.hash, wheel.filename);
  await rm(workspaceRoot, { force: true, recursive: true });
  assert.deepEqual(await readFile(persistedWheel), wheelBytes);
  const snapshot = JSON.parse((await store.snapshotBytes(wheelRevision.id)).toString("utf8")) as {
    localWheels: typeof wheelRevision.localWheels;
    packages: string[];
  };
  assert.deepEqual(snapshot.localWheels, wheelRevision.localWheels);
  assert.ok(snapshot.packages.includes("python:example_pkg==1.2.3"));
  const laterRevision = await store.install(environment.id, ["audit-helper=1.0"]);
  assert.deepEqual(laterRevision.localWheels, wheelRevision.localWheels);

  const reloaded = new EnvironmentStore({
    allowedChannels: ["conda-forge"],
    enabled: true,
    provisionerPath,
    root: resolve(root, "envs"),
    runnerVersion: "test-runner",
  });
  await reloaded.initialize();
  assert.deepEqual(reloaded.getRevision(laterRevision.id)?.localWheels, wheelRevision.localWheels);

  const pipExecutions = executions.filter((execution) => execution.arguments.includes("pip"));
  assert.ok(pipExecutions.some((execution) => execution.arguments.includes("mindspore==2.7.0")));
  assert.ok(pipExecutions.some((execution) => execution.arguments.includes(persistedWheel)));
  assert.equal(pipExecutions.some((execution) => execution.arguments.includes(resolve(workspaceRoot, relativeWheel))), false);
});

test("local wheel installs reject missing workspace context, traversal, external symlinks, and URLs", async (context) => {
  const { root, store } = await fixture(context);
  await store.initialize();
  await store.setupManagedEnvironments();
  const environment = await store.createTask("wheel-security", "python");
  const workspaceRoot = resolve(root, "workspace");
  const outsideWheel = resolve(root, "outside_pkg-1.0-py3-none-any.whl");
  await mkdir(resolve(workspaceRoot, "wheels"), { recursive: true });
  await writeFile(outsideWheel, "outside wheel");
  await writeFile(resolve(workspaceRoot, "wheels", "not-a-wheel.txt"), "not a wheel");
  await symlink(outsideWheel, resolve(workspaceRoot, "wheels", "linked_pkg-1.0-py3-none-any.whl"));
  await mkdir(resolve(workspaceRoot, "wheels", "directory_pkg-1.0-py3-none-any.whl"));

  await assert.rejects(
    store.install(environment.id, ["wheels/missing_pkg-1.0-py3-none-any.whl"], undefined, "pip"),
    /require a Session workspace/,
  );
  await assert.rejects(
    store.install(environment.id, ["../outside_pkg-1.0-py3-none-any.whl"], undefined, "pip", workspaceRoot),
    /escapes the Session workspace/,
  );
  await assert.rejects(
    store.install(environment.id, [outsideWheel], undefined, "pip", workspaceRoot),
    /workspace-relative paths/,
  );
  await assert.rejects(
    store.install(environment.id, ["wheels/missing_pkg-1.0-py3-none-any.whl"], undefined, "pip", workspaceRoot),
    /ENOENT/,
  );
  await assert.rejects(
    store.install(environment.id, ["wheels/linked_pkg-1.0-py3-none-any.whl"], undefined, "pip", workspaceRoot),
    /escapes the Session workspace/,
  );
  await assert.rejects(
    store.install(environment.id, ["wheels/directory_pkg-1.0-py3-none-any.whl"], undefined, "pip", workspaceRoot),
    /regular file/,
  );
  await assert.rejects(
    store.install(environment.id, ["wheels/not-a-wheel.txt"], undefined, "pip", workspaceRoot),
    /Invalid package specification/,
  );
  await assert.rejects(
    store.install(environment.id, ["https://packages.example.test/pkg.whl"], undefined, "pip", workspaceRoot),
    /Remote pip URLs are not allowed/,
  );
  await assert.rejects(
    store.install("starter-python", ["mindspore==2.7.0"], undefined, "pip", workspaceRoot),
    /read-only/,
  );
});

test("scientific environments remain unavailable until managed setup succeeds", async (context) => {
  const { root } = await fixture(context);
  const missingProvisioner = new EnvironmentStore({
    allowedChannels: ["conda-forge"],
    enabled: true,
    root: resolve(root, "missing-provisioner"),
    runnerVersion: "test",
  }, undefined, async () => { throw new Error("fixed provisioner source unavailable"); });
  await missingProvisioner.initialize();
  assert.equal(missingProvisioner.setup.state, "not-configured");
  await assert.rejects(missingProvisioner.setupManagedEnvironments(), /fixed provisioner source unavailable/);
  assert.equal(missingProvisioner.setup.state, "failed");
  assert.equal(missingProvisioner.setup.components.micromamba.state, "failed");
  assert.match(missingProvisioner.setup.components.micromamba.action ?? "", /pinned micromamba release/);
  assert.equal(missingProvisioner.setup.components.conda.state, "not-configured");
  await assert.rejects(async () => missingProvisioner.list(), /fixed provisioner source unavailable/);

  const disabled = new EnvironmentStore({
    allowedChannels: ["conda-forge"],
    enabled: false,
    root: resolve(root, "disabled"),
    runnerVersion: "test",
  });
  await disabled.initialize();
  assert.equal(disabled.capability.available, false);
  await assert.rejects(async () => disabled.list(), /disabled/);
});

test("managed cache exists before setup and disk failures remain actionable and retryable", async (context) => {
  let diskFull = true;
  const { store, root } = await fixture(context, {
    beforeCommand: (args) => {
      if (args[1] === "create" && diskFull) throw new Error("critical libmamba Write failed: No space left on device");
    },
  });
  await store.initialize();
  assert.equal((await stat(resolve(root, "envs", "provisioner", "pkgs"))).isDirectory(), true);
  await assert.rejects(store.setupManagedEnvironments(), /No space left on device/);
  assert.equal(store.setup.components.micromamba.state, "ready");
  assert.equal(store.setup.components.conda.state, "failed");
  assert.match(store.setup.components.conda.action ?? "", /free disk space and write permissions/);
  assert.throws(() => store.list(), /No space left on device/);
  diskFull = false;
  await store.setupManagedEnvironments();
  assert.equal(store.setup.state, "ready");
  const env = await store.createTask("Recovered", "python");
  assert.equal(env.kind, "task");
});

test("background setup exposes progress, serializes callers, and retries after failure", async (context) => {
  let releaseCreate!: () => void;
  const createGate = new Promise<void>((resolveGate) => { releaseCreate = resolveGate; });
  let markCreateStarted!: () => void;
  const createStarted = new Promise<void>((resolveStarted) => { markCreateStarted = resolveStarted; });
  let failNextCreate = false;
  const { store } = await fixture(context, {
    beforeCommand: async (arguments_) => {
      if (arguments_[1] !== "create") return;
      markCreateStarted();
      await createGate;
      if (failNextCreate) {
        failNextCreate = false;
        throw new Error("temporary bootstrap failure");
      }
    },
  });
  await store.initialize();

  const started = store.startManagedEnvironmentSetup();
  assert.equal(started.state, "installing");
  assert.equal(started.startedAt !== null, true);
  assert.equal(started.components.micromamba.state, "installing");
  assert.equal(started.components.conda.state, "not-configured");
  const firstWaiter = store.setupManagedEnvironments();
  const secondWaiter = store.setupManagedEnvironments();
  await createStarted;
  assert.equal(store.setup.components.micromamba.state, "ready");
  assert.equal(store.setup.components.conda.phase, "creating-python-base");
  releaseCreate();
  const [first, second] = await Promise.all([firstWaiter, secondWaiter]);
  assert.equal(first.state, "ready");
  assert.equal(second.state, "ready");
  assert.equal(first.components.micromamba.state, "ready");
  assert.equal(first.components.conda.state, "ready");
  assert.equal(store.list().some((environment) => environment.id === "starter-r"), false);

  const retryFixture = await fixture(context, {
    beforeCommand: (arguments_) => {
      if (arguments_[1] === "create" && failNextCreate) {
        failNextCreate = false;
        throw new Error("temporary bootstrap failure");
      }
    },
  });
  await retryFixture.store.initialize();
  failNextCreate = true;
  await assert.rejects(retryFixture.store.setupManagedEnvironments(), /temporary bootstrap failure/);
  assert.equal(retryFixture.store.setup.state, "failed");
  assert.equal(retryFixture.store.setup.error, "temporary bootstrap failure");
  assert.equal(retryFixture.store.setup.components.micromamba.state, "ready");
  assert.equal(retryFixture.store.setup.components.conda.state, "failed");
  assert.equal(retryFixture.store.setup.components.conda.error, "temporary bootstrap failure");
  assert.match(retryFixture.store.setup.components.conda.action ?? "", /Conda channels or offline cache/);
  const retried = await retryFixture.store.setupManagedEnvironments();
  assert.equal(retried.state, "ready");
  assert.equal(retried.components.micromamba.state, "ready");
  assert.equal(retried.components.conda.state, "ready");
  assert.equal(retried.components.conda.error, null);
});

// The pinned micromamba 2.8.1 connection-refused transcript. libmamba does not
// print an "HTTP 5xx" status for this shape, which is why the classifier has to
// know what the binary really emits.
const micromambaConnectionRefused = () => new Error([
  "critical libmamba Multiple errors occurred:",
  "  Download error (7) Could not connect to server [http://127.0.0.1:9/conda-forge/linux-64/repodata.json]",
  "  Failed to connect to 127.0.0.1 port 9 after 0 ms: Could not connect to server",
].join("\n"));

test("the starter bootstrap retries a pinned-micromamba connection failure on a fresh attempt prefix", async (context) => {
  let creates = 0;
  const { commands, store, timeline } = await fixture(context, {
    beforeCommand: async (arguments_) => {
      if (arguments_[1] !== "create") return;
      creates += 1;
      if (creates === 1) {
        const prefix = arguments_[arguments_.indexOf("--prefix") + 1]!;
        await mkdir(prefix, { recursive: true });
        await writeFile(resolve(prefix, "partial-create.marker"), "partial");
        throw micromambaConnectionRefused();
      }
    },
  });

  await store.initialize();
  const setup = await store.setupManagedEnvironments();

  assert.equal(setup.state, "ready");
  assert.equal(setup.components.conda.state, "ready");
  assert.equal(creates, 2, "the transient create failure is retried once");
  const prefixes = commands
    .filter((command) => command[1] === "create")
    .map((command) => command[command.indexOf("--prefix") + 1]!);
  assert.equal(prefixes.length, 2);
  assert.notEqual(prefixes[0], prefixes[1], "the retry does not write into the failed prefix");
  assert.equal(existsSync(resolve(prefixes[0]!, "partial-create.marker")), false,
    "the failed attempt prefix and its partial contents are cleaned up");
  assert.equal(existsSync(prefixes[1]!), true, "the successful attempt prefix stays");
  assert.deepEqual(
    timeline.filter((job) => job.startsWith("bootstrap-python-attempt-")),
    ["bootstrap-python-attempt-1", "bootstrap-python-attempt-2"],
  );
});

test("the starter bootstrap retries the other network shapes emitted by pinned micromamba", async (context) => {
  const failures = [
    ["HTTP 503", new Error("critical libmamba Multiple errors occurred:\n"
      + "  Transfer finalized, status: 503 [http://127.0.0.1:8765/conda-forge/noarch/repodata.json] 17 bytes")],
    // A mirror that refuses an egress answers 403 with no 5xx in the transcript:
    // observed on a hosted runner fetching TUNA conda-forge (run 48936440082),
    // where the single attempt failed the whole shard before any model call.
    ["HTTP 403 from a mirror", new Error("critical libmamba Multiple errors occurred:\n"
      + "  Transfer finalized, status: 403 [http://127.0.0.1:8765/conda-forge/linux-64/repodata.json] 6315 bytes\n"
      + "  Subdir http://127.0.0.1:8765/conda-forge/linux-64 not loaded!\n (1)")],
    ["curl timeout", new Error("curl (28) Timeout was reached: Connection timed out after 60001 milliseconds\n"
      + "Download error (28) Operation timed out after 60001 milliseconds")],
    ["DNS lookup", new Error("curl (6) Could not resolve host: no-such-host.invalid\n"
      + "Download error (6) Could not resolve host: no-such-host.invalid")],
    ["connection reset", new Error("curl (56) Recv failure: Connection reset by peer\n"
      + "Download error (56) Failure when receiving data from the peer")],
  ] as const;
  for (const [label, failure] of failures) {
    let creates = 0;
    const { store } = await fixture(context, {
      beforeCommand: (arguments_) => {
        if (arguments_[1] !== "create") return;
        creates += 1;
        if (creates === 1) throw failure;
      },
    });
    await store.initialize();
    const setup = await store.setupManagedEnvironments();
    assert.equal(setup.state, "ready", label);
    assert.equal(creates, 2, label);
  }
});

test("the starter bootstrap retries a per-attempt timeout kill but not an output-buffer failure", async (context) => {
  const timeoutKill = Object.assign(new Error("Command failed: micromamba create --yes --prefix /tmp/env\n"
    + "warning libmamba Retrying in 2 seconds\n"), { code: null, killed: true, signal: "SIGTERM" });
  let creates = 0;
  const timedOut = await fixture(context, {
    beforeCommand: (arguments_) => {
      if (arguments_[1] !== "create") return;
      creates += 1;
      if (creates === 1) throw timeoutKill;
    },
  });
  await timedOut.store.initialize();
  assert.equal((await timedOut.store.setupManagedEnvironments()).state, "ready");
  assert.equal(creates, 2, "the command-limit kill gets a fresh attempt");

  creates = 0;
  const bufferFailure = Object.assign(new Error("Command failed: micromamba create --yes --prefix /tmp/env"),
    { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: false, signal: null });
  const overflowed = await fixture(context, {
    beforeCommand: (arguments_) => {
      if (arguments_[1] !== "create") return;
      creates += 1;
      throw bufferFailure;
    },
  });
  await overflowed.store.initialize();
  await assert.rejects(overflowed.store.setupManagedEnvironments(), /ERR_CHILD_PROCESS_STDIO_MAXBUFFER|Command failed/u);
  assert.equal(creates, 1, "an oversized transcript is not retried");
});

test("managed Python starter retries expose redacted bounded attempt diagnostics while installing and clear on ready", async (context) => {
  let creates = 0;
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>((resolveGate) => { releaseSecond = resolveGate; });
  let markSecondStarted!: () => void;
  const secondStarted = new Promise<void>((resolveStarted) => { markSecondStarted = resolveStarted; });
  const secretAddress = "http://user:secret-token@mirror.example.test/conda/repodata.json";
  const firstFailure = new Error(
    "critical libmamba Multiple errors occurred:\n"
    + `  Download error (7) Could not connect to ${secretAddress}\n`
    + "x".repeat(700),
  );
  const { store, timeline } = await fixture(context, {
    beforeCommand: async (arguments_) => {
      if (arguments_[1] !== "create") return;
      creates += 1;
      if (creates === 1) throw firstFailure;
      if (creates === 2) {
        markSecondStarted();
        await secondGate;
      }
    },
  });

  await store.initialize();
  const operation = store.setupManagedEnvironments();
  await secondStarted;
  const during = store.setup;
  assert.equal(during.state, "installing");
  assert.equal(during.phase, "creating-python-base");
  assert.equal(during.components.conda.state, "installing");
  assert.equal(during.components.conda.phase, "creating-python-base");
  assert.deepEqual(
    { attempt: during.components.conda.retry?.attempt, maxAttempts: during.components.conda.retry?.maxAttempts },
    { attempt: 1, maxAttempts: 3 },
  );
  const lastError = during.components.conda.retry?.lastError ?? "";
  assert.ok(lastError.length <= 500, `lastError must stay bounded, got ${lastError.length}`);
  assert.ok(lastError.endsWith("…"));
  assert.match(lastError, /\[network URL omitted\]/u);
  assert.doesNotMatch(lastError, /secret-token|mirror\.example\.test/u);
  assert.match(during.message, /attempt 1\/3/u);
  assert.match(during.message, /\[network URL omitted\]/u);
  assert.match(during.components.conda.message, /attempt 1\/3/u);
  assert.doesNotMatch(during.message, /secret-token/u);
  releaseSecond();

  const ready = await operation;
  assert.equal(ready.state, "ready");
  assert.equal(ready.components.conda.state, "ready");
  assert.equal(ready.components.conda.retry, null);
  assert.equal(ready.components.conda.error, null);
  assert.equal(creates, 2);
  assert.deepEqual(
    timeline.filter((job) => job.startsWith("bootstrap-python-attempt-")),
    ["bootstrap-python-attempt-1", "bootstrap-python-attempt-2"],
  );
});

test("managed Python starter keeps retry diagnostics across three attempts and clears them on terminal failure", async (context) => {
  let creates = 0;
  let releaseSecond!: () => void;
  let releaseThird!: () => void;
  let markSecondStarted!: () => void;
  let markThirdStarted!: () => void;
  const secondGate = new Promise<void>((resolveGate) => { releaseSecond = resolveGate; });
  const thirdGate = new Promise<void>((resolveGate) => { releaseThird = resolveGate; });
  const secondStarted = new Promise<void>((resolveStarted) => { markSecondStarted = resolveStarted; });
  const thirdStarted = new Promise<void>((resolveStarted) => { markThirdStarted = resolveStarted; });
  const { store } = await fixture(context, {
    beforeCommand: async (arguments_) => {
      if (arguments_[1] !== "create") return;
      creates += 1;
      if (creates === 1) throw micromambaConnectionRefused();
      if (creates === 2) {
        markSecondStarted();
        await secondGate;
        throw micromambaConnectionRefused();
      }
      if (creates === 3) {
        markThirdStarted();
        await thirdGate;
        throw micromambaConnectionRefused();
      }
    },
  });

  await store.initialize();
  const operation = store.setupManagedEnvironments();
  await secondStarted;
  assert.equal(store.setup.state, "installing");
  assert.equal(store.setup.components.conda.retry?.attempt, 1);
  assert.match(store.setup.message, /attempt 1\/3/u);
  releaseSecond();
  await thirdStarted;
  assert.equal(store.setup.state, "installing");
  assert.equal(store.setup.components.conda.retry?.attempt, 2);
  assert.match(store.setup.message, /attempt 2\/3/u);
  releaseThird();
  await assert.rejects(operation, /Could not connect to server|Multiple errors/u);
  assert.equal(creates, 3, "the managed starter still gets all three attempts");
  const failed = store.setup;
  assert.equal(failed.state, "failed");
  assert.equal(failed.components.conda.state, "failed");
  assert.equal(failed.components.conda.retry, null);
  assert.match(failed.components.conda.error ?? "", /Could not connect to server/u);
});

test("creating an R task does not report its starter bootstrap retry as managed Python setup progress", async (context) => {
  let trackRetries = false;
  let creates = 0;
  let releaseSecond!: () => void;
  let markSecondStarted!: () => void;
  const secondGate = new Promise<void>((resolveGate) => { releaseSecond = resolveGate; });
  const secondStarted = new Promise<void>((resolveStarted) => { markSecondStarted = resolveStarted; });
  const { store } = await fixture(context, {
    beforeCommand: async (arguments_) => {
      if (!trackRetries || arguments_[1] !== "create") return;
      creates += 1;
      if (creates === 1) throw micromambaConnectionRefused();
      if (creates === 2) {
        markSecondStarted();
        await secondGate;
      }
    },
  });

  await store.initialize();
  assert.equal((await store.setupManagedEnvironments()).state, "ready");
  trackRetries = true;
  const taskOperation = store.createTask("r-task", "r");
  await secondStarted;
  assert.equal(store.setup.state, "ready");
  assert.equal(store.setup.components.conda.state, "ready");
  assert.equal(store.setup.components.conda.retry, null);
  assert.equal(store.setup.message, "Python base environment is ready");
  releaseSecond();
  const task = await taskOperation;
  assert.equal(task.kind, "task");
  assert.equal(task.language, "r");
  assert.equal(store.setup.state, "ready");
  assert.equal(store.setup.components.conda.retry, null);
});

test("the starter bootstrap fails fast on an unsolvable package spec", async (context) => {
  const { commands, store } = await fixture(context, {
    beforeCommand: (arguments_) => {
      if (arguments_[1] !== "create") return;
      throw new Error("PackagesNotFoundError: The following packages are not available from current channels: not-a-real-package");
    },
  });

  await store.initialize();
  await assert.rejects(store.setupManagedEnvironments(), /PackagesNotFoundError/u);

  assert.equal(commands.filter((command) => command[1] === "create").length, 1, "an unsolvable spec is not retried");
  assert.equal(store.setup.state, "failed");
  assert.match(store.setup.components.conda.error ?? "", /PackagesNotFoundError/u);
});

test("micromamba bootstrap failure remains distinct and can be retried", async (context) => {
  const { provisionerPath, store } = await fixture(context);
  await rm(provisionerPath);
  await store.initialize();

  await assert.rejects(store.setupManagedEnvironments(), /provisioner is unavailable/);
  assert.equal(store.setup.components.micromamba.state, "failed");
  assert.match(store.setup.components.micromamba.error ?? "", /provisioner is unavailable/);
  assert.match(store.setup.components.micromamba.action ?? "", /Verify that .*micromamba.* is executable by the Runner user/u);
  assert.match(store.setup.components.micromamba.action ?? "", new RegExp(provisionerPath.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  assert.equal(store.setup.components.conda.state, "not-configured");

  await writeFile(provisionerPath, "#!/bin/sh\nexit 0\n");
  await chmod(provisionerPath, 0o755);
  const retried = await store.setupManagedEnvironments();
  assert.equal(retried.components.micromamba.state, "ready");
  assert.equal(retried.components.conda.state, "ready");
});

test("existing R base and named environments remain available after catalog reload", async (context) => {
  const { provisionerPath, root, store } = await fixture(context);
  await store.initialize();
  await store.setupManagedEnvironments();
  const task = await store.createTask("existing-r-task", "r");

  const reloaded = new EnvironmentStore({
    allowedChannels: ["conda-forge"],
    enabled: true,
    provisionerPath,
    root: resolve(root, "envs"),
    runnerVersion: "test-runner",
  });
  await reloaded.initialize();

  assert.equal(reloaded.setup.state, "ready");
  assert.deepEqual(reloaded.capability.languages, ["python", "r"]);
  assert.deepEqual(
    reloaded.list().map((environment) => environment.id),
    ["starter-python", "starter-r", task.id],
  );
});

test("managed provisioner installation rejects bytes that do not match the pinned release", async (context) => {
  const { root } = await fixture(context);
  const destination = resolve(root, "managed", "micromamba");
  await assert.rejects(
    installManagedMicromamba(destination, async () => new Response("not micromamba", { status: 200 }), "x64", "linux"),
    /expected SHA-256 [a-f0-9]{64}, got [a-f0-9]{64}/u,
  );
});

test("a managed provisioner that is not the pinned release is replaced, not refused forever", async (context) => {
  // A half-finished transfer, a copy seeded for another architecture, or a
  // version this build no longer pins all leave the wrong bytes at the managed
  // path. Refusing to start until a human deletes the file left a machine that
  // could recover itself stuck on "verification failed".
  const { root } = await fixture(context);
  const managedRoot = resolve(root, "managed-envs");
  const managedPath = resolve(managedRoot, "bin", "micromamba");
  await mkdir(resolve(managedRoot, "bin"), { recursive: true });
  await writeFile(managedPath, "an interrupted transfer");
  await chmod(managedPath, 0o700);

  const installs: string[] = [];
  const store = new EnvironmentStore({
    allowedChannels: ["conda-forge"],
    enabled: true,
    root: managedRoot,
    runnerVersion: "test-runner",
  }, async () => "", async (destination) => {
    installs.push(destination);
    await writeFile(destination, "#!/bin/sh\nexit 0\n");
    await chmod(destination, 0o700);
  });
  await store.initialize();
  await store.setupManagedEnvironments().catch(() => undefined);

  assert.deepEqual(installs, [managedPath], "the wrong file is replaced by a fresh install");
  assert.equal(await readFile(managedPath, "utf8"), "#!/bin/sh\nexit 0\n");
  assert.equal(store.setup.components.micromamba.state, "ready");
});

test("a provisioner download retries a connect timeout and still reaches micromamba ready", async (context) => {
  const base = await fixture(context);
  const fixtureBytes = Buffer.from("#!/bin/sh\n# retried provisioner\nexit 0\n");
  const release = {
    url: "https://release.example.test/micromamba-linux-64",
    sha256: createHash("sha256").update(fixtureBytes).digest("hex"),
    version: "test",
  };
  const connectTimeout = () => Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
  });
  let attempts = 0;
  const fetcher: typeof fetch = async () => {
    attempts += 1;
    if (attempts < 4) throw connectTimeout();
    return new Response(fixtureBytes, { status: 200 });
  };
  const setupRoot = resolve(base.root, "retrying-envs");
  const managedPath = resolve(setupRoot, "bin", "micromamba");
  const store = new EnvironmentStore({
    allowedChannels: ["conda-forge"],
    enabled: true,
    root: setupRoot,
    runnerVersion: "test-runner",
  }, (provisionerPath, arguments_, jobId, environment) => base.executor(
    provisionerPath === managedPath ? base.provisionerPath : provisionerPath,
    arguments_,
    jobId,
    environment,
  ), (destination) => installManagedProvisioner(destination, release, fetcher, {
    attempts: 4,
    baseDelayMs: 0,
  }));

  await store.initialize();
  await store.setupManagedEnvironments();

  assert.equal(attempts, 4, "three transient failures are retried until the download succeeds");
  assert.equal(store.setup.components.micromamba.state, "ready");
  assert.equal(store.setup.state, "ready");
  assert.equal(await readFile(managedPath, "utf8"), fixtureBytes.toString());
});

test("the production installManagedMicromamba entry point retries a transient timeout", async (context) => {
  const { root } = await fixture(context);
  const destination = resolve(root, "production-entry", "micromamba");
  const fixtureBytes = Buffer.from("#!/bin/sh\n# production entry\nexit 0\n");
  // The pinned release hash is a real file's hash, so a portable test cannot
  // conjure bytes for it. Point the manifest at the fixture bytes for this one
  // call, restore it afterwards, and still drive the production entry point.
  const release = MANAGED_MICROMAMBA_ARCHITECTURE_RELEASES.x64;
  const pinnedSha256 = release.sha256;
  release.sha256 = createHash("sha256").update(fixtureBytes).digest("hex");
  let attempts = 0;
  try {
    await installManagedMicromamba(destination, async () => {
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
        });
      }
      return new Response(fixtureBytes, { status: 200 });
    }, "x64", "linux");
  } finally {
    release.sha256 = pinnedSha256;
  }

  assert.equal(attempts, 2, "one transient failure costs one retry at the production entry point");
  assert.equal(await readFile(destination, "utf8"), fixtureBytes.toString());
});

test("a permanent provisioner failure is not retried", async (context) => {
  const { root } = await fixture(context);
  const destination = resolve(root, "not-retried", "micromamba");

  let attempts = 0;
  await assert.rejects(
    installManagedMicromamba(destination, async () => {
      attempts += 1;
      return new Response("missing", { status: 404 });
    }, "x64", "linux"),
    (error: ManagedProvisionerError) => {
      assert.equal(error.failure, "download");
      assert.match(error.message, /HTTP 404/u);
      return true;
    },
  );
  assert.equal(attempts, 1, "a 404 is a permanent answer, not a transient one");

  attempts = 0;
  await assert.rejects(
    installManagedMicromamba(destination, async () => {
      attempts += 1;
      return new Response("not micromamba", { status: 200 });
    }, "x64", "linux"),
    /expected SHA-256 [a-f0-9]{64}, got [a-f0-9]{64}/u,
  );
  assert.equal(attempts, 1, "a checksum mismatch is a permanent answer, not a transient one");
});

test("a provisioner write failure is not retried", async (context) => {
  const { root } = await fixture(context);
  const blockedParent = resolve(root, "blocked-parent");
  const fixtureBytes = Buffer.from("provisioner bytes");
  await writeFile(blockedParent, "not a directory");
  let attempts = 0;
  await assert.rejects(
    installManagedProvisioner(resolve(blockedParent, "micromamba"), {
      url: "https://release.example.test/micromamba-linux-64",
      sha256: createHash("sha256").update(fixtureBytes).digest("hex"),
    }, async () => {
      attempts += 1;
      return new Response(fixtureBytes, { status: 200 });
    }, { attempts: 4, baseDelayMs: 0 }),
    (error: ManagedProvisionerError) => {
      assert.equal(error.failure, "write");
      assert.match(error.message, /could not be written/u);
      return true;
    },
  );
  assert.equal(attempts, 1, "an unwritable destination is a permanent answer, not a transient one");
});

test("Rate limits and server errors are retried with the same reported status", async (context) => {
  const { root } = await fixture(context);
  const release = managedMicromambaRelease("x64", "linux");
  for (const status of [429, 503]) {
    let attempts = 0;
    await assert.rejects(
      installManagedProvisioner(resolve(root, `status-${status}`, "micromamba"), release, async () => {
        attempts += 1;
        return new Response("busy", { status });
      }, { attempts: 4, baseDelayMs: 0 }),
      (error: ManagedProvisionerError) => {
        assert.equal(error.failure, "download");
        assert.match(error.message, new RegExp(`HTTP ${status}`, "u"));
        return true;
      },
    );
    assert.equal(attempts, 4, `HTTP ${status} consumes the bounded retry budget`);
  }
});

test("a provisioner install says which step failed and why", async (context) => {
  const { root } = await fixture(context);
  const destination = resolve(root, "diagnosable", "micromamba");

  // An isolated machine: the release host does not resolve. Node reports every
  // transport failure as "fetch failed" and hides the reason in `cause`, which
  // is what made an unreachable host indistinguishable from a broken proxy.
  const unreachable = Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("getaddrinfo ENOTFOUND example.invalid"), { code: "ENOTFOUND" }),
  });
  await assert.rejects(
    installManagedMicromamba(destination, async () => { throw unreachable; }, "x64", "linux"),
    (error: ManagedProvisionerError) => {
      assert.equal(error.failure, "download");
      assert.match(error.message, /Could not download the micromamba provisioner from https:\/\/[^ ]+micromamba-linux-64/u);
      assert.match(error.message, /ENOTFOUND/u);
      assert.equal(error.cause, unreachable, "the original error stays reachable for logs");
      return true;
    },
  );

  let serverAttempts = 0;
  await assert.rejects(
    installManagedProvisioner(destination, managedMicromambaRelease("x64", "linux"), async () => {
      serverAttempts += 1;
      return new Response("nope", { status: 502 });
    }, { attempts: 4, baseDelayMs: 0 }),
    (error: ManagedProvisionerError) => {
      assert.equal(error.failure, "download");
      assert.match(error.message, /HTTP 502/u);
      return true;
    },
  );
  assert.equal(serverAttempts, 4, "an HTTP 5xx is retried before its reason is reported");

  await assert.rejects(
    installManagedMicromamba(destination, async () => new Response("not micromamba", { status: 200 }), "x64", "linux"),
    (error: ManagedProvisionerError) => {
      assert.equal(error.failure, "verify", "a mirror serving the wrong bytes is not a network problem");
      assert.match(error.message, /expected SHA-256 [a-f0-9]{64}, got [a-f0-9]{64}/u);
      return true;
    },
  );
});

test("a fetch failure is described by its cause, not by the word it always prints", () => {
  assert.match(describeFetchFailure(Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:443"), { code: "ECONNREFUSED" }),
  })), /ECONNREFUSED/u);
  // A timeout is the one case where the chain has no code worth printing.
  assert.match(describeFetchFailure(Object.assign(new Error("aborted"), { name: "AbortError" })), /timed out after 120s/u);
  // Self-referencing causes must not spin.
  const looping = new Error("looping") as Error & { cause?: unknown };
  looping.cause = looping;
  assert.equal(describeFetchFailure(looping), "looping");
  assert.equal(describeFetchFailure(new TypeError("fetch failed")), "the connection failed");
});

test("an installation behind a mirror can move the release host without losing the checksum", async (context) => {
  const { root } = await fixture(context);
  assert.equal(
    managedMicromambaRelease("x64", "linux", { SCIENCE_AGENT_MICROMAMBA_BASE_URL: "https://mirror.internal/micromamba/2.8.1-0/" }).url,
    "https://mirror.internal/micromamba/2.8.1-0/micromamba-linux-64",
  );
  assert.equal(managedMicromambaBaseUrl({}), "https://github.com/mamba-org/micromamba-releases/releases/download/2.8.1-0");
  assert.equal(managedMicromambaBaseUrl({ SCIENCE_AGENT_MICROMAMBA_BASE_URL: "  " }), managedMicromambaBaseUrl({}));
  // The mirror decides where the bytes come from, never what they may be.
  const pinned = managedMicromambaRelease("x64", "linux");
  await assert.rejects(
    installManagedMicromamba(resolve(root, "mirrored", "micromamba"),
      async () => new Response("mirror served something else", { status: 200 }), "x64", "linux"),
    (error: ManagedProvisionerError) => {
      assert.equal(error.failure, "verify");
      assert.match(error.message, new RegExp(pinned.sha256, "u"));
      return true;
    },
  );
});

test("managed provisioner selects pinned Linux and macOS releases", async (context) => {
  const { root } = await fixture(context);
  const x64 = managedMicromambaRelease("x64", "linux");
  assert.equal(x64.filename, "micromamba-linux-64");
  assert.equal(x64.dockerArch, "amd64");
  assert.equal(x64.packageArch, "x86_64");
  assert.equal(x64.url, "https://github.com/mamba-org/micromamba-releases/releases/download/2.8.1-0/micromamba-linux-64");
  assert.equal(x64.sha256, "9689782d863c05a1bf5d2d371ba527104e7a4eb4310c1637d8653b751aed9c82");

  const arm64 = managedMicromambaRelease("arm64", "linux");
  assert.equal(arm64.filename, "micromamba-linux-aarch64");
  assert.equal(arm64.dockerArch, "arm64");
  assert.equal(arm64.packageArch, "aarch64");
  assert.equal(arm64.url, "https://github.com/mamba-org/micromamba-releases/releases/download/2.8.1-0/micromamba-linux-aarch64");
  assert.equal(arm64.sha256, "e5ba23b5945aa49dfd11022e592a510d2686a8feee810e00140b73c9fdf0ba2a");

  const macArm64 = managedMicromambaRelease("arm64", "darwin");
  assert.equal(macArm64.filename, "micromamba-osx-arm64");
  assert.equal(macArm64.packageArch, "osx-arm64");
  assert.equal(macArm64.sha256, "de71a646b73af92dd663e6ddc78993a6a4d47ea28b5d8908c3cc2b9c3077e528");

  const macX64 = managedMicromambaRelease("x64", "darwin");
  assert.equal(macX64.filename, "micromamba-osx-64");
  assert.equal(macX64.packageArch, "osx-64");
  assert.equal(macX64.sha256, "b2bd613791c0a524883d7cb66505d630bf15badd1f492bc93ba78550a3a1a94b");

  // [windows-desktop] win32 is a supported managed platform .
  const winX64 = managedMicromambaRelease("x64", "win32");
  assert.equal(winX64.filename, "micromamba-win-64");
  assert.equal(winX64.packageArch, "win-64");
  assert.equal(winX64.url, "https://github.com/mamba-org/micromamba-releases/releases/download/2.8.1-0/micromamba-win-64");
  assert.equal(winX64.sha256, "8a51f88ec02600488ea20c3acd93fbd4da6c0f03fc499aa53fd234c6749b94b0");

  assert.throws(() => managedMicromambaRelease("riscv64", "linux"), /unavailable for architecture riscv64/);
  assert.throws(() => managedMicromambaRelease("arm64", "win32"), /unavailable for architecture arm64/);
  assert.throws(() => managedMicromambaRelease("x64", "freebsd"), /unavailable for platform freebsd/);

  const requestedUrls: string[] = [];
  await assert.rejects(
    installManagedMicromamba(
      resolve(root, "managed-arm64", "micromamba"),
      async (input) => {
        requestedUrls.push(input.toString());
        return new Response("not micromamba", { status: 200 });
      },
      "arm64",
      "linux",
    ),
    /expected SHA-256 [a-f0-9]{64}, got [a-f0-9]{64}/u,
  );
  assert.deepEqual(requestedUrls, [arm64.url]);
});


test("runtime pip defaults to the configured mirror and explicit sources still win", async (context) => {
  const old = process.env.SCIENCE_AGENT_PYPI_INDEX;
  process.env.SCIENCE_AGENT_PYPI_INDEX = "https://pypi.tuna.tsinghua.edu.cn/simple";
  context.after(() => { if (old === undefined) delete process.env.SCIENCE_AGENT_PYPI_INDEX; else process.env.SCIENCE_AGENT_PYPI_INDEX = old; });
  const { store, executions } = await fixture(context);
  await store.initialize(); await store.setupManagedEnvironments();
  const task = await store.createTask("mirror-test", "python");
  const mirrored = await store.install(task.id, ["openpyxl"], undefined, "pip");
  assert.deepEqual(mirrored.channels, [process.env.SCIENCE_AGENT_PYPI_INDEX]);
  const explicit = await store.install(task.id, ["statsmodels"], undefined, "pip", undefined, "https://mirrors.aliyun.com/pypi/simple/");
  assert.deepEqual(explicit.channels, ["https://mirrors.aliyun.com/pypi/simple"]);
  assert.ok(executions.filter(e => e.arguments.includes("pip")).every(e => e.environment?.PIP_DEFAULT_TIMEOUT === "20"));
});

test("an unresponsive external environment command is terminated within its bounded wait", async () => {
  await assert.rejects(executeEnvironmentCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], process.env, 50),
    (error: any) => error.killed === true && error.signal === "SIGTERM");
});

test("a SOCKS-routed pip install first provisions PySocks into a task environment cloned without it", async (context) => {
  const { commands, installed, store, timeline } = await fixture(context);
  await store.initialize(); await store.setupManagedEnvironments();
  // The task was cloned before pysocks entered the starter contract: remove
  // it from the recorded starter revision so the clone carries no pysocks
  // (the fake provisioner's clone copies the source's recorded packages).
  removeRecordedPackage(installed, "starter-python", "pysocks");
  const task = await store.createTask("socks-pip", "python");
  // The first SOCKS-routed pip install must provision the dependency first.
  await store.withNetworkProxy({ mode: "url", url: "socks5://proxy.example.test:1080" },
    () => store.install(task.id, ["openpyxl"], undefined, "pip"));
  const socksDep = commands.find(command => command[1] === "install" && command.some(argument => argument.startsWith("pysocks")));
  assert.ok(socksDep, "expected a PySocks provisioning command before pip ran");
  const depIndex = timeline.findIndex(job => job.startsWith("socks-dep-"));
  const pipIndex = timeline.findIndex(job => job.startsWith("pip-"));
  assert.ok(depIndex >= 0 && pipIndex > depIndex, `PySocks is provisioned before pip runs (timeline: ${timeline.join(" | ")})`);
});

test("a direct-routed pip install skips the PySocks probe entirely", async (context) => {
  const { store, timeline } = await fixture(context);
  await store.initialize(); await store.setupManagedEnvironments();
  const task = await store.createTask("direct-pip", "python");
  await store.install(task.id, ["openpyxl"], undefined, "pip");
  assert.ok(timeline.every(job => !job.startsWith("socks-dep-") && !job.startsWith("socks-probe-")));
});

test("an offline starter-package upgrade failure no longer fails the whole setup", async (context) => {
  // initialize() only upgrades a *persisted* starter, so bootstrap one first
  // with a working executor, then reopen the same root with an executor whose
  // upgrade command fails (an offline cache missing the newly contracted
  // package) — the second initialize must stay ready and show the skip.
  const root = resolve(process.cwd(), ".tmp", `environment-store-offline-${process.pid}-${Date.now()}`);
  await mkdir(resolve(root, "envs"), { recursive: true });
  context.after(() => rm(root, { force: true, recursive: true }));

  const bootstrap = await fixture(context, { root });
  await bootstrap.store.initialize();
  await bootstrap.store.setupManagedEnvironments();
  // The first store must have reached a ready starter before the reopen.
  assert.equal(bootstrap.store.setup.state, "ready");

  // Drop pysocks from the recorded revision so the starter contract reads as
  // missing it and the reopened store attempts the (failing) upgrade.
  const catalogPath = resolve(root, "envs", "catalog.json");
  const persisted = JSON.parse(await readFile(catalogPath, "utf8"));
  const starter = persisted.environments.find((environment: { id: string }) => environment.id === "starter-python");
  const revision = persisted.revisions.find((revision: { id: string }) => revision.id === starter.currentRevisionId);
  revision.packages = revision.packages.filter((specification: string) => !specification.startsWith("pysocks"));
  await writeFile(catalogPath, JSON.stringify(persisted));

  const { commands, store } = await fixture(context, {
    beforeCommand: (arguments_) => {
      // The upgrade install targets the starter prefix with the missing
      // package; jobId is not part of the arguments the executor sees.
      if (arguments_[1] === "install" && arguments_.some((argument) => argument.startsWith("pysocks"))) throw new Error("offline cache is missing pysocks");
    },
    root,
  });
  await store.initialize();
  const setup = store.setup;
  assert.equal(setup.state, "ready");
  assert.match(setup.message, /Starter package upgrade skipped: offline cache is missing pysocks/);
  assert.ok(store.capability.available);
  assert.ok(commands.some((command) => command[1] === "install" && command.some((argument) => argument.startsWith("pysocks"))));
});

// --- External environments (#2252, PR1) ---------------------------------

async function externalEnvironmentFixture(context: { after: (callback: () => Promise<void>) => void }, version = "3.12.4") {
  const root = resolve(process.cwd(), ".tmp", `external-store-${process.pid}-${Date.now()}-${Math.random()}`);
  const prefix = resolve(root, "envs", "sci");
  await mkdir(resolve(prefix, "bin"), { recursive: true });
  const interpreter = resolve(prefix, "bin", "python");
  await writeFile(interpreter, [
    "#!/bin/sh",
    "case \"$*\" in",
    "  *\"import socks\"*) exit 1 ;;",
    "  *\"fail-pip\"*) echo \"pip broke\" >&2; exit 1 ;;",
    `  *"-m pip"*) printf '%s\\n' "$*" >> ${JSON.stringify(resolve(root, "interpreter.log"))}; env >> ${JSON.stringify(resolve(root, "pip-env.log"))}; exit 0 ;;`,
    "  *\"print('ok')\"*) echo ok ;;",
    `  *) if [ -e ${JSON.stringify(resolve(root, "inventory-fail"))} ]; then echo "inventory broke" >&2; exit 1; fi; if [ -n "$SCIENCE_AGENT_RUNNER_TOKEN" ]; then env >> ${JSON.stringify(resolve(root, "inventory-env.log"))}; fi; printf '%s\\n' '${JSON.stringify({
      version,
      platform: "linux",
      machine: "x86_64",
      executable: interpreter,
      packages: [{ name: "numpy", version: "1.26.0" }],
    })}' ;;`,
    "esac",
    "",
  ].join("\n"));
  await chmod(interpreter, 0o755);
  await writeFile(resolve(prefix, "pyvenv.cfg"), "home = /usr/bin\n");
  await mkdir(resolve(root, "scientific-envs"), { recursive: true });
  context.after(() => rm(root, { force: true, recursive: true }));
  return { interpreter, prefix, root, storeRoot: resolve(root, "scientific-envs") };
}

function externalStore(root: string, platform = "linux", overrides: Partial<EnvironmentStoreConfig> = {}): EnvironmentStore {
  return new EnvironmentStore({
    allowedChannels: ["conda-forge"],
    bwrapPath: process.env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap",
    enabled: true,
    ...overrides,
    platform,
    root,
    runnerVersion: "test",
  });
}

test("an external environment is usable while the managed starter is not ready", async (context) => {
  const fixture = await externalEnvironmentFixture(context);
  const store = externalStore(fixture.storeRoot);
  await store.initialize();
  assert.equal(store.capability.available, false, "managed setup has not run");

  const environment = await store.createExternal({ interpreterPath: fixture.interpreter, name: "sci" });
  assert.equal(environment.kind, "external");
  assert.equal(environment.language, "python");
  assert.equal(environment.status, "ready");
  assert.equal(environment.external?.interpreterPath, fixture.interpreter);
  assert.equal(environment.external?.prefixPath, fixture.prefix);
  assert.equal(environment.external?.pythonVersion, "3.12.4");
  assert.equal(environment.external?.installAuthorized, false);
  assert.equal(environment.external?.validation.packages[0]?.name, "numpy");
  assert.equal(store.listAll().some((candidate) => candidate.id === environment.id), true);
  assert.equal(store.getEnvironment(environment.id)?.kind, "external");
  assert.equal(store.isExternalEnvironment(environment.id), true);

  const runtime = store.resolveRuntime(environment.currentRevisionId, "python");
  assert.equal(runtime.interpreterPath, fixture.interpreter);
  assert.equal(runtime.prefixPath, fixture.prefix);
  assert.equal(runtime.revision.provisioner, "external");
  assert.equal(runtime.revision.id, environment.currentRevisionId);
  assert.equal(store.getRevision(environment.currentRevisionId)?.environmentId, environment.id);
  assert.throws(() => store.resolveRuntime(environment.currentRevisionId, "r"), /Python-only/);

  const throughLease = await store.withRuntime(environment.id, async (leased) => leased.prefixPath);
  assert.equal(throughLease, fixture.prefix);

  const revision = store.listRevisions().find((candidate) => candidate.id === environment.currentRevisionId);
  assert.equal(revision?.provisioner, "external");
  assert.equal(revision?.environmentId, environment.id);
  const snapshot = await store.snapshotBytes(environment.currentRevisionId);
  assert.equal(createHash("sha256").update(snapshot).digest("hex"), revision?.snapshot.hash);
});

test("external environments persist across a Runner restart", async (context) => {
  const fixture = await externalEnvironmentFixture(context);
  const first = externalStore(fixture.storeRoot);
  await first.initialize();
  const created = await first.createExternal({ interpreterPath: fixture.interpreter, name: "sci" });

  const second = externalStore(fixture.storeRoot);
  await second.initialize();
  const loaded = second.listExternal();
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0]?.id, created.id);
  assert.equal(loaded[0]?.external?.interpreterPath, fixture.interpreter);

  const runtime = await second.withRuntime(created.id, async (leased) => leased.interpreterPath);
  assert.equal(runtime, fixture.interpreter);
});

test("external environments reject duplicate paths and names", async (context) => {
  const fixture = await externalEnvironmentFixture(context);
  const other = await externalEnvironmentFixture(context);
  const store = externalStore(fixture.storeRoot);
  await store.initialize();
  await store.createExternal({ interpreterPath: fixture.interpreter, name: "sci" });
  await assert.rejects(
    () => store.createExternal({ interpreterPath: fixture.interpreter, name: "sci-copy" }),
    { code: "ENVIRONMENT_ALREADY_REGISTERED" },
  );
  await assert.rejects(
    () => store.createExternal({ interpreterPath: other.interpreter, name: "sci" }),
    { code: "ENVIRONMENT_NAME_TAKEN" },
  );
});

test("deleting an external environment removes only the record", async (context) => {
  const fixture = await externalEnvironmentFixture(context);
  const store = externalStore(fixture.storeRoot);
  await store.initialize();
  const environment = await store.createExternal({ interpreterPath: fixture.interpreter, name: "sci" });
  const marker = resolve(fixture.prefix, "marker.txt");
  await writeFile(marker, "keep me\n");

  await store.deleteExternal(environment.id);
  assert.equal(store.isExternalEnvironment(environment.id), false);
  assert.equal(existsSync(marker), true, "the user's environment is untouched");
  assert.equal(existsSync(fixture.interpreter), true);
  await assert.rejects(() => store.deleteExternal(environment.id), /Unknown external environment/);
});

test("external environments are refused on platforms this release does not support", async (context) => {
  const fixture = await externalEnvironmentFixture(context);
  const store = externalStore(fixture.storeRoot, "aix");
  await store.initialize();
  assert.equal(store.externalCapability.supported, false);
  assert.match(store.externalCapability.reason ?? "", /not supported/);
  await assert.rejects(
    () => store.createExternal({ interpreterPath: fixture.interpreter, name: "sci" }),
    /not supported/,
  );
});

test("an authorized external install records the revision and audit", async (context) => {
  const fixture = await externalEnvironmentFixture(context);
  const store = externalStore(fixture.storeRoot);
  await store.initialize();
  const environment = await store.createExternal({ interpreterPath: fixture.interpreter, name: "sci" });
  await store.setExternalInstallAuthorization(environment.id, true);
  const revision = await store.install(environment.id, ["numpy"], undefined, "pip");
  assert.match(revision.id, /^external-rev-/u);
  const saved = store.getEnvironment(environment.id)!;
  assert.equal(saved.currentRevisionId, revision.id);
  assert.equal(saved.external?.installAudit?.length, 1);
  assert.deepEqual(saved.external?.installAudit?.[0]?.packages, ["numpy"]);
});

test("an external pip child does not inherit Runner credentials", async (context) => {
  const previous = process.env.SCIENCE_AGENT_RUNNER_TOKEN;
  process.env.SCIENCE_AGENT_RUNNER_TOKEN = "runner-secret-sentinel";
  context.after(() => {
    if (previous === undefined) delete process.env.SCIENCE_AGENT_RUNNER_TOKEN;
    else process.env.SCIENCE_AGENT_RUNNER_TOKEN = previous;
  });
  const fixture = await externalEnvironmentFixture(context);
  const store = externalStore(fixture.storeRoot);
  await store.initialize();
  const environment = await store.createExternal({ interpreterPath: fixture.interpreter, name: "sci" });
  await store.setExternalInstallAuthorization(environment.id, true);
  await store.install(environment.id, ["numpy"], undefined, "pip");

  const dumped = await readFile(resolve(fixture.root, "pip-env.log"), "utf8");
  assert.doesNotMatch(dumped, /runner-secret-sentinel/u);
  assert.match(dumped, /^PIP_DEFAULT_TIMEOUT=20$/mu);
  assert.match(dumped, /^PATH=/mu);
  assert.equal(existsSync(resolve(fixture.root, "inventory-env.log")), false,
    "the post-install inventory probe must not see Runner credentials either");
});

test("an external install with an offline cache passes --no-index --find-links", async (context) => {
  const fixture = await externalEnvironmentFixture(context);
  const cache = resolve(fixture.root, "wheel-cache");
  await mkdir(cache, { recursive: true });
  const store = externalStore(fixture.storeRoot, "linux", { packageCacheDir: cache });
  await store.initialize();
  const environment = await store.createExternal({ interpreterPath: fixture.interpreter, name: "sci" });
  await store.setExternalInstallAuthorization(environment.id, true);
  await store.install(environment.id, ["numpy"], undefined, "pip");

  const log = (await readFile(resolve(fixture.root, "interpreter.log"), "utf8")).trim();
  assert.match(log, new RegExp(`--no-index --find-links ${cache}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "u"));
  assert.doesNotMatch(log, /--index-url/u);
});

test("external install authorization and manager are coded for the API boundary", async (context) => {
  const fixture = await externalEnvironmentFixture(context);
  const store = externalStore(fixture.storeRoot);
  await store.initialize();
  const environment = await store.createExternal({ interpreterPath: fixture.interpreter, name: "sci" });

  await assert.rejects(
    () => store.install(environment.id, ["numpy"], undefined, "pip"),
    { code: "ENVIRONMENT_NOT_AUTHORIZED" },
  );
  await store.setExternalInstallAuthorization(environment.id, true);
  await assert.rejects(
    () => store.install(environment.id, ["numpy"], undefined, "conda"),
    { code: "ENVIRONMENT_PIP_ONLY" },
  );
});

test("a failed external pip install records an audit entry with the error", async (context) => {
  const fixture = await externalEnvironmentFixture(context);
  const store = externalStore(fixture.storeRoot);
  await store.initialize();
  const environment = await store.createExternal({ interpreterPath: fixture.interpreter, name: "sci" });
  await store.setExternalInstallAuthorization(environment.id, true);

  await assert.rejects(
    () => store.install(environment.id, ["fail-pip"], undefined, "pip"),
    { code: "ENVIRONMENT_INSTALL_FAILED" },
  );
  const audit = store.getEnvironment(environment.id)?.external?.installAudit?.at(-1);
  assert.deepEqual(audit?.packages, ["fail-pip"]);
  assert.match(audit?.error ?? "", /pip broke/u);
  assert.deepEqual(audit?.after, []);
});

test("a post-install inventory failure has its own code", async (context) => {
  const fixture = await externalEnvironmentFixture(context);
  const store = externalStore(fixture.storeRoot);
  await store.initialize();
  const environment = await store.createExternal({ interpreterPath: fixture.interpreter, name: "sci" });
  await store.setExternalInstallAuthorization(environment.id, true);
  await writeFile(resolve(fixture.root, "inventory-fail"), "");

  await assert.rejects(
    () => store.install(environment.id, ["numpy"], undefined, "pip"),
    { code: "ENVIRONMENT_INVENTORY_FAILED" },
  );
  const audit = store.getEnvironment(environment.id)?.external?.installAudit?.at(-1);
  assert.deepEqual(audit?.packages, ["numpy"]);
  assert.match(audit?.error ?? "", /inventory broke/u);
  assert.deepEqual(audit?.after, []);
});

test("a SOCKS-routed external install without PySocks is refused before pip runs", async (context) => {
  const fixture = await externalEnvironmentFixture(context);
  const store = externalStore(fixture.storeRoot);
  await store.initialize();
  const environment = await store.createExternal({ interpreterPath: fixture.interpreter, name: "sci" });
  await store.setExternalInstallAuthorization(environment.id, true);

  await assert.rejects(
    () => store.withNetworkProxy({ mode: "url", url: "socks5://proxy.example.test:1080" },
      () => store.install(environment.id, ["numpy"], undefined, "pip")),
    /SOCKS proxy until PySocks is installed/u,
  );
  assert.equal(existsSync(resolve(fixture.root, "interpreter.log")), false,
    "pip must not run: it cannot reach the index over SOCKS without PySocks");
  assert.equal(store.getEnvironment(environment.id)?.external?.installAudit?.length ?? 0, 0);
});

test("a failed authorization save restores the previous authorization", async (context) => {
  const fixture = await externalEnvironmentFixture(context);
  const store = externalStore(fixture.storeRoot);
  await store.initialize();
  const environment = await store.createExternal({ interpreterPath: fixture.interpreter, name: "sci" });
  // Make the catalog write fail: the atomic rename cannot replace a directory.
  const catalog = resolve(fixture.storeRoot, "external-environments.json");
  await rm(catalog, { force: true });
  await mkdir(catalog);

  await assert.rejects(() => store.setExternalInstallAuthorization(environment.id, true));
  const listed = store.listExternal()[0]!;
  assert.equal(listed.external?.installAuthorized, false);
  assert.equal(listed.updatedAt, environment.updatedAt);
});

test("Windows reports external environments without requiring a sandbox", async (context) => {
  const fixture = await externalEnvironmentFixture(context);
  const store = new EnvironmentStore({
    allowedChannels: ["conda-forge"],
    enabled: true,
    platform: "win32",
    root: fixture.storeRoot,
    runnerVersion: "test",
  });
  await store.initialize();
  assert.deepEqual(store.externalCapability, { readOnlyEnforced: false, supported: true });
});

test("macOS requires seatbelt (sandbox-exec) before advertising external environments", async (context) => {
  const fixture = await externalEnvironmentFixture(context);
  const missing = new EnvironmentStore({
    allowedChannels: ["conda-forge"],
    enabled: true,
    platform: "darwin",
    root: fixture.storeRoot,
    runnerVersion: "test",
    seatbeltPath: resolve(fixture.root, "missing-sandbox-exec"),
  });
  await missing.initialize();
  assert.equal(missing.externalCapability.supported, false);
  assert.match(missing.externalCapability.reason ?? "", /seatbelt/u);

  const seatbelt = resolve(fixture.root, "sandbox-exec");
  await writeFile(seatbelt, "#!/bin/sh\n");
  await chmod(seatbelt, 0o755);
  const store = new EnvironmentStore({
    allowedChannels: ["conda-forge"],
    enabled: true,
    platform: "darwin",
    root: fixture.storeRoot,
    runnerVersion: "test",
    seatbeltPath: seatbelt,
  });
  await store.initialize();
  assert.deepEqual(store.externalCapability, { readOnlyEnforced: true, supported: true });
});

test("a store using the direct-execution provider does not advertise external environments", async (context) => {
  const fixture = await externalEnvironmentFixture(context);
  const seatbelt = resolve(fixture.root, "sandbox-exec");
  await writeFile(seatbelt, "#!/bin/sh\n");
  await chmod(seatbelt, 0o755);
  const store = new EnvironmentStore({
    allowedChannels: ["conda-forge"],
    enabled: true,
    platform: "darwin",
    root: fixture.storeRoot,
    runnerVersion: "test",
    sandboxProvider: "none",
    seatbeltPath: seatbelt,
  });
  await store.initialize();
  assert.equal(store.externalCapability.supported, false);
  assert.match(store.externalCapability.reason ?? "", /sandbox provider|direct execution/u);
});

test("an external environment below the recommended Python is saved with a warning", async (context) => {
  const fixture = await externalEnvironmentFixture(context, "3.11.9");
  const store = externalStore(fixture.storeRoot);
  await store.initialize();
  const environment = await store.createExternal({ interpreterPath: fixture.interpreter, name: "sci" });
  assert.equal(environment.external?.validation.status, "warning");
  assert.match(environment.external?.validation.warning ?? "", /below the recommended 3\.12/);
});

test("external environments refuse a Runner without a usable bubblewrap", async (context) => {
  const fixture = await externalEnvironmentFixture(context);
  const store = new EnvironmentStore({
    allowedChannels: [],
    bwrapPath: resolve(fixture.root, "missing-bwrap"),
    enabled: true,
    platform: "linux",
    root: fixture.storeRoot,
    runnerVersion: "test",
  });
  await store.initialize();
  assert.equal(store.externalCapability.supported, false);
  assert.equal(store.externalCapability.readOnlyEnforced, false);
  assert.match(store.externalCapability.reason ?? "", /bubblewrap/);
  await assert.rejects(
    () => store.createExternal({ interpreterPath: fixture.interpreter, name: "sci" }),
    /bubblewrap/,
  );
});

test("an external environment whose interpreter disappeared reports stale, not ready", async (context) => {
  const fixture = await externalEnvironmentFixture(context);
  const store = externalStore(fixture.storeRoot);
  await store.initialize();
  const environment = await store.createExternal({ interpreterPath: fixture.interpreter, name: "sci" });
  await rm(fixture.interpreter, { force: true });
  await assert.rejects(
    () => store.withRuntime(environment.id, async () => "unreachable"),
    /stale: .*missing or not executable/,
  );
});

test("concurrent external creates with the same name leave exactly one record", async (context) => {
  const first = await externalEnvironmentFixture(context);
  const second = await externalEnvironmentFixture(context);
  const store = externalStore(first.storeRoot);
  await store.initialize();
  const results = await Promise.allSettled([
    store.createExternal({ interpreterPath: first.interpreter, name: "sci" }),
    store.createExternal({ interpreterPath: second.interpreter, name: "sci" }),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
  assert.equal(store.listExternal().length, 1);
  assert.equal(store.listExternal()[0]?.name, "sci");
});

test("an external record can still be deleted after the Runner loses bubblewrap", async (context) => {
  const fixture = await externalEnvironmentFixture(context);
  const store = externalStore(fixture.storeRoot);
  await store.initialize();
  const environment = await store.createExternal({ interpreterPath: fixture.interpreter, name: "sci" });

  // A restart without a usable bwrap must not make the record impossible to remove.
  const restarted = new EnvironmentStore({
    allowedChannels: [],
    bwrapPath: resolve(fixture.root, "missing-bwrap"),
    enabled: true,
    platform: "linux",
    root: fixture.storeRoot,
    runnerVersion: "test",
  });
  await restarted.initialize();
  assert.equal(restarted.externalCapability.supported, false);
  assert.equal(restarted.listExternal().length, 1);
  await restarted.deleteExternal(environment.id);
  assert.equal(restarted.listExternal().length, 0);
});

test("external install authorization is off by default and persists when enabled", async (context) => {
  const fixture = await externalEnvironmentFixture(context);
  const store = externalStore(fixture.storeRoot);
  await store.initialize();
  const environment = await store.createExternal({ interpreterPath: fixture.interpreter, name: "sci" });
  assert.equal(environment.external?.installAuthorized, false);

  const authorized = await store.setExternalInstallAuthorization(environment.id, true);
  assert.equal(authorized.external?.installAuthorized, true);
  assert.equal(store.resolveRuntime(authorized.currentRevisionId, "python").writable, false,
    "authorization enables host installs, not writable execution mounts");

  const reopened = externalStore(fixture.storeRoot);
  await reopened.initialize();
  assert.equal(reopened.listExternal()[0]?.external?.installAuthorized, true);

  await reopened.setExternalInstallAuthorization(environment.id, false);
  assert.equal(reopened.listExternal()[0]?.external?.installAuthorized, false);
});
