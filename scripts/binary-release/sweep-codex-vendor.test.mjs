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

import { createTest } from "../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { leftoverCodexVendorDirs } from "../../application/scripts/lib/payload-slim.mjs";
import { sweepCodexVendorToolchains } from "./sweep-codex-vendor.mjs";

const cliPath = fileURLToPath(new URL("./sweep-codex-vendor.mjs", import.meta.url));
const payloadScriptPath = fileURLToPath(new URL("./build-payload.sh", import.meta.url));

const VENDOR_DIRS = [
  "services/api/node_modules/.pnpm/@openai+codex@0.162.1-linux-x64/node_modules/@openai/codex/vendor",
  "services/api/node_modules/.pnpm/@openai+codex@0.162.1-linux-arm64/node_modules/@openai/codex/vendor",
];
const SDK_FILES = [
  "services/api/node_modules/.pnpm/@openai+codex-sdk@0.162.1/node_modules/@openai/codex-sdk/dist/index.js",
  "services/api/node_modules/.pnpm/@openai+codex-sdk@0.162.1/node_modules/@openai/codex-sdk/package.json",
];

function writeFixtureFile(root, relativePath, contents = "fixture\n") {
  const target = join(root, ...relativePath.split("/"));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

function codexPayloadFixture(context) {
  const root = mkdtempSync(join(tmpdir(), "codex-sweep-test-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [index, vendor] of VENDOR_DIRS.entries()) {
    const triple = index === 0 ? "x86_64-unknown-linux-musl" : "aarch64-unknown-linux-musl";
    writeFixtureFile(root, `${vendor}/${triple}/codex-package.json`, "{}\n");
    writeFixtureFile(root, `${vendor}/${triple}/codex-resources/zsh/bin/zsh`, "#!/bin/sh\n");
  }
  for (const file of SDK_FILES) writeFixtureFile(root, file, "// sdk\n");
  // A vendor directory without the content marker is unrelated and must stay.
  writeFixtureFile(root, "services/api/node_modules/.pnpm/other@1.0.0/node_modules/other/vendor/README.md", "keep\n");
  return root;
}

test("sweepCodexVendorToolchains removes .pnpm codex vendor dirs by marker and keeps the SDK", (context) => {
  const root = codexPayloadFixture(context);
  const removed = sweepCodexVendorToolchains(root);

  assert.deepEqual(removed, [...VENDOR_DIRS].sort());
  for (const vendor of VENDOR_DIRS) {
    assert.equal(existsSync(join(root, ...vendor.split("/"))), false, vendor);
  }
  for (const file of SDK_FILES) {
    assert.ok(existsSync(join(root, ...file.split("/"))), `SDK file must survive: ${file}`);
  }
  assert.ok(existsSync(join(
    root, ..."services/api/node_modules/.pnpm/other@1.0.0/node_modules/other/vendor/README.md".split("/"),
  )), "unmarked vendor directory must survive");
  assert.deepEqual(leftoverCodexVendorDirs(root), []);
});

test("the sweep CLI reports removed toolchains and succeeds on a clean payload", (context) => {
  const root = codexPayloadFixture(context);
  const cli = spawnSync(process.execPath, [cliPath, root], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /Swept 2 codex vendor toolchain\(s\)/);
  assert.deepEqual(leftoverCodexVendorDirs(root), []);

  const clean = spawnSync(process.execPath, [cliPath, root], { encoding: "utf8" });
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /no vendored toolchains found/);
});

test("build-payload.sh sweeps codex vendored toolchains from the payload app tree", () => {
  const source = readFileSync(payloadScriptPath, "utf8");
  assert.match(source, /node "\$script_dir\/sweep-codex-vendor\.mjs" "\$output\/app"/);
  const sweepAt = source.indexOf("sweep-codex-vendor.mjs");
  const glibcAt = source.indexOf("check-glibc-baseline.mjs");
  assert.ok(sweepAt >= 0 && glibcAt > sweepAt, "sweep must run before the glibc baseline gate");
  const syntax = spawnSync("bash", ["-n", payloadScriptPath], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
});
