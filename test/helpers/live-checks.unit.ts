// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createTest } from "../support/tagged/compat.mjs";
import { runLiveChecks } from "./live-checks.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

test("a failed live check does not hide later failures or passes", async () => {
  const ran: string[] = [];
  const failures: string[] = [];
  const snapshots: Array<Array<{ name: string; outcome: string }>> = [];
  const outcomes = await runLiveChecks({
    skills: async () => { ran.push("skills"); throw new Error("resource missing"); },
    "skill-switch": async () => { ran.push("skill-switch"); },
    trajectory: async () => { ran.push("trajectory"); throw new Error("context missing"); },
    language: async () => { ran.push("language"); },
  }, ["skills", "skill-switch", "trajectory", "language"], {
    record: values => snapshots.push(structuredClone(values)),
    reportFailure: (name, error) => failures.push(`${name}: ${error.message}`),
  });
  assert.deepEqual(ran, ["skills", "skill-switch", "trajectory", "language"]);
  assert.deepEqual(outcomes.map(result => result.outcome), ["FAIL", "PASS", "FAIL", "PASS"]);
  assert.deepEqual(failures, ["skills: resource missing", "trajectory: context missing"]);
  assert.deepEqual(snapshots[0], []);
  assert.deepEqual(snapshots.at(-1), outcomes);
});

test("successful live checks all remain successful", async () => {
  const outcomes = await runLiveChecks({ first: async () => {}, second: async () => {} }, ["first", "second"]);
  assert.deepEqual(outcomes, [{ name: "first", outcome: "PASS" }, { name: "second", outcome: "PASS" }]);
});

test("unknown check names are rejected before any check executes", async () => {
  let ran = false;
  for (const name of ["typo", "toString"]) {
    await assert.rejects(runLiveChecks({ known: async () => { ran = true; } }, ["known", name]), /unknown check/);
  }
  assert.equal(ran, false);
});
