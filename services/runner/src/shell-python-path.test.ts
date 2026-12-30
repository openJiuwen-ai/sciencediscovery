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

import { shimFreePythonDirectory, persistentPythonUserBase, sandboxPathEntries, shellPathEnv, hostExecutionPathEnv, launchEnvironment } from "./executor.js";

// `/usr/bin/python3` on macOS is an Xcode shim that caches the developer
// directory selection under the per-user temp directory. Inside a Seatbelt
// sandbox that write is refused and the shim reports it on every invocation
// (#1799). Command Line Tools ship the same version as a real binary, so the
// shell's PATH prefers its directory — but only when a real binary was found.

test("a real interpreter contributes its directory", () => {
  assert.equal(
    shimFreePythonDirectory("/Library/Developer/CommandLineTools/usr/bin/python3"),
    "/Library/Developer/CommandLineTools/usr/bin",
  );
  assert.equal(shimFreePythonDirectory("/opt/science/bin/python3.12"), "/opt/science/bin");
});

test("the Xcode shim contributes nothing, so PATH keeps its old shape", () => {
  // Prepending the shim's own directory would only put `/usr/bin` first again.
  assert.equal(shimFreePythonDirectory("/usr/bin/python3"), undefined);
  assert.equal(shimFreePythonDirectory("/usr/bin/python"), undefined);
  // A relative resolution of the same names must not slip through either.
  assert.equal(shimFreePythonDirectory("/usr/bin/../bin/python3"), undefined);
});

test("a path that merely resembles the shim is still a real binary", () => {
  assert.equal(shimFreePythonDirectory("/usr/local/bin/python3"), "/usr/local/bin");
  assert.equal(shimFreePythonDirectory("/usr/bin/python3.12"), "/usr/bin");
});

// A `run_shell` gets a fresh HOME every time, so the user site that HOME
// implies is fresh too. Unless the user base is pinned, a package installed by
// one command is gone by the next (#1799 follow-up).

test("the user base lives under the runner's own runtime directory", () => {
  const base = persistentPythonUserBase("/data/runner", "/data/runner/projects/demo");
  assert.ok(base.startsWith("/data/runner/runner-runtime/pyuser/"), base);
  // Outside the workload's view, so a workspace snapshot never captures it.
  assert.ok(!base.includes("/workspace"));
});

test("the user base is stable across launches of the same workspace", () => {
  const first = persistentPythonUserBase("/data/runner", "/data/runner/projects/demo");
  const second = persistentPythonUserBase("/data/runner", "/data/runner/projects/demo");
  assert.equal(first, second, "a package installed by one run_shell must survive to the next");
});

test("the user base is distinct per workspace served by one runner", () => {
  // One runner serves several workspaces: `validatedWorkspace` authorises both
  // `projects/` and every `remote-workspaces/<key>/` under a single data
  // directory. Python's `site` processes `.pth` files from the user site at
  // interpreter start-up, so a shared base is a cross-workspace execution
  // channel, not just shared storage.
  const a = persistentPythonUserBase("/data/runner", "/data/runner/projects/alpha");
  const b = persistentPythonUserBase("/data/runner", "/data/runner/projects/beta");
  const remote = persistentPythonUserBase("/data/runner", "/data/runner/remote-workspaces/team/x");
  assert.notEqual(a, b);
  assert.notEqual(a, remote);
  assert.notEqual(b, remote);
});

test("the user base is distinct per data directory for the same workspace path", () => {
  const one = persistentPythonUserBase("/data/a", "/data/shared/project");
  const two = persistentPythonUserBase("/data/b", "/data/shared/project");
  assert.notEqual(one, two);
});

test("the workspace path is not reproduced in the user base name", () => {
  // The directory name is a digest so an operator reading `runner-runtime/` does
  // not get every workspace path echoed back, and so a workspace root containing
  // separators still maps to one directory name.
  const base = persistentPythonUserBase("/data/runner", "/data/runner/projects/alpha");
  const leaf = base.slice(base.lastIndexOf("/") + 1);
  assert.match(leaf, /^[0-9a-f]{16}$/u);
  assert.ok(!base.includes("projects/alpha"));
});

// The assembly, not the helper, is where an absent directory used to break the
// PATH: `${undefined}` is the string "undefined", which is truthy, so a
// `filter(Boolean)` over the interpolated array kept it. A cwd-relative entry
// ahead of /usr/bin lets a workspace directory shadow system commands, so this
// asserts the composed value rather than only `shimFreePythonDirectory`'s.

test("an absent interpreter directory leaves PATH to the system entries alone", () => {
  assert.equal(shellPathEnv(undefined, "bubblewrap"), "/usr/bin:/bin");
  // Not merely "does not start with undefined" — the entry is gone entirely.
  assert.equal(shellPathEnv(undefined, "bubblewrap").split(":").length, 2);
  assert.ok(!shellPathEnv(undefined, "bubblewrap").split(":").includes("undefined"));
});

// macOS keeps BSD/system utilities in /usr/sbin and /sbin, and third-party
// toolchains in /opt/homebrew, /usr/local, and /etc/paths.d/* (#2072, #2969).
// Linux keeps the two-entry set: the asymmetry is deliberate, not an oversight.
test("the system entries differ by sandbox, and Seatbelt uses the macOS core and allowed extras", () => {
  const dirs = new Set(["/opt/homebrew/bin", "/Library/TeX/texbin", "/opt/private/bin"]);
  const mockFs = {
    platform: "darwin" as const,
    readFile: (path: string) => {
      if (path === "/etc/paths") return "/usr/local/bin\n/usr/bin\n/bin\n/usr/sbin\n/sbin\n";
      if (path === "/etc/paths.d/TeX") return "/Library/TeX/texbin\n";
      if (path === "/etc/paths.d/private") return "/opt/private/bin\n";
      return undefined;
    },
    readDir: (path: string) => (path === "/etc/paths.d" ? ["private", "TeX"] : []),
    isDirectory: (path: string) => dirs.has(path),
  };

  assert.equal(shellPathEnv(undefined, "seatbelt", mockFs), "/usr/bin:/bin:/usr/sbin:/sbin:/Library/TeX/texbin:/opt/homebrew/bin");
  assert.equal(shellPathEnv(undefined, "bubblewrap"), "/usr/bin:/bin");
  assert.deepEqual(sandboxPathEntries("seatbelt", mockFs), [
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
    "/Library/TeX/texbin",
    "/opt/homebrew/bin",
  ]);
  assert.deepEqual(sandboxPathEntries("bubblewrap"), ["/usr/bin", "/bin"]);
});

test("hostExecutionPathEnv enriches minimal macOS PATH for direct Python and shell while preserving Linux", () => {
  const dirs = new Set(["/opt/homebrew/bin", "/Library/TeX/texbin"]);
  const mockFs = {
    platform: "darwin" as const,
    readFile: (path: string) => (path === "/etc/paths.d/TeX" ? "/Library/TeX/texbin\n" : undefined),
    readDir: (path: string) => (path === "/etc/paths.d" ? ["TeX"] : []),
    isDirectory: (path: string) => dirs.has(path),
  };

  assert.equal(
    hostExecutionPathEnv(undefined, "/usr/bin:/bin", mockFs),
    "/usr/bin:/bin:/usr/sbin:/sbin:/Library/TeX/texbin:/opt/homebrew/bin",
  );
  assert.equal(
    hostExecutionPathEnv("/opt/conda/envs/sci", "/usr/bin:/bin", mockFs),
    "/opt/conda/envs/sci/bin:/usr/bin:/bin:/usr/sbin:/sbin:/Library/TeX/texbin:/opt/homebrew/bin",
  );
  assert.equal(
    hostExecutionPathEnv(undefined, "/custom/bin:/usr/bin", { ...mockFs, platform: "linux" }),
    "/custom/bin:/usr/bin",
  );
  assert.equal(
    hostExecutionPathEnv("/opt/conda/envs/sci", "/custom/bin:/usr/bin", { ...mockFs, platform: "linux" }),
    "/opt/conda/envs/sci/bin:/custom/bin:/usr/bin",
  );
});

test("a real interpreter directory is prepended ahead of the system entries without duplicates", () => {
  assert.equal(
    shellPathEnv("/Library/Developer/CommandLineTools/usr/bin", "seatbelt", {
      platform: "darwin",
      readFile: () => undefined,
      readDir: () => [],
      isDirectory: (path) => path === "/opt/homebrew/bin",
    }),
    "/Library/Developer/CommandLineTools/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin",
  );
  assert.equal(
    shellPathEnv("/opt/homebrew/bin", "seatbelt", {
      platform: "darwin",
      readFile: () => undefined,
      readDir: () => [],
      isDirectory: (path) => path === "/opt/homebrew/bin",
    }),
    "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
  );
  assert.equal(
    shellPathEnv("/Library/Developer/CommandLineTools/usr/bin", "bubblewrap"),
    "/Library/Developer/CommandLineTools/usr/bin:/usr/bin:/bin",
  );
});

test("an empty directory string is dropped rather than becoming a bare entry", () => {
  // "" would otherwise produce a leading ":" — an implicit cwd entry.
  assert.equal(shellPathEnv("", "bubblewrap"), "/usr/bin:/bin");
});

test("a bare interpreter name contributes nothing, so cwd never joins PATH", () => {
  // `config.pythonPath` can be a bare name; `resolve()` would turn it into a
  // path under the runner's own cwd, and prepending that would put a
  // cwd-relative entry first on the sandbox's PATH.
  assert.equal(shimFreePythonDirectory("python3"), undefined);
  assert.equal(shimFreePythonDirectory("python"), undefined);
  assert.equal(shimFreePythonDirectory("./python3"), undefined);
});

// A pinned user base only helps if the interpreter is allowed to read it. The
// managed-PYTHONPATH branch used to set PYTHONNOUSERSITE unconditionally, which
// leaves an installed package on disk and out of sys.path.

test("a pinned user base keeps the user site importable", () => {
  const env = launchEnvironment({
    home: "/tmp/home",
    language: "shell",
    pathEnv: "/usr/bin:/bin",
    pythonPathEnv: "/data/runner/python-packages",
    pythonUserBase: "/data/runner/runner-runtime/pyuser",
  });
  assert.equal(env.PYTHONUSERBASE, "/data/runner/runner-runtime/pyuser");
  assert.equal(env.PYTHONNOUSERSITE, undefined);
});

test("a managed PYTHONPATH without a pinned base still hides the user site", () => {
  // The original guarantee: a provisioned package tree must not be shadowed by
  // whatever the user site happens to hold.
  const env = launchEnvironment({
    home: "/tmp/home",
    language: "shell",
    pathEnv: "/usr/bin:/bin",
    pythonPathEnv: "/data/runner/python-packages",
  });
  assert.equal(env.PYTHONNOUSERSITE, "1");
  assert.equal(env.PYTHONUSERBASE, undefined);
});

test("run_python keeps its user site off regardless of a pinned base", () => {
  // `language: "python"` is the managed-interpreter path; it answers to the
  // provisioned environment, not to whatever a shell installed.
  const env = launchEnvironment({
    home: "/tmp/home",
    language: "python",
    pathEnv: "/usr/bin:/bin",
    pythonPathEnv: "/data/runner/python-packages",
    pythonUserBase: "/data/runner/runner-runtime/pyuser",
  });
  assert.equal(env.PYTHONNOUSERSITE, "1");
});
