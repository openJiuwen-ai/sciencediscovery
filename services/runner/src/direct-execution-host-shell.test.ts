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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, resolve } from "node:path";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";

import { SYSTEM_SHELL_ENVIRONMENT_REVISION_ID, type PermissionEpoch, type RunnerExecutionCapability } from "@sciencediscovery/schema";

import { createCanonicalFolder } from "../../../test/support/external-workspace.fixture.js";
import { EgressGatewayRegistry } from "./egress-gateway.js";
import type { EnvironmentRuntime, EnvironmentStore } from "./environment-store.js";
import { assertExternalWorkspaceGrant, effectiveWorkspaceQuota, EXTERNAL_WORKSPACE_QUOTA_BYTES, executePython, executeShell, usesHostNetwork } from "./executor.js";
import { condaActivationPaths } from "./platform/index.js";
import { RunnerReadiness, hostShellCapability } from "./readiness.js";
import { loadRunnerConfig, startRunnerServer } from "./server.js";

function epoch(): PermissionEpoch {
  return {
    createdAt: new Date().toISOString(),
    environmentRevisionId: "rev-python",
    id: "epoch-test",
    mounts: [{ mode: "read-write", source: "workspace" }],
    networkPolicy: "none",
    reason: "test",
    secretRefs: [],
    sessionId: "session-test",
  };
}

/** The none provider fails closed even for the "none" network policy, so every run needs a real registry. */
function gatewaysFor(context: TestContext, dataDir: string): EgressGatewayRegistry {
  const gateways = new EgressGatewayRegistry(dataDir, () => undefined);
  context.after(() => gateways.close());
  return gateways;
}

async function workspace(context: TestContext): Promise<{ dataDir: string; workspaceRoot: string }> {
  const dataDir = await mkdtemp(resolve(tmpdir(), "sd-host-shell-"));
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const workspaceRoot = resolve(dataDir, "projects", "project", "sessions", "session", "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  return { dataDir, workspaceRoot };
}

const noneConfig = (dataDir: string) => ({
  bwrapPath: "unused", dataDir, sandboxProvider: "none" as const,
  execTimeoutMs: 30_000, maxOutputBytes: 1_000_000, maxWorkspaceBytes: 0,
});

test("none-provider run_shell runs the host /bin/bash with the managed environment on PATH", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  // A managed conda prefix ships python but no bash. The old none path looked
  // for m2-bash inside the prefix and refused this exact layout on macOS/Linux.
  const prefix = resolve(dataDir, "managed-env");
  await mkdir(resolve(prefix, "bin"), { recursive: true });
  const python = resolve(prefix, "bin", "python");
  await writeFile(python, "#!/bin/sh\nprintf 'MANAGED_PYTHON=yes\\n'\n");
  await chmod(python, 0o755);
  const store = {
    capability: { available: true },
    resolveRuntime: () => ({ interpreterPath: python, prefixPath: prefix, revision: { id: "rev-managed" } }),
  } as unknown as EnvironmentStore;
  const result = await executeShell(
    noneConfig(dataDir),
    {
      agentId: "main",
      code: [
        "printf 'SHELL_OK\\n'",
        "printf 'BASH=%s\\n' \"$BASH\"",
        "python",
        "mkdir -p sub && printf text > sub/out.txt",
      ].join("\n"),
      executionId: "shell-none-posix",
      permissionEpoch: epoch(),
      workspaceRoot,
    },
    // The server passes the selected runtime to the executor; it is what puts
    // the managed environment on PATH.
    undefined, undefined, gatewaysFor(context, dataDir),
    { interpreterPath: python, prefixPath: prefix, revision: { id: "rev-managed" } } as unknown as EnvironmentRuntime,
    undefined, store,
  );
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /SHELL_OK/);
  // The host shell, not something inside the managed prefix.
  assert.match(result.stdout, /^BASH=\/bin\/bash$/m);
  // The managed interpreter resolves through PATH, exactly as executePython's
  // direct branch arranges it.
  assert.match(result.stdout, /MANAGED_PYTHON=yes/);
  assert.deepEqual(result.environmentVariables.PATH?.split(":").slice(0, condaActivationPaths(prefix).length),
    condaActivationPaths(prefix));
  assert.ok(result.createdFiles.includes("sub/out.txt"), result.createdFiles.join(","));
  assert.equal(result.environmentRevisionId, "rev-managed");
  assert.equal(result.sandbox, "none");
  assert.equal(result.kernelMode, "ephemeral");
});

test("an authorized external Project root runs above the data-dir workspace quota", async (context) => {
  const { dataDir } = await workspace(context);
  // Not `os.tmpdir()`: on macOS the grant would fail on the temp directory's
  // own `/private` symlink rather than on the rule this case is about.
  const external = await createCanonicalFolder(context, "sd-external-workspace-");
  // The folder already holds more than the configured workspace quota, as a
  // real repository or dataset does. An external root is the user's directory,
  // not an allocated workspace, so the quota must not refuse the run.
  await writeFile(resolve(external, "existing.bin"), Buffer.alloc(4096));
  const request = {
    agentId: "main",
    code: "printf 'EXT_OK' > analyst-output.txt",
    executionId: "shell-external-workspace",
    permissionEpoch: epoch(),
    workspaceExternalRoot: external,
    workspaceRoot: external,
  };
  const result = await executeShell(
    { ...noneConfig(dataDir), maxWorkspaceBytes: 1024 },
    request,
    undefined, undefined, gatewaysFor(context, dataDir),
  );
  assert.equal(result.exitCode, 0, result.stderr);
  assert.ok(result.createdFiles.includes("analyst-output.txt"), result.createdFiles.join(","));
  assert.equal(await readFile(resolve(external, "analyst-output.txt"), "utf8"), "EXT_OK");

  // The same folder without the control plane's authorization is still refused:
  // the grant is per request, not a Runner-wide setting.
  await assert.rejects(
    executeShell({ ...noneConfig(dataDir), maxWorkspaceBytes: 1024 },
      { ...request, workspaceExternalRoot: undefined, executionId: "shell-external-unapproved" },
      undefined, undefined, gatewaysFor(context, dataDir)),
    /workspace must be inside/i,
  );

  // Managed workspaces keep the quota: the exemption is not a global relaxation.
  const managed = resolve(dataDir, "projects", "project", "sessions", "session", "workspace");
  await writeFile(resolve(managed, "existing.bin"), Buffer.alloc(4096));
  await assert.rejects(
    executeShell({ ...noneConfig(dataDir), maxWorkspaceBytes: 1024 },
      { ...request, executionId: "shell-managed-quota", workspaceExternalRoot: undefined, workspaceRoot: managed },
      undefined, undefined, gatewaysFor(context, dataDir)),
    /quota/i,
  );
});

test("none-provider run_shell needs no managed environment at all", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  const result = await executeShell(
    noneConfig(dataDir),
    {
      agentId: "main",
      code: "printf 'BASH=%s\\n' \"$BASH\"\nprintf 'NO_ENV_OK\\n'",
      executionId: "shell-none-no-env",
      permissionEpoch: epoch(),
      workspaceRoot,
    },
    undefined, undefined, gatewaysFor(context, dataDir),
  );
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /^BASH=\/bin\/bash$/m);
  assert.match(result.stdout, /NO_ENV_OK/);
  // No managed runtime is selected, so provenance names the same system shell
  // the sandboxed POSIX paths report.
  assert.equal(result.environmentRevisionId, SYSTEM_SHELL_ENVIRONMENT_REVISION_ID);
});

test("none-provider run_shell injects Runner-owned Skill roots and ignores env-profile overrides", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  const skillPackagesRoot = resolve(dirname(workspaceRoot), "skill-snapshots", "shell-posix");
  const packageRoot = resolve(skillPackagesRoot, "selected-skill");
  await mkdir(resolve(packageRoot, "scripts"), { recursive: true });
  await writeFile(resolve(packageRoot, "SKILL.md"), "Frozen instructions\n");
  await writeFile(resolve(packageRoot, "scripts", "check.sh"), "printf 'checked %s\\n' \"$1\"\nexit 7\n");
  const extensionsRoot = resolve(workspaceRoot, ".sciencediscovery", "skill-extensions");
  const profile = {
    cwd: workspaceRoot,
    updatedAt: new Date().toISOString(),
    variables: {
      SCIENCEDISCOVERY_SKILLS_DIR: resolve(dataDir, "profile-override-skills"),
      SCIENCEDISCOVERY_SKILL_EXTENSIONS_DIR: resolve(dataDir, "profile-override-extensions"),
      SD_PROFILE_VALUE: "from-profile",
    },
  };
  const result = await executeShell(
    noneConfig(dataDir),
    {
      agentId: "main",
      code: [
        "printf 'SKILLS=%s\\n' \"$SCIENCEDISCOVERY_SKILLS_DIR\"",
        "printf 'EXT=%s\\n' \"$SCIENCEDISCOVERY_SKILL_EXTENSIONS_DIR\"",
        "printf 'PROFILE=%s\\n' \"$SD_PROFILE_VALUE\"",
        "if [ -f \"$SCIENCEDISCOVERY_SKILLS_DIR/selected-skill/SKILL.md\" ]; then echo SKILL_FILE=ok; else echo SKILL_FILE=missing; fi",
        "sh \"$SCIENCEDISCOVERY_SKILLS_DIR/selected-skill/scripts/check.sh\" sample || printf 'SCRIPT_EXIT=%s\\n' \"$?\"",
      ].join("\n"),
      executionId: "shell-skill-roots-posix",
      permissionEpoch: epoch(),
      skillPackagesRoot,
      workspaceRoot,
    },
    undefined, profile, gatewaysFor(context, dataDir),
  );
  assert.equal(result.exitCode, 0, result.stderr);
  assert.ok(result.stdout.includes(`SKILLS=${skillPackagesRoot}`), result.stdout);
  assert.ok(result.stdout.includes(`EXT=${extensionsRoot}`), result.stdout);
  assert.ok(result.stdout.includes("PROFILE=from-profile"), result.stdout);
  assert.ok(result.stdout.includes("SKILL_FILE=ok"), result.stdout);
  assert.ok(result.stdout.includes("checked sample"), result.stdout);
  assert.ok(result.stdout.includes("SCRIPT_EXIT=7"), result.stdout);
  assert.equal(result.environmentVariables.SCIENCEDISCOVERY_SKILLS_DIR, skillPackagesRoot);
  assert.equal(result.environmentVariables.SCIENCEDISCOVERY_SKILL_EXTENSIONS_DIR, extensionsRoot);
  assert.equal(result.environmentVariables.SD_PROFILE_VALUE, "from-profile");
});

test("none-provider Python execution injects Runner-owned Skill roots and ignores env-profile overrides", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  const prefix = resolve(dataDir, "managed-env");
  await mkdir(resolve(prefix, "bin"), { recursive: true });
  // The managed interpreter receives the same launch env as Python; a shell
  // stand-in keeps this case independent of a host Python install.
  const interpreter = resolve(prefix, "bin", "python");
  await writeFile(interpreter, [
    "#!/bin/sh",
    "printf 'SKILLS=%s\\n' \"$SCIENCEDISCOVERY_SKILLS_DIR\"",
    "printf 'EXT=%s\\n' \"$SCIENCEDISCOVERY_SKILL_EXTENSIONS_DIR\"",
    "printf 'PROFILE=%s\\n' \"$SD_PROFILE_VALUE\"",
    "if [ -f \"$SCIENCEDISCOVERY_SKILLS_DIR/selected-skill/SKILL.md\" ]; then echo SKILL_FILE=ok; else echo SKILL_FILE=missing; fi",
    "printf future > \"$SCIENCEDISCOVERY_SKILL_EXTENSIONS_DIR/proposal.txt\" && echo EXT_WRITE=ok",
    "",
  ].join("\n"));
  await chmod(interpreter, 0o755);
  const store = {
    capability: { available: true },
    resolveRuntime: () => ({ interpreterPath: interpreter, prefixPath: prefix, revision: { id: "rev-managed" } }),
  } as unknown as EnvironmentStore;
  const skillPackagesRoot = resolve(dirname(workspaceRoot), "skill-snapshots", "python-posix");
  const packageRoot = resolve(skillPackagesRoot, "selected-skill");
  await mkdir(packageRoot, { recursive: true });
  await writeFile(resolve(packageRoot, "SKILL.md"), "Frozen instructions\n");
  const extensionsRoot = resolve(workspaceRoot, ".sciencediscovery", "skill-extensions");
  const profile = {
    cwd: workspaceRoot,
    updatedAt: new Date().toISOString(),
    variables: {
      SCIENCEDISCOVERY_SKILLS_DIR: resolve(dataDir, "profile-override-skills"),
      SCIENCEDISCOVERY_SKILL_EXTENSIONS_DIR: resolve(dataDir, "profile-override-extensions"),
      SD_PROFILE_VALUE: "from-profile",
    },
  };
  const result = await executePython(
    noneConfig(dataDir),
    {
      agentId: "main",
      code: "print('real python passes this code')",
      executionId: "python-skill-roots-posix",
      language: "python",
      permissionEpoch: epoch(),
      skillPackagesRoot,
      workspaceRoot,
    },
    undefined,
    store,
    profile,
    gatewaysFor(context, dataDir),
  );
  assert.equal(result.exitCode, 0, result.stderr);
  assert.ok(result.stdout.includes(`SKILLS=${skillPackagesRoot}`), result.stdout);
  assert.ok(result.stdout.includes(`EXT=${extensionsRoot}`), result.stdout);
  assert.ok(result.stdout.includes("PROFILE=from-profile"), result.stdout);
  assert.ok(result.stdout.includes("SKILL_FILE=ok"), result.stdout);
  assert.ok(result.stdout.includes("EXT_WRITE=ok"), result.stdout);
  assert.equal(await readFile(resolve(extensionsRoot, "proposal.txt"), "utf8"), "future");
  assert.equal(result.environmentVariables.SCIENCEDISCOVERY_SKILLS_DIR, skillPackagesRoot);
  assert.equal(result.environmentVariables.SCIENCEDISCOVERY_SKILL_EXTENSIONS_DIR, extensionsRoot);
  assert.equal(result.environmentVariables.SD_PROFILE_VALUE, "from-profile");
});

test("none-provider run_shell keeps the sandboxed shell's errexit and pipefail contract", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  const result = await executeShell(
    noneConfig(dataDir),
    {
      agentId: "main",
      code: "printf x | false\nprintf 'SHOULD_NOT_RUN\\n'\nexit 0",
      executionId: "shell-none-contract",
      permissionEpoch: epoch(),
      workspaceRoot,
    },
    undefined, undefined, gatewaysFor(context, dataDir),
  );
  // `-euo pipefail` must stop the script at the failing pipeline; without it
  // the trailing `exit 0` would swallow the failure and report success.
  assert.notEqual(result.exitCode, 0);
  assert.doesNotMatch(result.stdout, /SHOULD_NOT_RUN/);
});

test("none-provider run_shell reports an unset Bash variable with its name", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  const result = await executeShell(
    noneConfig(dataDir),
    {
      agentId: "main",
      code: 'echo "$MISSING_VAR"',
      executionId: "shell-none-unbound",
      permissionEpoch: epoch(),
      workspaceRoot,
    },
    undefined, undefined, gatewaysFor(context, dataDir),
  );
  assert.notEqual(result.exitCode, 0);
  assert.equal(result.diagnostic?.code, "SHELL_UNBOUND_VARIABLE");
  assert.equal(result.diagnostic?.command, "MISSING_VAR");
  assert.match(result.diagnostic?.instruction ?? "", /missing environment input/u);
  assert.match(result.stderr, /MISSING_VAR: unbound variable/u);
});

test("an explicitly enabled host HOME is available to the ordinary shell", async context => {
  const { dataDir, workspaceRoot } = await workspace(context);
  const result = await executeShell({ ...noneConfig(dataDir), hostHome: true }, {
    agentId: "main", code: 'printf "%s" "$HOME"', executionId: "github-host-home", permissionEpoch: epoch(), workspaceRoot,
  }, undefined, undefined, gatewaysFor(context, dataDir));
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, userInfo().homedir);
});

test("none-provider readiness reports the host shell it will actually run", async () => {
  const capability = await new RunnerReadiness("none", "unused", hostShellCapability).get();
  assert.equal(capability.ready, true);
  assert.equal(capability.reason, "ready");
  assert.deepEqual(capability.readyFor, { python: true, shell: true });
  assert.equal(capability.shell?.name, "bash");
  assert.equal(capability.shell?.available, true);
  assert.equal(capability.platform, process.platform === "darwin" ? "macos" : "linux");
});

test("a host shell that is not executable is reported as shell-unavailable, not ready", async () => {
  const missing = await hostShellCapability("/nonexistent/definitely-not-bash");
  assert.equal(missing.available, false);
  assert.match(missing.unavailableReason ?? "", /unavailable or not executable/);
  // The Python channel stays ready; only the Shell route is refused.
  const capability = await new RunnerReadiness("none", "unused",
    () => hostShellCapability("/nonexistent/definitely-not-bash")).get();
  assert.equal(capability.ready, true);
  assert.equal(capability.reason, "shell-unavailable");
  assert.deepEqual(capability.readyFor, { python: true, shell: false });
  assert.match(capability.detail ?? "", /definitely-not-bash/);
});

test("a none-provider Runner advertises the host Shell it will run", async (context) => {
  const { dataDir } = await workspace(context);
  const server = await startRunnerServer({ ...loadRunnerConfig(), ...noneConfig(dataDir),
    authToken: "test-token", host: "127.0.0.1", port: 0, scientificEnvsEnabled: false, npuBrokerEnabled: false });
  context.after(() => new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const capability = await fetch(`${origin}/execution-capability`, {
    headers: { authorization: "Bearer test-token" },
  }).then(response => response.json()) as RunnerExecutionCapability;
  assert.equal(capability.sandbox, "none");
  assert.equal(capability.shellHome, "isolated");
  assert.equal(capability.hostNetwork, false);
  const health = await fetch(`${origin}/health`, {
    headers: { authorization: "Bearer test-token" },
  }).then(response => response.json()) as { execution: RunnerExecutionCapability };
  assert.equal(health.execution.shellHome, capability.shellHome);
  assert.equal(health.execution.hostNetwork, capability.hostNetwork);
  // Before this probe the none provider reported no Shell field at all on
  // POSIX, so `check_runner` could not tell whether Shell routes worked.
  assert.equal(capability.shell?.name, "bash");
  assert.equal(capability.shell?.available, true);
  assert.deepEqual(capability.readyFor, { python: true, shell: true });
});

test("the Runner re-validates a granted external root instead of trusting the request", async (context) => {
  const { dataDir } = await workspace(context);
  const external = await createCanonicalFolder(context, "sd-granted-external-");
  await assertExternalWorkspaceGrant(dataDir, external);
  for (const rejected of ["/", "/etc", homedir(), dataDir]) {
    await assert.rejects(assertExternalWorkspaceGrant(dataDir, rejected), /External workspace/i, rejected);
  }
  // The grant is a finite backstop, not an unlimited quota.
  assert.equal(effectiveWorkspaceQuota(1024, { workspaceExternalRoot: external }), EXTERNAL_WORKSPACE_QUOTA_BYTES);
  assert.equal(effectiveWorkspaceQuota(1024, {}), 1024);
});

test("executeHostShell isolates HOME by default and uses the OS HOME when hostHome is enabled (#3160)", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  const gateways = gatewaysFor(context, dataDir);
  const request = (executionId: string) => ({
    agentId: "main",
    code: "printf 'HOME=%s\\n' \"$HOME\"",
    executionId,
    permissionEpoch: epoch(),
    workspaceRoot,
  });

  const previous = process.env.GH_CONFIG_DIR;
  process.env.GH_CONFIG_DIR = resolve(dataDir, "custom-gh");
  context.after(() => {
    if (previous === undefined) delete process.env.GH_CONFIG_DIR;
    else process.env.GH_CONFIG_DIR = previous;
  });
  const isolated = await executeShell(noneConfig(dataDir), { ...request("home-isolated"),
    code: 'test -z "${GH_CONFIG_DIR-}" && ' + request("home-isolated").code }, undefined, undefined, gateways);
  assert.equal(isolated.exitCode, 0, isolated.stderr);
  assert.equal(isolated.environmentVariables.HOME, workspaceRoot);
  assert.match(isolated.stdout, new RegExp(`^HOME=${workspaceRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));

  const withHostHome = await executeShell(
    { ...noneConfig(dataDir), hostHome: true },
    { ...request("home-host"), code: 'test -n "${GH_CONFIG_DIR-}" && ' + request("home-host").code },
    undefined, undefined, gateways,
  );
  assert.equal(withHostHome.exitCode, 0, withHostHome.stderr);
  assert.equal(withHostHome.environmentVariables.HOME, userInfo().homedir);
  assert.equal(withHostHome.environmentVariables.GH_CONFIG_DIR, undefined);
  assert.equal(withHostHome.stdout.trim(), `HOME=${userInfo().homedir}`);

  assert.equal(loadRunnerConfig({ SCIENCE_AGENT_HOST_HOME: "1" }).hostHome, true);
  assert.equal(loadRunnerConfig({ SCIENCE_AGENT_HOST_HOME: "0" }).hostHome, false);
  assert.equal(loadRunnerConfig({}).hostHome, false);
});

test("external host shell gh failures never recommend unavailable direct tools", async (context) => {
  const { dataDir } = await workspace(context);
  const external = await createCanonicalFolder(context, "sd-external-gh-");
  const result = await executeShell(noneConfig(dataDir), {
    agentId: "main",
    code: "echo 'You are not logged into any GitHub hosts.' >&2; exit 1",
    executionId: "external-gh",
    permissionEpoch: epoch(),
    workspaceExternalRoot: external,
    workspaceRoot: external,
  }, undefined, undefined, gatewaysFor(context, dataDir));
  assert.equal(result.diagnostic?.code, "GITHUB_AUTH_REQUIRED");
  assert.doesNotMatch(result.diagnostic.instruction, /request_direct_execution|run_direct_shell/);
});

test("host networking skips the gateway for local ephemeral Shell and Python only after opt-in", async context => {
  const { dataDir, workspaceRoot } = await workspace(context);
  const config = { ...noneConfig(dataDir), hostHome: true, hostNetwork: true, pythonPath: "python3" };
  const common = { agentId: "main", permissionEpoch: epoch(), workspaceRoot };
  const prior = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = "http://proxy.invalid:3128";
  context.after(() => {
    if (prior === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prior;
  });
  const shell = { ...common, code: 'printf "%s" "${HTTPS_PROXY-unset}"', executionId: "host-shell" };
  assert.equal(usesHostNetwork(config, "remote"), false);
  assert.equal(usesHostNetwork({ ...config, sandboxProvider: "seatbelt" }), false);
  assert.equal(usesHostNetwork({ ...config, hostHome: false }), false);
  const env = { SCIENCE_AGENT_HOST_HOME: "1", SCIENCE_AGENT_SANDBOX_PROVIDER: "none", SCIENCE_AGENT_HOST_NETWORK: "1" };
  assert.equal(usesHostNetwork(loadRunnerConfig(env)), process.platform === "darwin");
  const restricted = await executeShell({ ...config, hostNetwork: false }, { ...shell, executionId: "restricted" },
    undefined, undefined, gatewaysFor(context, dataDir));
  assert.equal(restricted.networkPolicy, "none");
  assert.match(restricted.stdout, /^http:\/\/127\.0\.0\.1:/);
  const result = await executeShell(config, { ...shell,
    code: 'test "$HTTPS_PROXY" = "http://proxy.invalid:3128" && printf "%s" "$HTTPS_PROXY"' });
  const python = await executePython(config, { ...common, executionId: "host-python",
    code: 'import os; assert os.environ["HTTPS_PROXY"] == "http://proxy.invalid:3128"; print(os.environ["HTTPS_PROXY"])'  });
  for (const run of [result, python]) {
    assert.equal(run.exitCode, 0, run.stderr);
    assert.equal(run.stdout.trim(), "[REDACTED]");
    assert.equal(run.environmentVariables.HTTPS_PROXY, undefined);
    assert.equal(run.networkPolicy, "host");
    assert.equal(run.networkAccessRevision, undefined);
    assert.equal(run.networkDeniedHosts, undefined);
  }
});
