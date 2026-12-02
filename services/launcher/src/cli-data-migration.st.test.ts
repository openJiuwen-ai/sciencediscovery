// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import { repositoryPath } from "../../../test/helpers/repository.js";
import { createTest } from "../../../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:none"],
});

const newer = "science-discovery-data";
const older = "science-agent-data";
const current = ".sciencediscovery-data";

async function setup(t: TestContext) {
  const root = await mkdtemp(resolve(tmpdir(), "sd-cli-migration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const missingPayload = resolve(root, "payload-not-installed");
  const cleanerEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^SCIENCE_|^SCIENTIFIC_ENVS$|^NODE_OPTIONS$/i.test(key)));
  function invoke(args: string[] = ["serve"], overrides: NodeJS.ProcessEnv = {}) {
    return new Promise<{ code: number; stdout: string; stderr: string }>((done, reject) => {
      const command = ["--import", import.meta.resolve("tsx"), repositoryPath("services/launcher/src/main.ts"), ...args];
      execFile(process.execPath, command, {
        cwd: root,
        env: { ...cleanerEnv, SCIENCE_DISCOVERY_PAYLOAD_DIR: missingPayload, ...overrides },
        timeout: 15_000,
        windowsHide: true,
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") reject(error);
        else done({ code: error ? Number(error.code) : 0, stdout, stderr });
      });
    });
  }
  async function seed(directory: string, contents: string) {
    await mkdir(resolve(root, directory, "nested"), { recursive: true });
    await writeFile(resolve(root, directory, "nested", "state.txt"), contents);
  }
  const restore = (directory: string) => readFile(resolve(root, directory, "nested", "state.txt"), "utf8");
  const dirs = () => readdir(root);
  const write = (name: string, content: string) => writeFile(resolve(root, name), content);
  return { root, invoke, seed, restore, dirs, write };
}

function assertPayloadFailure(result: { code: number; stdout: string; stderr: string }) {
  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /SCIENCE_DISCOVERY_PAYLOAD_DIR points at .*payload-not-installed/);
}

test("serving with both legacy data generations imports the newest and keeps the older tree intact", async t => {
  const run = await setup(t);
  await run.seed(older, "older");
  await run.seed(newer, "newer\n科研");
  const result = await run.invoke();
  assertPayloadFailure(result);
  assert.equal(await run.restore(current), "newer\n科研");
  assert.equal(await run.restore(older), "older");
  assert.ok(!(await run.dirs()).includes(newer));
  assert.match(result.stderr, /Imported legacy runtime data[^\n]*science-discovery-data/);
  assert.match(result.stderr, /Skipped importing legacy runtime data[^\n]*science-agent-data[^\n]*target already exists/);
});

test("a second serve after a payload startup failure reuses migrated data and keeps a newly edited file", async t => {
  const run = await setup(t);
  await run.seed(older, "first generation");
  assertPayloadFailure(await run.invoke());
  assert.equal(await run.restore(current), "first generation");
  await run.write(`${current}/nested/state.txt`, "edited after migration");
  const retry = await run.invoke();
  assertPayloadFailure(retry);
  assert.equal(await run.restore(current), "edited after migration");
  assert.ok(!(await run.dirs()).includes(older));
  assert.doesNotMatch(retry.stderr, /Imported legacy runtime data/);
});

test("a legacy name occupied by a file is preserved while the other generation is imported", async t => {
  const run = await setup(t);
  await run.write(newer, "keep this operator file");
  await run.seed(older, "recoverable legacy data");
  const result = await run.invoke();
  assertPayloadFailure(result);
  assert.match(result.stderr, /source is not a directory/);
  assert.equal(await readFile(resolve(run.root, newer), "utf8"), "keep this operator file");
  assert.equal(await run.restore(current), "recoverable legacy data");
});

test("a file at the current data location is kept and moving it aside enables a later migration", async t => {
  const run = await setup(t);
  await run.write(current, "keep current data location");
  await run.seed(newer, "unmoved legacy data");
  const result = await run.invoke();
  assertPayloadFailure(result);
  assert.match(result.stderr, /target already exists/);
  assert.equal(await readFile(resolve(run.root, current), "utf8"), "keep current data location");
  assert.equal(await run.restore(newer), "unmoved legacy data");
  await rename(resolve(run.root, current), resolve(run.root, "saved-current"));
  assertPayloadFailure(await run.invoke());
  assert.equal(await run.restore(current), "unmoved legacy data");
  assert.equal(await readFile(resolve(run.root, "saved-current"), "utf8"), "keep current data location");
});

test("an explicit relative data flag protects both the legacy and existing custom directories", async t => {
  const run = await setup(t);
  await run.seed(newer, "legacy");
  await run.seed("custom 目录", "current custom");
  const result = await run.invoke(["serve", "--data-dir", "custom 目录"], { SCIENCE_AGENT_DATA_DIR: "old-env" });
  assertPayloadFailure(result);
  assert.equal(await run.restore(newer), "legacy");
  assert.equal(await run.restore("custom 目录"), "current custom");
  assert.ok(!(await run.dirs()).includes(current));
  assert.doesNotMatch(result.stderr, /legacy runtime data|SCIENCE_AGENT_DATA_DIR is deprecated/);
});

test("the implicit dotenv legacy data override suppresses migration and emits a value-free compatibility diagnostic", async t => {
  const run = await setup(t);
  await run.seed(older, "profile before restart");
  const selected = "separate profile 目录";
  await run.write(".env", `# imported operator configuration\r\nexport SCIENCE_AGENT_DATA_DIR='${selected}'\r\n`);
  const result = await run.invoke();
  assertPayloadFailure(result);
  assert.match(result.stderr, /SCIENCE_AGENT_DATA_DIR is deprecated/);
  assert.ok(!result.stderr.includes(selected));
  assert.equal(await run.restore(older), "profile before restart");
  assert.ok(!(await run.dirs()).includes(current));
});

test("invalid CLI settings abort before moving legacy data and a corrected invocation can import it", async t => {
  const run = await setup(t);
  await run.seed(newer, "kept after argument error");
  const rejected = await run.invoke(["serve", "--port", "65536"]);
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /--port.*(?:65535|valid port)/);
  assert.equal(await run.restore(newer), "kept after argument error");
  assert.ok(!(await run.dirs()).includes(current));
  assertPayloadFailure(await run.invoke(["serve", "--port", "4310"]));
  assert.equal(await run.restore(current), "kept after argument error");
});

test("help remains usable during a missing-runtime recovery and does not migrate existing data", async t => {
  const run = await setup(t);
  await run.seed(older, "used by serve only");
  const result = await run.invoke(["--help"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^Usage: ScienceDiscovery <command> \[options\]/);
  assert.match(result.stdout, /^  serve\s+Start the Desktop client/m);
  assert.equal(result.stderr, "");
  assert.equal(await run.restore(older), "used by serve only");
  assert.ok(!(await run.dirs()).includes(current));
});
