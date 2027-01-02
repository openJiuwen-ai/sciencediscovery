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

import { appendFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { projectMetrics } from "./biomni-gate.mjs";
import { executionMeasurements } from "./case-execution.mjs";
import { compactSubagentMetrics } from "../test/helpers/case-measurements.mjs";

// case-metrics.json carries only plan identity and shared counts for a real
// case without benchmark, team or evolve metrics of its own.
const metrics = new Set(["benchmark-metrics.json", "team-metrics.json", "evolve-metrics.json", "case-metrics.json"]);
const planFiles = new Set(["plan.json", "summary.json", "preflight.json"]);
const attemptDirectories = new Set(["real-standard", "real-standard-retry"]);
const checkpointName = "playwright-tagged-results.json";
const projectedResult = result => pick(result, ["key", "outcome", "actualTarget", "actualBackend", "providerFault",
  "desktopUiPrerequisite", "managedEnvironmentDisabled", "retriedAfterProviderFault", "retriedAfterRetry", "passed_after_retry", "firstAttempt"]);

// Metrics embed prompts, delivery text and judge transcripts in the diagnostic
// copy. Project only the fields consumed by the dashboard, in the same shape.
const pick = (doc, fields) => Object.fromEntries(fields.filter(key => doc?.[key] !== undefined)
  .map(key => [key, doc[key]]));
function scoreFields(doc) {
  const out = {};
  if (typeof doc?.status === "string" && /^[a-z][a-z0-9_-]{0,39}$/.test(doc.status)) out.status = doc.status;
  if (typeof doc?.gating === "boolean") out.gating = doc.gating;
  for (const key of ["score", "total_score", "baseline_gate_score", "best_gate_score", "overall_score",
    "citation_accuracy", "verification_coverage", "effective_citations", "duration_seconds"]) {
    if (doc?.[key] === null || (typeof doc?.[key] === "number" && Number.isFinite(doc[key]))) out[key] = doc[key];
  }
  if (Number.isSafeInteger(doc?.fact_workers) && doc.fact_workers >= 1 && doc.fact_workers <= 8) out.fact_workers = doc.fact_workers;
  for (const key of ["race", "fact"]) if (doc?.[key] && typeof doc[key] === "object") out[key] = scoreFields(doc[key]);
  return out;
}
// Delivery carries artifact identifiers and version lineages that the score
// artifact does not need, and prompt/judge proof text that must never leave the
// evidence bundle. Project only the decision: was a result published, and when
// not, which product rule skipped it.
function deliveryOutcome(doc) {
  if (!doc || Array.isArray(doc) || typeof doc !== "object") return undefined;
  const out = {};
  if (typeof doc.skipped === "boolean") out.skipped = doc.skipped;
  if (typeof doc.reason === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(doc.reason)) out.reason = doc.reason;
  return Object.keys(out).length ? out : undefined;
}
// The searching run's terminal state and result node are what distinguish a
// legitimate no-delivery finish from a missing delivery.
function searchOutcome(doc) {
  const out = {};
  if (typeof doc.search_status === "string" && /^[a-z][a-z0-9_-]{0,39}$/.test(doc.search_status)) out.search_status = doc.search_status;
  if (Number.isInteger(doc.best_node_index) && doc.best_node_index >= 0) out.best_node_index = doc.best_node_index;
  const delivery = deliveryOutcome(doc.delivery);
  if (delivery) out.delivery = delivery;
  return out;
}
function scoreDocument(doc, name) {
  if (!doc || Array.isArray(doc) || typeof doc !== "object") throw new SyntaxError("Expected an object");
  if (metrics.has(name)) {
    const out = doc.benchmark === "biomnibench-da" ? projectMetrics(doc) : {...pick(doc, ["schema_version", "case", "case_id", "key", "integration_status", "integration",
      "started_at", "finished_at", "generation_duration_ms", "budget_ms",
      "budget_exceeded", "cancel_requested", "cancel_http_status"]), ...searchOutcome(doc)};
    // Biomni's score projection has its own gate contract. Preserve existing
    // timing when present, without substituting its end-to-end measurement.
    for (const key of ["started_at", "generation_duration_ms"]) if (doc[key] !== undefined) out[key] = doc[key];
    const measurements = executionMeasurements(doc);
    if (Object.keys(measurements).length) out.execution_metrics = measurements;
    if (doc.benchmark === "biomnibench-da") return out;
    for (const key of ["evaluation", "llm_evaluation"]) {
      if (doc[key] && typeof doc[key] === "object") out[key] = scoreFields(doc[key]);
    }
    const children = compactSubagentMetrics(doc.children);
    if (children?.length) out.children = children;
    return out;
  }
  if (name === "summary.json") {
    const out = pick(doc, ["status", "exitCode", "planDigest", "planned", "reported", "executed", "passed", "failed", "skipped", "interrupted",
      "providerFaults", "providerFaultRetries", "retriedCases", "recoveredAfterRetry", "passed_after_retry", "retryHistory"]);
    // The provider fault is published as its classification, never as the
    // provider's own words: those may carry model output or credentials.
    if (Array.isArray(doc.results)) out.results = doc.results.map(projectedResult);
    return out; // Assertion errors/problems may contain model output or credentials.
  }
  if (name === checkpointName) {
    return { ...pick(doc, ["planDigest", "complete", "started"]),
      results: Array.isArray(doc.results) ? doc.results.map(projectedResult) : null,
      errorCount: Array.isArray(doc.errors) ? doc.errors.length : null };
  }
  // Frozen plan and structured preflight contain source identities/requirements,
  // not model calls; retain the plan fields so its digest stays valid.
  return doc;
}

// Stage only regular files; diagnostics, similarly named files and symlinks
// cannot enter the score artifact. Preserve relative paths for the collector.
export async function prepareRealE2EResults(root = process.cwd(), { summaryPath } = {}) {
  const source = resolve(root, ".ci-results");
  const output = resolve(root, ".tmp", "real-e2e-results");
  await rm(output, { force: true, recursive: true });
  await mkdir(output, { recursive: true });
  const files = [];
  const reviews = [];
  async function visit(relative = "") {
    let entries;
    try {
      entries = await readdir(join(source, relative), { withFileTypes: true });
    } catch (error) {
      // Preparation may have failed before producing any results. Leave an
      // empty directory so upload-artifact's if-no-files-found can warn.
      if (error.code === "ENOENT" && !relative) return;
      throw error;
    }
    for (const entry of entries) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await visit(path);
      } else if (entry.isFile() && (metrics.has(basename(path))
          || (relative === "e2e-real/tagged" && planFiles.has(entry.name))
          || (attemptDirectories.has(relative) && entry.name === checkpointName))) {
        let doc;
        try {
          doc = scoreDocument(JSON.parse(await readFile(join(source, path), "utf8")), entry.name);
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          // Never echo malformed JSON: Node's parser error can include its contents.
          console.warn("Skipping an invalid real E2E score/plan JSON; original retained in evidence.");
          continue;
        }
        const destination = join(output, path);
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, JSON.stringify(doc, null, 2) + "\n");
        files.push(path);
        if (entry.name === "evolve-metrics.json" && doc.case === "PUCT-COMPRESS") {
          // Use only projected fields. The timeout/error fallback omits the
          // evaluator name, so identify this case's reviewer explicitly.
          const review = doc.llm_evaluation;
          reviews.push(`| puct-artifact-review-v1 | ${review?.status ?? (review ? "unknown" : "not_run")} | ${review?.total_score ?? "N/A"} | ${review?.gating ?? false} |`);
        }
      }
    }
  }
  await visit();
  if (summaryPath && reviews.length) {
    await appendFile(summaryPath, [
      "### PUCT artifact review", "",
      "Unofficial, non-gating LLM review; delivery is evaluated separately.", "",
      "| evaluator | status | total_score | gating |",
      "| --- | --- | --- | --- |",
      ...reviews, "", "",
    ].join("\n"));
  }
  return files.sort();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = await prepareRealE2EResults(process.cwd(), { summaryPath: process.env.GITHUB_STEP_SUMMARY });
  console.log(`Staged ${files.length} real E2E score/plan files.`);
}
