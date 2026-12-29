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

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { attribute, buildCoverageReport, groupOf, mergePythonReports, safeName } from "./coverage-report.mjs";
import { parseLcov, summarizeCoverage, writeCoverageSummaryFromRecords, writeTextChunks } from "./coverage-summary.mjs";

const execFileAsync = promisify(execFile);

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

async function filesUnder(directory, prefix = "") {
  const files = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name))) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await filesUnder(join(directory, entry.name), relative));
    else files.push(relative);
  }
  return files;
}

// The pre-streaming implementation, kept as a reference for byte compatibility.
async function legacyNodeReport({ layers: requested, output }) {
  const readJson = async (path) => {
    try { return JSON.parse(await readFile(path, "utf8")); } catch (error) { if (error?.code === "ENOENT") return undefined; throw error; }
  };
  const listing = async (directory, suffix) => {
    try { return (await readdir(directory)).filter((name) => name.endsWith(suffix)).sort(); } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
  };
  const layers = [];
  for (const { layer, input, producer } of requested) {
    const manifest = await readJson(join(input, "manifest.json"));
    const lcov = await listing(join(input, "node"), ".lcov");
    const node = [];
    for (const name of lcov) {
      for (const record of parseLcov(await readFile(join(input, "node", name), "utf8"))) {
        const group = attribute(record.file);
        if (group) node.push({ group, record });
      }
    }
    const python = await readJson(join(input, "python.json"));
    const problems = [];
    if (!manifest) problems.push("no manifest.json: the run did not finish writing its coverage");
    if (manifest && lcov.length < manifest.node.expected) problems.push(`Node: ${lcov.length} of ${manifest.node.expected} test files left coverage`);
    const processes = manifest?.python?.processes ?? null;
    if (processes?.measured > 0 && !python) problems.push(`Python: ${processes.measured} measured process(es) but no report`);
    if (manifest && manifest.status !== "PASS") problems.push(`the run ended ${manifest.status}`);
    const run = manifest
      ? Object.fromEntries(["profile", "slice", "revision", "plan_digest", "status", "planned", "executed", "passed", "failed", "skipped"]
        .map((key) => [key, manifest[key] ?? null]))
      : null;
    layers.push({
      layer, producer, run, processes, problems,
      complete: producer === "success" && problems.length === 0,
      lcov: lcov.length, node, python,
    });
  }
  const byLayer = Object.fromEntries(layers.map((layer) => {
    const node = layer.node.length ? summarizeCoverage(layer.node.map(({ record }) => record)) : null;
    return [layer.layer, {
      complete: layer.complete,
      node: node && { files: node.files, totals: node.totals },
      problems: layer.problems,
      processes: layer.processes,
      producer: layer.producer,
      python: null,
      run: layer.run,
    }];
  }));
  const metadata = { layers: byLayer };
  const byGroup = new Map();
  for (const { group, record } of layers.flatMap((layer) => layer.node)) {
    const records = byGroup.get(group) ?? [];
    records.push(record);
    byGroup.set(group, records);
  }
  if (byGroup.size > 0) {
    const groups = [];
    const aggregate = [];
    for (const [group, records] of [...byGroup].sort(([left], [right]) => left.localeCompare(right))) {
      const directory = join(output, "groups", safeName(group));
      await mkdir(directory, { recursive: true });
      await writeTextChunks(join(directory, ".node.lcov"), records.map((record) => record.text));
      const summary = await writeCoverageSummaryFromRecords({
        records,
        jsonOutput: join(directory, "summary.json"),
        lcovOutput: join(directory, "lcov.info"),
        metadata: { ...metadata, group },
      });
      groups.push({ files: summary.files, name: group, totals: summary.totals });
      for (const record of records) aggregate.push(record);
    }
    await writeTextChunks(join(output, ".node.lcov"), aggregate.map((record) => record.text));
    await writeCoverageSummaryFromRecords({
      records: aggregate,
      jsonOutput: join(output, "summary.json"),
      lcovOutput: join(output, "lcov.info"),
      metadata: { ...metadata, groups, selected_groups: groups.map((entry) => entry.name) },
    });
  }
  await writeFile(join(output, "layers.json"), `${JSON.stringify(byLayer, null, 2)}\n`);
}

test("a report is attributed to the directory it measures", () => {
  assert.equal(groupOf("packages/cas/src/store.ts"), "packages/cas");
  assert.equal(groupOf("apps/desktop/src/App.tsx"), "apps/desktop");
  assert.equal(groupOf("services/paper/paper_worker.py"), "services/paper");
  assert.equal(groupOf("skills/literature-searcher/scripts/search.py"), "skills");
  assert.equal(groupOf("test/api/swarm-process.st.test.ts"), undefined);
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
    "node/b.lcov": record("test/api/swarm-process.st.test.ts", "packages/cas/src/a.ts", { hit: [3], miss: [1, 2] })
      + record("test/api/swarm-process.st.test.ts", "services/api/src/agent.ts", { hit: [1] }),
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

test("a multi-layer, multi-group corpus stays byte-compatible with the retained-record merge", async () => {
  const recordWithDetail = ({ file, lines = [], fn = [], fnda = [], fnf, fnh = 0, brda = [], brf, brh = 0, lf, lh }) => [
    "TN:t",
    `SF:${file}`,
    ...fn.map(([at, name]) => `FN:${at},${name}`),
    ...fnda.map(([hits, name]) => `FNDA:${hits},${name}`),
    `FNF:${fnf ?? fn.length}`,
    `FNH:${fnh}`,
    ...brda.map((args) => `BRDA:${args.join(",")}`),
    `BRF:${brf ?? brda.length}`,
    `BRH:${brh}`,
    ...lines.map(([at, hits]) => `DA:${at},${hits}`),
    `LF:${lf ?? lines.length}`,
    `LH:${lh ?? lines.filter(([, hits]) => hits > 0).length}`,
    "end_of_record",
    "",
  ].join("\n");
  const totalsOnly = (file, { lf, lh }) => `TN:t\nSF:${file}\nFNF:1\nFNH:1\nBRF:2\nBRH:1\nLF:${lf}\nLH:${lh}\nend_of_record\n`;
  const manifestFor = (slice) => manifest({
    profile: "nightly",
    slice,
    planned: 2,
    executed: 2,
    passed: 2,
    node: { lcov: 2, expected: 2 },
    python: { report: false, processes: { started: 0, measured: 0, unmeasured: [] } },
  });
  const ut = await uploaded({
    "manifest.json": manifestFor("ut"),
    "node/a.lcov": [
      recordWithDetail({ file: "services/api/src/other.ts", lines: [[1, 1], [2, 0]], fn: [[1, "f"]], fnda: [[1, "f"]], brda: [["1", "0", "0", "1"]], fnh: 1, brh: 1 }),
      recordWithDetail({
        file: "packages/cas/src/merged.ts", lines: [[3, 1], [4, 1], [9, 0]],
        fn: [[3, "alpha"], [9, "beta"]], fnda: [[1, "alpha"], [0, "beta"]],
        brda: [["4", "0", "0", "1"], ["4", "0", "1", "-"]], fnh: 1, brh: 1,
      }),
      totalsOnly("packages/cas/src/fallback.ts", { lf: 8, lh: 6 }),
      recordWithDetail({ file: "packages/cas/src/x.test.ts", lines: [[1, 1]] }),
    ].join(""),
    "node/b.lcov": [
      recordWithDetail({
        file: "packages/cas/src/merged.ts", lines: [[3, 0], [4, 1], [10, 1]],
        fn: [[4, "beta"], [10, "gamma"]], fnda: [[0, "beta"], [2, "gamma"]],
        brda: [["4", "0", "0", "-"], ["4", "0", "1", "3"]], fnh: 1, brh: 1,
      }),
      recordWithDetail({ file: "packages/cas/src/mixed.ts", lines: [[1, 1], [2, 1], [3, 0]], lf: 3, lh: 2 }),
      totalsOnly("packages/cas/src/fallback.ts", { lf: 6, lh: 6 }),
    ].join(""),
  });
  const st = await uploaded({
    "manifest.json": manifestFor("st"),
    "node/a.lcov": [
      recordWithDetail({ file: "packages/cas/src/single.ts", lines: [[1, 1], [2, 0]], lf: 2, lh: 1 }),
      recordWithDetail({
        file: "services/api/src/other.ts", lines: [[2, 1], [3, 1]],
        fn: [[2, "g"]], fnda: [[1, "g"]],
        brda: [["1", "0", "0", "-"], ["1", "0", "1", "2"]], fnh: 1, brh: 1,
      }),
      recordWithDetail({
        file: "packages/cas/src/merged.ts", lines: [[4, 1], [10, 0]],
        fn: [[11, "gamma"]], fnda: [[1, "gamma"]],
        brda: [["4", "0", "1", "-"], ["4", "0", "0", "0"]], fnh: 1, brh: 0,
      }),
      totalsOnly("packages/cas/src/mixed.ts", { lf: 5, lh: 2 }),
    ].join(""),
    "node/b.lcov": [
      totalsOnly("packages/cas/src/fallback.ts", { lf: 10, lh: 7 }),
      totalsOnly("packages/cas/src/fallback.ts", { lf: 12, lh: 7 }),
    ].join(""),
  });
  try {
    const layerInputs = [
      { layer: "ut", input: ut, producer: "success" },
      { layer: "st", input: st, producer: "success" },
    ];
    await withOutput(async (newOutput) => {
      const referenceOutput = await mkdtemp(join(tmpdir(), "science-coverage-reference-"));
      try {
        await buildCoverageReport({ layers: layerInputs, output: newOutput });
        await mkdir(join(referenceOutput, "python"), { recursive: true });
        await legacyNodeReport({ layers: layerInputs, output: referenceOutput });
        const actualFiles = await filesUnder(newOutput);
        const referenceFiles = await filesUnder(referenceOutput);
        assert.deepEqual(actualFiles, referenceFiles);
        for (const relative of referenceFiles) {
          assert.equal(
            await readFile(join(newOutput, relative), "utf8"),
            await readFile(join(referenceOutput, relative), "utf8"),
            relative,
          );
        }
      } finally {
        await rm(referenceOutput, { recursive: true, force: true });
      }
    });
  } finally {
    await rm(ut, { recursive: true, force: true });
    await rm(st, { recursive: true, force: true });
  }
});

test("a whole-corpus merge succeeds in a constrained heap by streaming one group at a time", async () => {
  const root = await mkdtemp(join(tmpdir(), "science-coverage-heap-"));
  try {
    const files = ["packages/cas/src/a.ts", "packages/cas/src/b.ts", "services/api/src/c.ts", "services/api/src/d.ts"];
    const tinyRecord = (file, index) => `TN:test-${index}\nSF:${file}\nFNF:0\nFNH:0\nBRF:0\nBRH:0\nLF:8\nLH:6\nend_of_record\n`;
    const block = files.map((file, index) => tinyRecord(file, index)).join("");
    const layerManifest = (slice) => manifest({
      profile: "nightly",
      slice,
      planned: 1,
      executed: 1,
      passed: 1,
      node: { lcov: 1, expected: 1 },
      python: { report: false, processes: { started: 0, measured: 0, unmeasured: [] } },
    });
    const layerInputs = [];
    for (const slice of ["ut", "st"]) {
      const directory = join(root, slice);
      await mkdir(join(directory, "node"), { recursive: true });
      await writeFile(join(directory, "manifest.json"), layerManifest(slice));
      // 100,000 records per layer: tiny on disk, but retaining every parsed
      // record for both layers exceeds a 64 MiB heap.
      await writeFile(join(directory, "node", "a.lcov"), block.repeat(25000));
      layerInputs.push({ layer: slice, input: directory, producer: "success" });
    }
    const output = join(root, "out");
    const moduleUrl = new URL("./coverage-report.mjs", import.meta.url).href;
    const script = `const { buildCoverageReport } = await import(${JSON.stringify(moduleUrl)});
await buildCoverageReport({ layers: ${JSON.stringify(layerInputs)}, output: ${JSON.stringify(output)} });`;
    const { stderr } = await execFileAsync(process.execPath, [
      "--max-old-space-size=64",
      "--input-type=module",
      "--eval",
      script,
    ], { maxBuffer: 4 * 1024 * 1024 });
    assert.equal(stderr, "");
    const summary = JSON.parse(await readFile(join(output, "summary.json"), "utf8"));
    assert.equal(summary.files, files.length);
    assert.deepEqual(summary.totals.lines, { covered: 24, percentage: 75, total: 32 });
    assert.deepEqual(summary.selected_groups, ["packages/cas", "services/api"]);
    assert.equal((await readdir(output)).includes(".coverage-report-work"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed merge removes its temporary spool", async () => {
  const input = await uploaded({
    "manifest.json": manifest(),
    "node/a.lcov": "DA:1,1\nend_of_record\n",
  });
  try {
    await withOutput(async (output) => {
      await assert.rejects(
        buildCoverageReport({ layers: [{ layer: "ut", input, producer: "success" }], output }),
        /missing an SF field/,
      );
      assert.equal((await readdir(output)).includes(".coverage-report-work"), false);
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
