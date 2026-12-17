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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import type { SkillDescriptor, SkillHubInstallation } from "@sciencediscovery/schema";

import { projectInstallation } from "./installations.js";

const DIGEST_A = "1a".repeat(32);
const DIGEST_B = "2b".repeat(32);

function installed(overrides: Partial<SkillDescriptor> = {}): SkillDescriptor {
  return {
    currentRevision: 1,
    description: "",
    diagnostics: [],
    hash: "hash",
    id: "abalign",
    name: "abalign",
    readOnly: false,
    resourceSummary: { bytes: 0, files: 0, kinds: { asset: 0, other: 0, reference: 0, script: 0 } },
    source: "managed",
    version: "revision:1",
    ...overrides,
  };
}

function release(sha256: string, revision = 1): SkillHubInstallation {
  return { assetId: "biology/bioinformatics/abalign", revision, sha256, size: 1859, version: "snapshot-20261125" };
}

const listed = (sha256 = DIGEST_A) => ({ name: "abalign", sha256 });

test("a Skill the catalog does not hold is simply not installed", () => {
  assert.deepEqual(projectInstallation(listed(), undefined), { kind: "not-installed" });
});

test("a Skill installed from the listed release is installed and up to date", () => {
  const state = projectInstallation(listed(), installed({ skillHub: release(DIGEST_A) }));
  assert.deepEqual(state, { kind: "installed", locallyModified: false, revision: 1, skillId: "abalign", updateAvailable: false });
});

test("an update is offered when the hub lists another package than the one installed", () => {
  // The package digest is the whole comparison. The version strings play no
  // part: the hub may refresh the bytes behind one version, so they would not
  // be a check. That is also why this function never reads one.
  const state = projectInstallation(listed(DIGEST_B), installed({ skillHub: release(DIGEST_A) }));
  assert.deepEqual(state, { kind: "installed", locallyModified: false, revision: 1, skillId: "abalign", updateAvailable: true });
});

test("a Skill edited after its hub install says so, by comparing the current revision with the hub's", () => {
  const state = projectInstallation(listed(), installed({ currentRevision: 3, skillHub: release(DIGEST_A, 2) }));
  assert.equal(state.kind, "installed");
  assert.deepEqual(state, { kind: "installed", locallyModified: true, revision: 3, skillId: "abalign", updateAvailable: false });
});

test("a Skill of the same name that did not come from the hub owns the name", () => {
  assert.deepEqual(projectInstallation(listed(), installed()), { kind: "name-taken", skillId: "abalign" });
  // An upload whose content happens to equal the release is still not hub-tracked.
  assert.deepEqual(projectInstallation(listed(), installed({ hash: "same-bytes" })), { kind: "name-taken", skillId: "abalign" });
});

test("a built-in of the same name owns the name too", () => {
  assert.deepEqual(projectInstallation(listed(), installed({ readOnly: true, source: "built-in" })), { kind: "name-taken", skillId: "abalign" });
});

test("a name the catalog could never hold is incompatible before anything else is considered", () => {
  for (const name of ["Bad_Name", "abalign.", "a--b", "-abalign", "abalign-", "x".repeat(65)]) {
    assert.deepEqual(projectInstallation({ name, sha256: DIGEST_A }, undefined), { kind: "incompatible", reason: "name-rule" }, name);
    // Even when something of that name is installed, the reason is the name.
    assert.deepEqual(projectInstallation({ name, sha256: DIGEST_A }, installed({ id: name, name })), { kind: "incompatible", reason: "name-rule" }, name);
  }
  // Sixty-four characters is the longest name the catalog holds.
  assert.equal(projectInstallation({ name: "x".repeat(64), sha256: DIGEST_A }, undefined).kind, "not-installed");
});
