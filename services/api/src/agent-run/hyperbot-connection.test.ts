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

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { configuredAgentExecutor } from "./create-agent-run.js";
import {
  currentHyperbotConnection,
  hyperbotConnectionEnv,
  hyperbotConnectionPath,
  parseHyperbotConnectionFile,
  resolveHyperbotConnection,
  validateHyperbotConnectionValues,
  writeHyperbotConnection,
  type HyperbotConnectionValues,
} from "./hyperbot-connection.js";
import { classifyRunFailure } from "../run-failure.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });
const token = "science-hyperbot-fixture-token";
const gatewayToken = "science-hyperbot-gateway-token";
const complete: HyperbotConnectionValues = {
  url: "https://hyperbot.example.test",
  token,
  modelRoute: "science-text",
  model: "fixture-model",
};

async function fixture(context: { after: (fn: () => Promise<void>) => void }): Promise<{ dataDir: string; repositoryRoot: string }> {
  const root = await mkdtemp(join(tmpdir(), "sd-hyperbot-connection-"));
  const dataDir = join(root, "data");
  const repositoryRoot = join(root, "backend");
  await mkdir(dataDir, { recursive: true });
  await mkdir(repositoryRoot, { recursive: true });
  context.after(() => rm(root, { force: true, recursive: true }));
  return { dataDir, repositoryRoot };
}

async function writeFileAt(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify(value), "utf8");
}

test("a malformed connection file names the path and the field", () => {
  const path = "/tmp/connection.json";
  assert.throws(() => parseHyperbotConnectionFile(path, "{"), new RegExp(`Invalid Hyperbot connection file ${path}.*JSON`));
  assert.throws(() => parseHyperbotConnectionFile(path, "[]"), /top level must be an object/);
  assert.throws(() => parseHyperbotConnectionFile(path, JSON.stringify({ url: 3 })), /"url" must be a string/);
  assert.throws(() => parseHyperbotConnectionFile(path, JSON.stringify({ toolCatalog: { id: "catalog" } })), /toolCatalog/);
  assert.throws(() => parseHyperbotConnectionFile(path, JSON.stringify({ unlimitedModelTurns: "yes" })), /unlimitedModelTurns/);
  // Unknown keys are ignored so a newer file stays readable.
  assert.deepEqual(
    parseHyperbotConnectionFile(path, JSON.stringify({ url: "https://a.test", future: true })),
    { url: "https://a.test" },
  );
});

test("the data-directory file configures the executor and the environment wins per field", async (context) => {
  const { dataDir, repositoryRoot } = await fixture(context);
  const path = hyperbotConnectionPath({ dataDir, env: {} });
  await writeFileAt(path, { ...complete, botId: "bot-1", toolCatalog: { id: "science-tools", version: "1" } });

  const resolved = resolveHyperbotConnection({ dataDir, repositoryRoot, env: { SCIENCE_AGENT_EXECUTOR: "hyperbot" } });
  assert.equal(resolved.error, undefined);
  assert.equal(resolved.source, "file");
  assert.equal(resolved.env.SCIENCE_AGENT_HYPERBOT_URL, complete.url);
  assert.equal(resolved.env.SCIENCE_AGENT_HYPERBOT_BOT_ID, "bot-1");
  assert.equal(resolved.env.SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG, "science-tools");
  assert.equal(resolved.env.SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION, "1");

  // An explicit environment value still wins, including an empty one counting
  // as unset.
  const overridden = resolveHyperbotConnection({
    dataDir,
    repositoryRoot,
    env: { SCIENCE_AGENT_EXECUTOR: "hyperbot", SCIENCE_AGENT_HYPERBOT_URL: "https://external.example.test", SCIENCE_AGENT_HYPERBOT_MODEL: "" },
  });
  assert.equal(overridden.source, "env");
  assert.equal(overridden.env.SCIENCE_AGENT_HYPERBOT_URL, "https://external.example.test");
  assert.equal(overridden.env.SCIENCE_AGENT_HYPERBOT_MODEL, complete.model);

  const executor = configuredAgentExecutor({ SCIENCE_AGENT_EXECUTOR: "hyperbot" }, { dataDir, repositoryRoot });
  assert.equal(executor.name, "hyperbot");
  assert.doesNotThrow(() => executor.factory({} as never).constructor, "a configured factory is created without a run");
});

test("the read-only preset is used only when the data directory has no file", async (context) => {
  const { dataDir, repositoryRoot } = await fixture(context);
  const preset = join(repositoryRoot, "config", "hyperbot", "connection.json");
  await writeFileAt(preset, { ...complete, model: "preset-model" });
  const status = currentHyperbotConnection({ dataDir, repositoryRoot, enabled: true, env: { SCIENCE_AGENT_EXECUTOR: "hyperbot" } });
  assert.equal(status.status.configured, true);
  assert.equal(status.status.source, "preset");
  assert.equal(status.status.model, "preset-model");
  // A saved data-directory file outranks the preset.
  await writeHyperbotConnection({ dataDir, patch: { model: "saved-model" } });
  const saved = currentHyperbotConnection({ dataDir, repositoryRoot, enabled: true, env: { SCIENCE_AGENT_EXECUTOR: "hyperbot" } });
  assert.equal(saved.status.source, "file");
  assert.equal(saved.status.model, "saved-model");
});

test("a malformed file does not stop startup and is reported instead", async (context) => {
  const { dataDir, repositoryRoot } = await fixture(context);
  const path = hyperbotConnectionPath({ dataDir, env: {} });
  await mkdir(join(dataDir, "hyperbot"), { recursive: true });
  await writeFile(path, "{ not json", "utf8");

  const resolved = resolveHyperbotConnection({ dataDir, repositoryRoot, env: { SCIENCE_AGENT_EXECUTOR: "hyperbot" } });
  assert.match(resolved.error ?? "", /Invalid Hyperbot connection file/);
  assert.equal(resolved.env.SCIENCE_AGENT_HYPERBOT_URL, undefined);
  // The API still creates the executor: only a run reports the configuration.
  const executor = configuredAgentExecutor({ SCIENCE_AGENT_EXECUTOR: "hyperbot" }, { dataDir, repositoryRoot });
  assert.equal(executor.name, "hyperbot");
  let error: (Error & { code?: string }) | undefined;
  try { executor.factory({} as never); } catch (reason) { error = reason as Error & { code?: string }; }
  assert.ok(error);
  assert.equal(error.code, "hyperbot-unconfigured");
  assert.match(error.message, /Invalid Hyperbot connection file/);
  assert.equal(classifyRunFailure(error), "hyperbot-unconfigured");
  const status = currentHyperbotConnection({ dataDir, repositoryRoot, enabled: true, env: { SCIENCE_AGENT_EXECUTOR: "hyperbot" } });
  assert.equal(status.status.configured, false);
  assert.match(status.status.error ?? "", /Invalid Hyperbot connection file/);
});

test("an incomplete connection reports every missing field and never leaks the token", async (context) => {
  const { dataDir, repositoryRoot } = await fixture(context);
  const status = currentHyperbotConnection({ dataDir, repositoryRoot, enabled: true, env: { SCIENCE_AGENT_EXECUTOR: "hyperbot" } });
  assert.equal(status.status.configured, false);
  assert.deepEqual(status.status.missing, ["url", "token", "modelRoute", "model"]);

  await writeHyperbotConnection({ dataDir, patch: { url: complete.url, token } });
  const partial = currentHyperbotConnection({ dataDir, repositoryRoot, enabled: true, env: { SCIENCE_AGENT_EXECUTOR: "hyperbot" } });
  assert.deepEqual(partial.status.missing, ["modelRoute", "model"]);
  assert.equal(partial.status.hasToken, true);
  assert.ok(!JSON.stringify(partial.status).includes(token), "the token is never part of the status body");

  await writeHyperbotConnection({ dataDir, patch: { modelRoute: complete.modelRoute, gatewayToken } });
  const gateway = currentHyperbotConnection({ dataDir, repositoryRoot, enabled: true, env: { SCIENCE_AGENT_EXECUTOR: "hyperbot" } });
  assert.equal(gateway.status.configured, true);
  assert.equal(gateway.status.hasGatewayToken, true);
  assert.deepEqual(gateway.status.missing, []);
});

test("a run created without a connection fails with an actionable, classified message", async (context) => {
  const { dataDir, repositoryRoot } = await fixture(context);
  const executor = configuredAgentExecutor({ SCIENCE_AGENT_EXECUTOR: "hyperbot" }, { dataDir, repositoryRoot });
  let error: (Error & { code?: string }) | undefined;
  try { executor.factory({} as never); } catch (reason) { error = reason as Error & { code?: string }; }
  assert.ok(error);
  assert.match(error.message, /Hyperbot needs/);
  assert.match(error.message, /SCIENCE_AGENT_HYPERBOT_URL/);
  assert.match(error.message, /Ask your administrator/);
  assert.doesNotMatch(error.message, /Settings › Hyperbot connection/);
  assert.equal(error.code, "hyperbot-unconfigured");
  assert.equal(classifyRunFailure(error), "hyperbot-unconfigured");
});

test("values are validated with the executor's own rules, including a partial form", () => {
  assert.doesNotThrow(() => validateHyperbotConnectionValues({}));
  assert.doesNotThrow(() => validateHyperbotConnectionValues(complete));
  assert.throws(() => validateHyperbotConnectionValues({ url: "http://public.example.test" }), /HTTPS or loopback/);
  assert.throws(() => validateHyperbotConnectionValues({ token: "short" }), /Invalid Hyperbot model route or application token/);
  assert.throws(() => validateHyperbotConnectionValues({ modelRoute: "not a route" }), /Invalid Hyperbot model route/);
  assert.throws(() => validateHyperbotConnectionValues({ gatewayToken, token: gatewayToken }), /Invalid Hyperbot model route or application token/);
});

test("a save keeps, clears and writes fields with mode 0600", async (context) => {
  const { dataDir } = await fixture(context);
  await writeHyperbotConnection({ dataDir, patch: complete });
  const path = hyperbotConnectionPath({ dataDir, env: {} });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), complete);

  // `undefined` keeps, `null` clears, an empty string is a no-op.
  await writeHyperbotConnection({ dataDir, patch: { token: undefined, botId: null, model: "" } });
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), complete);

  await writeHyperbotConnection({ dataDir, patch: { token: gatewayToken } });
  assert.equal(JSON.parse(await readFile(path, "utf8")).token, gatewayToken);
  await assert.rejects(
    () => writeHyperbotConnection({ dataDir, patch: { url: "http://public.example.test" } }),
    /HTTPS or loopback/,
  );
});

test("the shared fixture maps to the environment the shell reader also produces", async () => {
  // `application/test/hyperbot-connection.test.ts` reads the same fixture. The
  // shell and the API each implement this file layout (one is plain JavaScript
  // for the packaged start-stack, one is TypeScript for the service), so both
  // are pinned to one mapping instead of being compared by eye.
  const fixture = fileURLToPath(new URL("../../../../test/fixtures/hyperbot-connection.json", import.meta.url));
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
