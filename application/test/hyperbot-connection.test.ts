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

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

import {
  applyHyperbotConnectionEnv,
  hyperbotConnectionEnv,
  hyperbotConnectionMissing,
  hyperbotConnectionPath,
  loadHyperbotConnectionEnv,
  parseHyperbotConnectionFile,
} from "../../scripts/lib/hyperbot-connection.mjs";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { force: true, recursive: true });
});

async function fixture(): Promise<{ dataDir: string; repositoryRoot: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "sd-shell-hyperbot-"));
  roots.push(root);
  const dataDir = join(root, "data");
  const repositoryRoot = join(root, "backend");
  await mkdir(dataDir, { recursive: true });
  await mkdir(repositoryRoot, { recursive: true });
  return { dataDir, repositoryRoot, cleanup: () => rm(root, { force: true, recursive: true }) };
}

async function save(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify(value), "utf8");
}

test("the shell reads the data-directory file into the environment the stack needs", async () => {
  const { dataDir, repositoryRoot } = await fixture();
  await save(hyperbotConnectionPath({ dataDir, env: {} }), {
    url: "https://hyperbot.example.test",
    token: "science-hyperbot-fixture-token",
    modelRoute: "science-text",
    model: "fixture-model",
    botId: "bot-1",
    toolCatalog: { id: "science-tools", version: "1" },
    unlimitedModelTurns: true,
  });
  const result = loadHyperbotConnectionEnv({ dataDir, repositoryRoot, env: {} });
  assert.equal(result.error, undefined);
  assert.equal(result.source, "file");
  assert.deepEqual(result.env, {
    SCIENCE_AGENT_HYPERBOT_URL: "https://hyperbot.example.test",
    SCIENCE_AGENT_HYPERBOT_TOKEN: "science-hyperbot-fixture-token",
    SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "science-text",
    SCIENCE_AGENT_HYPERBOT_MODEL: "fixture-model",
    SCIENCE_AGENT_HYPERBOT_BOT_ID: "bot-1",
    SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG: "science-tools",
    SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION: "1",
    SCIENCE_AGENT_HYPERBOT_UNLIMITED_MODEL_TURNS: "1",
  });
});

test("an existing environment value wins and is never overwritten", async () => {
  const { dataDir, repositoryRoot } = await fixture();
  await save(hyperbotConnectionPath({ dataDir, env: {} }), {
    url: "https://from-file.example.test",
    token: "science-hyperbot-fixture-token",
    modelRoute: "science-text",
    model: "fixture-model",
  });
  const target: NodeJS.ProcessEnv = {
    SCIENCE_AGENT_HYPERBOT_URL: "https://from-env.example.test",
    SCIENCE_AGENT_HYPERBOT_MODEL: "",
  };
  const result = applyHyperbotConnectionEnv(target, { dataDir, repositoryRoot });
  assert.equal(result.source, "env");
  assert.equal(target.SCIENCE_AGENT_HYPERBOT_URL, "https://from-env.example.test");
  // An empty variable counts as unset, so the file fills it.
  assert.equal(target.SCIENCE_AGENT_HYPERBOT_MODEL, "fixture-model");
  assert.equal(target.SCIENCE_AGENT_HYPERBOT_TOKEN, "science-hyperbot-fixture-token");
});

test("the packaged preset fills the gap and a malformed file is reported, not thrown", async () => {
  const { dataDir, repositoryRoot } = await fixture();
  await save(join(repositoryRoot, "config", "hyperbot", "connection.json"), {
    url: "https://preset.example.test",
    token: "science-hyperbot-fixture-token",
    modelRoute: "science-text",
    model: "preset-model",
  });
  const preset = loadHyperbotConnectionEnv({ dataDir, repositoryRoot, env: {} });
  assert.equal(preset.source, "preset");
  assert.equal(preset.env.SCIENCE_AGENT_HYPERBOT_URL, "https://preset.example.test");

  const writable = hyperbotConnectionPath({ dataDir, env: {} });
  await mkdir(join(dataDir, "hyperbot"), { recursive: true });
  await writeFile(writable, "{ broken", "utf8");
  const broken = loadHyperbotConnectionEnv({ dataDir, repositoryRoot, env: {} });
  assert.match(broken.error ?? "", /Invalid Hyperbot connection file/);
  assert.deepEqual(broken.env, {});
  // The shell still starts; the API reports the readable error.
  const target: NodeJS.ProcessEnv = { SCIENCE_AGENT_EXECUTOR: "hyperbot" };
  assert.equal(applyHyperbotConnectionEnv(target, { dataDir, repositoryRoot }).error !== undefined, true);
  assert.equal(target.SCIENCE_AGENT_HYPERBOT_URL, undefined);
});

test("missing fields are reported in the order the guide shows them", () => {
  assert.deepEqual(hyperbotConnectionMissing({}), ["url", "token", "modelRoute", "model"]);
  assert.deepEqual(hyperbotConnectionMissing({
    SCIENCE_AGENT_HYPERBOT_URL: "https://a.test",
    SCIENCE_AGENT_HYPERBOT_TOKEN: "token",
    SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "science-text",
    SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN: "gateway",
  }), []);
  assert.deepEqual(hyperbotConnectionMissing({
    SCIENCE_AGENT_HYPERBOT_URL: "https://a.test",
    SCIENCE_AGENT_HYPERBOT_TOKEN: "token",
    SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "science-text",
  }), ["model"]);
});

test("a wrong field type names the file and the field", () => {
  assert.throws(
    () => parseHyperbotConnectionFile("/tmp/x.json", JSON.stringify({ token: 4 })),
    /Invalid Hyperbot connection file \/tmp\/x\.json: "token" must be a string/,
  );
  assert.throws(
    () => parseHyperbotConnectionFile("/tmp/x.json", "nope"),
    /the JSON could not be parsed/,
  );
});

test("the shared fixture maps to the environment the API also reads", async () => {
  // `services/api/src/agent-run/hyperbot-connection.test.ts` reads the same
  // fixture: the JavaScript reader in the shell and the TypeScript reader in
  // the API are two implementations of one file layout, and this pins both to
  // the same mapping instead of trusting them to stay in step by inspection.
  const fixture = fileURLToPath(new URL("../../test/fixtures/hyperbot-connection.json", import.meta.url));
  const values = parseHyperbotConnectionFile(fixture, await readFile(fixture, "utf8"));
  assert.deepEqual(hyperbotConnectionEnv(values), {
    SCIENCE_AGENT_HYPERBOT_URL: "https://hyperbot.example.test",
    SCIENCE_AGENT_HYPERBOT_TOKEN: "science-hyperbot-fixture-token",
    SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "science-text",
    SCIENCE_AGENT_HYPERBOT_MODEL: "fixture-model",
    SCIENCE_AGENT_HYPERBOT_BOT_ID: "bot-1",
    SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG: "science-tools",
    SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION: "1",
    SCIENCE_AGENT_HYPERBOT_UNLIMITED_MODEL_TURNS: "1",
  });
});
