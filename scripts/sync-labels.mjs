#!/usr/bin/env node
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

// Synchronizes and migrates repository GitHub labels from `.github/labels.json`.
//
// Modes:
//   audit   - Validate `.github/labels.json` integrity (offline, no token needed).
//   sync    - Phase 1: create missing canonical labels and align colors/descriptions.
//   migrate - Phase 2: migrate labels on OPEN issues only (never touches closed
//             issues or PRs, and never closes/reopens issues).
//   retire  - Phase 2 cleanup: delete retired Phase 2 labels only when zero open
//             issues still carry them.
//
// All mutating modes default to dry-run; pass `--apply` to execute API writes.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const GITHUB_API = "https://api.github.com";
const HEX_COLOR_RE = /^[0-9a-fA-F]{6}$/;
const MAX_DESCRIPTION_LEN = 100;

export function loadCatalog(catalogPath) {
  const raw = readFileSync(catalogPath, "utf8");
  return JSON.parse(raw);
}

/**
 * Validate `.github/labels.json` invariants.
 * @param {object} catalog
 * @returns {string[]} List of validation errors (empty when valid).
 */
export function validateCatalog(catalog) {
  const errors = [];
  const dimensions = new Set(catalog?.dimensions ?? []);
  const canonical = new Map();

  for (const label of catalog?.labels ?? []) {
    if (!label?.name || typeof label.name !== "string") {
      errors.push("Label entry missing string name");
      continue;
    }
    const key = label.name.toLowerCase();
    if (canonical.has(key)) {
      errors.push(`Duplicate canonical label (case-insensitive): ${label.name}`);
    } else {
      canonical.set(key, label);
    }
    if (!HEX_COLOR_RE.test(label.color ?? "")) {
      errors.push(`Invalid hex color for ${label.name}: ${label.color}`);
    }
    if (typeof label.description !== "string" || label.description.length > MAX_DESCRIPTION_LEN) {
      errors.push(
        `Description for ${label.name} must be a string <= ${MAX_DESCRIPTION_LEN} chars (got ${label.description?.length})`,
      );
    }
    if (!dimensions.has(label.dimension)) {
      errors.push(`Unknown dimension "${label.dimension}" on label ${label.name}`);
    }
  }

  const seenMigrations = new Set();
  for (const entry of catalog?.migrations ?? []) {
    const key = entry.from?.toLowerCase();
    if (!key) {
      errors.push("Migration entry missing `from`");
      continue;
    }
    if (seenMigrations.has(key)) {
      errors.push(`Duplicate migration entry for ${entry.from}`);
    }
    seenMigrations.add(key);

    if ((entry.from.startsWith("release:") || entry.from.startsWith("release/")) && entry.retire) {
      errors.push(`Release label ${entry.from} must never be marked retire: true`);
    }
    if (entry.action === "freeze-phase1" && entry.retire) {
      errors.push(`Phase-1 frozen label ${entry.from} must not be marked retire: true`);
    }
    if (entry.action === "freeze-phase1" && !canonical.has(key)) {
      errors.push(`Phase-1 frozen label ${entry.from} must remain in canonical labels`);
    }
    if (entry.action === "restrict-pr" && !canonical.has(key)) {
      errors.push(`PR-restricted label ${entry.from} must remain in canonical labels`);
    }

    for (const target of entry.to ?? []) {
      if (!canonical.has(target.toLowerCase())) {
        errors.push(`Migration target "${target}" (from "${entry.from}") is not in canonical labels`);
      }
    }
  }

  for (const kept of catalog?.keptLegacyLabels ?? []) {
    const key = kept.toLowerCase();
    if (!canonical.has(key)) {
      errors.push(`Kept legacy label "${kept}" is missing from canonical labels`);
    }
    if (seenMigrations.has(key)) {
      errors.push(`Label "${kept}" appears in both keptLegacyLabels and migrations`);
    }
  }

  if (catalog?.triagePolicy) {
    const policy = catalog.triagePolicy;
    const humanOnly = new Set((policy.humanOnlyLabels ?? []).map((n) => n.toLowerCase()));
    for (const requiredHumanGate of ["bot-develop", "bot:ignore"]) {
      if (!humanOnly.has(requiredHumanGate)) {
        errors.push(`triagePolicy.humanOnlyLabels must include "${requiredHumanGate}"`);
      }
    }
    for (const name of [
      ...(policy.humanOnlyLabels ?? []),
      ...(policy.autoTriageTypes ?? []),
      ...(policy.clearOnTriageComplete ?? []),
    ]) {
      if (!canonical.has(name.toLowerCase())) {
        errors.push(`triagePolicy references unknown label "${name}"`);
      }
    }
    for (const name of policy.humanOnlyLabels ?? []) {
      const label = canonical.get(name.toLowerCase());
      if (label && label.appliedBy !== "maintainer") {
        errors.push(
          `Human-only label "${name}" must have appliedBy="maintainer" (got "${label.appliedBy}")`,
        );
      }
    }
  }

  return errors;
}

/**
 * Plan Phase 1 additive label creation and metadata updates.
 * @param {object} catalog
 * @param {Array<{ name: string, color: string, description: string | null }>} existingLabels
 */
export function planLabelSync(catalog, existingLabels) {
  const existingByLower = new Map();
  for (const label of existingLabels) {
    existingByLower.set(label.name.toLowerCase(), label);
  }

  const create = [];
  const update = [];
  const unchanged = [];

  for (const desired of catalog.labels) {
    const current = existingByLower.get(desired.name.toLowerCase());
    if (!current) {
      create.push({
        name: desired.name,
        color: desired.color.toLowerCase(),
        description: desired.description,
      });
      continue;
    }

    if (desired.dimension === "release") {
      unchanged.push(desired.name);
      continue;
    }

    const colorChanged = (current.color ?? "").toLowerCase() !== desired.color.toLowerCase();
    const descChanged = (current.description ?? "") !== desired.description;
    const caseChanged = current.name !== desired.name;

    if (colorChanged || descChanged || caseChanged) {
      update.push({
        currentName: current.name,
        name: desired.name,
        color: desired.color.toLowerCase(),
        description: desired.description,
      });
    } else {
      unchanged.push(desired.name);
    }
  }

  return { create, update, unchanged };
}

/**
 * Plan Phase 2 label updates for a single issue.
 * Defaults to open non-PR issues only; pass `{ includeClosed: true }` (`--state all`)
 * to also migrate closed historical issues without reopening them.
 *
 * @param {object} catalog
 * @param {object} issue
 * @param {{ includeClosed?: boolean }} [options]
 * @returns {{ number: number, add: string[], remove: string[] } | null}
 */
export function planIssueMigration(catalog, issue, { includeClosed = false } = {}) {
  if (!issue || issue.pull_request) {
    return null;
  }
  if (!includeClosed && issue.state !== "open") {
    return null;
  }

  const existingNames = new Set(
    (issue.labels ?? [])
      .map((l) => (typeof l === "string" ? l : l?.name))
      .filter(Boolean),
  );
  const existingLower = new Map(
    [...existingNames].map((name) => [name.toLowerCase(), name]),
  );

  const add = new Set();
  const remove = new Set();

  for (const rule of catalog.migrations) {
    if (rule.phase !== 2) continue;
    const matchedName = existingLower.get(rule.from.toLowerCase());
    if (!matchedName) continue;

    remove.add(matchedName);
    for (const target of rule.to ?? []) {
      if (!existingLower.has(target.toLowerCase())) {
        add.add(target);
      }
    }
  }

  // Never simultaneously remove and re-add the same label.
  for (const name of add) {
    remove.delete(name);
  }

  // Enforce at most one canonical priority:* label per issue (highest urgency wins).
  const priorityRank = new Map(
    (catalog.labels ?? [])
      .filter((label) => label.dimension === "priority")
      .map((label, index) => [label.name.toLowerCase(), index]),
  );
  const removeLower = new Set([...remove].map((name) => name.toLowerCase()));
  const hasRetainedPriority = [...existingLower.keys()].some(
    (key) => priorityRank.has(key) && !removeLower.has(key),
  );
  const addedPriorities = [...add].filter((name) => priorityRank.has(name.toLowerCase()));
  if (addedPriorities.length > 0) {
    if (hasRetainedPriority) {
      for (const name of addedPriorities) {
        add.delete(name);
      }
    } else if (addedPriorities.length > 1) {
      addedPriorities.sort(
        (a, b) => priorityRank.get(a.toLowerCase()) - priorityRank.get(b.toLowerCase()),
      );
      for (const name of addedPriorities.slice(1)) {
        add.delete(name);
      }
    }
  }

  if (add.size === 0 && remove.size === 0) {
    return null;
  }

  return {
    number: issue.number,
    add: [...add],
    remove: [...remove],
  };
}

/**
 * Plan Phase 2 retirement of deprecated labels, guarding against labels still
 * referenced by any open issue.
 *
 * @param {object} catalog
 * @param {Array<{ name: string }>} existingLabels
 * @param {Array<{ number: number, state: string, pull_request?: unknown, labels: Array<string | { name: string }> }>} openIssues
 */
export function planLabelRetirement(catalog, existingLabels, openIssues) {
  const existingLower = new Map(
    existingLabels.map((l) => [l.name.toLowerCase(), l.name]),
  );

  const openUsage = new Map();
  for (const issue of openIssues) {
    if (issue.state !== "open" || issue.pull_request) continue;
    for (const label of issue.labels ?? []) {
      const name = typeof label === "string" ? label : label?.name;
      if (!name) continue;
      const key = name.toLowerCase();
      const list = openUsage.get(key) ?? [];
      list.push(issue.number);
      openUsage.set(key, list);
    }
  }

  const remove = [];
  const blocked = [];
  const alreadyAbsent = [];

  for (const rule of catalog.migrations) {
    if (!rule.retire || rule.phase !== 2) continue;
    const key = rule.from.toLowerCase();
    const actualName = existingLower.get(key);
    if (!actualName) {
      alreadyAbsent.push(rule.from);
      continue;
    }
    const users = openUsage.get(key) ?? [];
    if (users.length > 0) {
      blocked.push({ name: actualName, openIssueNumbers: users });
    } else {
      remove.push(actualName);
    }
  }

  return { remove, blocked, alreadyAbsent };
}

function githubHeaders(token) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "User-Agent": "sciencediscovery-label-sync",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

async function fetchAllPages(url, token) {
  const results = [];
  let page = 1;
  while (true) {
    const sep = url.includes("?") ? "&" : "?";
    const res = await fetch(`${url}${sep}per_page=100&page=${page}`, {
      headers: githubHeaders(token),
    });
    if (!res.ok) {
      throw new Error(`GitHub API GET ${url} failed: ${res.status} ${await res.text()}`);
    }
    const items = await res.json();
    if (!Array.isArray(items) || items.length === 0) break;
    results.push(...items);
    if (items.length < 100) break;
    page += 1;
  }
  return results;
}

async function githubRequest(method, url, token, body) {
  const res = await fetch(url, {
    method,
    headers: githubHeaders(token),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok && !(method === "DELETE" && res.status === 404)) {
    throw new Error(`GitHub API ${method} ${url} failed: ${res.status} ${await res.text()}`);
  }
  return res;
}

function parseArgs(argv) {
  const opts = {
    mode: "audit",
    state: "open",
    repo: process.env.GITHUB_REPOSITORY ?? "",
    apply: false,
    catalog: resolve(dirname(fileURLToPath(import.meta.url)), "../.github/labels.json"),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--mode" && argv[i + 1]) {
      opts.mode = argv[++i];
    } else if (arg === "--state" && argv[i + 1]) {
      opts.state = argv[++i];
    } else if (arg === "--repo" && argv[i + 1]) {
      opts.repo = argv[++i];
    } else if (arg === "--catalog" && argv[i + 1]) {
      opts.catalog = resolve(argv[++i]);
    } else if (arg === "--apply") {
      opts.apply = true;
    } else if (arg === "--dry-run") {
      opts.apply = false;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (opts.state !== "open" && opts.state !== "all") {
    throw new Error(`Unsupported --state: ${opts.state} (expected "open" or "all")`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      "Usage: node scripts/sync-labels.mjs --mode <audit|sync|migrate|retire> [--state <open|all>] [--repo owner/repo] [--dry-run|--apply]",
    );
    return;
  }

  const catalog = loadCatalog(opts.catalog);
  const errors = validateCatalog(catalog);
  if (errors.length > 0) {
    console.error("Label catalog validation failed:");
    for (const err of errors) console.error(`  - ${err}`);
    process.exitCode = 1;
    return;
  }

  if (opts.mode === "audit") {
    console.log(
      `Catalog OK: ${catalog.labels.length} canonical labels, ` +
        `${catalog.migrations.length} migrations, ` +
        `${catalog.keptLegacyLabels.length} kept legacy labels.`,
    );
    return;
  }

  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (!token) {
    throw new Error("GITHUB_TOKEN or GH_TOKEN is required for non-audit modes");
  }
  if (!opts.repo || !opts.repo.includes("/")) {
    throw new Error("--repo owner/repo (or GITHUB_REPOSITORY) is required");
  }

  const [owner, repo] = opts.repo.split("/");
  const base = `${GITHUB_API}/repos/${owner}/${repo}`;

  if (opts.mode === "sync") {
    const existing = await fetchAllPages(`${base}/labels`, token);
    const plan = planLabelSync(catalog, existing);
    console.log(
      `[sync${opts.apply ? "" : " dry-run"}] create=${plan.create.length} ` +
        `update=${plan.update.length} unchanged=${plan.unchanged.length}`,
    );
    for (const item of plan.create) {
      console.log(`  + create ${item.name} (#${item.color}) — ${item.description}`);
      if (opts.apply) {
        await githubRequest("POST", `${base}/labels`, token, item);
      }
    }
    for (const item of plan.update) {
      console.log(`  ~ update ${item.currentName} -> ${item.name} (#${item.color})`);
      if (opts.apply) {
        await githubRequest(
          "PATCH",
          `${base}/labels/${encodeURIComponent(item.currentName)}`,
          token,
          { new_name: item.name, color: item.color, description: item.description },
        );
      }
    }
    return;
  }

  if (opts.mode === "migrate") {
    const includeClosed = opts.state === "all";
    const issues = await fetchAllPages(`${base}/issues?state=${opts.state}`, token);
    const plans = issues
      .map((issue) => planIssueMigration(catalog, issue, { includeClosed }))
      .filter(Boolean);
    console.log(
      `[migrate${opts.apply ? "" : " dry-run"}] state=${opts.state} scanned=${issues.length} to_update=${plans.length}`,
    );
    for (const item of plans) {
      console.log(
        `  #${item.number}: +[${item.add.join(", ")}] -[${item.remove.join(", ")}]`,
      );
      if (opts.apply) {
        if (item.add.length > 0) {
          await githubRequest("POST", `${base}/issues/${item.number}/labels`, token, {
            labels: item.add,
          });
        }
        for (const label of item.remove) {
          await githubRequest(
            "DELETE",
            `${base}/issues/${item.number}/labels/${encodeURIComponent(label)}`,
            token,
          );
        }
      }
    }
    return;
  }

  if (opts.mode === "retire") {
    const [existing, openIssues] = await Promise.all([
      fetchAllPages(`${base}/labels`, token),
      fetchAllPages(`${base}/issues?state=open`, token),
    ]);
    const plan = planLabelRetirement(catalog, existing, openIssues);
    console.log(
      `[retire${opts.apply ? "" : " dry-run"}] delete=${plan.remove.length} ` +
        `blocked=${plan.blocked.length} absent=${plan.alreadyAbsent.length}`,
    );
    for (const item of plan.blocked) {
      console.log(
        `  ! blocked ${item.name} (still on open issues: ${item.openIssueNumbers.map((n) => `#${n}`).join(", ")})`,
      );
    }
    for (const name of plan.remove) {
      console.log(`  - delete ${name}`);
      if (opts.apply) {
        await githubRequest("DELETE", `${base}/labels/${encodeURIComponent(name)}`, token);
      }
    }
    return;
  }

  throw new Error(`Unsupported --mode: ${opts.mode}`);
}

const isDirectRun =
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
