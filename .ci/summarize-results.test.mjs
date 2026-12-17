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

import { createTest } from "../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const summaryCli = join(repositoryRoot, ".ci", "summarize-results.mjs");
const gateCli = join(repositoryRoot, ".ci", "tagged-summary.mjs");
const digest = "a".repeat(64);

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "ci-summary-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function passing(overrides = {}) {
  return {
    status: "PASS",
    exitCode: 0,
    planDigest: digest,
    planned: 4,
    collected: 4,
    executed: 4,
    passed: 4,
    failed: 0,
    skipped: 0,
    blocked: 0,
    notRun: 0,
    providerFaults: 0,
    ...overrides,
  };
}

function writeSummary(root, layer, summary, nested = true) {
  const directory = nested ? join(root, layer, "tagged") : join(root, layer);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
}

function run(script, root, { cwd = repositoryRoot, unsetResults = false } = {}) {
  const env = { ...process.env };
  delete env.GITHUB_STEP_SUMMARY;
  if (unsetResults) delete env.CI_RESULTS_DIR;
  else env.CI_RESULTS_DIR = root;
  return spawnSync(process.execPath, [script], { cwd, env, encoding: "utf8" });
}

function escape(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function rowFor(report, layer) {
  const line = report.split("\n").find(candidate => candidate.startsWith(`| ${layer} |`));
  if (!line) return undefined;
  const cells = line.split("|").slice(1, -1).map(cell => cell.trim());
  return {
    layer: cells[0],
    planDigest: cells[1],
    planned: cells[2],
    collected: cells[3],
    executed: cells[4],
    passed: cells[5],
    recoveredAfterRetry: cells[6],
    failed: cells[7],
    skipped: cells[8],
    blocked: cells[9],
    notRun: cells[10],
    providerFaults: cells[11],
  };
}

function rowOrder(report) {
  return [...report.matchAll(/^\| ([^|]+?) \| `[0-9a-f]{12}` \|/gm)].map(match => match[1]);
}

test("all three layers are reported with their own planned, executed, passed, failed and skipped counts", t => {
  const root = fixture(t);
  writeSummary(root, "ut", passing({ planned: 10, collected: 10, executed: 10, passed: 10 }));
  writeSummary(root, "st", passing({ planned: 6, collected: 6, executed: 6, passed: 6 }));
  writeSummary(root, "e2e", passing({ planned: 4, collected: 4, executed: 4, passed: 4 }));

  const result = run(summaryCli, root);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /### Shared plan/);
  // Directory names sort deterministically, so the table does too.
  assert.deepEqual(rowOrder(result.stdout), ["e2e", "st", "ut"]);
  const ut = rowFor(result.stdout, "ut");
  assert.equal(ut.planned, "10");
  assert.equal(ut.executed, "10");
  assert.equal(ut.passed, "10");
  assert.equal(ut.failed, "0");
  assert.equal(ut.skipped, "0");
  assert.equal(rowFor(result.stdout, "st").planned, "6");
  assert.equal(rowFor(result.stdout, "e2e").planned, "4");
});

test("a partially populated results directory reports only the layers that have a plan", t => {
  const root = fixture(t);
  writeSummary(root, "ut", passing());
  writeSummary(root, "st", passing({ planned: 2, collected: 2, executed: 2, passed: 2 }));

  const result = run(summaryCli, root);

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(rowOrder(result.stdout), ["st", "ut"]);
  assert.equal(rowFor(result.stdout, "e2e"), undefined);
  assert.doesNotMatch(result.stdout, /no frozen plan reported/);
});

test("a missing results directory exits non-zero and names the resolved root", t => {
  const root = fixture(t);
  const missing = join(root, "absent");

  const result = run(summaryCli, missing);

  assert.equal(result.status, 1);
  assert.match(result.stdout, new RegExp(`no frozen plan reported under ${escape(missing)}`));
  assert.match(result.stderr, new RegExp(`No CI layer results found under ${escape(missing)}`));
  assert.deepEqual(rowOrder(result.stdout), []);
});

test("an empty results directory exits non-zero and names the resolved root", t => {
  const root = fixture(t);

  const result = run(summaryCli, root);

  assert.equal(result.status, 1);
  assert.match(result.stderr, new RegExp(`No CI layer results found under ${escape(root)}`));
  assert.match(result.stderr, /CI_RESULTS_DIR=/);
});

test("a run-layer summary without plan counts is absent, not reported as zeros", t => {
  const root = fixture(t);
  // The shape .ci/run-layer.mjs writes: exit code and per-step timings only.
  writeSummary(root, "ut", {
    layer: "ut",
    status: "passed",
    exitCode: 0,
    outcomes: [],
    startedAt: "2026-12-09T00:00:00.000Z",
    finishedAt: "2026-12-09T00:00:01.000Z",
    durationMs: 1000,
  }, false);

  const result = run(summaryCli, root);

  assert.equal(result.status, 1);
  assert.equal(rowFor(result.stdout, "ut"), undefined);
  assert.match(result.stderr, new RegExp(`No CI layer results found under ${escape(root)}`));
});

test("failed and skipped counts stay visible and fail the command", t => {
  const root = fixture(t);
  writeSummary(root, "ut", passing({ status: "FAIL", planned: 10, collected: 10, executed: 10, passed: 8, failed: 1, skipped: 1 }));

  const result = run(summaryCli, root);

  assert.equal(result.status, 1);
  const ut = rowFor(result.stdout, "ut");
  assert.equal(ut.failed, "1");
  assert.equal(ut.skipped, "1");
  assert.match(result.stdout, /ut: 1 failed/);
  assert.match(result.stdout, /ut: 1 skipped/);
});

test("without CI_RESULTS_DIR the default .tmp/ci-results is resolved under the working directory", t => {
  const root = fixture(t);
  const defaultRoot = join(root, ".tmp", "ci-results");
  writeSummary(defaultRoot, "ut", passing());

  const result = run(summaryCli, root, { cwd: root, unsetResults: true });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(rowFor(result.stdout, "ut").planned, "4");
});

test("the affected ST selection is rendered between the table and the Problems list", t => {
  const root = fixture(t);
  writeSummary(root, "st", passing({ planned: 20, collected: 20, executed: 20, passed: 19, skipped: 1 }));
  const deferred = Array.from({ length: 51 }, (_, index) => `services/api/file.st.test.ts::deferred-${index}@linux/amd64`);
  mkdirSync(join(root, "st", "tagged"), { recursive: true });
  writeFileSync(join(root, "st", "tagged", "affected-selection.json"), JSON.stringify({
    groupCount: 20, budget: 20, affectedGroups: 21, deferred,
  }));

  const result = run(summaryCli, root);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /### Affected ST selection/);
  assert.match(result.stdout, /Scheduled 20 of 21 affected worker groups \(budget 20\)/);
  assert.match(result.stdout, /51 affected test identities deferred/);
  assert.ok(result.stdout.includes(deferred[49]));
  assert.ok(!result.stdout.includes(deferred[50]));
  assert.match(result.stdout, /Showing 50 of 51 deferred identities/);
  assert.ok(result.stdout.includes("The `st-results` artifact contains the full list in `st/tagged/affected-selection.json`."));
  // The section is evidence beside the table, not a problem: render it before
  // the Problems list so a deferred identity cannot read as a failure.
  const table = result.stdout.indexOf("| st |");
  const section = result.stdout.indexOf("### Affected ST selection");
  const problems = result.stdout.indexOf("Problems:");
  assert.ok(table < section && section < problems, result.stdout);
});

test("the local command renders exactly what the CI gate renders", t => {
  const root = fixture(t);
  writeSummary(root, "ut", passing({ planned: 5, collected: 5, executed: 5, passed: 4, failed: 1, status: "FAIL" }));
  writeSummary(root, "st", passing({ planned: 20, collected: 20, executed: 20, passed: 20 }));
  writeSummary(root, "e2e", passing({ planned: 2, collected: 2, executed: 2, passed: 2, skipped: 0 }));
  mkdirSync(join(root, "st", "tagged"), { recursive: true });
  writeFileSync(join(root, "st", "tagged", "affected-selection.json"), JSON.stringify({
    groupCount: 20, budget: 20, affectedGroups: 21, deferred: ["services/api/file.st.test.ts::deferred@linux/amd64"],
  }));

  const local = run(summaryCli, root);
  const gate = run(gateCli, root);

  assert.equal(local.stdout, gate.stdout);
  assert.equal(local.status, gate.status);
});

test("the pull request template keeps the required sections and stays in the lint set", () => {
  const template = readFileSync(join(repositoryRoot, ".github", "PULL_REQUEST_TEMPLATE.md"), "utf8");
  for (const heading of ["## Summary", "## Validation", "## E2E user journeys", "## UI screenshots", "## Release"]) {
    assert.ok(template.includes(heading), `missing ${heading}`);
  }
  const config = JSON.parse(readFileSync(join(repositoryRoot, ".markdownlint-cli2.jsonc"), "utf8"));
  assert.ok(config.globs.includes(".github/PULL_REQUEST_TEMPLATE.md"));
});

test("package.json wires pnpm ci:summary to the local command", () => {
  const manifest = JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8"));
  assert.equal(manifest.scripts["ci:summary"], "node .ci/summarize-results.mjs");
});
