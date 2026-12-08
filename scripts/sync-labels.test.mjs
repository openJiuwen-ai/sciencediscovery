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
import {
  loadCatalog,
  validateCatalog,
  planLabelSync,
  planIssueMigration,
  planLabelRetirement,
} from "./sync-labels.mjs";

const CATALOG_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../.github/labels.json",
);
const catalog = loadCatalog(CATALOG_PATH);

test("repository .github/labels.json passes all validation invariants", () => {
  const errors = validateCatalog(catalog);
  assert.deepEqual(errors, []);
});

test("all 58 legacy labels are accounted for", () => {
  const accounted = new Set([
    ...catalog.keptLegacyLabels,
    ...catalog.migrations.map((m) => m.from),
  ]);
  assert.equal(accounted.size, 58);
});

test("triagePolicy keeps bot-develop human-only and allows triage bot on priority/area/source/channel", () => {
  const byName = new Map(catalog.labels.map((l) => [l.name, l]));
  assert.equal(byName.get("bot-develop").appliedBy, "maintainer");
  assert.equal(byName.get("bot:ignore").appliedBy, "maintainer");
  assert.equal(byName.get("priority:P0").appliedBy, "triage-bot-or-maintainer");
  assert.equal(byName.get("area:desktop").appliedBy, "triage-bot-or-maintainer");
  assert.ok(catalog.triagePolicy.humanOnlyLabels.includes("bot-develop"));
  assert.deepEqual(catalog.triagePolicy.rfcTriageDimensions, ["area", "channel"]);

  const broken = structuredClone(catalog);
  broken.labels.find((l) => l.name === "bot-develop").appliedBy = "bot";
  const errs = validateCatalog(broken);
  assert.ok(errs.some((e) => e.includes('Human-only label "bot-develop"')));
});

test("planLabelSync creates missing labels and updates drifted descriptions/colors", () => {
  const existing = [
    { name: "bug", color: "FBCA04", description: "Something isn't working" },
    { name: "bot-develop", color: "0E8A16", description: "Issues filed or owned by develop/issue bots" },
  ];
  const plan = planLabelSync(catalog, existing);
  assert.ok(plan.unchanged.includes("bug"));
  assert.ok(plan.update.some((u) => u.name === "bot-develop"));
  assert.ok(plan.create.some((c) => c.name === "priority:P0"));
  assert.ok(plan.create.some((c) => c.name === "area:desktop"));
  assert.ok(plan.create.some((c) => c.name === "channel:bot-relay"));
});

test("planIssueMigration migrates open issues by default and supports includeClosed (--state all)", () => {
  const closed = planIssueMigration(catalog, {
    number: 100,
    state: "closed",
    labels: [{ name: "priority/major" }],
  });
  assert.equal(closed, null);

  const closedAll = planIssueMigration(
    catalog,
    {
      number: 100,
      state: "closed",
      labels: [{ name: "priority/major" }, { name: "user_feedback" }],
    },
    { includeClosed: true },
  );
  assert.ok(closedAll);
  assert.deepEqual(closedAll.add.sort(), ["priority:P1", "source:user-feedback"]);
  assert.deepEqual(closedAll.remove.sort(), ["priority/major", "user_feedback"]);

  const closedPrAll = planIssueMigration(
    catalog,
    {
      number: 102,
      state: "closed",
      pull_request: { url: "https://example.invalid/pr/102" },
      labels: [{ name: "conflicted" }],
    },
    { includeClosed: true },
  );
  assert.equal(closedPrAll, null);

  const pr = planIssueMigration(catalog, {
    number: 101,
    state: "open",
    pull_request: { url: "https://example.invalid/pr/101" },
    labels: [{ name: "needs-human" }, { name: "conflicted" }],
  });
  assert.equal(pr, null);

  const openIssue = planIssueMigration(catalog, {
    number: 591,
    state: "open",
    labels: [
      { name: "priority:P3" },
      { name: "priority/major" },
      { name: "enhancement" },
      { name: "needs triage" },
      { name: "need-human" },
      { name: "needs-human" },
      { name: "agent-ready" },
      { name: "kind:bug" },
    ],
  });
  assert.ok(openIssue);
  assert.deepEqual(
    openIssue.add.sort(),
    ["bot-develop", "bot-needs-human", "feature", "needs-triage", "priority:P1", "priority:P2"],
  );
  // Phase 1 frozen labels (kind:bug) are NOT stripped in Phase 2.
  assert.deepEqual(
    openIssue.remove.sort(),
    [
      "agent-ready",
      "enhancement",
      "need-human",
      "needs triage",
      "needs-human",
      "priority/major",
      "priority:P3",
    ],
  );
});

test("planLabelRetirement blocks deletion while any open issue still uses the label", () => {
  const existing = [
    { name: "priority/major" },
    { name: "enhancement" },
    { name: "kind:bug" },
    { name: "needs-human" },
  ];
  const openIssues = [
    { number: 42, state: "open", labels: [{ name: "priority/major" }] },
  ];

  const plan = planLabelRetirement(catalog, existing, openIssues);
  assert.deepEqual(plan.blocked, [{ name: "priority/major", openIssueNumbers: [42] }]);
  assert.ok(plan.remove.includes("enhancement"));
  assert.ok(!plan.remove.includes("kind:bug"));
  assert.ok(!plan.remove.includes("needs-human"));
});
