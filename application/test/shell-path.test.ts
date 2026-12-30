import test from "node:test";
import assert from "node:assert/strict";
import {
  extractSentinelValue,
  mergePathEntries,
  parsePathsFile,
  readMacosSystemPaths,
  resolveMacosGuiPath,
  selectProbeShell,
} from "../src/shell-path.ts";

test("parsePathsFile keeps clean absolute directories only", () => {
  assert.deepEqual(
    parsePathsFile("# comment\n  /opt/homebrew/bin  \nrelative/dir\n/a:/b\n/bad\0dir\n"),
    ["/opt/homebrew/bin"],
  );
});

test("extractSentinelValue survives noisy rc output", () => {
  const start = "__S__";
  const end = "__E__";
  assert.equal(
    extractSentinelValue(`Welcome!\n${start}/Users/u/.local/bin:/opt/homebrew/bin${end}\nbye\n`, start, end),
    "/Users/u/.local/bin:/opt/homebrew/bin",
  );
  assert.equal(extractSentinelValue("no markers here", start, end), undefined);
});

test("selectProbeShell falls back to POSIX shell when SHELL is non-POSIX (e.g. fish/nu)", () => {
  const execs = new Set(["/usr/local/bin/fish", "/bin/zsh"]);
  assert.equal(selectProbeShell("/usr/local/bin/fish", (p) => execs.has(p)), "/bin/zsh");
  assert.equal(selectProbeShell("/opt/homebrew/bin/bash", (p) => p === "/opt/homebrew/bin/bash"), "/opt/homebrew/bin/bash");
});

test("resolveMacosGuiPath returns undefined on non-macOS platforms", async () => {
  assert.equal(await resolveMacosGuiPath({ PATH: "/usr/bin:/bin" }, { platform: "linux" }), undefined);
  assert.equal(await resolveMacosGuiPath({ PATH: "C:\\Windows" }, { platform: "win32" }), undefined);
});

test("resolveMacosGuiPath merges login-shell entries and deterministic floor without duplicating or hanging", async () => {
  const existing = new Set([
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
    "/opt/homebrew/bin",
    "/Library/TeX/texbin",
    "/Users/u/.local/bin",
    "/Users/u/.cargo/bin",
  ]);
  const files: Record<string, string> = {
    "/etc/paths": "/usr/local/bin\n/usr/bin\n/bin\n/usr/sbin\n/sbin\n",
    "/etc/paths.d/TeX": "/Library/TeX/texbin\n",
  };
  const resolved = await resolveMacosGuiPath(
    { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", SHELL: "/bin/zsh" },
    {
      platform: "darwin",
      readFile: (path) => files[path],
      readDir: (dir) => (dir === "/etc/paths.d" ? ["TeX"] : []),
      isDirectory: (dir) => existing.has(dir),
      isExecutable: (file) => file === "/bin/zsh",
      probeLoginShell: async (_shell, start, end) =>
        `rc banner\n${start}/Users/u/.local/bin:/Users/u/.cargo/bin:/missing/dir:/usr/bin${end}\n`,
    },
  );
  assert.equal(
    resolved,
    "/usr/bin:/bin:/usr/sbin:/sbin:/Users/u/.local/bin:/Users/u/.cargo/bin:/Library/TeX/texbin:/opt/homebrew/bin",
  );
});

test("resolveMacosGuiPath keeps the deterministic floor when the login-shell probe fails", async () => {
  const existing = new Set(["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/opt/homebrew/bin"]);
  const resolved = await resolveMacosGuiPath(
    { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
    {
      platform: "darwin",
      readFile: () => undefined,
      readDir: () => [],
      isDirectory: (dir) => existing.has(dir),
      isExecutable: () => true,
      probeLoginShell: async () => undefined,
    },
  );
  assert.equal(resolved, "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin");
});

test("resolveMacosGuiPath skips login-shell probe when TERM is set", async () => {
  let probed = false;
  const existing = new Set(["/usr/bin", "/bin", "/opt/homebrew/bin"]);
  const resolved = await resolveMacosGuiPath(
    { PATH: "/usr/bin:/bin:/custom/bin", TERM: "xterm-256color" },
    {
      platform: "darwin",
      readFile: () => undefined,
      readDir: () => [],
      isDirectory: (dir) => existing.has(dir),
      probeLoginShell: async () => {
        probed = true;
        return undefined;
      },
    },
  );
  assert.equal(probed, false);
  assert.equal(resolved, "/usr/bin:/bin:/custom/bin:/opt/homebrew/bin");
});

test("readMacosSystemPaths and mergePathEntries stay deterministic and deduped", () => {
  const existing = new Set(["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin"]);
  assert.deepEqual(
    readMacosSystemPaths({
      readFile: () => undefined,
      readDir: () => [],
      isDirectory: (dir) => existing.has(dir),
    }),
    ["/usr/bin", "/bin", "/opt/homebrew/bin", "/usr/local/bin"],
  );
  assert.equal(mergePathEntries("/a:/b", ["/b", "/c", ""]), "/a:/b:/c");
});
