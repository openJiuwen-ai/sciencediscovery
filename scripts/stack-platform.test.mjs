// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Tests for the cross-platform stack helpers and the JiuwenSwarm
// config applicator. Pure helpers + temp dirs, no network; every case
// asserts its platform branches and runs on any host.

import assert from "node:assert/strict";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTest } from "../test/support/tagged/compat.mjs";

import {
  absoluteFromRepository, BUNDLED_SDBOX_PATH, bundledSdboxPath, findHostPython, isWindows, loadDotEnv,
  occupantFromTasklist, portAvailability, probeTcp, spawnService,
  venvEntry, venvPython, waitHealthy, listeningPidFromNetstat,
} from "./lib/stack-platform.mjs";
import { applyConfig } from "./jiuwenswarm.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });

test("absoluteFromRepository recognises posix, drive-letter and UNC absolutes", () => {
  const root = isWindows ? "C:\\repo" : "/repo";
  assert.equal(absoluteFromRepository(root, "/abs/path"), "/abs/path");
  assert.equal(absoluteFromRepository(root, "C:\\data"), "C:\\data");
  assert.equal(absoluteFromRepository(root, "c:/data"), "c:/data");
  assert.equal(absoluteFromRepository(root, "\\\\host\\share"), "\\\\host\\share");
  const relative = absoluteFromRepository(root, ".sciencediscovery-data");
  assert.ok(relative.startsWith(root));
  assert.ok(relative.includes(".sciencediscovery-data"));
});

test("venvPython picks Scripts/python.exe on Windows, bin/python elsewhere", () => {
  const got = venvPython(join("x", "envs", "gateway"));
  if (isWindows) assert.match(got, /Scripts[\\/]python\.exe$/);
  else assert.match(got, /bin\/python$/);
  const entry = venvEntry(join("x", ".venv"), "jiuwenswarm-start");
  if (isWindows) assert.match(entry, /Scripts[\\/]jiuwenswarm-start\.exe$/);
  else assert.match(entry, /bin\/jiuwenswarm-start$/);
});

test("findHostPython honours SCIENCE_AGENT_PYTHON_PATH override", () => {
  const env = { SCIENCE_AGENT_PYTHON_PATH: process.execPath, PATH: "" };
  assert.equal(findHostPython(env), process.execPath);
});

test("serviceCommand resolves bare commands through the merged environment PATH", async () => {
  // Regression: spawnService looked the command up in the caller's *overrides*
  // alone (no PATH key there at all) and threw "command not found on PATH: uv"
  // even when uv was installed.
  const { serviceCommand } = await import("./lib/stack-platform.mjs");
  const dir = await mkdtemp(join(tmpdir(), "sd-stack-path-"));
  try {
    const name = isWindows ? "sd-probe-cmd.exe" : "sd-probe-cmd";
    await writeFile(join(dir, name), "probe");
    const saved = process.env.PATH;
    process.env.PATH = dir + (isWindows ? ";" : ":") + (saved ?? "");
    try {
      assert.equal(serviceCommand("sd-probe-cmd", { SD_PROBE_OVERRIDE: "1" }), join(dir, name));
      // An override PATH wins over the process one.
      assert.equal(serviceCommand("sd-probe-cmd", { PATH: dir }), join(dir, name));
    } finally {
      process.env.PATH = saved;
    }
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

for (const extension of ["cmd", "bat"]) {
test(`spawnService runs Windows .${extension} shims with literal arguments`, async () => {
  if (!isWindows) return;
  const dir = await mkdtemp(join(tmpdir(), "sd stack cmd "));
  try {
    const shim = join(dir, `probe with spaces.${extension}`);
    await writeFile(shim, "@echo off\r\nnode -e \"process.stdout.write(process.argv[1])\" %1\r\n", "utf8");
    const child = spawnService(shim, ["shim & %PATH% ready"], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const result = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    assert.deepEqual(result, { code: 0, signal: null }, stderr);
    assert.equal(stdout, "shim & %PATH% ready");
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});
}

test("spawnService rejects unsupported Windows shim characters before spawning", () => {
  if (!isWindows) return;
  for (const extension of ["cmd", "bat"]) {
    for (const character of ["\0", "\r", "\n", '"']) {
      const command = join(tmpdir(), `probe.${extension}`);
      assert.throws(() => spawnService(command, [`before${character}after`]), /cannot contain NUL, newlines, or quotes/);
      assert.throws(() => spawnService(join(tmpdir(), `before${character}after.${extension}`), []), /cannot contain NUL, newlines, or quotes/);
    }
  }
});

test("loadDotEnv parses KEY=VALUE, quotes, export prefix; existing env wins", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sd-dotenv-"));
  try {
    const file = join(dir, ".env");
    await writeFile(file, [
      "# comment",
      "FOO=bar",
      'QUOTED="hello world"',
      "export EXPORTED=1",
      "EMPTY=",
      "not a line",
      "",
    ].join("\n"), "utf8");
    const env = { FOO: "preexisting" };
    const loaded = await loadDotEnv(file, env);
    assert.equal(env.FOO, "preexisting");
    assert.equal(env.QUOTED, "hello world");
    assert.equal(env.EXPORTED, "1");
    assert.equal(env.EMPTY, "");
    assert.equal(loaded, 3);
    assert.equal(await loadDotEnv(join(dir, "missing"), env), 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("portAvailability reports EADDRINUSE for an occupied port and ok for a free one", async () => {
  const blocker = createServer();
  await new Promise(resolveListen => blocker.listen(0, "127.0.0.1", resolveListen));
  try {
    const port = blocker.address().port;
    assert.deepEqual(await portAvailability("127.0.0.1", port), { ok: false, code: "EADDRINUSE" });
    assert.equal(await probeTcp("127.0.0.1", port), true);
  } finally {
    await new Promise(resolveClose => blocker.close(resolveClose));
  }
});

test("waitHealthy polls until the endpoint answers", async () => {
  const server = createHttpServer((request, response) => {
    response.writeHead(request.url === "/health" ? 200 : 404).end("{}");
  });
  await new Promise(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
  try {
    const port = server.address().port;
    assert.equal(await waitHealthy("unit", `http://127.0.0.1:${port}/health`, { timeoutSeconds: 2 }), true);
    assert.equal(await waitHealthy("unit", `http://127.0.0.1:${port}/nope`, { timeoutSeconds: 1 }), false);
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
  }
});

async function makeInstance() {
  const home = await mkdtemp(join(tmpdir(), "sd-jw-"));
  const configDir = join(home, ".jiuwenswarm-instances", "unit", "config");
  await mkdir(configDir, { recursive: true });
  return { home, configDir, cfg: { home, instance: "unit" } };
}

test("applyConfig forces progressive_tool_enabled off and seeds free-search env", async () => {
  const { home, configDir, cfg } = await makeInstance();
  try {
    await writeFile(join(configDir, "config.yaml"), "progressive_tool_enabled: true\ncontext_engine_config:\n", "utf8");
    await applyConfig(cfg, { contextWindowTokens: "" });
    const text = await readFile(join(configDir, "config.yaml"), "utf8");
    assert.match(text, /^progressive_tool_enabled: false$/m);
    const envText = await readFile(join(configDir, ".env"), "utf8");
    assert.match(envText, /^FREE_SEARCH_DDG_ENABLED="true"$/m);
    assert.match(envText, /^FREE_SEARCH_BING_ENABLED="true"$/m);
    // Idempotent: a second run changes nothing.
    await applyConfig(cfg, { contextWindowTokens: "" });
    assert.equal(await readFile(join(configDir, ".env"), "utf8"), envText);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("applyConfig prepends the key when missing and manages context_window_tokens", async () => {
  const { home, configDir, cfg } = await makeInstance();
  try {
    await writeFile(join(configDir, "config.yaml"), "context:\n  context_engine_config:\n", "utf8");
    await applyConfig(cfg, { contextWindowTokens: "123456" });
    let text = await readFile(join(configDir, "config.yaml"), "utf8");
    assert.ok(text.startsWith("progressive_tool_enabled: false\n"));
    assert.match(text, /^    context_window_tokens: 123456 {2}# set by scripts\/jiuwenswarm\.sh$/m);
    // Reset: removing the override removes the managed line, not the section.
    await applyConfig(cfg, { contextWindowTokens: "" });
    text = await readFile(join(configDir, "config.yaml"), "utf8");
    assert.doesNotMatch(text, /context_window_tokens/);
    assert.match(text, /^  context_engine_config:$/m);
    await assert.rejects(applyConfig(cfg, { contextWindowTokens: "abc" }), /positive integer/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("applyConfig reports a missing instance config", async () => {
  const home = await mkdtemp(join(tmpdir(), "sd-jw-"));
  try {
    await assert.rejects(
      applyConfig({ home, instance: "absent" }, { contextWindowTokens: "" }),
      /not found; run setup first/,
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("listeningPidFromNetstat finds the LISTENING row for the port and ignores near-matches", () => {
  // The conflict message's occupant name rides on this parse; a drift here
  // degrades it to "another process" silently. Windows-only at runtime,
  // pure parsing here so every host covers the shape.
  const netstat = [
    "  Proto  Local Address          Foreign Address        State           PID",
    "  TCP    127.0.0.1:17674        0.0.0.0:0              LISTENING       12345",
    "  TCP    127.0.0.1:4310         0.0.0.0:0              ESTABLISHED     999",
    "  TCP    127.0.0.1:43102        0.0.0.0:0              LISTENING       777",
    "  UDP    127.0.0.1:17674        *:*                    0               444",
  ].join("\r\n");
  // 43102 must not match 4310 (endsWith anchor), ESTABLISHED and UDP rows
  // must not match either.
  assert.equal(listeningPidFromNetstat(netstat, 4310), null);
  assert.equal(listeningPidFromNetstat(netstat, 43102), "777");
  assert.equal(listeningPidFromNetstat(netstat, 17674), "12345");
  assert.equal(listeningPidFromNetstat("", 4310), null);
  assert.equal(listeningPidFromNetstat(netstat, 4311), null);
});

test("listeningPidFromNetstat rejects junk PIDs", () => {
  const netstat = [
    "  TCP    127.0.0.1:4310         0.0.0.0:0              LISTENING       0",
    "  TCP    127.0.0.1:4311         0.0.0.0:0              LISTENING       abc",
  ].join("\r\n");
  assert.equal(listeningPidFromNetstat(netstat, 4310), null);
  assert.equal(listeningPidFromNetstat(netstat, 4311), null);
});

test("occupantFromTasklist names the process or falls back to the bare PID", () => {
  assert.equal(occupantFromTasklist('"python.exe","12345","Console","1","12,345 K"\r\n', "12345"), "python.exe (PID 12345)");
  // tasklist answers "INFO: No tasks..." when the process died between the
  // two calls — the label must degrade to the PID, never to a blank.
  assert.equal(occupantFromTasklist("INFO: No tasks are running which match the specified criteria.\r\n", "12345"), "PID 12345");
  assert.equal(occupantFromTasklist("", "12345"), "PID 12345");
  assert.equal(occupantFromTasklist(null, "12345"), "PID 12345");
});

// --- bundled sdbox.exe (issue #1690, design D6) ---------------------------------
// The decision runs on any host: platform and the file probe are both
// injected, so the Windows branches are asserted on Linux/macOS CI too.
test("bundledSdboxPath returns the launcher a packaged Windows install staged", () => {
  const root = join("fixture", "backend");
  const bundled = join(root, BUNDLED_SDBOX_PATH);
  const exists = (path) => path === bundled;
  assert.equal(
    bundledSdboxPath({ packaged: true, platform: "win32", repositoryRoot: root, exists }),
    bundled,
  );
  assert.equal(BUNDLED_SDBOX_PATH, join("native", "sdbox", "sdbox.exe"), "lockstep with assemble-backend.mjs's staging path");
});

test("bundledSdboxPath lets an explicit SCIENCE_AGENT_SDBOX_PATH win", () => {
  const exists = () => { throw new Error("the bundled path must not be probed when an explicit path is set"); };
  assert.equal(
    bundledSdboxPath({ explicit: "  D:\\tools\\sdbox.exe  ", packaged: true, platform: "win32", repositoryRoot: "x", exists }),
    "D:\\tools\\sdbox.exe",
    "trimmed, and returned verbatim even when the bundled launcher exists",
  );
});

test("bundledSdboxPath stays undefined when there is nothing to resolve", () => {
  const yes = () => true;
  const no = () => false;
  // A source checkout (not packaged) never assumes a bundled launcher.
  assert.equal(bundledSdboxPath({ packaged: false, platform: "win32", repositoryRoot: "x", exists: yes }), undefined);
  // AppContainer is Windows-only.
  assert.equal(bundledSdboxPath({ packaged: true, platform: "linux", repositoryRoot: "x", exists: yes }), undefined);
  assert.equal(bundledSdboxPath({ packaged: true, platform: "darwin", repositoryRoot: "x", exists: yes }), undefined);
  // An install assembled without the launcher: leave the Runner to report it.
  assert.equal(bundledSdboxPath({ packaged: true, platform: "win32", repositoryRoot: "x", exists: no }), undefined);
  // A blank explicit value is no value at all.
  assert.equal(
    bundledSdboxPath({ explicit: "   ", packaged: true, platform: "win32", repositoryRoot: "x", exists: no }),
    undefined,
  );
});
