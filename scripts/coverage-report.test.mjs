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
import { createTest } from "../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { attribute, buildCoverageReport, groupOf, mergePythonReports, safeName } from "./coverage-report.mjs";

// What one Node worker leaves behind after `relocateLcov`: every record names
// the test file that produced it and a repository-relative source.
const record = (test, file, { hit = [], miss = [] } = {}) => [
  `TN:${test}`,
  `SF:${file}`,
  ...hit.map((line) => `DA:${line},1`),
  ...miss.map((line) => `DA:${line},0`),
  `LF:${hit.length + miss.length}`,
  `LH:${hit.length}`,
  "end_of_record",
  "",
].join("\n");

// A coverage.py JSON report, as the run's combine step writes it.
const pythonReport = (files) => JSON.stringify({
  files: Object.fromEntries(Object.entries(files).map(([file, { executed = [], missing = [], taken = [], untaken = [] }]) => [file, {
    executed_lines: executed, missing_lines: missing, executed_branches: taken, missing_branches: untaken,
    summary: { covered_lines: executed.length, num_statements: executed.length + missing.length, covered_branches: taken.length, num_branches: taken.length + untaken.length },
  }])),
});

const manifest = (overrides = {}) => JSON.stringify({
  schema_version: 2, profile: "pr", slice: "ut", plan_digest: "d".repeat(64), status: "PASS",
  planned: 3, executed: 3, passed: 3, failed: 0, skipped: 0,
  node: { lcov: 1, expected: 1 }, python: { report: true, processes: { started: 1, measured: 1, unmeasured: [] } },
  ...overrides,
});

async function uploaded(layout) {
  const input = await mkdtemp(join(tmpdir(), "science-coverage-layer-"));
  for (const [path, text] of Object.entries(layout)) {
    await mkdir(join(input, path, ".."), { recursive: true });
    await writeFile(join(input, path), text);
  }
  return input;
}

async function withOutput(body) {
  const output = await mkdtemp(join(tmpdir(), "science-coverage-output-"));
  try {
    return await body(output);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}

test("a report is attributed to the directory it measures", () => {
  assert.equal(groupOf("packages/cas/src/store.ts"), "packages/cas");
  assert.equal(groupOf("apps/desktop/src/App.tsx"), "apps/desktop");
  assert.equal(groupOf("services/paper/paper_worker.py"), "services/paper");
  assert.equal(groupOf("skills/literature-searcher/scripts/search.py"), "skills");
  assert.equal(groupOf("test/api/agent_loop_smoke.ts"), undefined);
});

test("only product source counts, whichever test reached it", () => {
  assert.equal(attribute("packages/cas/src/a.ts"), "packages/cas");
  assert.equal(attribute("services/memory-graph/src/sciencediscovery_memory_graph/server.py"), "services/memory-graph");
  for (const other of [
    "packages/cas/dist/a.js", "packages/cas/node_modules/x/index.js", "services/paper/.venv/lib/site.py",
    "/usr/lib/node/x.js", "packages/cas/src/a.test.ts", "services/paper/tests/test_worker.py",
    "test/support/tagged/node-worker.mjs",
  ]) assert.equal(attribute(other), undefined, other);
});

test("coverage.py reports merge per statement and per branch", () => {
  const merged = mergePythonReports([
    JSON.parse(pythonReport({ "services/paper/paper_worker.py": { executed: [1, 2], missing: [3], taken: [[2, 3]], untaken: [[2, 4]] } })),
    JSON.parse(pythonReport({ "services/paper/paper_worker.py": { executed: [3], missing: [1, 2], taken: [[2, 4]], untaken: [[2, 3]] } })),
  ]);
  assert.deepEqual(merged.files["services/paper/paper_worker.py"].summary,
    { covered_branches: 2, covered_lines: 3, num_branches: 2, num_statements: 3 });
});

test("UT and ST merge into one count per source line, and each keeps its own", async () => {
  const ut = await uploaded({
    "manifest.json": manifest(),
    "node/a.lcov": record("packages/cas/src/a.test.ts", "packages/cas/src/a.ts", { hit: [1, 2], miss: [3] }),
    "python.json": pythonReport({ "services/paper/paper_worker.py": { executed: [1], missing: [2] } }),
  });
  const st = await uploaded({
    "manifest.json": manifest({ slice: "st", planned: 1, executed: 1, passed: 1, python: { report: false, processes: { started: 0, measured: 0, unmeasured: [] } } }),
    // A system test reaches the package through its public entry, from outside it.
    "node/b.lcov": record("test/api/agent_loop_smoke.ts", "packages/cas/src/a.ts", { hit: [3], miss: [1, 2] })
      + record("test/api/agent_loop_smoke.ts", "services/api/src/agent.ts", { hit: [1] }),
  });
  try {
    await withOutput(async (output) => {
      const report = await buildCoverageReport({ layers: [
        { layer: "ut", input: ut, producer: "success" },
        { layer: "st", input: st, producer: "success" },
      ], output });
      assert.deepEqual(report.layers.map((layer) => layer.complete), [true, true], JSON.stringify(report.layers.map((layer) => layer.problems)));
      assert.deepEqual(report.node.totals.lines, { covered: 4, percentage: 100, total: 4 });
      assert.deepEqual(report.byLayer.ut.node.totals.lines, { covered: 2, percentage: 66.67, total: 3 });
      assert.deepEqual(report.byLayer.st.node.totals.lines, { covered: 2, percentage: 50, total: 4 });
      assert.equal(report.byLayer.st.python, null);
      const node = JSON.parse(await readFile(join(output, "summary.json"), "utf8"));
      assert.deepEqual(node.selected_groups, ["packages/cas", "services/api"]);
      assert.equal(node.layers.ut.run.planned, 3);
      const python = JSON.parse(await readFile(join(output, "python", "summary.json"), "utf8"));
      assert.deepEqual(python.selected_groups, ["services/paper"]);
      assert.deepEqual(python.totals.lines, { covered: 1, percentage: 50, total: 2 });
    });
  } finally {
    await rm(ut, { recursive: true, force: true });
    await rm(st, { recursive: true, force: true });
  }
});

test("cross-layer merging preserves totals-only LCOV records", async () => {
  const opaque = record("test/opaque.test.ts", "packages/cas/src/a.ts", { hit: [1, 2, 3, 4, 5] })
    .replace(/DA:\d+,1\n/g, "")
    .replace("LF:5\nLH:5", "LF:10\nLH:5");
  const detailed = record("test/detailed.test.ts", "packages/cas/src/a.ts", { hit: [1, 2, 3, 4, 5, 6] });
  const st = record("test/st.test.ts", "packages/cas/src/a.ts", { miss: [7, 8, 9, 10] });
  const ut = await uploaded({
    "manifest.json": manifest(),
    "node/a.lcov": opaque + detailed,
  });
  const stLayer = await uploaded({
    "manifest.json": manifest({ slice: "st", python: { report: false, processes: { started: 0, measured: 0, unmeasured: [] } } }),
    "node/a.lcov": st,
  });
  try {
    await withOutput(async (output) => {
      const report = await buildCoverageReport({ layers: [
        { layer: "ut", input: ut, producer: "success" },
        { layer: "st", input: stLayer, producer: "success" },
      ], output });
      assert.deepEqual(report.node.totals.lines, { covered: 6, percentage: 100, total: 6 });
    });
  } finally {
    await rm(ut, { recursive: true, force: true });
    await rm(stLayer, { recursive: true, force: true });
  }
});

test("the aggregate is the group files concatenated, written in bounded chunks", async () => {
  // Every test file leaves a partial record, and a real corpus is larger than
  // V8's maximum string length. The report must therefore never build the
  // aggregate as one string: it writes the groups it already sorted and
  // summarises those same records instead of reading the aggregate back.
  const modules = (group, count) => Array.from({ length: count }, (_, index) => record(
    `test/${safeName(group)}-${index}.test.ts`,
    `${group}/src/module${index}.ts`,
    { hit: Array.from({ length: 60 }, (_, line) => line + 1), miss: Array.from({ length: 40 }, (_, line) => line + 61) },
  )).join("");
  // The layer mentions services/api first; the report sorts packages/cas first.
  const ut = await uploaded({
    "manifest.json": manifest({ python: { report: false, processes: { started: 0, measured: 0, unmeasured: [] } } }),
    "node/a.lcov": `${modules("services/api", 12)}${modules("packages/cas", 12)}`,
  });
  try {
    await withOutput(async (output) => {
      const writes = [];
      // The seam: production writes 4 MiB at a time, which no synthetic
      // corpus reaches, so the test lowers the bound to observe it.
      const chunkChars = 4096;
      const report = await buildCoverageReport({
        layers: [{ layer: "ut", input: ut, producer: "success" }],
        output,
        chunkChars,
        onWrite: ({ path, chars }) => writes.push({ path, chars }),
      });
      const groups = ["packages/cas", "services/api"];
      const groupTexts = [];
      const groupSummaries = [];
      for (const group of groups) {
        groupTexts.push(await readFile(join(output, "groups", safeName(group), ".node.lcov"), "utf8"));
        groupSummaries.push(JSON.parse(await readFile(join(output, "groups", safeName(group), "summary.json"), "utf8")));
      }
      const aggregate = await readFile(join(output, ".node.lcov"), "utf8");
      assert.equal(aggregate, groupTexts.join(""), "the aggregate is the group files concatenated in report order");
      assert.deepEqual(JSON.parse(await readFile(join(output, "summary.json"), "utf8")).selected_groups, groups);

      assert.equal(report.node.files, groupSummaries.reduce((sum, group) => sum + group.files, 0));
      for (const metric of ["lines", "branches", "functions"]) {
        assert.equal(report.node.totals[metric].covered,
          groupSummaries.reduce((sum, group) => sum + group.totals[metric].covered, 0), `${metric} covered`);
        assert.equal(report.node.totals[metric].total,
          groupSummaries.reduce((sum, group) => sum + group.totals[metric].total, 0), `${metric} total`);
      }

      // No write may carry the whole corpus: the largest one stays within the
      // largest single group, which itself already fits under the limit.
      const largestGroup = Math.max(...groupTexts.map((text) => text.length));
      assert.ok(aggregate.length > largestGroup, "the corpus is larger than any one group");
      // Every aggregate character must travel through the bounded writer, so
      // the writes for that exact path add up to the file and each stays within
      // the bound. A join-based write bypasses `onWrite` entirely — the exact
      // Nightly wall — so it would leave this file with no aggregate writes.
      const aggregatePath = join(output, ".node.lcov");
      const aggregateWrites = writes.filter((write) => write.path === aggregatePath);
      assert.ok(aggregateWrites.length > 1, `expected several aggregate writes, got ${aggregateWrites.length}`);
      assert.equal(aggregateWrites.reduce((sum, write) => sum + write.chars, 0), aggregate.length,
        "the aggregate writes add up to the file");
      const lcovWrites = writes.filter(({ path }) => path.endsWith(".node.lcov"));
      for (const { path, chars } of lcovWrites) {
        assert.ok(chars <= chunkChars, `${path}: wrote ${chars} characters, more than the ${chunkChars} chunk bound`);
        assert.ok(chars <= largestGroup, `${path}: wrote ${chars} characters, more than the largest group (${largestGroup})`);
      }
    });
  } finally {
    await rm(ut, { recursive: true, force: true });
  }
});

test("a passing run that left coverage unwritten is incomplete", async () => {
  const input = await uploaded({
    "manifest.json": manifest({ node: { lcov: 1, expected: 2 } }),
    "node/a.lcov": record("packages/cas/src/a.test.ts", "packages/cas/src/a.ts", { hit: [1] }),
  });
  try {
    await withOutput(async (output) => {
      const [layer] = (await buildCoverageReport({ layers: [{ layer: "ut", input, producer: "success" }], output })).layers;
      assert.equal(layer.complete, false);
      assert.ok(layer.problems.some((problem) => /1 of 2 test files/.test(problem)));
      assert.ok(layer.problems.some((problem) => /measured process\(es\) but no report/.test(problem)));
    });
  } finally {
    await rm(input, { recursive: true, force: true });
  }
});

test("a failed layer's upload is summarised as far as it goes", async () => {
  const input = await uploaded({
    "node/a.lcov": record("packages/cas/src/a.test.ts", "packages/cas/src/a.ts", { hit: [1], miss: [2] }),
  });
  try {
    await withOutput(async (output) => {
      const report = await buildCoverageReport({ layers: [{ layer: "ut", input, producer: "failure" }], output });
      assert.equal(report.layers[0].complete, false);
      assert.equal(report.node.files, 1);
      assert.equal(report.python, undefined);
      const layers = JSON.parse(await readFile(join(output, "layers.json"), "utf8"));
      assert.equal(layers.ut.producer, "failure");
      assert.equal(layers.ut.run, null);
    });
  } finally {
    await rm(input, { recursive: true, force: true });
  }
});

test("nothing uploaded produces no summary rather than a zero, and still names the layer", async () => {
  const input = await mkdtemp(join(tmpdir(), "science-coverage-layer-"));
  try {
    await withOutput(async (output) => {
      const report = await buildCoverageReport({ layers: [{ layer: "st", input, producer: "cancelled" }], output });
      assert.equal(report.node, undefined);
      assert.equal(report.python, undefined);
      await assert.rejects(readFile(join(output, "summary.json"), "utf8"), { code: "ENOENT" });
      assert.equal(JSON.parse(await readFile(join(output, "layers.json"), "utf8")).st.producer, "cancelled");
    });
  } finally {
    await rm(input, { recursive: true, force: true });
  }
});

test("the report reads and writes files and has no way to start a test", async () => {
  // Coverage is merged from what the gate recorded. A process launcher in this
  // import graph would be the first step back to a second execution.
  for (const module of ["coverage-report.mjs", "coverage-summary.mjs", "python-coverage-summary.mjs", "coverage-job-summary.mjs"]) {
    const text = await readFile(new URL(module, import.meta.url), "utf8");
    assert.doesNotMatch(text, /child_process|execa|\bspawn\b|\bexecFile/, module);
  }
});
