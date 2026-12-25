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
 * Independent synthetic A/B package: prepare through the stub export, then
 * import through the same inspect/import path the desktop dialog uses.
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
const tool = fileURLToPath(new URL("../../../scripts/evolve-memory/prepare-synthetic-ab-package.ts", import.meta.url));

test("the synthetic A/B package imports as a read-only snapshot, writable copy and replay", async () => {
  const prepareDir = await mkdtemp(resolve(tmpdir(), "synthetic-ab-prepare-"));
  const verifyDir = await mkdtemp(resolve(tmpdir(), "synthetic-ab-verify-"));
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
      snapshotRunId: string;
      copyRunId: string;
      childRunId: string;
      nativeVerified: boolean;
      diagnosticLog: string[];
      productionEngines: { fullRoundInheritance: boolean; inRoundRecovery: boolean };
    };
    assert.equal(exported.bytes > 32, true);
    const expected = JSON.parse(await readFile(exported.expectedFile, "utf8")) as {
      committedItems: string[];
      nextAddedItem: string;
      nativeVerified: boolean;
      containsRealData: boolean;
      containsCredentials: boolean;
      containsExecutableCode: boolean;
      containsModels: boolean;
      productionEngines: { fullRoundInheritance: boolean; inRoundRecovery: boolean; note: string };
    };
    assert.deepEqual(expected.committedItems, ["A", "B"]);
    assert.equal(expected.nextAddedItem, "n3");
    assert.equal(expected.nativeVerified, false);
    assert.equal(expected.containsRealData, false);
    assert.equal(expected.containsCredentials, false);
    assert.equal(expected.containsExecutableCode, false);
    assert.equal(expected.containsModels, false);
    assert.equal(expected.productionEngines.fullRoundInheritance, false);
    assert.equal(expected.productionEngines.inRoundRecovery, false);
    assert.match(expected.productionEngines.note, /完整轮次继承/);
    assert.match(expected.productionEngines.note, /轮内恢复/);
    assert.equal(verified.nativeVerified, false);
    assert.equal(verified.productionEngines.fullRoundInheritance, false);
    assert.equal(verified.productionEngines.inRoundRecovery, false);
    assert.deepEqual(verified.diagnosticLog, ["n3"]);
    assert.deepEqual((await readdir(prepareDir)).sort(), ["expected.json", "synthetic-ab.sdresearch"]);
    assert.notEqual(verified.snapshotRunId, verified.copyRunId);
    assert.notEqual(verified.copyRunId, verified.childRunId);
  } finally {
    await rm(prepareDir, { force: true, recursive: true });
    await rm(verifyDir, { force: true, recursive: true });
  }
});

test("the package tool refuses a directory that is not empty", async () => {
  const occupied = await mkdtemp(resolve(tmpdir(), "synthetic-ab-occupied-"));
  try {
    await execFileWrite(occupied);
    await assert.rejects(
      () => runFile(process.execPath, ["--import", "tsx", tool, "prepare", "--out", occupied]),
      /directory is not empty/,
    );
  } finally {
    await rm(occupied, { force: true, recursive: true });
  }
});

async function execFileWrite(dir: string): Promise<void> {
  const { writeFile } = await import("node:fs/promises");
  await writeFile(resolve(dir, "occupied.txt"), "keep");
}
