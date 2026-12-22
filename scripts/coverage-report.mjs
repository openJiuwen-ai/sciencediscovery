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

import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  coverageSummaryDocument,
  createCoverageRecordMerger,
  isTestSource,
  openTextChunkWriter,
  sourceTotals,
  streamLcov,
  summarizeCoverage,
} from "./coverage-summary.mjs";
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

async function closeAll(writers) {
  let failure;
  for (const writer of writers) {
    try {
      await writer.close();
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
}

async function disposeAll(writers) {
  for (const writer of writers) {
    try {
      await writer.dispose();
    } catch {
      // The original failure is the one worth reporting.
    }
  }
}

/** Stream one layer's Node LCOV records into per-group temporary spools. */
async function spoolLayer({ nodeDir, names, layerIndex, work, groupIndexes }) {
  const layerWork = join(work, `layer-${layerIndex}`);
  const writers = new Map();
  const spools = new Map();
  let records = 0;
  try {
    for (const name of names) {
      for await (const record of streamLcov(join(nodeDir, name))) {
        const group = attribute(record.file);
        if (!group) continue;
        let writer = writers.get(group);
        if (!writer) {
          let index = groupIndexes.get(group);
          if (index === undefined) {
            index = groupIndexes.size;
            groupIndexes.set(group, index);
          }
          await mkdir(layerWork, { recursive: true });
          const spoolPath = join(layerWork, `group-${index}.lcov`);
          writer = await openTextChunkWriter(spoolPath, { chunkChars: 64 * 1024 });
          writers.set(group, writer);
          spools.set(group, spoolPath);
        }
        await writer.write(record.text);
        records += 1;
      }
    }
    await closeAll(writers.values());
    writers.clear();
    return { spools, records };
  } catch (error) {
    await disposeAll(writers.values());
    throw error;
  }
}

/** One layer's upload: its manifest, its Node records spooled by group, its Python report. */
async function readLayer({ layer, input, producer }, layerIndex, work, groupIndexes) {
  const manifest = await readJson(join(input, "manifest.json"));
  const lcov = await listing(join(input, "node"), ".lcov");
  const spooled = await spoolLayer({ nodeDir: join(input, "node"), names: lcov, layerIndex, work, groupIndexes });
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
    layer: {
      layer, producer, run, processes, problems,
      complete: producer === "success" && problems.length === 0,
      lcov: lcov.length, python,
    },
    spools: spooled.spools,
    records: spooled.records,
  };
}

function percentage(covered, total) {
  return total === 0 ? null : Number(((covered / total) * 100).toFixed(2));
}

/** A layer's own Node totals, merged one group at a time so raw records never accumulate. */
async function summarizeLayerNode(spools, recordCount) {
  if (recordCount === 0) return null;
  const counts = {
    branches: { covered: 0, total: 0 },
    functions: { covered: 0, total: 0 },
    lines: { covered: 0, total: 0 },
  };
  let files = 0;
  for (const spoolPath of spools.values()) {
    const merger = createCoverageRecordMerger();
    for await (const record of streamLcov(spoolPath)) merger.add(record);
    for (const record of merger.records()) {
      if (isTestSource(record.file)) continue;
      files += 1;
      for (const [metric, count] of Object.entries(counts)) {
        count.covered += record.metrics[metric].covered;
        count.total += record.metrics[metric].total;
      }
    }
  }
  return {
    files,
    totals: Object.fromEntries(Object.entries(counts).map(([metric, { covered, total }]) => [
      metric, { covered, percentage: percentage(covered, total), total },
    ])),
  };
}

async function writeNode({ output, layers, spools, metadata, chunkChars, onWrite }) {
  const groups = [...new Set(spools.flatMap((entry) => [...entry.spools.keys()]))]
    .sort((left, right) => left.localeCompare(right));
  if (groups.length === 0) return undefined;
  const active = [];
  const aggregateGroups = [];
  const aggregateSources = [];
  const aggregateCounts = {
    branches: { covered: 0, total: 0 },
    functions: { covered: 0, total: 0 },
    lines: { covered: 0, total: 0 },
  };
  let aggregateFiles = 0;
  try {
    const aggregateRaw = await openTextChunkWriter(join(output, ".node.lcov"), { chunkChars, onWrite });
    active.push(aggregateRaw);
    const aggregateLcov = await openTextChunkWriter(join(output, "lcov.info"), { chunkChars, onWrite });
    active.push(aggregateLcov);
    // Every `.node.lcov` is written group by group, in the order its groups are
    // summarised, so the aggregate is exactly the group files concatenated and
    // no single string ever holds the corpus. Each group is streamed from its
    // temporary spools and merged file by file, one group live at a time.
    for (const group of groups) {
      const directory = join(output, "groups", safeName(group));
      await mkdir(directory, { recursive: true });
      const groupRaw = await openTextChunkWriter(join(directory, ".node.lcov"), { chunkChars, onWrite });
      active.push(groupRaw);
      const merger = createCoverageRecordMerger();
      for (let index = 0; index < layers.length; index += 1) {
        const spoolPath = spools[index].spools.get(group);
        if (!spoolPath) continue;
        for await (const record of streamLcov(spoolPath)) {
          await groupRaw.write(record.text);
          await aggregateRaw.write(record.text);
          merger.add(record);
        }
      }
      await groupRaw.close();
      const finalized = [];
      for (const record of merger.records()) finalized.push(record);
      const summary = summarizeCoverage(finalized);
      const sources = sourceTotals(summary.records);
      const groupLcov = await openTextChunkWriter(join(directory, "lcov.info"), { chunkChars, onWrite });
      active.push(groupLcov);
      for (const record of summary.records) {
        await groupLcov.write(record.text);
        await aggregateLcov.write(record.text);
      }
      await groupLcov.close();
      const document = coverageSummaryDocument({
        files: summary.files,
        sources,
        totals: summary.totals,
        metadata: { ...metadata, group },
      });
      await writeFile(join(directory, "summary.json"), `${JSON.stringify(document, null, 2)}\n`);
      aggregateGroups.push({ files: summary.files, name: group, totals: summary.totals });
      aggregateFiles += summary.files;
      for (const source of sources) aggregateSources.push(source);
      for (const [metric, count] of Object.entries(aggregateCounts)) {
        count.covered += summary.totals[metric].covered;
        count.total += summary.totals[metric].total;
      }
    }
    await aggregateRaw.close();
    await aggregateLcov.close();
    const totals = Object.fromEntries(Object.entries(aggregateCounts).map(([metric, { covered, total }]) => [
      metric, { covered, percentage: percentage(covered, total), total },
    ]));
    aggregateSources.sort((left, right) => left.path.localeCompare(right.path));
    const document = coverageSummaryDocument({
      files: aggregateFiles,
      sources: aggregateSources,
      totals,
      metadata: {
        ...metadata,
        groups: aggregateGroups,
        selected_groups: aggregateGroups.map((group) => group.name),
      },
    });
    await writeFile(join(output, "summary.json"), `${JSON.stringify(document, null, 2)}\n`);
    return { files: aggregateFiles, totals };
  } catch (error) {
    await disposeAll(active);
    throw error;
  }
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
  const work = join(output, ".coverage-report-work");
  await rm(work, { recursive: true, force: true });
  for (const name of ["summary.json", "lcov.info", ".node.lcov", "layers.json"]) await rm(join(output, name), { force: true });
  await mkdir(join(output, "python"), { recursive: true });
  try {
    await mkdir(work, { recursive: true });
    const groupIndexes = new Map();
    const entries = [];
    for (let index = 0; index < requested.length; index += 1) {
      entries.push(await readLayer(requested[index], index, work, groupIndexes));
    }
    const layers = entries.map((entry) => entry.layer);
    const spools = entries.map((entry) => ({ spools: entry.spools }));
    const nodeSummaries = [];
    for (const entry of entries) nodeSummaries.push(await summarizeLayerNode(entry.spools, entry.records));
    const byLayer = Object.fromEntries(layers.map((layer, index) => [layer.layer, layerTotals(layer, nodeSummaries[index])]));
    const metadata = { layers: byLayer };
    const node = await writeNode({ output, layers, spools, metadata, chunkChars, onWrite });
    const python = await writePython({ output, layers, metadata });
    // Written even when no layer uploaded anything, so the run page can say which
    // job it was waiting on and how that job ended.
    await writeFile(join(output, "layers.json"), `${JSON.stringify(byLayer, null, 2)}\n`);
    return { layers, byLayer, node, python };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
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
