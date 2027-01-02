// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { createTest } from "../../test/support/tagged/compat.mjs";
import { resolveNativeToolIterations } from "../hyperbot/tool-iterations.mjs";

const execFileAsync = promisify(execFile);
const extensionUrl = pathToFileURL(fileURLToPath(new URL("../hyperbot/extension.mjs", import.meta.url))).href;
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });

async function writeStubPackage(home, name, source) {
  const dir = join(home, "server", "node_modules", "@hyperbot", name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({
    name: `@hyperbot/${name}`,
    type: "module",
    exports: "./index.js",
  }));
  await writeFile(join(dir, "index.js"), source);
}

async function createStubHyperbotFixture(root) {
  const home = join(root, "hyperbot-home");
  const skillsRoot = join(root, "skills");
  const dataDir = join(root, "data");
  const scratchTmp = join(root, "tmp");
  const bindingFile = join(root, "binding.json");
  await mkdir(join(home, "server"), { recursive: true });
  await mkdir(join(skillsRoot, "demo-skill"), { recursive: true });
  await writeFile(
    join(skillsRoot, "demo-skill", "SKILL.md"),
    "---\nname: demo-skill\ndescription: Synthetic skill fixture\n---\nDemo body.\n",
  );
  await mkdir(dataDir, { recursive: true });
  await mkdir(scratchTmp, { recursive: true });
  await writeFile(join(home, "server", "package.json"), JSON.stringify({ name: "stub-hyperbot-server", type: "module" }));
  await writeStubPackage(home, "execution", "export const trustedHostExecutionPlugin = (profiles) => ({ id: 'trusted-host-execution', profiles });\n");
  await writeStubPackage(home, "core", "export const toolServices = { registered: { id: 'registered' }, scoped: { id: 'scoped' } };\n");
  await writeStubPackage(
    home,
    "web-search",
    "export const deepSeekSearchPlugin = () => ({ id: 'deepseek-search' });\n"
      + "export const webSearchToolPlugin = () => ({ id: 'web-search-tool', activate() {} });\n",
  );
  // Place agent-core and skills under packages/<short>/dist/index.js so
  // extension.mjs also exercises resolveHyperbotPackage fallback paths.
  for (const [pkg, source] of [
    ["agent-core", [
      "export function nativeToolIterationsPlugin(iterations) {",
      "  if (iterations !== 'unlimited' && (!Number.isSafeInteger(iterations) || iterations < 1)) {",
      "    throw new Error('Agent Core tool iterations must be a positive safe integer');",
      "  }",
      "  return { id: 'agent-core-tool-iterations', iterations };",
      "}",
      "",
    ].join("\n")],
    ["skills", [
      "export const skillReadCapabilities = undefined;",
      "export const nativeSkillsPlugin = () => ({ id: 'native-skills' });",
      "",
    ].join("\n")],
  ]) {
    const dist = join(home, "packages", pkg, "dist");
    await mkdir(dist, { recursive: true });
    await writeFile(join(dist, "index.js"), source);
  }
  await writeFile(bindingFile, JSON.stringify({ appId: "app-1", userId: "user-1", botId: "bot-1" }));
  return {
    HYPERBOT_HOME: home,
    SCIENCE_HYPERBOT_BINDING_FILE: bindingFile,
    SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "science-gateway",
    SCIENCE_HYPERBOT_MODEL_ROUTE_VERSION: "1",
    SCIENCE_HYPERBOT_MODEL_GATEWAY_URL: "http://127.0.0.1:4310/internal/hyperbot-model",
    SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN: randomUUID(),
    SCIENCE_AGENT_HYPERBOT_SKILLS_ROOT: skillsRoot,
    SCIENCE_DISCOVERY_DATA_DIR: dataDir,
    TMPDIR: scratchTmp,
    TMP: scratchTmp,
    TEMP: scratchTmp,
  };
}

async function loadExtensionPluginSummary(baseEnv, extraEnv = {}) {
  const script = `const mod = await import(${JSON.stringify(extensionUrl)});
const plugin = mod.default.plugins.find((entry) => entry?.id === "agent-core-tool-iterations");
process.stdout.write("\\n" + JSON.stringify({ count: mod.default.plugins.length, plugin }));`;
  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
    env: { PATH: process.env.PATH, ...baseEnv, ...extraEnv },
  });
  const lines = stdout.trim().split("\n");
  return { logs: lines.slice(0, -1).filter(Boolean), ...JSON.parse(lines.at(-1)) };
}

test("defaults native Hyperbot tool iterations to unlimited when unset or blank", () => {
  assert.equal(resolveNativeToolIterations({}), "unlimited");
  assert.equal(resolveNativeToolIterations({ SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS: "" }), "unlimited");
  assert.equal(resolveNativeToolIterations({ SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS: "   " }), "unlimited");
  assert.equal(resolveNativeToolIterations({ SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS: "unlimited" }), "unlimited");
  assert.equal(resolveNativeToolIterations({ SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS: " unlimited " }), "unlimited");
});

test("parses explicit positive safe integer tool iteration overrides and rejects invalid values", () => {
  assert.equal(resolveNativeToolIterations({ SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS: "1" }), 1);
  assert.equal(resolveNativeToolIterations({ SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS: " 192 " }), 192);
  for (const invalid of ["0", "-1", "1.5", "1e2", "0x10", "9007199254740992", "UNLIMITED", "abc"]) {
    assert.throws(
      () => resolveNativeToolIterations({ SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS: invalid }),
      /SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS must be "unlimited" or a positive safe integer/u,
      `expected ${invalid} to be rejected`,
    );
  }
});

test("host extension registers nativeToolIterationsPlugin('unlimited') by default and honors overrides", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sd-hyperbot-extension-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const baseEnv = await createStubHyperbotFixture(root);

  const byDefault = await loadExtensionPluginSummary(baseEnv);
  assert.deepEqual(byDefault.plugin, { id: "agent-core-tool-iterations", iterations: "unlimited" });
  assert.deepEqual(byDefault.logs, []);

  const overridden = await loadExtensionPluginSummary(baseEnv, { SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS: "192" });
  assert.deepEqual(overridden.plugin, { id: "agent-core-tool-iterations", iterations: 192 });
  assert.deepEqual(overridden.logs, ["Hyperbot native tool iteration limit: 192"]);

  await assert.rejects(
    () => loadExtensionPluginSummary(baseEnv, { SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS: "0" }),
    /SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS must be "unlimited" or a positive safe integer/u,
  );
});
