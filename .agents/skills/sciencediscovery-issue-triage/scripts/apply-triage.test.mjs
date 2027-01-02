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

import test from "node:test";
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatDecisionNote, loadCatalog, planTriageMutation } from "./apply-triage.mjs";

const CATALOG_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../.github/labels.json",
);
const catalog = loadCatalog(CATALOG_PATH);
const allRepoLabels = new Set(catalog.labels.map((l) => l.name.toLowerCase()));

test("allows bot triage labels (priority, area, source, channel) and clears needs-triage", () => {
  const plan = planTriageMutation(
    catalog,
    {
      number: 8,
      state: "open",
      assignees: [],
      labels: [{ name: "bug" }, { name: "needs-triage" }],
    },
    {
      labels: ["priority:P0", "area:desktop", "source:manual-test", "channel:github"],
      clearNeedsTriage: true,
    },
    allRepoLabels,
  );
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.add, [
    "priority:P0",
    "area:desktop",
    "source:manual-test",
    "channel:github",
  ]);
  assert.deepEqual(plan.remove, ["needs-triage"]);
});

test("rejects human-only gates such as bot-develop and bot:ignore", () => {
  const plan = planTriageMutation(
    catalog,
    { number: 9, state: "open", assignees: [], labels: [{ name: "bug" }] },
    { labels: ["priority:P1", "bot-develop", "bot:ignore"] },
    allRepoLabels,
  );
  assert.equal(plan.ok, false);
  assert.ok(plan.errors.some((e) => e.includes('"bot-develop" is human-only')));
  assert.ok(plan.errors.some((e) => e.includes('"bot:ignore" is human-only')));
});

test("rejects dev priority on RFC issues while allowing area and channel", () => {
  const bad = planTriageMutation(
    catalog,
    { number: 2059, state: "open", assignees: [], labels: [{ name: "rfc" }] },
    { labels: ["priority:P1", "area:ci"] },
    allRepoLabels,
  );
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes("RFC issue cannot be assigned")));

  const good = planTriageMutation(
    catalog,
    { number: 2059, state: "open", assignees: [], labels: [{ name: "rfc" }] },
    { labels: ["area:ci", "channel:bot-relay"] },
    allRepoLabels,
  );
  assert.equal(good.ok, true);
  assert.deepEqual(good.add, ["area:ci", "channel:bot-relay"]);
});

test("preserves existing human priority/source/channel labels without overwriting", () => {
  const plan = planTriageMutation(
    catalog,
    {
      number: 10,
      state: "open",
      assignees: [],
      labels: [{ name: "bug" }, { name: "priority:P1" }, { name: "source:user-feedback" }],
    },
    { labels: ["priority:P0", "source:manual-test", "area:api"] },
    allRepoLabels,
  );
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.add, ["area:api"]);
  assert.equal(plan.skipped.length, 2);
});

test("skips assigned issues and rejects labels missing on the target repository", () => {
  const assigned = planTriageMutation(
    catalog,
    { number: 11, state: "open", assignees: [{ login: "dev" }], labels: [{ name: "bug" }] },
    { labels: ["priority:P2"] },
    allRepoLabels,
  );
  assert.equal(assigned.ok, false);

  const missingOnRepo = planTriageMutation(
    catalog,
    { number: 12, state: "open", assignees: [], labels: [{ name: "bug" }] },
    { labels: ["priority:P0"] },
    new Set(["bug"]),
  );
  assert.equal(missingOnRepo.ok, false);
  assert.ok(missingOnRepo.errors.some((e) => e.includes("does not exist on the target repository")));
});

test("decision note keeps policy and implementation-default entries distinguishable", () => {
  const note = formatDecisionNote([
    { attribution: "policy", text: "exactly one priority:* label per in-scope issue" },
    { attribution: "default", text: "second area:* only at >=25% changed lines and >=2 files" },
  ]);

  assert.match(note, /^- policy: exactly one priority:\* label per in-scope issue$/m);
  assert.match(note, /^- default: second area:\* only at >=25% changed lines and >=2 files/m);
  assert.match(note, /default: .*implementation choice, not a repository rule/m);
  assert.doesNotMatch(note, /^- policy: .*not a repository rule/m);
});

test("decision note rejects entries without a known policy/default attribution", () => {
  assert.throws(
    () => formatDecisionNote([{ text: "25% changed lines and >=2 files" }]),
    /missing or unknown attribution/,
  );
  assert.throws(
    () => formatDecisionNote([{ attribution: "rumour", text: "some threshold" }]),
    /missing or unknown attribution/,
  );
  assert.throws(
    () => formatDecisionNote([{ attribution: "default", text: "   " }]),
    /has no text/,
  );
  assert.throws(() => formatDecisionNote([]), /at least one attributed entry/);
});

test("decision note normalizes case and only adds the disclaimer once", () => {
  const note = formatDecisionNote([
    { attribution: "Policy", text: "human-only gates are never auto-applied" },
    {
      attribution: "DEFAULT",
      text: "conflict order: failing boundary first (implementation choice, not a repository rule)",
    },
  ]);

  assert.match(note, /^- policy: human-only gates are never auto-applied$/m);
  assert.equal(note.match(/not a repository rule/gi).length, 2, note);
});
