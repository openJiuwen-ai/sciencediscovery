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
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap"],
});
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { environmentPrefixBindArguments, externalShellPrefix, runtimeSandboxInterpreterPath, shellPythonAliasShim } from "./executor.js";
import {
  externalEnvironmentProvenanceId,
  externalEnvironmentRevisionId,
  externalInterpreterCandidate,
  externalInterpreterCandidates,
  externalPrefixPath,
  externalPathKey,
  externalRuntimeRoot,
  externalRuntimeRoots,
  interpreterTreeFromPath,
  probeExternalEnvironment,
  RECOMMENDED_PYTHON,
  resolveExternalInterpreter,
  WINDOWS_MAX_PATH,
  windowsPathExceedsLimit,
} from "./external-environment.js";
import { externalEnvironmentSupport } from "@sciencediscovery/schema";

function fakeInterpreter(version: string, options: { exitCode?: number; hang?: boolean } = {}): string {
  const body = options.hang
    ? "#!/bin/sh\nsleep 5\n"
    : options.exitCode !== undefined
      ? `#!/bin/sh\necho "probe failed" >&2\nexit ${options.exitCode}\n`
      : [
          "#!/bin/sh",
          "case \"$*\" in",
          "  *\"print('ok')\"*) echo ok ;;",
          `  *) printf '%s\\n' '${JSON.stringify({
            version,
            platform: "linux",
            machine: "x86_64",
            executable: "/fake/bin/python",
            packages: [
              { name: "numpy", version: "1.26.0" },
              { name: "pandas", version: "2.2.0" },
            ],
          })}' ;;`,
          "esac",
          "",
        ].join("\n");
  return body;
}

async function makeEnvironment(
  context: { after: (callback: () => Promise<void>) => void },
  options: { marker?: "venv" | "conda" | "none"; version?: string; exitCode?: number; hang?: boolean } = {},
): Promise<{ root: string; prefix: string; interpreter: string }> {
  const root = await mkdtemp(resolve(tmpdir(), "external-env-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  const prefix = resolve(root, "envs", "sci");
  await mkdir(resolve(prefix, "bin"), { recursive: true });
  const interpreter = resolve(prefix, "bin", "python");
  await writeFile(interpreter, fakeInterpreter(options.version ?? "3.12.4", options));
  await chmod(interpreter, 0o755);
  const marker = options.marker ?? "venv";
  if (marker === "venv") await writeFile(resolve(prefix, "pyvenv.cfg"), "home = /usr/bin\n");
  if (marker === "conda") await mkdir(resolve(prefix, "conda-meta"), { recursive: true });
  return { interpreter, prefix, root };
}

test("resolveExternalInterpreter accepts the environment root and the interpreter", async (context) => {
  const fixture = await makeEnvironment(context);
  const fromRoot = await resolveExternalInterpreter(fixture.prefix, "linux");
  const fromInterpreter = await resolveExternalInterpreter(fixture.interpreter, "linux");
  assert.equal(fromRoot.interpreterPath, fixture.interpreter);
  assert.equal(fromRoot.prefixPath, fixture.prefix);
  assert.equal(fromInterpreter.prefixPath, fixture.prefix);
  assert.equal(fromRoot.inputPath, fixture.prefix);
});

test("resolveExternalInterpreter rejects unsafe or non-environment paths", async (context) => {
  const fixture = await makeEnvironment(context);
  await assert.rejects(() => resolveExternalInterpreter("relative/python", "linux"), /must be absolute/);
  await assert.rejects(() => resolveExternalInterpreter("~/miniconda3/envs/sci/bin/python", "linux"), /~ is not expanded/);
  await assert.rejects(() => resolveExternalInterpreter(resolve(fixture.root, "missing"), "linux"), /does not exist/);
  await assert.rejects(() => resolveExternalInterpreter(fixture.root, "linux"), /no bin\/python/);

  const noMarker = await makeEnvironment(context, { marker: "none" });
  await assert.rejects(
    () => resolveExternalInterpreter(noMarker.interpreter, "linux"),
    /not inside a venv or conda environment/,
  );
});

test("resolveExternalInterpreter accepts a self-contained Python installation", async (context) => {
  const fixture = await makeEnvironment(context, { marker: "none" });
  const stdlib = resolve(fixture.prefix, "lib", "python3.12");
  await mkdir(stdlib, { recursive: true });
  await writeFile(resolve(stdlib, "os.py"), "");
  const location = await resolveExternalInterpreter(fixture.interpreter, "linux");
  assert.equal(location.flavor, "standalone");
  assert.equal(location.prefixPath, fixture.prefix);
  const result = await probeExternalEnvironment(fixture.prefix, {
    bwrapPath: process.env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap",
    platform: "linux",
  });
  assert.equal(result.status, "valid", result.error ?? "");
  assert.equal(result.flavor, "standalone");
});

test("a standalone prefix with only bin/python3.12 resolves by root and runs in bubblewrap", async (context) => {
  const fixture = await makeEnvironment(context, { marker: "none" });
  await rm(fixture.interpreter);
  const versioned = resolve(fixture.prefix, "bin", "python3.12");
  await writeFile(versioned, fakeInterpreter("3.12.4"));
  await chmod(versioned, 0o755);
  const stdlib = resolve(fixture.prefix, "lib", "python3.12");
  await mkdir(stdlib, { recursive: true });
  await writeFile(resolve(stdlib, "os.py"), "");

  const fromRoot = await resolveExternalInterpreter(fixture.prefix, "linux");
  assert.equal(fromRoot.interpreterPath, versioned);
  assert.equal(fromRoot.flavor, "standalone");
  const fromInterpreter = await resolveExternalInterpreter(versioned, "linux");
  assert.equal(fromInterpreter.prefixPath, fixture.prefix);

  const result = await probeExternalEnvironment(versioned, {
    bwrapPath: process.env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap",
    platform: "linux",
  });
  assert.equal(result.status, "valid", result.error ?? "");
  assert.equal(runtimeSandboxInterpreterPath({ interpreterPath: versioned, prefixPath: fixture.prefix }, "python"),
    "/opt/science-env/bin/python3.12");
});

test("a free-threaded CPython stdlib directory counts as standalone", async (context) => {
  const fixture = await makeEnvironment(context, { marker: "none" });
  const stdlib = resolve(fixture.prefix, "lib", "python3.13t");
  await mkdir(stdlib, { recursive: true });
  await writeFile(resolve(stdlib, "os.py"), "");
  const location = await resolveExternalInterpreter(fixture.interpreter, "linux");
  assert.equal(location.flavor, "standalone");
});

test("shellPythonAliasShim leaves an R environment without python aliases", async (context) => {
  const root = await mkdtemp(resolve(tmpdir(), "external-r-shim-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  const prefix = resolve(root, "r-env");
  await mkdir(resolve(prefix, "bin"), { recursive: true });
  await writeFile(resolve(prefix, "bin", "R"), "");
  const shim = await shellPythonAliasShim(root, { interpreterPath: resolve(prefix, "bin", "R"), prefixPath: prefix }, "bubblewrap", "r");
  assert.equal(shim, undefined);
});

test("runtimeSandboxInterpreterPath maps the interpreter relative to the prefix", () => {
  assert.equal(
    runtimeSandboxInterpreterPath({ interpreterPath: "/envs/sci/bin/python", prefixPath: "/envs/sci" }, "python"),
    "/opt/science-env/bin/python",
  );
  assert.equal(
    runtimeSandboxInterpreterPath({ interpreterPath: "/envs/sci/bin/python3.12", prefixPath: "/envs/sci" }, "python"),
    "/opt/science-env/bin/python3.12",
  );
  assert.equal(
    runtimeSandboxInterpreterPath({ interpreterPath: "/other/python", prefixPath: "/envs/sci" }, "python"),
    "/opt/science-env/bin/python",
  );
});

test("resolveExternalInterpreter still rejects a system Python prefix", async (context) => {
  if (!existsSync("/usr/bin/python3")) {
    context.skip("no /usr/bin/python3 on this host");
    return;
  }
  // A symlink whose real path is the system root must be refused too.
  const root = await mkdtemp(resolve(tmpdir(), "external-env-link-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  const link = resolve(root, "python-sdk");
  await symlink("/usr", link);
  await assert.rejects(() => resolveExternalInterpreter(resolve(link, "bin", "python3"), "linux"),
    /not inside a venv or conda environment/);
  await assert.rejects(() => resolveExternalInterpreter("/usr/bin/python3", "linux"),
    /not inside a venv or conda environment/);
});

test("resolveExternalInterpreter names a Windows Store alias instead of a missing path", async () => {
  // With Store Python absent the App Execution Alias points at nothing, so
  // `stat` would fail before the size and reparse-point checks; the path check
  // must run first and say what the path is.
  await assert.rejects(
    () => resolveExternalInterpreter(
      "C:\\Users\\Ada\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe",
      "win32",
    ),
    (error: Error) => /Microsoft Store python\.exe alias/u.test(error.message)
      && !/does not exist/u.test(error.message),
  );
});

test("resolveExternalInterpreter keeps a venv's bin/python symlink instead of resolving out of it", async (context) => {
  const fixture = await makeEnvironment(context);
  const base = resolve(fixture.prefix, "base-python");
  await writeFile(base, fakeInterpreter("3.12.4"));
  await chmod(base, 0o755);
  await rm(fixture.interpreter);
  await symlink(base, fixture.interpreter);

  const location = await resolveExternalInterpreter(fixture.prefix, "linux");
  assert.equal(location.interpreterPath, fixture.interpreter);
  assert.equal(location.prefixPath, fixture.prefix);

  const result = await probeExternalEnvironment(fixture.prefix, {
    bwrapPath: process.env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap",
    platform: "linux",
  });
  assert.equal(result.status, "valid");
  assert.equal(result.interpreterPath, fixture.interpreter);
  assert.equal(result.prefixPath, fixture.prefix);
});

test("resolveExternalInterpreter rejects a non-executable interpreter", async (context) => {
  const fixture = await makeEnvironment(context);
  await chmod(fixture.interpreter, 0o644);
  await assert.rejects(() => resolveExternalInterpreter(fixture.interpreter, "linux"), /not executable/);
});

test("probeExternalEnvironment reports version, packages and the environment prefix", async (context) => {
  const fixture = await makeEnvironment(context, { version: "3.12.4" });
  const result = await probeExternalEnvironment(fixture.interpreter, {
    bwrapPath: process.env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap",
    platform: "linux",
  });
  assert.equal(result.status, "valid");
  assert.equal(result.pythonVersion, "3.12.4");
  assert.equal(result.interpreterPath, fixture.interpreter);
  assert.equal(result.prefixPath, fixture.prefix);
  assert.equal(result.architecture, "x86_64");
  assert.deepEqual(result.packages?.map((item) => item.name), ["numpy", "pandas"]);
});

test("probeExternalEnvironment warns below the recommended Python instead of failing", async (context) => {
  const fixture = await makeEnvironment(context, { version: "3.11.9" });
  const result = await probeExternalEnvironment(fixture.interpreter, {
    bwrapPath: process.env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap",
    platform: "linux",
  });
  assert.equal(result.status, "warning");
  assert.match(result.warning ?? "", new RegExp(`below the recommended ${RECOMMENDED_PYTHON.replace(".", "\\.")}`));
});

test("probeExternalEnvironment reports a broken interpreter without creating a record", async (context) => {
  const fixture = await makeEnvironment(context, { exitCode: 2 });
  const result = await probeExternalEnvironment(fixture.interpreter, {
    bwrapPath: process.env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap",
    platform: "linux",
  });
  assert.equal(result.status, "invalid");
  assert.match(result.error ?? "", /sandbox cannot execute this interpreter/);
});

test("probeExternalEnvironment times out instead of hanging", async (context) => {
  const fixture = await makeEnvironment(context, { hang: true });
  const result = await probeExternalEnvironment(fixture.interpreter, {
    bwrapPath: process.env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap",
    platform: "linux",
    timeoutMs: 100,
  });
  assert.equal(result.status, "invalid");
  assert.match(result.error ?? "", /timed out/);
});

test("probeExternalEnvironment refuses Linux without a bubblewrap path", async (context) => {
  const fixture = await makeEnvironment(context);
  const result = await probeExternalEnvironment(fixture.interpreter, { platform: "linux" });
  assert.equal(result.status, "invalid");
  assert.match(result.error ?? "", /require a usable bubblewrap/);
});

test("probeExternalEnvironment rejects a platform this release does not support", async (context) => {
  const fixture = await makeEnvironment(context);
  const result = await probeExternalEnvironment(fixture.interpreter, { platform: "freebsd" });
  assert.equal(result.status, "invalid");
  assert.match(result.error ?? "", /not supported/);
});

test("externalInterpreterCandidates follows each platform's environment layout", () => {
  assert.deepEqual(externalInterpreterCandidates("/opt/venv", "linux"), ["/opt/venv/bin/python"]);
  assert.deepEqual(externalInterpreterCandidates("/opt/venv", "macos"), ["/opt/venv/bin/python"]);
  assert.deepEqual(externalInterpreterCandidates("C:\\envs\\sci", "windows"),
    ["C:\\envs\\sci\\python.exe", "C:\\envs\\sci\\Scripts\\python.exe"]);
  assert.equal(externalInterpreterCandidate("C:\\envs\\sci", "windows"), "C:\\envs\\sci\\python.exe");
});

test("a Windows shell borrows the managed m2-bash only when the external prefix has none", () => {
  assert.equal(externalShellPrefix("C:\\envs\\sci", "C:\\managed", true), "C:\\envs\\sci");
  assert.equal(externalShellPrefix("C:\\envs\\sci", "C:\\managed", false), "C:\\managed");
  assert.equal(externalShellPrefix("C:\\envs\\sci", undefined, false), undefined);
});

test("the prefix is the directory above bin/Scripts, not the interpreter's own directory", () => {
  assert.equal(externalPrefixPath("C:\\envs\\sci\\Scripts\\python.exe", "windows"), "C:\\envs\\sci");
  assert.equal(externalPrefixPath("C:\\envs\\sci\\python.exe", "windows"), "C:\\envs\\sci");
  assert.equal(externalPrefixPath("/opt/venv/bin/python", "linux"), "/opt/venv");
  assert.equal(externalPrefixPath("/opt/conda/bin/python", "macos"), "/opt/conda");
});

test("macOS and Windows are enabled; macOS still promises read-only reuse", () => {
  assert.deepEqual(externalEnvironmentSupport("darwin"), { readOnlyEnforced: true, supported: true });
  assert.deepEqual(externalEnvironmentSupport("win32"), { readOnlyEnforced: false, supported: true });
});

test("Windows path identity ignores case; POSIX paths stay case-sensitive", () => {
  assert.equal(externalPathKey("C:\\Envs\\Sci\\python.exe", "windows"), "c:\\envs\\sci\\python.exe");
  assert.equal(externalPathKey("/opt/Venv/bin/python", "linux"), "/opt/Venv/bin/python");
});

test("the Windows path budget is reported before a long path is probed", () => {
  assert.equal(windowsPathExceedsLimit(`C:\\${"a".repeat(WINDOWS_MAX_PATH - 40)}`), false);
  assert.equal(windowsPathExceedsLimit(`C:\\${"a".repeat(WINDOWS_MAX_PATH)}`), true);
});

test("a uv-style alias directory and its resolved runtime are both reachable", async (context) => {
  const root = await mkdtemp(resolve(tmpdir(), "external-alias-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  const versioned = resolve(root, "python", "cpython-3.12.13-linux-x86_64-gnu");
  await mkdir(resolve(versioned, "bin"), { recursive: true });
  const basePython = resolve(versioned, "bin", "python3.12");
  await writeFile(basePython, fakeInterpreter("3.12.13"));
  await chmod(basePython, 0o755);
  // uv keeps an unversioned alias that is itself a symlink to the versioned tree.
  const alias = resolve(root, "python", "cpython-3.12-linux-x86_64-gnu");
  await symlink(versioned, alias);
  const prefix = resolve(root, "venv");
  await mkdir(resolve(prefix, "bin"), { recursive: true });
  await writeFile(resolve(prefix, "pyvenv.cfg"), "home = /usr/bin\n");
  await symlink("python3.12", resolve(prefix, "bin", "python"));
  const interpreter = resolve(prefix, "bin", "python");
  await symlink(resolve(alias, "bin", "python3.12"), resolve(prefix, "bin", "python3.12"));

  assert.deepEqual(new Set(externalRuntimeRoots(interpreter, prefix)), new Set([versioned, alias]));
  const result = await probeExternalEnvironment(prefix, {
    bwrapPath: process.env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap",
    platform: "linux",
  });
  assert.equal(result.status, "valid", result.error ?? "");
  assert.equal(result.pythonVersion, "3.12.13");
});

test("a pyenv-virtualenv nested under its base mounts the ancestor before the prefix", async (context) => {
  const root = await mkdtemp(resolve(tmpdir(), "external-nested-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  const base = resolve(root, "versions", "3.12.13");
  await mkdir(resolve(base, "bin"), { recursive: true });
  const basePython = resolve(base, "bin", "python3.12");
  await writeFile(basePython, fakeInterpreter("3.12.13"));
  await chmod(basePython, 0o755);
  const prefix = resolve(base, "envs", "myenv");
  await mkdir(resolve(prefix, "bin"), { recursive: true });
  await writeFile(resolve(prefix, "pyvenv.cfg"), `home = ${resolve(base, "bin")}\n`);
  const interpreter = resolve(prefix, "bin", "python");
  await symlink(basePython, interpreter);

  assert.ok(externalRuntimeRoots(interpreter, prefix).includes(base));
  const result = await probeExternalEnvironment(prefix, {
    bwrapPath: process.env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap",
    platform: "linux",
  });
  assert.equal(result.status, "valid", result.error ?? "");
});

test("a --copies venv uses pyvenv.cfg to reach the base it has no link to", async (context) => {
  const root = await mkdtemp(resolve(tmpdir(), "external-copies-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  const base = resolve(root, "base-runtime");
  await mkdir(resolve(base, "bin"), { recursive: true });
  const basePython = resolve(base, "bin", "python3.12");
  await writeFile(basePython, fakeInterpreter("3.12.13"));
  await chmod(basePython, 0o755);
  const prefix = resolve(root, "envs", "copies");
  await mkdir(resolve(prefix, "bin"), { recursive: true });
  const interpreter = resolve(prefix, "bin", "python");
  await writeFile(interpreter, fakeInterpreter("3.12.13"));
  await chmod(interpreter, 0o755);
  await writeFile(resolve(prefix, "pyvenv.cfg"), `home = ${resolve(base, "bin")}\nexecutable = ${basePython}\n`);

  assert.deepEqual(externalRuntimeRoots(interpreter, prefix), [base]);
  const result = await probeExternalEnvironment(prefix, {
    bwrapPath: process.env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap",
    platform: "linux",
  });
  assert.equal(result.status, "valid", result.error ?? "");
});

test("provenance id is stable for one interpreter and changes with its version or packages", () => {
  const first = externalEnvironmentProvenanceId("/env/bin/python", "3.12.4", "linux", "x86_64", [{ name: "numpy", version: "1.26.0" }]);
  const same = externalEnvironmentProvenanceId("/env/bin/python", "3.12.4", "linux", "x86_64", [{ name: "numpy", version: "1.26.0" }]);
  const upgraded = externalEnvironmentProvenanceId("/env/bin/python", "3.13.0", "linux", "x86_64", [{ name: "numpy", version: "1.26.0" }]);
  const packageChanged = externalEnvironmentProvenanceId("/env/bin/python", "3.12.4", "linux", "x86_64", [{ name: "numpy", version: "2.0.0" }]);
  assert.equal(first, same);
  assert.notEqual(first, upgraded);
  assert.notEqual(first, packageChanged);
  assert.match(externalEnvironmentRevisionId(first), /^external-rev-[a-f0-9]{32}$/);
});

test("external runtimes are mounted read-only even when installs are authorized", () => {
  assert.deepEqual(environmentPrefixBindArguments("/env"), ["--ro-bind", "/env", "/opt/science-env", "--ro-bind", "/env", "/env"]);
  assert.deepEqual(environmentPrefixBindArguments("/env", false), ["--ro-bind", "/env", "/opt/science-env", "--ro-bind", "/env", "/env"]);
  assert.deepEqual(environmentPrefixBindArguments("/env", false, ["/base"]), [
    "--ro-bind", "/base", "/base", "--ro-bind", "/env", "/opt/science-env", "--ro-bind", "/env", "/env",
  ]);
});

test("the runtime a venv interpreter links into is mounted read-only", async (context) => {
  const root = await mkdtemp(resolve(tmpdir(), "external-base-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  const base = resolve(root, "base-runtime");
  await mkdir(resolve(base, "bin"), { recursive: true });
  const basePython = resolve(base, "bin", "python3.12");
  await writeFile(basePython, fakeInterpreter("3.12.4"));
  await chmod(basePython, 0o755);
  const prefix = resolve(root, "envs", "sci");
  await mkdir(resolve(prefix, "bin"), { recursive: true });
  await writeFile(resolve(prefix, "pyvenv.cfg"), `home = ${resolve(base, "bin")}\n`);
  const interpreter = resolve(prefix, "bin", "python");
  await symlink(basePython, interpreter);

  assert.equal(externalRuntimeRoot(interpreter, prefix), base);
  assert.deepEqual(externalRuntimeRoots(interpreter, prefix), [base]);
  assert.equal(externalRuntimeRoot("/usr/bin/python3", "/opt/venv"), undefined);
  const insidePrefix = resolve(prefix, "bin", "python3");
  await writeFile(insidePrefix, fakeInterpreter("3.12.4"));
  await chmod(insidePrefix, 0o755);
  // A venv keeps its base in pyvenv.cfg even when bin/python is a copy inside
  // the prefix (--copies), so the base is still required.
  assert.equal(externalRuntimeRoot(insidePrefix, prefix), base);

  const result = await probeExternalEnvironment(prefix, {
    bwrapPath: process.env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap",
    platform: "linux",
  });
  assert.equal(result.status, "valid");
  assert.equal(result.interpreterPath, interpreter);
  assert.equal(result.prefixPath, prefix);
});

test("a bare python on a Windows PATH resolves to the interpreter tree, skipping the Store alias (review F2)", () => {
  const env = "C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Python311";
  const exists = (path: string) => path === "C:\\Python311\\python.exe";
  assert.equal(interpreterTreeFromPath("python", env, exists), "C:\\Python311");
  assert.equal(interpreterTreeFromPath("python", "C:\\Windows\\System32", exists), undefined);
  assert.equal(interpreterTreeFromPath("C:\\Python311\\python.exe", env, exists), undefined);
  assert.equal(interpreterTreeFromPath("python", undefined, exists), undefined);
});
