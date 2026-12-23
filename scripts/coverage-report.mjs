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

// Merge the coverage the gate's layers recorded into the summaries CI publishes.
//
// This reads files and writes files. It runs no test and starts no process:
// every number describes a run that gated the change, because that run
// recorded it — `pnpm ci:ut -- --coverage` and `pnpm ci:st -- --coverage` each
// leave one lcov per Node test file, one coverage.py report for every Python
// process they started, and a manifest saying which plan they measured.
//
// A source file is credited with everything any layer executed in it: a unit
// test of its own package, another package's test reaching it through a
// dependency, the system test driving it end to end. The merged figure is what
// the gate, taken whole, ran of the product.

import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { appendFile, mkdir, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createCoverageAccumulator, isTestSource, parseLcov, sourceTotals, summarizeCoverage, writeCoverageSummaryFromRecords } from "./coverage-summary.mjs";
import { aggregatePythonCoverage, isPythonTestSource, pythonSummaryDocument } from "./python-coverage-summary.mjs";

/** The directory a source is reported under: a workspace package, or a top-level tree. */
export function groupOf(source) {
  const parts = source.split("/");
  if ([".ci", "config", "scripts", "skills"].includes(parts[0])) return parts[0];
  if (["apps", "packages", "services"].includes(parts[0]) && parts[1]) return `${parts[0]}/${parts[1]}`;
  return undefined;
}

export function safeName(group) {
  return group.replaceAll("/", "-").replace(/[^a-zA-Z0-9._-]/g, "-").replace(/^\.+/, "") || "group";
}

/**
 * Which group a measured file counts towards, if any. Built output and
 * installed dependencies are nobody's source — with source maps the run
 * already resolved built code to the TypeScript it came from — and the test
 * harness and the tests themselves are not the product.
 */
export function attribute(file) {
  if (!file || file.startsWith("/")) return undefined;
  if (file.split("/").some((part) => part === "dist" || part === "node_modules" || part === ".venv")) return undefined;
  if (isTestSource(file) || isPythonTestSource(file)) return undefined;
  return groupOf(file);
}

async function listing(directory, suffix) {
  try {
    return (await readdir(directory)).filter((name) => name.endsWith(suffix)).sort();
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * coverage.py reports, merged line by line: a statement is covered if any
 * process executed it, and a branch if any process took it. The result has the
 * shape `summarizePythonCoverage` reads, so one summary serves one report or
 * several.
 */
export function mergePythonReports(reports) {
  const files = new Map();
  for (const report of reports) {
    for (const [file, data] of Object.entries(report?.files ?? {})) {
      if (!attribute(file)) continue;
      const merged = files.get(file) ?? { statements: new Set(), executed: new Set(), branches: new Set(), taken: new Set() };
      for (const line of [...(data.executed_lines ?? []), ...(data.missing_lines ?? [])]) merged.statements.add(line);
      for (const line of data.executed_lines ?? []) merged.executed.add(line);
      for (const arc of [...(data.executed_branches ?? []), ...(data.missing_branches ?? [])]) merged.branches.add(String(arc));
      for (const arc of data.executed_branches ?? []) merged.taken.add(String(arc));
      files.set(file, merged);
    }
  }
  return {
    files: Object.fromEntries([...files].sort(([left], [right]) => left.localeCompare(right)).map(([file, merged]) => [file, {
      summary: {
        covered_branches: merged.taken.size,
        covered_lines: merged.executed.size,
        num_branches: merged.branches.size,
        num_statements: merged.statements.size,
      },
    }])),
  };
}

/** One layer's upload metadata and file paths, without retaining its LCOV corpus. */
async function readLayer({ layer, input, producer }) {
  const manifest = await readJson(join(input, "manifest.json"));
  const lcov = await listing(join(input, "node"), ".lcov");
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
  return {
    layer, producer, run, processes, problems,
    complete: producer === "success" && problems.length === 0,
    lcov: lcov.length, lcovFiles: lcov.map((name) => join(input, "node", name)), python,
  };
}

async function* lcovRecords(path) {
  const input = createReadStream(path, { encoding: "utf8" });
  const reader = createInterface({ input, crlfDelay: Infinity });
  let lines = [];
  try {
    for await (const line of reader) {
      if (line.trim() === "end_of_record") {
        if (lines.length) yield parseLcov(`${lines.join("\n")}\nend_of_record\n`)[0];
        lines = [];
      } else if (line.trim() || lines.length) {
        lines.push(line);
      }
    }
    if (lines.length) yield parseLcov(`${lines.join("\n")}\n`)[0];
  } finally {
    reader.close();
    input.destroy();
  }
}

function emptyTotals() {
  return Object.fromEntries(["lines", "branches", "functions"].map((metric) => [metric, { covered: 0, total: 0 }]));
}

function addTotals(target, source) {
  for (const metric of Object.keys(target)) {
    target[metric].covered += source[metric].covered;
    target[metric].total += source[metric].total;
  }
}

function percentageTotals(totals) {
  return Object.fromEntries(Object.entries(totals).map(([metric, value]) => [metric, {
    ...value,
    percentage: value.total === 0 ? null : Number(((value.covered / value.total) * 100).toFixed(2)),
  }]));
}

async function concatenateFiles(paths, destination, { chunkChars, onWrite } = {}) {
  const output = await open(destination, "w");
  try {
    for (const path of paths) {
      const input = createReadStream(path, { encoding: "utf8", highWaterMark: Math.min(chunkChars ?? 64 * 1024, 64 * 1024) });
      for await (const chunk of input) {
        await output.writeFile(chunk);
        onWrite?.({ path: destination, chars: chunk.length });
      }
    }
  } finally {
    await output.close();
  }
}

async function spoolLcovByGroup(layers, root) {
  await rm(root, { recursive: true, force: true });
  const groupFiles = new Map();
  for (const layer of layers) {
    const pending = new Map();
    let pendingChars = 0;
    const layerRoot = join(root, safeName(layer.layer));
    await mkdir(layerRoot, { recursive: true });
    for (const path of layer.lcovFiles) {
      for await (const record of lcovRecords(path)) {
        const group = attribute(record.file);
        if (!group) continue;
        let layerGroups = groupFiles.get(group);
        if (!layerGroups) {
          layerGroups = new Map();
          groupFiles.set(group, layerGroups);
        }
        const destination = join(layerRoot, `${safeName(group)}.lcov`);
        layerGroups.set(layer.layer, destination);
        let buffer = pending.get(group);
        if (!buffer) {
          buffer = { chunks: [], chars: 0, destination };
          pending.set(group, buffer);
        }
        buffer.chunks.push(record.text);
        buffer.chars += record.text.length;
        pendingChars += record.text.length;
        if (pendingChars >= 4 * 1024 * 1024) {
          await appendFile(buffer.destination, buffer.chunks.join(""));
          pendingChars -= buffer.chars;
          buffer.chunks = [];
          buffer.chars = 0;
        }
      }
      for (const buffer of pending.values()) {
        if (buffer.chunks.length) await appendFile(buffer.destination, buffer.chunks.join(""));
        pendingChars -= buffer.chars;
        buffer.chunks = [];
        buffer.chars = 0;
      }
    }
  }
  return groupFiles;
}

async function writeNode({ output, layers, metadata, chunkChars, onWrite }) {
  const inputGroups = await spoolLcovByGroup(layers, join(output, ".node-input"));
  const names = [...inputGroups.keys()].sort();
  if (!names.length) {
    await rm(join(output, ".node-input"), { recursive: true, force: true });
    return undefined;
  }

  const groups = [];
  const groupDetails = [];
  const layerStats = new Map(layers.map((layer) => [layer.layer, { files: 0, totals: emptyTotals(), hasCoverage: false }]));
  const aggregateTotals = emptyTotals();
  const aggregateSources = [];
  let aggregateFiles = 0;

  for (const group of names) {
    const mergedAccumulator = createCoverageAccumulator();
    for (const layer of layers) {
      const layerAccumulator = createCoverageAccumulator();
      const path = inputGroups.get(group).get(layer.layer);
      if (path) {
        for await (const record of lcovRecords(path)) {
          // Feed the cross-layer merger with raw records. Per-layer summaries
          // must never hide an opaque totals-only record from another layer.
          mergedAccumulator.add(record);
          layerAccumulator.add(record);
        }
      }
      const layerRecords = layerAccumulator.finish();
      if (!layerRecords.length) continue;
      const layerSummary = summarizeCoverage(layerRecords);
      const stats = layerStats.get(layer.layer);
      stats.files += layerSummary.files;
      addTotals(stats.totals, layerSummary.totals);
      stats.hasCoverage = true;
    }

    const summary = summarizeCoverage(mergedAccumulator.finish());
    if (!summary.files) continue;
    const directory = join(output, "groups", safeName(group));
    await mkdir(directory, { recursive: true });
    const written = await writeCoverageSummaryFromRecords({
      records: summary.records,
      jsonOutput: join(directory, "summary.json"),
      lcovOutput: join(directory, "lcov.info"),
      metadata: { group },
      chunkChars,
      onWrite,
    });
    await concatenateFiles([join(directory, "lcov.info")], join(directory, ".node.lcov"), { chunkChars, onWrite });
    groups.push({ files: written.files, name: group, totals: written.totals });
    groupDetails.push({ directory });
    aggregateFiles += written.files;
    addTotals(aggregateTotals, written.totals);
    aggregateSources.push(...sourceTotals(summary.records));
  }

  const byLayer = Object.fromEntries([...layerStats].map(([name, stats]) => [name, stats.hasCoverage
    ? { files: stats.files, totals: percentageTotals(stats.totals) }
    : null]));
  const layerMetadata = Object.fromEntries(Object.entries(metadata).map(([name, detail]) => [name, {
    ...detail,
    node: byLayer[name] && { files: byLayer[name].files, totals: byLayer[name].totals },
  }]));
  const groupPaths = groupDetails.map(({ directory }) => join(directory, ".node.lcov"));
  await concatenateFiles(groupPaths, join(output, ".node.lcov"), { chunkChars, onWrite });
  await concatenateFiles(groupPaths, join(output, "lcov.info"), { chunkChars, onWrite });
  const totals = percentageTotals(aggregateTotals);
  const report = {
    schema_version: 1,
    layers: layerMetadata,
    groups,
    selected_groups: groups.map(({ name }) => name),
    files: aggregateFiles,
    sources: aggregateSources.sort((left, right) => left.path.localeCompare(right.path)),
    scope: "Node.js sources as written, each credited with what its own directory's tests exercised in the UT run; excludes test files, built output and Playwright journeys.",
    totals,
  };
  await writeFile(join(output, "summary.json"), `${JSON.stringify(report, null, 2)}\n`);
  for (const { directory } of groupDetails) {
    const path = join(directory, "summary.json");
    const groupReport = JSON.parse(await readFile(path, "utf8"));
    groupReport.layers = layerMetadata;
    await writeFile(path, `${JSON.stringify(groupReport, null, 2)}\n`);
  }
  await rm(join(output, ".node-input"), { recursive: true, force: true });
  return { files: aggregateFiles, totals, layers: byLayer };
}

async function writePython({ output, layers, metadata }) {
  const merged = mergePythonReports(layers.map((layer) => layer.python).filter(Boolean));
  const byGroup = new Map();
  for (const [file, data] of Object.entries(merged.files)) {
    const group = attribute(file);
    byGroup.set(group, { files: { ...(byGroup.get(group)?.files ?? {}), [file]: data } });
  }
  if (byGroup.size === 0) return undefined;
  const groups = [];
  for (const [group, report] of [...byGroup].sort(([left], [right]) => left.localeCompare(right))) {
    const directory = join(output, "python", "groups", safeName(group));
    await mkdir(directory, { recursive: true });
    const document = pythonSummaryDocument(report, { ...metadata, group });
    await writeFile(join(directory, "summary.json"), `${JSON.stringify(document, null, 2)}\n`);
    groups.push(document);
  }
  const aggregate = aggregatePythonCoverage(groups, { ...metadata, selected_groups: groups.map((group) => group.group) });
  await writeFile(join(output, "python", "summary.json"), `${JSON.stringify(aggregate, null, 2)}\n`);
  return aggregate;
}

/** What each layer contributed on its own, next to the merged figure. */
function layerTotals(layer, node) {
  const python = layer.python ? pythonSummaryDocument(mergePythonReports([layer.python])) : null;
  return {
    complete: layer.complete,
    node: node && { files: node.files, totals: node.totals },
    problems: layer.problems,
    processes: layer.processes,
    producer: layer.producer,
    python: python && { files: python.files, totals: python.totals },
    run: layer.run,
  };
}

/**
 * Build every summary from the layers' uploads into `output`. A layer is whole
 * when its job passed and it left coverage for every Node test file it ran and
 * a report for the Python it measured. A layer whose job did not pass is
 * summarised as far as its upload goes — nothing is re-run to complete it.
 */
export async function buildCoverageReport({ layers: requested, output, chunkChars, onWrite }) {
  await rm(join(output, "groups"), { recursive: true, force: true });
  await rm(join(output, "python"), { recursive: true, force: true });
  for (const name of ["summary.json", "lcov.info", ".node.lcov", "layers.json"]) await rm(join(output, name), { force: true });
  await mkdir(join(output, "python"), { recursive: true });

  const layers = [];
  for (const layer of requested) layers.push(await readLayer(layer));
  const metadata = Object.fromEntries(layers.map((layer) => [layer.layer, layerTotals(layer, null)]));
  const node = await writeNode({ output, layers, metadata, chunkChars, onWrite });
  const byLayer = Object.fromEntries(layers.map((layer) => [
    layer.layer,
    layerTotals(layer, node?.layers[layer.layer] ?? null),
  ]));
  const python = await writePython({ output, layers, metadata: { layers: byLayer } });
  // Written even when no layer uploaded anything, so the run page can say which
  // job it was waiting on and how that job ended.
  await writeFile(join(output, "layers.json"), `${JSON.stringify(byLayer, null, 2)}\n`);
  return { layers, byLayer, node, python };
}

function pairs(name) {
  const values = [];
  process.argv.forEach((argument, index) => { if (argument === name) values.push(process.argv[index + 1] ?? ""); });
  return Object.fromEntries(values.map((value) => {
    const at = value.indexOf("=");
    return at === -1 ? ["ut", value] : [value.slice(0, at), value.slice(at + 1)];
  }));
}

async function main() {
  const outputIndex = process.argv.indexOf("--output");
  const output = resolve(outputIndex === -1 ? "coverage" : process.argv[outputIndex + 1]);
  // `--layer ut=<dir>` for each uploaded layer, and how the job that recorded it
  // ended as the workflow saw it: a failed layer is reported on, not repaired.
  const inputs = pairs("--layer");
  const producers = pairs("--producer");
  const layers = Object.keys(inputs).length > 0
    ? Object.entries(inputs).map(([layer, input]) => ({ layer, input: resolve(input), producer: producers[layer] ?? "success" }))
    : ["ut", "st"].map((layer) => ({ layer, input: resolve(".test-runs", layer, "coverage"), producer: producers[layer] ?? "success" }));
  const report = await buildCoverageReport({ layers, output });
  for (const layer of report.layers) {
    const totals = report.byLayer[layer.layer];
    console.log(`${layer.layer}: ${layer.producer}; ${layer.lcov} Node test file(s) -> ${totals.node?.files ?? 0} source files; `
      + `Python ${totals.python?.files ?? 0} source files from ${layer.processes?.measured ?? 0} measured process(es)`);
    for (const problem of layer.problems) console.log(`  - ${problem}`);
  }
  console.log(`merged: Node ${report.node?.files ?? 0} source files, Python ${report.python?.files ?? 0} source files`);
  const broken = report.layers.filter((layer) => layer.producer === "success" && !layer.complete);
  if (broken.length > 0) {
    // The job passed, so every file it ran should have left coverage. Missing
    // data here is a defect in the pipeline, not a partial result to shrug at.
    console.error(`${broken.map((layer) => layer.layer).join(", ")}: the run passed but its coverage is incomplete.`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
