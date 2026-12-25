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

/**
 * Independent synthetic history package: prepare through the stub export,
 * then import through the same inspect/import path the desktop dialog uses
 * and verify remapped history citations.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const runFile = promisify(execFile);
const tool = fileURLToPath(new URL("../../../scripts/evolve-memory/prepare-synthetic-history-package.ts", import.meta.url));

test("the synthetic history package restores mapped citations after import and copy", { timeout: 240_000 }, async () => {
  const prepareDir = await mkdtemp(resolve(tmpdir(), "synthetic-history-prepare-"));
  const verifyDir = await mkdtemp(resolve(tmpdir(), "synthetic-history-verify-"));
  await rm(prepareDir, { force: true, recursive: true });
  await rm(verifyDir, { force: true, recursive: true });
  try {
    const prepared = await runFile(process.execPath, [
      "--import", "tsx", tool, "run", "--prepare", prepareDir, "--verify", verifyDir,
    ], { timeout: 180_000 });
    const lines = prepared.stdout.trim().split("\n").filter(Boolean);
    assert.equal(lines.length >= 2, true, prepared.stdout);
    const exported = JSON.parse(lines[0]!) as { packageFile: string; expectedFile: string; bytes: number };
    const verified = JSON.parse(lines[1]!) as {
      snapshotHits: number;
      copyHits: number;
      nativeVerified: boolean;
    };
    assert.equal(exported.bytes > 32, true);
    const expected = JSON.parse(await readFile(exported.expectedFile, "utf8")) as {
      queryObject: string;
      nativeVerified: boolean;
      containsRealData: boolean;
      containsBiologicalData: boolean;
      officialPackage: string[];
      testInjectionOnly: string[];
    };
    assert.equal(expected.queryObject, "seq.fa");
    assert.equal(expected.nativeVerified, false);
    assert.equal(expected.containsRealData, false);
    assert.equal(expected.containsBiologicalData, false);
    assert.equal(expected.officialPackage.length > 0, true);
    assert.equal(expected.testInjectionOnly.length > 0, true);
    assert.equal(verified.nativeVerified, false);
    assert.equal(verified.snapshotHits > 0, true);
    assert.equal(verified.copyHits > 0, true);
    assert.deepEqual((await readdir(prepareDir)).sort(), [
      "checklist.md",
      "expected.json",
      "synthetic-history.sdresearch",
    ]);
  } finally {
    await rm(prepareDir, { force: true, recursive: true });
    await rm(verifyDir, { force: true, recursive: true });
  }
});
