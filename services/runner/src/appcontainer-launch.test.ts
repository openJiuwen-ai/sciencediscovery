// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { TestContext } from "node:test";

import type { PermissionEpoch, SandboxNetworkAccess } from "@sciencediscovery/schema";

import {
  APP_CONTAINER_PROFILE_PREFIX,
  appContainerProfileName,
  downgradeUnsupportedNetworkPolicy,
  executePython,
  executeShell,
  prepareSandboxEgress,
  prepareSandboxLaunch,
  type PreparedSandboxOptions,
} from "./executor.js";
import { EgressGatewayRegistry } from "./egress-gateway.js";
import { EnvironmentStore } from "./environment-store.js";
import { KernelManager } from "./kernel-manager.js";
import { APP_CONTAINER_SHELL_UTILITIES, APP_CONTAINER_SHELL_WRAPPER, APP_CONTAINER_UTILITY_PROBE, appContainerLiveProbe, appContainerShellUtilitiesProbe, interpretAppContainerUtilityProbe, parseAppContainerShellOutput, RunnerReadiness } from "./readiness.js";
import { ShellSessionManager } from "./shell-session-manager.js";
import { loadRunnerConfig, sandboxNetworkBanner, sandboxNetworkCapability } from "./server.js";

function epoch(id = "epoch-appcontainer"): PermissionEpoch {
  return {
    createdAt: new Date().toISOString(),
    environmentRevisionId: "rev-python",
    id,
    mounts: [{ mode: "read-write", source: "workspace" }],
    networkPolicy: "none",
    reason: "appcontainer launch tests",
    secretRefs: [],
    sessionId: "session-appcontainer",
  };
}

function runtimeConfig(dataDir: string, sdboxPath?: string) {
  return { bwrapPath: "unused", dataDir, sandboxProvider: "appcontainer" as const, sdboxPath };
}

async function workspace(context: TestContext): Promise<{ dataDir: string; workspaceRoot: string }> {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-appcontainer-"));
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const workspaceRoot = resolve(dataDir, "projects", "project", "sessions", "session", "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  return { dataDir, workspaceRoot };
}

function launchOptions(workspaceRoot: string, extra: Partial<PreparedSandboxOptions> = {}): PreparedSandboxOptions {
  return {
    chdir: "/workspace",
    environmentBinds: [],
    environmentPaths: [],
    hostInterpreterMasks: [],
    hostRuntimeSupport: { bindArgs: [], env: {} },
    language: "python",
    pathEnv: "C:\\managed-env;C:\\Windows\\System32",
    workspaceBindArgs: [],
    workspaceRoot,
    ...extra,
  };
}

function pythonEnvironmentStore(interpreterPath: string, prefixPath: string): EnvironmentStore {
  return {
    capability: { available: true },
    resolveRuntime: () => ({ interpreterPath, prefixPath, revision: { id: "rev-python" } }),
  } as unknown as EnvironmentStore;
}

test("buildAppContainerLaunch composes the sdbox argument list from granted roots", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  const readOnly = resolve(dataDir, "shared-readonly");
  await mkdir(readOnly);
  const skillPackages = resolve(dataDir, "skills", "packages");
  const skillExtensions = resolve(dataDir, "skills", "extensions");
  await mkdir(skillPackages, { recursive: true });
  await mkdir(skillExtensions, { recursive: true });
  const launch = await prepareSandboxLaunch(runtimeConfig(dataDir), launchOptions(workspaceRoot, {
    language: "shell",
    readOnlyWorkspaceRoot: readOnly,
    pathEnv: "C:\\managed-env\\Library\\usr\\bin;C:\\managed-env;C:\\Windows\\System32",
    pythonPathEnv: "C:\\managed-env\\Lib\\site-packages",
    skillRoots: { packagesRoot: skillPackages, extensionsRoot: skillExtensions },
  }));

  assert.equal(launch.sandbox, "appcontainer");
  assert.equal(launch.executable, "sdbox.exe");
  assert.equal(launch.commandPrefix.length, 0);
  // The container sees host paths (ACL isolation, no mount namespace), so the
  // chdir is the host workspace directory, not a /workspace mount point.
  assert.equal(launch.hostCwd, workspaceRoot);
  assert.equal(launch.chdir, workspaceRoot);
  assert.deepEqual(launch.writableRoots, [workspaceRoot]);

  const flags = launch.args.join(" ");
  const profileIndex = launch.args.indexOf("--profile");
  assert.ok(profileIndex >= 0, "launch must pass --profile to sdbox.exe");
  assert.match(launch.args[profileIndex + 1] ?? "", new RegExp(`^${APP_CONTAINER_PROFILE_PREFIX}-[0-9a-f]{24}$`));
  assert.match(flags, new RegExp(`--cwd ${workspaceRoot.replaceAll("\\", "\\\\")}`));
  // Read roots bind read-only, the workspace and private temp read-write.
  assert.match(flags, new RegExp(`--ro ${readOnly.replaceAll("\\", "\\\\")}`));
  assert.match(flags, new RegExp(`--ro ${skillPackages.replaceAll("\\", "\\\\")}`));
  assert.match(flags, new RegExp(`--rw ${workspaceRoot.replaceAll("\\", "\\\\")}`));
  // Private temp and the persistent shell user site are granted writable.
  const privateTemp = launch.env.TEMP ?? "";
  assert.match(privateTemp, /appcontainer-/);
  assert.match(flags, new RegExp(`--rw ${privateTemp.replaceAll("\\", "\\\\")}`));
  const pythonUserBase = launch.env.PYTHONUSERBASE ?? "";
  assert.match(pythonUserBase, /pyuser/);
  assert.match(flags, new RegExp(`--rw ${pythonUserBase.replaceAll("\\", "\\\\")}`));
  // v1 always starts with zero network capabilities.
  assert.match(flags, /--no-network/);
  assert.match(flags, /--$/);
  // The env block travels inside the launcher arguments, not the process env:
  // the runner's own credentials never enter the container command line.
  assert.match(flags, /--env HOME=/);
  assert.match(flags, /--env PATH=C:\\managed-env\\Library\\usr\\bin/);
  assert.match(flags, /--env PYTHONUSERBASE=/);
  assert.equal(launch.env.PATH, "C:\\managed-env\\Library\\usr\\bin;C:\\managed-env;C:\\Windows\\System32");
  assert.equal(launch.env.PYTHONPATH, "C:\\managed-env\\Lib\\site-packages");
  // The cleanup removes the private temp directory.
  assert.ok(launch.cleanup);
  await launch.cleanup?.();
  const { access } = await import("node:fs/promises");
  await assert.rejects(access(privateTemp), /ENOENT|EACCES/);
});

test("each AppContainer launch carries its own profile name (review item 1)", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  const first = await prepareSandboxLaunch(runtimeConfig(dataDir), launchOptions(workspaceRoot));
  const second = await prepareSandboxLaunch(runtimeConfig(dataDir), launchOptions(workspaceRoot));
  await first.cleanup?.();
  await second.cleanup?.();
  const profileOf = (args: string[]) => args[args.indexOf("--profile") + 1];
  const a = profileOf(first.args), b = profileOf(second.args);
  assert.match(a ?? "", new RegExp(`^${APP_CONTAINER_PROFILE_PREFIX}-[0-9a-f]{24}$`));
  assert.match(b ?? "", new RegExp(`^${APP_CONTAINER_PROFILE_PREFIX}-[0-9a-f]{24}$`));
  assert.notEqual(a, b, "two launches must not share an AppContainer SID");
  assert.notEqual(appContainerProfileName(), appContainerProfileName());
});

test("AppContainer grants an approved directory mount and its resolved source read-only (review F18)", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  const approved = resolve(dataDir, "approved-link");
  const source = resolve(dataDir, "real-reports");
  await mkdir(source, { recursive: true });
  const launch = await prepareSandboxLaunch(runtimeConfig(dataDir), launchOptions(workspaceRoot, {
    language: "shell",
    directoryBinds: [{ source, mountPath: approved }],
  }));
  try {
    const ro = launch.args.flatMap((arg, index) => arg === "--ro" ? [launch.args[index + 1]] : []);
    // An approved directory may be a symlink or junction: granting only the
    // link path leaves the target tree's DACL unchanged, so the container
    // could not read the directory the user approved.
    assert.ok(ro.includes(approved), "the approved mount path is granted read-only");
    assert.ok(ro.includes(source), "the resolved source directory is granted read-only");
  } finally {
    await launch.cleanup?.();
  }
});

test("a real AppContainer launch cannot read another launch's granted root", async (context) => {
  const sdbox = resolve(import.meta.dirname, "..", "..", "..", "native", "sdbox", "sdbox.exe");
  const { access } = await import("node:fs/promises");
  try {
    await access(sdbox);
  } catch {
    context.skip("sdbox.exe not built locally; run node scripts/build-sdbox.mjs first");
    return;
  }
  const dataDir = await mkdtemp(join(tmpdir(), "sd-appcontainer-isolation-"));
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const workspaceA = resolve(dataDir, "workspace-a");
  const workspaceB = resolve(dataDir, "workspace-b");
  await mkdir(workspaceA, { recursive: true });
  await mkdir(workspaceB, { recursive: true });
  const secretPath = resolve(workspaceB, "secret.txt");
  await writeFile(secretPath, "second-workspace-secret\n");
  const cmd = "C:\\Windows\\System32\\cmd.exe";
  const run = async (workspaceRoot: string, command: string[]) => {
    const launch = await prepareSandboxLaunch(
      runtimeConfig(dataDir, sdbox),
      launchOptions(workspaceRoot, { pathEnv: "C:\\Windows\\System32" }),
    );
    try {
      return spawnSync(sdbox, [...launch.args, cmd, "/c", ...command], { encoding: "utf8", timeout: 30_000 });
    } finally {
      await launch.cleanup?.();
    }
  };
  // Launch 1 is granted only workspaceA; it must not read workspaceB even
  // after launch 2 has granted workspaceB to its own (different) SID.
  const grantedB = await run(workspaceB, [`type ${secretPath}`]);
  assert.equal(grantedB.status, 0, grantedB.stderr);
  assert.match(grantedB.stdout, /second-workspace-secret/);
  const deniedB = await run(workspaceA, [`type ${secretPath}`]);
  assert.notEqual(deniedB.status, 0, "a launch granted only A read B");
  assert.doesNotMatch(deniedB.stdout, /second-workspace-secret/);
  const deniedA = await run(workspaceB, [`type ${resolve(workspaceA, "absent.txt")}`]);
  assert.notEqual(deniedA.status, 0);
});

test("sdbox revokes its ACEs and deletes its profile when the launch exits", async (context) => {
  const sdbox = resolve(import.meta.dirname, "..", "..", "..", "native", "sdbox", "sdbox.exe");
  const { access } = await import("node:fs/promises");
  try {
    await access(sdbox);
  } catch {
    context.skip("sdbox.exe not built locally; run node scripts/build-sdbox.mjs first");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "sd-appcontainer-cleanup-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  const granted = resolve(root, "granted");
  const other = resolve(root, "other");
  const childRoot = resolve(granted, "child");
  await mkdir(childRoot, { recursive: true });
  await mkdir(other, { recursive: true });
  const marker = resolve(childRoot, "marker.txt");
  const cmd = "C:\\Windows\\System32\\cmd.exe";
  // Same explicit profile name on purpose: the derived SID is identical, so a
  // second launch can read the first launch's root only if its ACE survived.
  const profile = `sdbox-cleanup-test-${process.pid}`;
  const launch = (cwd: string, rw: string, command: string[]) => spawnSync(sdbox, [
    "--profile", profile, "--cwd", cwd, "--rw", rw, "--no-network", "--", cmd, "/c", ...command,
  ], { encoding: "utf8", timeout: 30_000 });
  const wrote = launch(granted, granted, [`echo sealed>${marker}`]);
  assert.equal(wrote.status, 0, wrote.stderr);
  assert.match(await readFile(marker, "utf8"), /sealed/);
  const reread = launch(other, other, [`type ${marker}`]);
  assert.notEqual(reread.status, 0, "the revoked ACE still let the same profile read the earlier root");
  assert.doesNotMatch(reread.stdout, /sealed/);
  // Granting the root again works: cleanup only removed this launch's ACE.
  const regranted = launch(granted, granted, [`type ${marker}`]);
  assert.equal(regranted.status, 0, regranted.stderr);
  assert.match(regranted.stdout, /sealed/);
});

test("buildAppContainerLaunch keeps the env block to Windows system variables and turns TEMP private", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  process.env.SD_APPCONTAINER_SECRET = "runner-credential";
  context.after(() => { delete process.env.SD_APPCONTAINER_SECRET; });
  const launch = await prepareSandboxLaunch(runtimeConfig(dataDir), launchOptions(workspaceRoot, {
    envProfile: { variables: { SD_PROFILE_VALUE: "allowed", PATH: "reserved" } } as never,
  }));
  // Unrelated runner variables never enter the container.
  assert.equal(launch.env.SD_APPCONTAINER_SECRET, undefined);
  // Profile variables ride on profileKeyAllowed: reserved keys stay out.
  assert.equal(launch.env.SD_PROFILE_VALUE, "allowed");
  assert.equal(launch.env.PATH, "C:\\managed-env;C:\\Windows\\System32");
  // Shell user site only appears for the shell language; Python opts out.
  assert.equal(launch.env.PYTHONUSERBASE, undefined);
  assert.equal(launch.env.PYTHONNOUSERSITE, "1");
  assert.equal(launch.env.PYTHONUNBUFFERED, "1");
  await launch.cleanup?.();
});

test("buildAppContainerLaunch keeps the W20 encoding pins runner-owned against a session profile (review W20)", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  // A session profile carrying hostile values must not undo the UTF-8 pins
  // or point matplotlib's cache back outside the granted temp: the pins are
  // applied after the profile loop (same contract as GH_TOKEN) and the keys
  // are reserved in the AppContainer profile domain (F39:
  // APP_CONTAINER_PROFILE_RESERVED_KEYS — reserved here only, so other
  // providers keep carrying user exports of them).
  const launch = await prepareSandboxLaunch(runtimeConfig(dataDir), launchOptions(workspaceRoot, {
    envProfile: { variables: {
      PYTHONUTF8: "0", PYTHONIOENCODING: "gbk", MPLCONFIGDIR: "C:\\Users\\attacker\\.matplotlib",
    } } as never,
  }));
  assert.equal(launch.env.PYTHONUTF8, "1");
  assert.equal(launch.env.PYTHONIOENCODING, "utf-8");
  const privateTemp = launch.env.TEMP ?? "";
  assert.equal(launch.env.MPLCONFIGDIR, resolve(privateTemp, "matplotlib"));
  await launch.cleanup?.();
});

test("buildAppContainerLaunch carries the recovery execution ID in the env block when the dispatch has one (review follow-up)", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  // Recovery workloads read SCIENCEDISCOVERY_EXECUTION_ID to pick initial vs
  // resume (recovery-fixture.py). Bash sandboxes export it as a stdin
  // prefix; cmd.exe has no export, so the wrapper path carries it in the env
  // block — and only when the dispatch actually has recovery metadata.
  const withRecovery = await prepareSandboxLaunch(runtimeConfig(dataDir), launchOptions(workspaceRoot, {
    executionRecoveryId: "exec-recovery-1",
  }));
  assert.equal(withRecovery.env.SCIENCEDISCOVERY_EXECUTION_ID, "exec-recovery-1");
  await withRecovery.cleanup?.();
  const withoutRecovery = await prepareSandboxLaunch(runtimeConfig(dataDir), launchOptions(workspaceRoot));
  assert.equal(withoutRecovery.env.SCIENCEDISCOVERY_EXECUTION_ID, undefined);
  await withoutRecovery.cleanup?.();
});

test("buildAppContainerLaunch forces UTF-8 Python streams and a writable matplotlib config dir (W20)", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  const launch = await prepareSandboxLaunch(runtimeConfig(dataDir), launchOptions(workspaceRoot));
  // The GBK console mojibake the user saw (stdout decoded as cp936) and the
  // matplotlib HOME-is-not-writable warnings both trace to the env block the
  // wrapper inherits: pin the stream encoding and relocate the cache.
  assert.equal(launch.env.PYTHONUTF8, "1");
  assert.equal(launch.env.PYTHONIOENCODING, "utf-8");
  // MPLCONFIGDIR lives under the private temp the launcher already grants
  // writable (ACL grants cover the whole tree), so matplotlib never touches
  // the read-only HOME.
  const privateTemp = launch.env.TEMP ?? "";
  assert.match(privateTemp, /appcontainer-/u);
  assert.equal(launch.env.MPLCONFIGDIR, resolve(privateTemp, "matplotlib"));
  await launch.cleanup?.();
});

test("EnvironmentStore.shellCapability reports cmd with only Windows utilities that really execute (W19)", async (context) => {
  const { dataDir } = await workspace(context);
  const store = new EnvironmentStore({
    allowedChannels: [],
    bwrapPath: "unused",
    enabled: false,
    root: resolve(dataDir, "env-store"),
    runnerVersion: "test",
    sandboxProvider: "appcontainer",
  });
  context.after(() => rm(resolve(dataDir, "env-store"), { force: true, recursive: true }));
  // Review W19-regression: a disabled store must not claim the AppContainer
  // shell is available just because host cmd.exe runs — the wrapper needs the
  // managed environment's python.exe, and executor refuses the dispatch
  // without it ("requires the scientific environment capability").
  const unavailable = await store.shellCapability();
  assert.equal(unavailable.name, "cmd");
  assert.equal(unavailable.available, false);
  assert.deepEqual(unavailable.utilities, []);
  assert.match(unavailable.unavailableReason ?? "", /disabled|unavailable/u);

  // And a store whose environment capability is explicitly unavailable while
  // its runtime would resolve: the gate must fire before runtime resolution,
  // so the shell report never says available over a dead environment.
  const gateRoot = resolve(dataDir, "managed-env-gate");
  await mkdir(gateRoot, { recursive: true });
  const gated = new EnvironmentStore({
    allowedChannels: [],
    bwrapPath: "unused",
    enabled: true,
    root: resolve(dataDir, "env-store-gated"),
    runnerVersion: "test",
    sandboxProvider: "appcontainer",
  });
  context.after(() => rm(resolve(dataDir, "env-store-gated"), { force: true, recursive: true }));
  const gatedStore = gated as unknown as {
    capability: { available: boolean };
    resolveRuntime: (revisionId: undefined, language: "python") => unknown;
  };
  Object.defineProperty(gatedStore, "capability", {
    get: () => ({ available: false, unavailableReason: "starter provisioning failed" }),
  });
  gatedStore.resolveRuntime = () => {
    throw new Error("resolveRuntime must not be reached when the environment is unavailable");
  };
  const gatedReport = await gated.shellCapability();
  assert.equal(gatedReport.name, "cmd");
  assert.equal(gatedReport.available, false);
  assert.deepEqual(gatedReport.utilities, []);
  assert.match(gatedReport.unavailableReason ?? "", /starter provisioning failed/u);

  // Positive path: a store whose environment is available and whose runtime
  // resolves reports cmd with utilities that really executed on this host.
  const runtimeRoot = resolve(dataDir, "managed-env");
  await mkdir(runtimeRoot, { recursive: true });
  await writeFile(resolve(runtimeRoot, "python.exe"), "");
  const available = new EnvironmentStore({
    allowedChannels: [],
    bwrapPath: "unused",
    enabled: true,
    root: resolve(dataDir, "env-store-ok"),
    runnerVersion: "test",
    sandboxProvider: "appcontainer",
  });
  context.after(() => rm(resolve(dataDir, "env-store-ok"), { force: true, recursive: true }));
  // The real store's initialize/capability plumbing is heavyweight; the probe
  // contract under test is the gate + spawn, so stand in for the environment
  // layer the same way the executor tests do (stub the two accessors).
  const probeStore = available as unknown as {
    capability: { available: boolean };
    resolveRuntime: (revisionId: undefined, language: "python") => unknown;
  };
  Object.defineProperty(probeStore, "capability", {
    get: () => ({ available: true }),
  });
  probeStore.resolveRuntime = () => ({
    interpreterPath: resolve(runtimeRoot, "python.exe"),
    prefixPath: runtimeRoot,
    revision: { id: "rev-python" },
  });
  const capability = await available.shellCapability();
  // W19: the probe is a real spawn, not the old m2-* file-exists check that
  // advertised utilities which crashed 0xC0000022 inside the container. Every
  // listed utility must name a tool cmd.exe actually executed during this
  // test, the shell is cmd.exe semantics, and "bash" is never claimed.
  assert.equal(capability.name, "cmd");
  assert.equal(capability.available, true);
  for (const utility of capability.utilities) {
    assert.ok(["echo", "type", "findstr", "where", "sort", "more"].includes(utility), `${utility} must be a Windows-native utility`);
    const probe = spawnSync("cmd.exe", ["/d", "/c", `${utility} /? > NUL 2>&1`], { stdio: "ignore", windowsHide: true });
    assert.equal(probe.status, 0, `${utility} was reported but does not execute on this host`);
  }
  // The list is non-empty on a healthy Windows host (every probe ran during
  // the test); a fully empty list would mean the host lost cmd.exe.
  assert.ok(capability.utilities.length > 0, "a healthy Windows host reports at least one runnable utility");
  // The old report claimed bash with MSYS2 utilities that cannot start in the
  // container at all; the new report must never mention them.
  for (const utility of capability.utilities) {
    assert.doesNotMatch(utility, /^m2-|cat$|grep$|head$|sed$|tail$|wc$/, "MSYS2 utilities must never be advertised");
  }
});

test("executePython and executeShell refuse the routes AppContainer v1 does not carry", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  const gateways = new EgressGatewayRegistry(dataDir, () => undefined);
  context.after(() => gateways.close());
  const config = {
    bwrapPath: "unused", dataDir, sandboxProvider: "appcontainer" as const,
    execTimeoutMs: 5_000, maxOutputBytes: 1_000_000, maxWorkspaceBytes: 0,
  };
  // R is refused on the AppContainer route regardless of the environment
  // store: without one the capability line fires first, with one the
  // provider-specific refusal names Python as the only supported language.
  await assert.rejects(
    executePython(config, {
      agentId: "main", code: "print(1)", executionId: "r-refused", language: "r",
      permissionEpoch: epoch(), workspaceRoot,
    }, undefined, undefined, undefined, gateways),
    /R execution requires/,
  );
  const store = pythonEnvironmentStore(resolve(dataDir, "managed-env", "python.exe"), resolve(dataDir, "managed-env"));
  // The store's interpreter must exist: the access check runs before the
  // provider refusal, so a real (stub) file stands in for it.
  await mkdir(resolve(dataDir, "managed-env"), { recursive: true });
  await writeFile(resolve(dataDir, "managed-env", "python.exe"), "");
  await assert.rejects(
    executePython(config, {
      agentId: "main", code: "print(1)", executionId: "r-refused-store", language: "r",
      permissionEpoch: epoch(), workspaceRoot,
    }, undefined, store, undefined, gateways),
    /R execution requires a sandboxed runner; the AppContainer provider supports Python only/,
  );
  await assert.rejects(
    executePython(config, {
      agentId: "main", code: "print(1)", executionId: "npu-refused",
      npuDevices: [0], permissionEpoch: epoch(), workspaceRoot,
    }, undefined, undefined, undefined, gateways),
    /NPU devices are not available inside the AppContainer sandbox/,
  );
  await assert.rejects(
    executeShell(config, {
      agentId: "main", code: "echo hi", executionId: "shell-refused", permissionEpoch: epoch(), workspaceRoot,
    }, undefined, undefined, gateways),
    /requires the scientific environment capability \(python in the managed environment\)/,
  );
});

test("parseAppContainerShellOutput splits child output from the exit sentinel", () => {
  // Normal run: child output then the sentinel with a nonzero code. The
  // child's own bytes (CRLF and all) pass through untouched; only the
  // sentinel line is stripped.
  const parsed = parseAppContainerShellOutput("hello\r\n\r\n__SD_EXIT__:5\r\n");
  assert.equal(parsed.exitCode, 5);
  assert.equal(parsed.stdout, "hello\r\n\r\n");
  // Zero exit and empty child output.
  const quiet = parseAppContainerShellOutput("\r\n__SD_EXIT__:0\r\n");
  assert.equal(quiet.exitCode, 0);
  assert.equal(quiet.stdout, "\r\n");
  // The child itself printed something that looks like a sentinel: only the
  // wrapper's copy — the LAST one — counts.
  const spoofed = parseAppContainerShellOutput("__SD_EXIT__:1\r\nreal\r\n\r\n__SD_EXIT__:2\r\n");
  assert.equal(spoofed.exitCode, 2);
  assert.equal(spoofed.stdout, "__SD_EXIT__:1\r\nreal\r\n\r\n");
  // Wrapper died before the sentinel (interpreter crash / hard kill): the
  // stdout stays intact and the exit code is left to the process-level path.
  const dead = parseAppContainerShellOutput("partial output, no sentinel");
  assert.equal(dead.exitCode, undefined);
  assert.equal(dead.stdout, "partial output, no sentinel");
});

test("AppContainer shell no longer requires m2-bash in the environment", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  const gateways = new EgressGatewayRegistry(dataDir, () => undefined);
  context.after(() => gateways.close());
  const store = pythonEnvironmentStore(resolve(dataDir, "managed-env", "python.exe"), resolve(dataDir, "managed-env"));
  await mkdir(resolve(dataDir, "managed-env"), { recursive: true });
  await writeFile(resolve(dataDir, "managed-env", "python.exe"), "");
  // No bash.exe is created anywhere: W15 removed the m2-bash requirement
  // (MSYS2 cannot start in the container; the python wrapper replaces it).
  // The failure must be about launching the sandbox / interpreter, never
  // about a missing m2-bash.
  await assert.rejects(
    executeShell({
      bwrapPath: "unused", dataDir, sandboxProvider: "appcontainer" as const,
      execTimeoutMs: 5_000, maxOutputBytes: 1_000_000, maxWorkspaceBytes: 0,
    }, {
      agentId: "main", code: "echo hi", executionId: "shell-no-m2bash", permissionEpoch: epoch(), workspaceRoot,
    }, undefined, undefined, gateways, undefined, undefined, store),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /m2-bash/i);
      return true;
    },
    "the AppContainer shell must not demand m2-bash anymore",
  );
});

test("the AppContainer shell wrapper exits with the child's code, so a truncated sentinel cannot report 0 (review F34)", async (context) => {
  const realInterpreter = "D:/tmp/scientific-envs/revisions/starter-python/rev-58c9c81db2a0/python.exe";
  const launcher = "D:/CodeFile/sd-issue1690/sciencediscovery/native/sdbox/sdbox.exe";
  const haveLauncher = await access(launcher).then(() => true, () => false);
  const haveInterpreter = await access(realInterpreter).then(() => true, () => false);
  if (!haveLauncher || !haveInterpreter) {
    context.skip("developer machine without the built launcher or starter environment");
    return;
  }
  const dataDir = await mkdtemp(join(tmpdir(), "sd-f34-"));
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const workspaceRoot = resolve(dataDir, "projects", "project", "sessions", "session", "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  const store = {
    capability: { available: true },
    resolveRuntime: () => ({
      environment: { id: "env-starter" },
      interpreterPath: realInterpreter,
      prefixPath: dirname(realInterpreter),
      revision: { id: "rev-starter", provisioner: "managed" },
    }),
  } as unknown as EnvironmentStore;
  const result = await executeShell({
    bwrapPath: "unused", dataDir, sandboxProvider: "appcontainer" as const, sdboxPath: launcher,
    execTimeoutMs: 60_000, maxOutputBytes: 1_000_000, maxWorkspaceBytes: 0,
  }, {
    agentId: "main", code: "exit /b 7", executionId: "f34-child-exit", permissionEpoch: epoch(), workspaceRoot,
  }, undefined, undefined, undefined, undefined, undefined, store);
  // The sentinel path still carries the code when stdout is not truncated...
  assert.equal(result.exitCode, 7, `sentinel/exit path must report 7 (got ${result.exitCode}, stdout: ${result.stdout.slice(0, 80)})`);
  // ...and the truncated-sentinel path (F34's actual hole): fill the shared
  // stdout+stderr budget from stderr so the stdout room hits zero and the
  // wrapper's sentinel write is dropped (the starved-stream path keeps only
  // what stdout already captured — a head/tail truncation would keep the
  // tail and thus the sentinel). Then fail the child. Before the fix the
  // wrapper exited 0 and the dropped sentinel left nothing to override it —
  // a failed command reported exit 0. Now the wrapper exits with the child's
  // code, which survives truncation.
  const truncated = await executeShell({
    bwrapPath: "unused", dataDir, sandboxProvider: "appcontainer" as const, sdboxPath: launcher,
    execTimeoutMs: 60_000, maxOutputBytes: 128, maxWorkspaceBytes: 0,
  }, {
    agentId: "main",
    code: "@echo off & (for /l %i in (1,1,40) do @echo 0123456789ABCDEF 1>&2) & echo child-done & exit /b 7",
    executionId: "f34-truncated-sentinel", permissionEpoch: epoch(), workspaceRoot,
  }, undefined, undefined, undefined, undefined, undefined, store);
  assert.equal(truncated.exitCode, 7, `dropped sentinel must fall back to the wrapper's exit code (got ${truncated.exitCode})`);
  assert.doesNotMatch(truncated.stdout + truncated.stderr, /__SD_EXIT__/);
});

test("prepareSandboxEgress fails closed for allowlist and open modes on AppContainer", async (context) => {
  const { dataDir } = await workspace(context);
  const gateways = new EgressGatewayRegistry(dataDir, () => undefined);
  context.after(() => gateways.close());
  const access: SandboxNetworkAccess = {
    allowPrivateNetwork: false, allowedDomains: [], egressProxyPolicy: "inherit", mode: "none", revision: "revision",
  };
  // No-network needs no host bridge: the container itself denies sockets.
  assert.equal(await prepareSandboxEgress(dataDir, access, gateways, "appcontainer"), undefined);
  await assert.rejects(
    prepareSandboxEgress(dataDir, { ...access, mode: "domain-allowlist" }, gateways, "appcontainer"),
    /the AppContainer sandbox enforces only the no-network mode; domain-allowlist and open are not supported on it yet/,
  );
});

test("downgradeUnsupportedNetworkPolicy downgrades only AppContainer with a non-none policy", () => {
  const allowlist: SandboxNetworkAccess = {
    allowPrivateNetwork: false, allowedDomains: ["example.com"], egressProxyPolicy: "inherit",
    mode: "domain-allowlist", revision: "rev-allowlist",
  };
  // AppContainer + non-none: downgraded to none, flag set, revision preserved
  // so the result can still name the snapshot that was downgraded.
  const downgraded = downgradeUnsupportedNetworkPolicy(allowlist, "appcontainer");
  assert.equal(downgraded.access.mode, "none");
  assert.equal(downgraded.access.revision, "rev-allowlist");
  assert.equal(downgraded.downgraded, true);
  // AppContainer + none: nothing to downgrade, the object is returned as-is.
  const offlineAccess: SandboxNetworkAccess = { ...allowlist, mode: "none" };
  const offline = downgradeUnsupportedNetworkPolicy(offlineAccess, "appcontainer");
  assert.equal(offline.downgraded, false);
  assert.equal(offline.access, offlineAccess);
  // Other sandboxes keep their policy even when non-none: they enforce it
  // through the egress gateway, and silently loosening them would be wrong.
  for (const kind of ["bubblewrap", "seatbelt"] as const) {
    const kept = downgradeUnsupportedNetworkPolicy(allowlist, kind);
    assert.equal(kept.downgraded, false);
    assert.equal(kept.access.mode, "domain-allowlist");
    assert.equal(kept.access, allowlist);
  }
});

test("executePython in AppContainer runs offline instead of failing closed on a non-none epoch policy", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  const gateways = new EgressGatewayRegistry(dataDir, () => undefined);
  context.after(() => gateways.close());
  const store = pythonEnvironmentStore(resolve(dataDir, "managed-env", "python.exe"), resolve(dataDir, "managed-env"));
  await mkdir(resolve(dataDir, "managed-env"), { recursive: true });
  await writeFile(resolve(dataDir, "managed-env", "python.exe"), "");
  const config = {
    bwrapPath: "unused", dataDir, sandboxProvider: "appcontainer" as const,
    execTimeoutMs: 5_000, maxOutputBytes: 1_000_000, maxWorkspaceBytes: 0,
  };
  // The epoch snapshotted a non-none policy (W16): before the fix this failed
  // closed with EgressBridgeUnavailableError ~47ms into dispatch. Now the
  // egress bridge is never reached — the failure, when there is one, must be
  // about launching the sandbox itself, never about the network policy.
  const allowlistEpoch: PermissionEpoch = {
    ...epoch("epoch-allowlist"),
    networkPolicy: "domain-allowlist",
  };
  await assert.rejects(
    executePython(config, {
      agentId: "main", code: "print(1)", executionId: "downgraded-policy",
      permissionEpoch: allowlistEpoch, workspaceRoot,
    }, undefined, store, undefined, gateways),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /enforces only the no-network mode|EgressBridge/i);
      assert.match(error.message, /sdbox|launcher|sandbox|spawn|python/i);
      return true;
    },
    "the execution must reach the launcher stage, not fail on the egress bridge",
  );
});

test("sandboxNetworkCapability reports the AppContainer boundary without a host socket", async () => {
  const gateways = { socketPath: () => "C:\\too\\long\\for\\a\\unix\\socket" };
  const capability = await sandboxNetworkCapability("appcontainer", gateways);
  assert.equal(capability.available, true);
  assert.deepEqual(capability.modes, ["none"]);
  assert.equal(capability.enforced, true);
  assert.equal(capability.enforcement, "appcontainer");
  assert.match(capability.unavailableReason ?? "", /AppContainer sandbox enforces only No network/);
  const banner = sandboxNetworkBanner(capability);
  assert.match(banner, /domain-allowlist unavailable/);
});

test("appContainerLiveProbe demands the marker line from a real in-container run", async () => {
  const realInterpreter = "D:/tmp/scientific-envs/revisions/starter-python/rev-58c9c81db2a0/python.exe";
  const launcher = "D:/CodeFile/sd-issue1690/sciencediscovery/native/sdbox/sdbox.exe";
  // The probe runs only when both binaries exist (developer machines without
  // the installed environment keep the rest of the suite meaningful).
  const haveLauncher = await access(launcher).then(() => true, () => false);
  const haveInterpreter = await access(realInterpreter).then(() => true, () => false);
  if (haveLauncher && haveInterpreter) {
    const good = await appContainerLiveProbe(launcher, realInterpreter);
    assert.equal(good.ok, true);
    assert.match(good.detail, /SDBOX_LIVE_OK/);
    const missing = await appContainerLiveProbe(launcher, "D:/nonexistent/python.exe");
    assert.equal(missing.ok, false);
    assert.match(missing.detail, /in-container trial run failed/);
  } else {
    // A missing launcher still exercises the failure path: the probe must
    // report not-ok rather than throwing or hanging.
    const missing = await appContainerLiveProbe("D:/nonexistent/sdbox.exe", "D:/nonexistent/python.exe");
    assert.equal(missing.ok, false);
  }
});

test("appContainerLiveProbe grants every runtime root the execution would grant (review F32)", async (context) => {
  const realInterpreter = "D:/tmp/scientific-envs/revisions/starter-python/rev-58c9c81db2a0/python.exe";
  const launcher = "D:/CodeFile/sd-issue1690/sciencediscovery/native/sdbox/sdbox.exe";
  const haveLauncher = await access(launcher).then(() => true, () => false);
  const haveInterpreter = await access(realInterpreter).then(() => true, () => false);
  if (!haveLauncher || !haveInterpreter) {
    context.skip("developer machine without the built launcher or starter environment");
    return;
  }
  // A venv-style runtime: the interpreter sits in <venv>\Scripts while
  // pyvenv.cfg lives in the venv root. Passing both roots (as a real
  // execution does through externalRuntimeRoots) must keep the probe green —
  // the extra grants are additive, and the previously granted
  // dirname(interpreterPath) stays in the list.
  const venvRoot = dirname(dirname(realInterpreter));
  const probed = await appContainerLiveProbe(launcher, realInterpreter, [venvRoot]);
  assert.equal(probed.ok, true, probed.detail);
});

test("probeAppContainer turns a failed live trial run into sandboxUsable=false (W17)", async () => {
  const launcher = "D:/CodeFile/sd-issue1690/sciencediscovery/native/sdbox/sdbox.exe";
  const haveLauncher = await access(launcher).then(() => true, () => false);
  if (!haveLauncher) return; // developer machines without the built launcher
  // The launcher probe (sdbox --probe) runs for real and reports usable;
  // only the live trial run's verdict is under test here.
  const readiness = new RunnerReadiness("appcontainer", launcher,
    undefined,
    // Live probe that fails — exactly the machine state the user reported:
    // launcher fine, every real execution dead, sandboxUsable still true.
    async () => ({ ok: false, detail: "in-container trial run failed: simulated" }));
  const report = await readiness.get(true);
  assert.equal(report.sandboxUsable, false);
  assert.equal(report.ready, false);
  assert.equal(report.reason, "sandbox-unusable");
  assert.match(report.detail ?? "", /simulated/);
  // And the honest inverse: a passing live run keeps the usable verdict.
  const healthy = new RunnerReadiness("appcontainer", launcher,
    undefined,
    async () => ({ ok: true, detail: "SDBOX_LIVE_OK" }));
  const healthyReport = await healthy.get(true);
  assert.equal(healthyReport.sandboxUsable, true);
  assert.equal(healthyReport.ready, true);
  assert.equal(healthyReport.reason, "ready");
});

test("loadRunnerConfig keeps auto resolving to direct execution on Windows in layer 2, honours an explicit provider, and the SDBOX path", async () => {
  const cwd = resolve(tmpdir(), "sd-load-config-appcontainer");
  const auto = loadRunnerConfig({ SCIENCE_AGENT_DATA_DIR: "data" }, cwd);
  // Layer 2 (#2885): the provider set accepts `appcontainer` and the
  // execution semantics carry it, but `auto` still resolves to direct
  // execution (`none`) on Windows — the default-on flip is layer 4 (#2887),
  // gated on layer 3's live readiness probe. An install stays unsandboxed
  // until that flip; an explicit provider opts in today.
  assert.equal(auto.sandboxProvider, "none");
  assert.equal(auto.sdboxPath, undefined);
  // Direct execution stays available as an explicit choice.
  assert.equal(loadRunnerConfig({ SCIENCE_AGENT_DATA_DIR: "data", SCIENCE_AGENT_SANDBOX_PROVIDER: "none" }, cwd).sandboxProvider, "none");
  const explicit = loadRunnerConfig({
    SCIENCE_AGENT_DATA_DIR: "data",
    SCIENCE_AGENT_SANDBOX_PROVIDER: "appcontainer",
    SCIENCE_AGENT_SDBOX_PATH: "C:\\build\\sdbox.exe",
  }, cwd);
  assert.equal(explicit.sandboxProvider, "appcontainer");
  assert.equal(explicit.sdboxPath, "C:\\build\\sdbox.exe");
  await assert.rejects(
    async () => loadRunnerConfig({ SCIENCE_AGENT_SANDBOX_PROVIDER: "hyper-v" }, cwd),
    /must be auto, bubblewrap, seatbelt, appcontainer, or none/,
  );
});

test("persistent managers refuse to start sessions inside AppContainer", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  const config = {
    bwrapPath: "unused", dataDir, sandboxProvider: "appcontainer" as const, execTimeoutMs: 5_000,
    maxOutputBytes: 1_000_000, maxWorkspaceBytes: 0, sdboxPath: "sdbox.exe",
  };
  const store = {
    capability: { available: true },
    resolveRuntime: () => ({
      interpreterPath: resolve(dataDir, "managed-env", "python.exe"),
      prefixPath: resolve(dataDir, "managed-env"),
      revision: { id: "rev-python" },
    }),
  } as unknown as EnvironmentStore;
  const kernels = new KernelManager(config, store);
  await assert.rejects(
    kernels.execute({
      agentId: "main", code: "print(1)", executionId: "kernel-refused", kernelMode: "persistent",
      permissionEpoch: epoch(), workspaceRoot,
    }),
    /Persistent kernels are not available in the AppContainer sandbox; use ephemeral Python execution/,
  );
  const sessions = new ShellSessionManager({ ...config, idleTimeoutMs: 0 }, { capability: { available: true } } as never);
  await assert.rejects(
    sessions.execute({
      agentId: "main", code: "echo hi", executionId: "session-refused", kernelMode: "persistent",
      permissionEpoch: epoch(), workspaceRoot,
    }),
    /Persistent shell sessions are not available in the AppContainer sandbox; use ephemeral shell execution/,
  );
});

test("executeShell rejects a queued request whose environment revision moved (W18, F-D)", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  const gateways = new EgressGatewayRegistry(dataDir, () => undefined);
  context.after(() => gateways.close());
  const config = {
    bwrapPath: "unused", dataDir, sandboxProvider: "appcontainer" as const,
    execTimeoutMs: 5_000, maxOutputBytes: 1_000_000, maxWorkspaceBytes: 0,
  };
  await mkdir(resolve(dataDir, "managed-env"), { recursive: true });
  await writeFile(resolve(dataDir, "managed-env", "python.exe"), "");
  // The store resolves the environment's CURRENT revision — after the
  // install finished — while the request still names the revision the API
  // saw at dispatch time. This is exactly the queue-drift window F-D closes.
  const store = {
    capability: { available: true },
    resolveRuntime: () => ({
      environment: { id: "env-moved" },
      interpreterPath: resolve(dataDir, "managed-env", "python.exe"),
      prefixPath: resolve(dataDir, "managed-env"),
      revision: { id: "rev-current" },
    }),
  } as unknown as EnvironmentStore;
  await assert.rejects(
    executeShell(config, {
      agentId: "main", code: "echo hi", environmentRevisionId: "rev-dispatch", executionId: "shell-drifted",
      permissionEpoch: epoch(), workspaceRoot,
    }, undefined, undefined, gateways, undefined, undefined, store),
    /Environment revision changed while the shell request was queued; retry the command/,
  );
  // No pinned revision (legacy dispatch) keeps lease-only resolution: the
  // mismatch never fires, and the failure below is the launch path, not the
  // drift check.
  await assert.rejects(
    executeShell(config, {
      agentId: "main", code: "echo hi", executionId: "shell-legacy",
      permissionEpoch: epoch(), workspaceRoot,
    }, undefined, undefined, gateways, undefined, undefined, store),
    (error: Error) => !/Environment revision changed/.test(error.message),
  );
});

test("appContainerShellUtilitiesProbe reports missing-container and bad-launcher paths without throwing (W21)", async () => {
  // A nonexistent launcher: the probe resolves not-ok with the container
  // probe's failure detail, exactly like appContainerLiveProbe — it never
  // throws and never invents a list.
  // A nonexistent launcher: the probe resolves not-ok with the container
  // probe's failure detail, exactly like appContainerLiveProbe — it never
  // throws and never invents a list. The spawn error is carried in the
  // no-sentinel detail (review finding 2's shape: parse markers before
  // deciding failure; a spawn error IS a total failure but the message
  // names what failed).
  const missing = await appContainerShellUtilitiesProbe("D:/nonexistent/sdbox.exe", "D:/nonexistent/python.exe");
  assert.equal(missing.utilities.length, 0);
  assert.match(missing.detail, /in-container utility probe produced no wrapper sentinel/u);
  assert.match(missing.detail, /ENOENT/u, "a spawn error must be named in the no-sentinel detail");
  // A real launcher but an interpreter that is not one: the container runs,
  // the wrapper cannot start, no sentinel → no utilities, no throw.
  const launcher = "D:/CodeFile/sd-issue1690/sciencediscovery/native/sdbox/sdbox.exe";
  const haveLauncher = await access(launcher).then(() => true, () => false);
  if (haveLauncher) {
    const plainFile = await mkdtemp(join(tmpdir(), "sd-shell-probe-"));
    try {
      const stub = join(plainFile, "python.exe");
      await writeFile(stub, "");
      const stubResult = await appContainerShellUtilitiesProbe(launcher, stub);
      assert.equal(stubResult.utilities.length, 0);
    } finally {
      await rm(plainFile, { force: true, recursive: true });
    }
  }
});

test("appContainerShellUtilitiesProbe reports only container-executed utilities when a real launcher and interpreter are present (W21)", async (context) => {
  const realInterpreter = "D:/tmp/scientific-envs/revisions/starter-python/rev-58c9c81db2a0/python.exe";
  const launcher = "D:/CodeFile/sd-issue1690/sciencediscovery/native/sdbox/sdbox.exe";
  const haveLauncher = await access(launcher).then(() => true, () => false);
  const haveInterpreter = await access(realInterpreter).then(() => true, () => false);
  if (!haveLauncher || !haveInterpreter) {
    context.skip("developer machine without the built launcher or starter environment");
    return;
  }
  // One real container launch through the wrapper: every reported utility
  // must have executed its `/?` inside the container (marker parsed from the
  // wrapper stdout). On a healthy host with the granted System32 the core
  // utilities all execute, but the assertion stays on the contract —
  // whatever is listed is container evidence, and the probe detail carries
  // the count.
  const probe = await appContainerShellUtilitiesProbe(launcher, realInterpreter);
  for (const utility of probe.utilities) {
    assert.ok(["echo", "type", "findstr", "where", "sort", "more", "dir"].includes(utility), `${utility} must be a Windows-native utility`);
  }
  assert.match(probe.detail, /in-container utility probe: \d+\/7 executed/u);
  // W24: dir's probe line must be self-neutralising. The container denies the
  // volume-root query (`dir` exits 1), and dir is the LAST line of the batch,
  // so its failure would propagate as the wrapper's exit code and fail the
  // whole probe closed. The `|| ver` tail keeps the chain at 0: dir is
  // honestly absent from the list while the other utilities still report.
  assert.equal(APP_CONTAINER_SHELL_UTILITIES[APP_CONTAINER_SHELL_UTILITIES.length - 1], "dir");
  assert.ok(APP_CONTAINER_UTILITY_PROBE.dir.endsWith("|| ver"), "the dir probe line must not drag the batch exit code down when the volume root is denied");
  assert.ok(!probe.utilities.includes("dir") || probe.detail.includes("7/7"),
    "dir reported runnable means the container granted the volume root — then the probe should have executed all seven");
  // The command shape is the dispatch shape (W21's whole point): the wrapper
  // script handed to `-c` is the exact constant executor.ts launches. The
  // capture_output=True reflects the W20-cmd transcode (user decision
  // 2026-12-28): the child's output is buffered and transcoded GBK->UTF-8
  // before it is written back, instead of streaming raw cp936 bytes.
  assert.equal(APP_CONTAINER_SHELL_WRAPPER.includes("subprocess.run(code, shell=True, capture_output=True)"), true);
});

test("shellCapability reports only container-executed utilities when a real launcher and interpreter are present (W19+W21)", async (context) => {
  const realInterpreter = "D:/tmp/scientific-envs/revisions/starter-python/rev-58c9c81db2a0/python.exe";
  const launcher = "D:/CodeFile/sd-issue1690/sciencediscovery/native/sdbox/sdbox.exe";
  const haveLauncher = await access(launcher).then(() => true, () => false);
  const haveInterpreter = await access(realInterpreter).then(() => true, () => false);
  if (!haveLauncher || !haveInterpreter) {
    context.skip("developer machine without the built launcher or starter environment");
    return;
  }
  const { dataDir } = await workspace(context);
  const store = new EnvironmentStore({
    allowedChannels: [],
    bwrapPath: "unused",
    enabled: true,
    root: resolve(dataDir, "env-store-w21"),
    runnerVersion: "test",
    sandboxProvider: "appcontainer",
    sdboxPath: launcher,
  });
  context.after(() => rm(resolve(dataDir, "env-store-w21"), { force: true, recursive: true }));
  const probeStore = store as unknown as {
    capability: { available: boolean };
    resolveRuntime: (revisionId: undefined, language: "python") => unknown;
  };
  Object.defineProperty(probeStore, "capability", { get: () => ({ available: true }) });
  probeStore.resolveRuntime = () => ({
    interpreterPath: realInterpreter,
    prefixPath: dirname(realInterpreter),
    revision: { id: "rev-python", provisioner: "managed" },
  });
  const capability = await store.shellCapability();
  assert.equal(capability.name, "cmd");
  assert.equal(capability.available, true, `probe detail: ${capability.unavailableReason}`);
  assert.ok(capability.utilities.length > 0, "a healthy container reports at least one runnable utility");
  for (const utility of capability.utilities) {
    assert.ok(["echo", "type", "findstr", "where", "sort", "more", "dir"].includes(utility), `${utility} must be a Windows-native utility`);
    assert.doesNotMatch(utility, /^m2-|cat$|grep$|head$|sed$|tail$|wc$/, "MSYS2 utilities must never be advertised");
  }
});

test("interpretAppContainerUtilityProbe parses markers despite a nonzero wrapper exit (review finding 2)", () => {
  // The shape a wrapper leaves when its batch ended on a refused line —
  // markers printed, sentinel printed, then a nonzero process exit. The
  // probe's contract (review finding 2) is that the printed markers are the
  // evidence: a nonzero execFile exit must NOT discard the stdout and fail
  // the whole probe closed.
  const verdict = interpretAppContainerUtilityProbe(
    "__SD_UTIL__echo\r\n__SD_UTIL__type\r\n\n__SD_EXIT__:1\r\n",
    Object.assign(new Error("Command failed: sdbox.exe"), { code: 1 }),
  );
  assert.deepEqual(verdict.utilities, ["echo", "type"],
    "markers printed before a nonzero exit are still the evidence");
  assert.match(verdict.detail, /2\/7 executed \(wrapper exit 1\)/u);
});

test("interpretAppContainerUtilityProbe names the spawn error when no sentinel arrives (review finding 2)", () => {
  // The total-failure path keeps its shape: no stdout, no sentinel — the
  // detail must carry the spawn error itself, not a generic wrapper-exit
  // complaint.
  const verdict = interpretAppContainerUtilityProbe("",
    Object.assign(new Error("spawn D:/nonexistent/sdbox.exe ENOENT"), { code: "ENOENT" }));
  assert.deepEqual(verdict.utilities, []);
  assert.match(verdict.detail, /in-container utility probe produced no wrapper sentinel/u);
  assert.match(verdict.detail, /ENOENT/u);
});

test("interpretAppContainerUtilityProbe: an empty stdout without an error is a bare no-sentinel failure", () => {
  const verdict = interpretAppContainerUtilityProbe("");
  assert.deepEqual(verdict.utilities, []);
  assert.match(verdict.detail, /produced no wrapper sentinel \(exit output: none\)/u);
  assert.doesNotMatch(verdict.detail, /\(\(/u, "no error to parenthesise when the callback had none");
});

test("the type probe line quotes its %TEMP% path (review finding 2)", () => {
  // %TEMP% on standard Windows profiles lives under C:\Users\<name>\AppData
  // — spaces in the username break an unquoted `type` into argument pieces.
  const line = APP_CONTAINER_UTILITY_PROBE.type;
  assert.match(line, /type "%TEMP%/u, "the temp path must be quoted when reading it back");
  assert.match(line, /> "%TEMP%/u, "the temp path must be quoted when writing it");
});
