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
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createTest } from "../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

import {
  findBilingualDocumentationGaps,
  findBrokenDocumentationTargets,
  trackedDocumentationFiles,
} from "./check-doc-links.mjs";
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("documentation target check accepts local files, anchors, and external URLs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "science-doc-links-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(join(root, "docs", "guide"), { recursive: true });
  await writeFile(join(root, "docs", "asset.png"), "asset");
  await writeFile(
    join(root, "docs", "guide", "page.md"),
    "[self](#section) [asset](../asset.png) [web](https://example.com)\n",
  );

  assert.deepEqual(await findBrokenDocumentationTargets(root, ["docs/guide/page.md"]), []);
});

test("documentation target check reports missing Markdown and HTML targets", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "science-doc-links-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(join(root, "docs"), { recursive: true });
  await writeFile(
    join(root, "docs", "page.md"),
    "[missing](missing.md)\n<img src=\"missing.png\" alt=\"missing\">\n",
  );

  const failures = await findBrokenDocumentationTargets(root, ["docs/page.md"]);
  assert.deepEqual(
    failures.map(({ kind, target }) => ({ kind, target })),
    [
      { kind: "link", target: "missing.md" },
      { kind: "image", target: "missing.png" },
    ],
  );
});

test("bilingual documentation inventory check accepts paired files and documented exceptions", () => {
  const paired = [
    "docs/en/README.md",
    "docs/zh/README.md",
    "docs/en/guide/page.md",
    "docs/zh/guide/page.md",
    "README.md",
    "docs/README.md",
  ];
  assert.deepEqual(findBilingualDocumentationGaps(paired), []);

  const asymmetric = [
    "docs/en/guide/page.md",
    "docs/zh/guide/page.md",
    "docs/en/only-en.md",
    "docs/zh/only-zh.md",
  ];
  assert.deepEqual(findBilingualDocumentationGaps(asymmetric), [
    { relativePath: "only-en.md", presentIn: "en", missingIn: "zh" },
    { relativePath: "only-zh.md", presentIn: "zh", missingIn: "en" },
  ]);
  assert.deepEqual(
    findBilingualDocumentationGaps(asymmetric, {
      "only-en.md": "historical English-only design note",
      "only-zh.md": "historical Chinese-only design note",
    }),
    [],
  );
});

test("tracked docs/en and docs/zh Markdown inventories match", () => {
  assert.deepEqual(findBilingualDocumentationGaps(trackedDocumentationFiles(repositoryRoot)), []);
});

test("documentation command rejects the original Issue #3253 asymmetry", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "science-doc-bilingual-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const oldAsymmetry = [
    "docs/en/design/desktop-research-package.md",
    "docs/en/developer-docs/session-titles.md",
    "docs/zh/reference/research-package.md",
  ];
  for (const file of oldAsymmetry) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), "# Page\n");
  }
  const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git(["init", "--initial-branch=main", "--quiet"]);
  git(["add", "."]);
  git([
    "-c", "user.name=ScienceDiscovery Test",
    "-c", "user.email=test@example.com",
    "commit", "--quiet", "--no-gpg-sign", "-m", "docs fixture",
  ]);

  const script = resolve(repositoryRoot, "scripts/check-doc-links.mjs");
  const result = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  for (const file of oldAsymmetry) {
    assert.match(result.stderr, new RegExp(file.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")));
  }
});
