// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const defaultRoot = resolve(here, "..");

/**
 * Evidence-gated runner. Reading source or a unit-test fixture cannot prove a
 * desktop ST result. PASS is possible only with separately supplied UI/API
 * evidence. The normal command reports the implementation gap honestly.
 */

function scenarioAction(entry) {
  return `Run ${entry.id} independently: ${entry.scenario}`;
}

function finalStateAssertion(entry) {
  const suffix = String(entry.scenario).split("·").at(-1)?.trim() ?? "";
  const explicitSuccess = /(成功|最终状态|显示最终值|success|final state)/i.test(suffix);
  const boundary = !explicitSuccess && /(错误|失败|非法|拒绝|回滚|重复|超长|空态|不一致|retry|fail|invalid|error|boundary|reject|timeout|abort|cancel|denied|duplicate)/i.test(suffix || entry.scenario);
  return boundary
    ? `Assert the exact ${entry.id} scenario ends in its rejected, error, or rollback state: ${entry.scenario}`
    : `Assert the exact ${entry.id} scenario renders and persists its final state: ${entry.scenario}`;
}

function isModelBlocked(entry) {
  // Only model-credential scenarios may be BLOCKED. Shell, API, and driver
  // absence are implementation gaps, never environmental BLOCKED results.
  return entry.id.startsWith("V-MOD-") || entry.id === "M-SESSION-009" || entry.id === "M-SESSION-010";
}

function hasUiCoverage(entry) {
  return Array.isArray(entry.coverage) && entry.coverage.some(item => item?.layer === "ui-st");
}

function statusWithoutEvidence(entry) {
  if (isModelBlocked(entry)) {
    return {
      status: "BLOCKED",
      reason: "Model/provider credentials or an external model service are required; this run intentionally did not invent credentials.",
      level: "model-dependency",
    };
  }
  if (hasUiCoverage(entry)) {
    return {
      status: "WEAK",
      reason: "A ui-st test is listed in the inventory, but this run did not launch that test or observe its browser/API final state.",
      level: "catalog-only",
    };
  }
  return {
    status: "NOT_IMPLEMENTED",
    reason: "No independent desktop UI, Electron, or API driver executed this scenario; source and unit-test inspection is insufficient for ST.",
    level: "no-driver",
  };
}

function evidenceFor(entry, evidence) {
  if (!evidence || typeof evidence !== "object") return undefined;
  const item = evidence[entry.id];
  if (!item || item.status !== "PASS" || !Array.isArray(item.evidence) || item.evidence.length === 0) return undefined;
  return { status: "PASS", reason: null, level: item.level ?? "external-driver", evidence: item.evidence };
}

export async function runCase(entry, options = {}) {
  const executed = evidenceFor(entry, options.evidence);
  const outcome = executed ?? statusWithoutEvidence(entry);
  return {
    id: entry.id,
    scenario: entry.scenario,
    status: outcome.status,
    reason: outcome.reason,
    level: outcome.level,
    action: scenarioAction(entry),
    finalStateAssertion: finalStateAssertion(entry),
    evidence: outcome.evidence ?? [],
    sourceExpectedStatus: entry.sourceExpectedStatus ?? entry.expectedStatus ?? null,
  };
}

function parseOutput(args) {
  const index = args.indexOf("--output");
  return index >= 0 && args[index + 1]
    ? resolve(args[index + 1])
    : join(defaultRoot, "reports", "st-implementation", "client-electron-st-results.json");
}

function parseEvidence(args) {
  const index = args.indexOf("--evidence");
  if (index < 0 || !args[index + 1]) return undefined;
  return JSON.parse(readFileSync(resolve(args[index + 1]), "utf8"));
}

export async function runManifest({ root = defaultRoot, output, evidence } = {}) {
  const manifest = JSON.parse(readFileSync(join(root, "test", "st-client-electron", "manifest.json"), "utf8"));
  const results = [];
  for (const entry of manifest.cases) results.push(await runCase(entry, { evidence }));
  const statuses = ["PASS", "BLOCKED", "WEAK", "NOT_IMPLEMENTED", "FAIL"];
  const counts = Object.fromEntries(statuses.map(status => [status, results.filter(result => result.status === status).length]));
  const report = {
    schemaVersion: 2,
    generated: "2026-12-01",
    branch: "client-electron",
    revision: process.env.ST_REPORT_REVISION ?? "working-tree",
    command: "node scripts/run-client-electron-st.mjs",
    evidencePolicy: "PASS requires an independently supplied UI/API driver evidence record; source inspection never yields PASS.",
    planned: results.length,
    executed: results.filter(result => result.status === "PASS").length,
    counts,
    results,
  };
  const target = output ?? join(root, "reports", "st-implementation", "client-electron-st-results.json");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`);
  const markdown = [
    "# Client Electron ST report",
    "",
    "This report is evidence-gated. Source inspection and inventory coverage do not count as ST execution.",
    "",
    `- Branch: \`${report.branch}\``,
    `- Revision: \`${report.revision}\``,
    `- Planned: ${report.planned}`,
    `- Independently executed PASS: ${report.executed}`,
    ...statuses.map(status => `- ${status}: ${counts[status]}`),
    "",
    "| ID | Status | Level | Independent action | Final-state assertion | Evidence / reason |",
    "|---|---|---|---|---|---|",
    ...results.map(result => `| ${result.id} | ${result.status} | ${result.level} | ${result.action.replaceAll("|", "\\|")} | ${result.finalStateAssertion.replaceAll("|", "\\|")} | ${(result.reason ?? result.evidence.join("; ")).replaceAll("|", "\\|")} |`),
    "",
  ].join("\n");
  writeFileSync(target.replace(/\.json$/i, ".md"), markdown);
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  runManifest({ root: defaultRoot, output: parseOutput(args), evidence: parseEvidence(args) }).then(report => {
    console.log(JSON.stringify({ branch: report.branch, planned: report.planned, executed: report.executed, ...report.counts, output: parseOutput(process.argv.slice(2)) }, null, 2));
    process.exitCode = report.counts.FAIL ? 1 : 0;
  }).catch(error => { console.error(error.stack ?? error); process.exitCode = 1; });
}
