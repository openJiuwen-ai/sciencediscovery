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

/**
 * Read the shared plan's per-slice accounting and render the one table CI and
 * a contributor both paste.
 *
 * A layer that stopped before its tests produces no plan summary at all, and a
 * Playwright run that skipped a journey still exits 0. Both used to reach the
 * run summary as a green check with a sentence about missing results, so this
 * reads the frozen plan's own accounting instead. The CI gate and the local
 * `pnpm ci:summary` command share it so they cannot disagree about the same
 * run.
 */

import { readdir, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

/** Resolve a configured results directory the way the layer entry points do. */
export function resolveResultsRoot(configuredRoot, cwd = process.cwd()) {
  const root = configuredRoot?.trim() || ".ci-results";
  return isAbsolute(root) ? root : resolve(cwd, root);
}

/**
 * Read every layer's frozen-plan summary under `resultsRoot`, sorted by layer.
 *
 * Under a layer entry point the plan's evidence sits beside that layer's own
 * log, in `tagged/`; `pnpm test:shared --output` writes it directly. Read
 * either, so the same report covers a local run and a CI one. A candidate
 * without a numeric `planned` (such as `run-layer.mjs`'s own step summary) is
 * not plan accounting, so it is treated as absent rather than as zeros.
 */
export async function collectPlanSummaries(resultsRoot) {
  let layers;
  try {
    layers = (await readdir(resultsRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    layers = [];
  }

  const rows = [];
  const problems = [];
  for (const layer of layers) {
    let summary;
    for (const candidate of [join(resultsRoot, layer, "tagged", "summary.json"), join(resultsRoot, layer, "summary.json")]) {
      try {
        const parsed = JSON.parse(await readFile(candidate, "utf8"));
        if (typeof parsed.planned === "number") { summary = parsed; break; }
      } catch { /* the next candidate, or no plan for this layer at all */ }
    }
    if (!summary) continue;
    rows.push({ layer, ...summary });
    const { planned = 0, executed = 0, passed = 0, failed = 0, skipped = 0, blocked = 0, notRun = summary.not_run ?? 0, providerFaults = summary.provider_fault ?? 0 } = summary;
    // A provider fault is the model gateway's outage, not the product's
    // failure, and the table keeps it visible under its own count. It is not a
    // pass either: a planned case that only faulted is unverified, so the layer
    // cannot report green. A product failure in the same layer still fails it
    // as a product failure.
    if (summary.status !== "PASS" && summary.status !== "PROVIDER_FAULT") problems.push(`${layer}: status ${summary.status}`);
    if (providerFaults > 0 || summary.status === "PROVIDER_FAULT") problems.push(`${layer}: ${providerFaults} provider fault(s) — an unverified case is not a pass`);
    if (planned === 0) problems.push(`${layer}: selected no test`);
    if (executed !== planned) problems.push(`${layer}: executed ${executed} of ${planned} planned`);
    if (passed !== planned) problems.push(`${layer}: passed ${passed} of ${planned} planned`);
    if (failed > 0) problems.push(`${layer}: ${failed} failed`);
    if (skipped > 0) problems.push(`${layer}: ${skipped} skipped — a skip is not a pass`);
    if (blocked > 0) problems.push(`${layer}: ${blocked} blocked — required environment or runner was unavailable`);
    if (notRun > 0) problems.push(`${layer}: ${notRun} planned case(s) had no result`);
  }

  // The affected-ST selection is evidence beside the ST plan, not plan
  // accounting itself: a layer can report it before or without its summary.
  const affectedSelection = layers.includes("st") ? await readAffectedSelection(resultsRoot) : undefined;

  if (rows.length === 0) problems.push(`no frozen plan reported under ${resultsRoot}; the layer stopped before it collected its tests`);
  return { rows, problems, affectedSelection };
}

async function readAffectedSelection(resultsRoot) {
  for (const directory of [join(resultsRoot, "st", "tagged"), join(resultsRoot, "st")]) {
    let selection;
    try { selection = JSON.parse(await readFile(join(directory, "affected-selection.json"), "utf8")); }
    catch { continue; }
    if (!Array.isArray(selection?.deferred)) continue;
    return selection;
  }
  return undefined;
}

/** Render the rows and problems as the Markdown table both commands print. */
export function renderSummaryMarkdown(rows, problems, affectedSelection) {
  const lines = ["### Shared plan", "", "| slice | plan digest | planned | collected | executed | passed | passed after retry | failed | skipped | blocked | not run | provider faults |", "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"];
  for (const row of rows) {
    lines.push(`| ${row.layer} | \`${String(row.planDigest).slice(0, 12)}\` | ${row.planned} | ${row.collected ?? row.planned} | ${row.executed} | ${row.passed} | ${row.recoveredAfterRetry ?? 0} | ${row.failed} | ${row.skipped} | ${row.blocked ?? 0} | ${row.notRun ?? row.not_run ?? 0} | ${row.providerFaults ?? row.provider_fault ?? 0} |`);
  }
  if (affectedSelection) {
    const { groupCount, budget, affectedGroups, deferred } = affectedSelection;
    lines.push("", "### Affected ST selection", "",
      `Scheduled ${groupCount} of ${affectedGroups} affected worker groups (budget ${budget}).`,
      `${deferred.length} affected test identities deferred to the full Nightly and Release ST plans.`);
    if (deferred.length > 0) {
      const shown = deferred.slice(0, 50);
      lines.push("", ...shown.map((key) => `    ${String(key).replace(/[\r\n]/gu, " ")}`), "");
      if (shown.length < deferred.length) lines.push(`Showing ${shown.length} of ${deferred.length} deferred identities.`);
      lines.push("The `st-results` artifact contains the full list in `st/tagged/affected-selection.json`.");
    }
  }
  if (problems.length > 0) lines.push("", "Problems:", "", ...problems.map((problem) => `- ${problem}`));
  for (const row of rows) {
    for (const problem of (row.problems ?? []).slice(0, 50)) lines.push(`- ${row.layer}: ${problem}`);
  }
  return `${lines.join("\n")}\n`;
}
