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

import { createReadStream } from "node:fs";
import { open, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const metricKeys = {
  branches: ["BRH", "BRF"],
  functions: ["FNH", "FNF"],
  lines: ["LH", "LF"],
};

function numericField(lines, key) {
  const field = lines.find((line) => line.startsWith(`${key}:`));
  return field ? Number(field.slice(key.length + 1)) : 0;
}

function recordFromText(raw) {
  const text = raw.trim();
  if (!text) return undefined;
  const lines = text.split("\n");
  const file = lines.find((line) => line.startsWith("SF:"))?.slice(3);
  if (!file) throw new Error("LCOV record is missing an SF field");
  const metrics = Object.fromEntries(Object.entries(metricKeys).map(([name, [covered, total]]) => [name, {
    covered: numericField(lines, covered),
    total: numericField(lines, total),
  }]));
  return { file, metrics, text: `${text}\nend_of_record\n` };
}

export function parseLcov(source) {
  return source.split(/end_of_record(?:\r?\n|$)/).map(recordFromText).filter(Boolean);
}

/** Locate the next `end_of_record` delimiter `parseLcov` would split on. */
function findLcovDelimiter(source, eof) {
  const token = "end_of_record";
  let search = 0;
  while (true) {
    const at = source.indexOf(token, search);
    if (at === -1) return undefined;
    const after = at + token.length;
    if (after < source.length) {
      const next = source[after];
      if (next === "\n") return { at, end: after + 1 };
      if (next === "\r") {
        if (after + 1 < source.length) {
          if (source[after + 1] === "\n") return { at, end: after + 2 };
          search = at + 1;
          continue;
        }
        if (!eof) return { pending: true };
        search = at + 1;
        continue;
      }
      search = at + 1;
      continue;
    }
    if (!eof) return { pending: true };
    return { at, end: after };
  }
}

/**
 * Yield the same records `parseLcov` would return for `path`, reading the file
 * in bounded chunks instead of holding a whole layer's LCOV in memory.
 */
export async function* streamLcov(path) {
  const stream = createReadStream(path, { encoding: "utf8", highWaterMark: 64 * 1024 });
  let buffer = "";
  for await (const chunk of stream) {
    buffer += chunk;
    while (true) {
      const delimiter = findLcovDelimiter(buffer, false);
      if (!delimiter || delimiter.pending) break;
      const record = recordFromText(buffer.slice(0, delimiter.at));
      buffer = buffer.slice(delimiter.end);
      if (record) yield record;
    }
  }
  while (true) {
    const delimiter = findLcovDelimiter(buffer, true);
    if (!delimiter) break;
    const record = recordFromText(buffer.slice(0, delimiter.at));
    buffer = buffer.slice(delimiter.end);
    if (record) yield record;
  }
  const record = recordFromText(buffer);
  if (record) yield record;
}

/**
 * One file is measured by many runs — the tests that cover it are isolated from
 * each other, so each reports the part it exercised. Summing those records as
 * they stand would count the same lines once per run. Merge them the way
 * `lcov --add-tracefile` does instead: a line's hits add up, a line is covered
 * if any run covered it, and the denominators are the distinct lines,
 * functions and branches rather than their repetitions.
 */
function readRecord(text) {
  const record = { file: "", functionLines: new Map(), functionHits: new Map(), lines: new Map(), branches: new Map() };
  for (const line of text.split("\n")) {
    if (line.startsWith("SF:")) record.file = line.slice(3);
    else if (line.startsWith("FN:")) {
      const [at, ...name] = line.slice(3).split(",");
      record.functionLines.set(name.join(","), at);
    } else if (line.startsWith("FNDA:")) {
      const [hits, ...name] = line.slice(5).split(",");
      const key = name.join(",");
      record.functionHits.set(key, (record.functionHits.get(key) ?? 0) + Number(hits));
    } else if (line.startsWith("DA:")) {
      const [at, hits] = line.slice(3).split(",");
      record.lines.set(at, (record.lines.get(at) ?? 0) + Number(hits));
    } else if (line.startsWith("BRDA:")) {
      const [at, block, branch, taken] = line.slice(5).split(",");
      const key = `${at},${block},${branch}`;
      const previous = record.branches.get(key);
      // `-` means the branch was never reached in that run, which is not the
      // same as reached zero times; a run that did reach it wins.
      record.branches.set(key, taken === "-" ? previous ?? "-" : String(Number(previous === "-" || previous === undefined ? 0 : previous) + Number(taken)));
    }
  }
  return record;
}

function combineInto(merged, source) {
  for (const [name, at] of source.functionLines) merged.functionLines.set(name, at);
  for (const [name, hits] of source.functionHits) merged.functionHits.set(name, (merged.functionHits.get(name) ?? 0) + hits);
  for (const [at, hits] of source.lines) merged.lines.set(at, (merged.lines.get(at) ?? 0) + hits);
  for (const [key, taken] of source.branches) {
    const previous = merged.branches.get(key);
    merged.branches.set(key, taken === "-" ? previous ?? "-"
      : String(Number(previous === "-" || previous === undefined ? 0 : previous) + Number(taken)));
  }
  return merged;
}

function combineRecords(left, right) {
  const merged = {
    file: left.file,
    functionLines: new Map(left.functionLines),
    functionHits: new Map(left.functionHits),
    lines: new Map(left.lines),
    branches: new Map(left.branches),
  };
  return combineInto(merged, right);
}

function writeRecord(record) {
  const numeric = (value) => value !== "-" && Number(value) > 0;
  const body = [
    `SF:${record.file}`,
    ...[...record.functionLines].map(([name, at]) => `FN:${at},${name}`),
    ...[...record.functionHits].map(([name, hits]) => `FNDA:${hits},${name}`),
    `FNF:${record.functionLines.size}`,
    `FNH:${[...record.functionHits.values()].filter((hits) => hits > 0).length}`,
    ...[...record.branches].map(([key, taken]) => `BRDA:${key},${taken}`),
    `BRF:${record.branches.size}`,
    `BRH:${[...record.branches.values()].filter(numeric).length}`,
    ...[...record.lines].map(([at, hits]) => `DA:${at},${hits}`),
    `LF:${record.lines.size}`,
    `LH:${[...record.lines.values()].filter((hits) => hits > 0).length}`,
  ];
  const text = `${body.join("\n")}\nend_of_record\n`;
  return parseLcov(text)[0];
}

export function mergeLcovRecords(records) {
  const byFile = new Map();
  for (const record of records) byFile.set(record.file, [...(byFile.get(record.file) ?? []), record]);
  return [...byFile.values()].map((group) => {
    if (group.length === 1) return group[0];
    // Merging is arithmetic over per-line detail. A record that carries only
    // its totals cannot be added to another, so the most-covered one stands
    // rather than a rebuilt record that would read as zero.
    if (!group.every((record) => /^DA:/m.test(record.text))) {
      return group.reduce((best, record) => (record.metrics.lines.covered > best.metrics.lines.covered ? record : best));
    }
    return writeRecord(group.map((record) => readRecord(record.text)).reduce(combineRecords));
  });
}

/**
 * Merge records incrementally by file, keeping only one accumulator per file.
 * `records()` yields the same records `mergeLcovRecords` would return, in the
 * same first-occurrence order.
 */
export function createCoverageRecordMerger() {
  const byFile = new Map();
  const add = (record) => {
    let accumulator = byFile.get(record.file);
    if (!accumulator) {
      const hasDa = /^DA:/m.test(record.text);
      accumulator = {
        count: 0,
        single: record,
        best: record,
        allHaveDa: hasDa,
        merged: hasDa ? readRecord(record.text) : undefined,
      };
      byFile.set(record.file, accumulator);
    }
    accumulator.count += 1;
    if (accumulator.count === 1) return;
    if (record.metrics.lines.covered > accumulator.best.metrics.lines.covered) accumulator.best = record;
    if (!accumulator.allHaveDa) return;
    if (/^DA:/m.test(record.text)) combineInto(accumulator.merged, readRecord(record.text));
    else {
      accumulator.allHaveDa = false;
      accumulator.merged = undefined;
    }
  };
  const finalize = (accumulator) => {
    const result = accumulator.count === 1 ? accumulator.single
      : !accumulator.allHaveDa ? accumulator.best
        : writeRecord(accumulator.merged);
    accumulator.single = undefined;
    accumulator.best = undefined;
    accumulator.merged = undefined;
    return result;
  };
  return {
    add,
    *records() {
      for (const [file, accumulator] of byFile) {
        const record = finalize(accumulator);
        byFile.delete(file);
        yield record;
      }
    },
  };
}

/** Merge one source at a time without keeping every test's raw LCOV record. */
export function createCoverageAccumulator() {
  const merger = createCoverageRecordMerger();
  let finished;
  return {
    add(record) {
      if (finished) throw new Error("coverage accumulator is already finished");
      merger.add(record);
    },
    finish() {
      finished ??= [...merger.records()];
      return finished;
    },
  };
}

export function isTestSource(file) {
  const normalized = file.replaceAll("\\", "/");
  return /(^|\/)(?:test|tests|__tests__|\.tmp)\//.test(normalized)
    || /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(normalized);
}

function percentage(covered, total) {
  return total === 0 ? null : Number(((covered / total) * 100).toFixed(2));
}

export function summarizeCoverage(records) {
  const measured = mergeLcovRecords(records).filter((record) => !isTestSource(record.file));
  const totals = Object.fromEntries(Object.keys(metricKeys).map((name) => {
    const covered = measured.reduce((sum, record) => sum + record.metrics[name].covered, 0);
    const total = measured.reduce((sum, record) => sum + record.metrics[name].total, 0);
    return [name, { covered, percentage: percentage(covered, total), total }];
  }));
  return { files: measured.length, records: measured, totals };
}

/** Each measured file's own totals, so a reader can go from a directory down to a file. */
export function sourceTotals(records) {
  return records.map((record) => ({
    path: record.file,
    totals: Object.fromEntries(Object.keys(metricKeys).map((name) => {
      const { covered, total } = record.metrics[name];
      return [name, { covered, percentage: percentage(covered, total), total }];
    })),
  })).sort((left, right) => left.path.localeCompare(right.path));
}

/**
 * How much text one write may carry. A group's `.node.lcov` and the merged
 * lcov both grow with the corpus, and the whole gate's LCOV passes V8's maximum
 * string length (536,870,888 characters on a 64-bit build), so a corpus is
 * never joined into one string: it is written out in chunks of this size.
 */
export const WRITE_CHUNK_CHARS = 4 * 1024 * 1024;

class TextChunkWriter {
  constructor(path, { chunkChars = WRITE_CHUNK_CHARS, onWrite } = {}) {
    this.path = path;
    this.chunkChars = chunkChars;
    this.onWrite = onWrite;
    this.handle = undefined;
    this.pending = [];
    this.pendingChars = 0;
  }

  async open() {
    this.handle = await open(this.path, "w");
    return this;
  }

  async flush() {
    if (this.pending.length === 0) return;
    if (!this.handle) throw new Error(`text writer is closed: ${this.path}`);
    const text = this.pending.join("");
    await this.handle.writeFile(text);
    this.onWrite?.({ path: this.path, chars: text.length });
    this.pending = [];
    this.pendingChars = 0;
  }

  async write(chunk) {
    if (this.pendingChars > 0 && this.pendingChars + chunk.length > this.chunkChars) await this.flush();
    this.pending.push(chunk);
    this.pendingChars += chunk.length;
    if (this.pendingChars >= this.chunkChars) await this.flush();
  }

  async close() {
    if (!this.handle) return;
    try {
      await this.flush();
    } finally {
      const handle = this.handle;
      this.handle = undefined;
      await handle.close();
    }
  }

  async dispose() {
    if (!this.handle) return;
    const handle = this.handle;
    this.handle = undefined;
    this.pending = [];
    this.pendingChars = 0;
    await handle.close();
  }
}

export async function openTextChunkWriter(path, options) {
  return new TextChunkWriter(path, options).open();
}

/**
 * Write `chunks` to `path` in order, holding at most one chunk plus
 * `chunkChars` characters before flushing. `onWrite` reports each write's size;
 * it is the seam a test uses to assert the bound without allocating a corpus
 * large enough to need it, and production passes nothing.
 */
export async function writeTextChunks(path, chunks, { chunkChars = WRITE_CHUNK_CHARS, onWrite } = {}) {
  const writer = await openTextChunkWriter(path, { chunkChars, onWrite });
  try {
    for (const chunk of chunks) await writer.write(chunk);
    await writer.close();
  } finally {
    await writer.dispose();
  }
}

/**
 * Summarise records the caller already has in memory. The coverage report
 * builds the aggregate from these records rather than reading it back: the
 * aggregate is hundreds of megabytes, and `readFile` would hit the same string
 * limit that made the write fail.
 */
const summaryScope = "Node.js sources as written, each credited with what its own directory's tests exercised in the UT run; excludes test files, built output and Playwright journeys.";

export function coverageSummaryDocument({ files, sources, totals, metadata = {} }) {
  return {
    schema_version: 1,
    ...metadata,
    files,
    sources,
    scope: summaryScope,
    totals,
  };
}

export async function writeCoverageSummaryFromRecords({ records, lcovOutput, jsonOutput, metadata = {}, chunkChars, onWrite }) {
  const summary = summarizeCoverage(records);
  await Promise.all([
    writeTextChunks(lcovOutput, summary.records.map((record) => record.text), { chunkChars, onWrite }),
    writeFile(jsonOutput, `${JSON.stringify(coverageSummaryDocument({
      files: summary.files,
      sources: sourceTotals(summary.records),
      totals: summary.totals,
      metadata,
    }), null, 2)}\n`),
  ]);
  return summary;
}

export async function writeCoverageSummary({ input, lcovOutput, jsonOutput, metadata = {}, chunkChars, onWrite }) {
  return writeCoverageSummaryFromRecords({
    records: parseLcov(await readFile(input, "utf8")),
    lcovOutput,
    jsonOutput,
    metadata,
    chunkChars,
    onWrite,
  });
}

async function main() {
  const [input = "coverage/.node.lcov", lcovOutput = "coverage/lcov.info", jsonOutput = "coverage/summary.json"] = process.argv.slice(2);
  const summary = await writeCoverageSummary({
    input: resolve(input),
    jsonOutput: resolve(jsonOutput),
    lcovOutput: resolve(lcovOutput),
  });
  for (const metric of ["lines", "branches", "functions"]) {
    const value = summary.totals[metric];
    const percentageText = value.percentage === null ? "n/a" : `${value.percentage.toFixed(2)}%`;
    console.log(`${metric}: ${value.covered}/${value.total} (${percentageText})`);
  }
  console.log(`Coverage summary: ${resolve(jsonOutput)}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
