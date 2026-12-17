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

// Guardrailed issue-triage applier for `sciencediscovery-issue-triage`.
// Enforces `.github/labels.json` (`triagePolicy`) before writing any label to
// GitHub: skips assigned/closed issues, rejects human-only gates (`bot-develop`,
// `bot:ignore`, etc.), protects `rfc` issues from dev priority, never overwrites
// existing priority/source/channel labels, and never creates missing repo labels.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const GITHUB_API = "https://api.github.com";

export function loadCatalog(catalogPath) {
  return JSON.parse(readFileSync(catalogPath, "utf8"));
}

export const DECISION_ATTRIBUTIONS = Object.freeze(["policy", "default"]);

const DEFAULT_DISCLAIMER = "implementation choice, not a repository rule";

/**
 * Render the §3.2 decision note with one `policy:` / `default:` line per entry.
 *
 * Every entry must carry `{ attribution: "policy" | "default", text: string }`.
 * An entry without a known attribution is rejected instead of silently
 * published, and a `default:` line always carries the non-rule disclaimer so
 * an implementation choice can never read like a repository rule.
 *
 * @param {Array<{ attribution: string, text: string }>} entries
 * @returns {string}
 */
export function formatDecisionNote(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("A decision note needs at least one attributed entry");
  }
  const lines = entries.map((entry, index) => {
    const position = index + 1;
    if (!entry || typeof entry !== "object") {
      throw new Error(`Decision entry ${position} must be an object with attribution and text`);
    }
    const attribution =
      typeof entry.attribution === "string" ? entry.attribution.trim().toLowerCase() : "";
    if (!DECISION_ATTRIBUTIONS.includes(attribution)) {
      throw new Error(
        `Decision entry ${position} has missing or unknown attribution "${entry.attribution ?? ""}"; use "policy" or "default"`,
      );
    }
    const text = typeof entry.text === "string" ? entry.text.trim() : "";
    if (!text) {
      throw new Error(`Decision entry ${position} (${attribution}) has no text`);
    }
    if (attribution === "default") {
      const hasDisclaimer = text.toLowerCase().includes("not a repository rule");
      return `- default: ${text}${hasDisclaimer ? "" : ` — ${DEFAULT_DISCLAIMER}`}`;
    }
    return `- policy: ${text}`;
  });
  return [
    "**Decision note** (policy: repository rule; default: implementation choice, not a repository rule)",
    ...lines,
  ].join("\n");
}

function decisionNoteFromOptions(opts) {
  const entries = [
    ...(opts.decisionPolicy ?? []).map((text) => ({ attribution: "policy", text })),
    ...(opts.decisionDefault ?? []).map((text) => ({ attribution: "default", text })),
  ];
  return entries.length > 0 ? formatDecisionNote(entries) : "";
}

function getLabelNames(labels) {
  return (labels ?? [])
    .map((l) => (typeof l === "string" ? l : l?.name))
    .filter(Boolean);
}

/**
 * Compute and validate a triage label mutation for one issue.
 *
 * @param {object} catalog Parsed `.github/labels.json`.
 * @param {object} issue GitHub issue payload.
 * @param {object} proposal `{ labels: string[], clearNeedsTriage?: boolean }`.
 * @param {Set<string>} [repoLabelsLower] Optional set of lowercased labels confirmed on the repo.
 * @returns {{ ok: boolean, add: string[], remove: string[], skipped: string[], errors: string[] }}
 */
export function planTriageMutation(catalog, issue, proposal, repoLabelsLower = null) {
  const errors = [];
  const skipped = [];
  const add = [];
  const remove = [];

  if (!issue || issue.state !== "open") {
    return { ok: false, add, remove, skipped, errors: ["Issue is not open"] };
  }
  if (issue.pull_request) {
    return { ok: false, add, remove, skipped, errors: ["Target is a pull request, not an issue"] };
  }
  if ((issue.assignees ?? []).length > 0) {
    return {
      ok: false,
      add,
      remove,
      skipped,
      errors: ["Issue already has an assignee; triage bot skips assigned issues"],
    };
  }

  const canonicalByLower = new Map(
    (catalog.labels ?? []).map((l) => [l.name.toLowerCase(), l]),
  );
  const policy = catalog.triagePolicy ?? {};
  const humanOnly = new Set((policy.humanOnlyLabels ?? []).map((n) => n.toLowerCase()));
  const botAllowedDimensions = new Set([
    ...(policy.botTriageDimensions ?? ["priority", "area", "source", "channel"]),
    "bot",
  ]);
  const rfcAllowedDimensions = new Set(policy.rfcTriageDimensions ?? ["area", "channel"]);

  const existingNames = getLabelNames(issue.labels);
  const existingLower = new Set(existingNames.map((n) => n.toLowerCase()));
  const isRfc = existingLower.has("rfc");

  const hasExistingInDimension = (dim) => {
    for (const name of existingNames) {
      const def = canonicalByLower.get(name.toLowerCase());
      if (def?.dimension === dim) return true;
    }
    return false;
  };

  const singleValueDimensions = new Set(["priority", "source", "channel"]);
  const proposedDimensions = new Set();

  for (const rawName of proposal?.labels ?? []) {
    const key = rawName.toLowerCase();
    const def = canonicalByLower.get(key);
    if (!def) {
      errors.push(`Label "${rawName}" is not defined in .github/labels.json`);
      continue;
    }
    if (humanOnly.has(key) || def.appliedBy === "maintainer") {
      errors.push(`Label "${def.name}" is human-only and cannot be applied by a triage bot`);
      continue;
    }
    if (!botAllowedDimensions.has(def.dimension)) {
      errors.push(
        `Label "${def.name}" (dimension "${def.dimension}") is outside bot triage dimensions`,
      );
      continue;
    }
    if (isRfc && !rfcAllowedDimensions.has(def.dimension)) {
      errors.push(
        `RFC issue cannot be assigned "${def.name}" (allowed RFC dimensions: ${[...rfcAllowedDimensions].join(", ")})`,
      );
      continue;
    }
    if (repoLabelsLower && !repoLabelsLower.has(key)) {
      errors.push(`Label "${def.name}" does not exist on the target repository`);
      continue;
    }
    if (existingLower.has(key)) {
      skipped.push(`${def.name} (already present)`);
      continue;
    }
    if (singleValueDimensions.has(def.dimension)) {
      if (hasExistingInDimension(def.dimension)) {
        skipped.push(`${def.name} (existing ${def.dimension} label preserved)`);
        continue;
      }
      if (proposedDimensions.has(def.dimension)) {
        errors.push(`Multiple labels proposed for single-value dimension "${def.dimension}"`);
        continue;
      }
      proposedDimensions.add(def.dimension);
    }
    if (!add.includes(def.name)) {
      add.push(def.name);
    }
  }

  if (proposal?.clearNeedsTriage && existingLower.has("needs-triage")) {
    remove.push("needs-triage");
  }

  return {
    ok: errors.length === 0,
    add,
    remove,
    skipped,
    errors,
  };
}

function githubHeaders(token) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "User-Agent": "sciencediscovery-issue-triage",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

async function fetchJson(url, token) {
  const res = await fetch(url, { headers: githubHeaders(token) });
  if (!res.ok) {
    throw new Error(`GitHub API GET ${url} failed: ${res.status} ${await res.text()}`);
  }
  return res.json();
}

async function fetchAllLabels(base, token) {
  const names = new Set();
  let page = 1;
  while (true) {
    const items = await fetchJson(`${base}/labels?per_page=100&page=${page}`, token);
    if (!Array.isArray(items) || items.length === 0) break;
    for (const item of items) names.add(item.name.toLowerCase());
    if (items.length < 100) break;
    page += 1;
  }
  return names;
}

async function githubWrite(method, url, token, body) {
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
    repo: process.env.GITHUB_REPOSITORY ?? "",
    issue: 0,
    labels: [],
    clearNeedsTriage: false,
    comment: "",
    decisionPolicy: [],
    decisionDefault: [],
    apply: false,
    catalog: resolve(dirname(fileURLToPath(import.meta.url)), "../../../../.github/labels.json"),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo" && argv[i + 1]) {
      opts.repo = argv[++i];
    } else if (arg === "--issue" && argv[i + 1]) {
      opts.issue = Number.parseInt(argv[++i], 10);
    } else if (
      (arg === "--priority" || arg === "--area" || arg === "--source" || arg === "--channel" || arg === "--label") &&
      argv[i + 1]
    ) {
      opts.labels.push(argv[++i]);
    } else if (arg === "--clear-needs-triage") {
      opts.clearNeedsTriage = true;
    } else if (arg === "--comment" && argv[i + 1]) {
      opts.comment = argv[++i];
    } else if (arg === "--decision-policy" && argv[i + 1]) {
      opts.decisionPolicy.push(argv[++i]);
    } else if (arg === "--decision-default" && argv[i + 1]) {
      opts.decisionDefault.push(argv[++i]);
    } else if (arg === "--apply") {
      opts.apply = true;
    } else if (arg === "--dry-run") {
      opts.apply = false;
    } else if (arg === "--catalog" && argv[i + 1]) {
      opts.catalog = resolve(argv[++i]);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.repo || !opts.repo.includes("/") || !Number.isInteger(opts.issue) || opts.issue <= 0) {
    throw new Error("Required: --repo <owner/repo> --issue <number> [--priority ...] [--area ...] [--apply]");
  }

  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN or GH_TOKEN is required");

  const catalog = loadCatalog(opts.catalog);
  const [owner, repo] = opts.repo.split("/");
  const base = `${GITHUB_API}/repos/${owner}/${repo}`;

  const [issue, repoLabelsLower] = await Promise.all([
    fetchJson(`${base}/issues/${opts.issue}`, token),
    fetchAllLabels(base, token),
  ]);

  const plan = planTriageMutation(
    catalog,
    issue,
    { labels: opts.labels, clearNeedsTriage: opts.clearNeedsTriage },
    repoLabelsLower,
  );

  if (!plan.ok) {
    console.error(`[triage rejected] #${opts.issue}:`);
    for (const err of plan.errors) console.error(`  - ${err}`);
    process.exitCode = 1;
    return;
  }

  const decisionNote = decisionNoteFromOptions(opts);

  console.log(
    `[triage${opts.apply ? "" : " dry-run"}] #${opts.issue}: ` +
      `+[${plan.add.join(", ")}] -[${plan.remove.join(", ")}]` +
      (plan.skipped.length ? ` skipped=[${plan.skipped.join(", ")}]` : ""),
  );
  if (decisionNote) console.log(`\n${decisionNote}`);

  if (!opts.apply) return;

  if (plan.add.length > 0) {
    await githubWrite("POST", `${base}/issues/${opts.issue}/labels`, token, {
      labels: plan.add,
    });
  }
  for (const label of plan.remove) {
    await githubWrite(
      "DELETE",
      `${base}/issues/${opts.issue}/labels/${encodeURIComponent(label)}`,
      token,
    );
  }
  const commentBody = [opts.comment, decisionNote].filter(Boolean).join("\n\n");
  if (commentBody) {
    await githubWrite("POST", `${base}/issues/${opts.issue}/comments`, token, {
      body: commentBody,
    });
  }

  const updated = await fetchJson(`${base}/issues/${opts.issue}`, token);
  console.log(
    `[triage verified] #${opts.issue} current labels: [${getLabelNames(updated.labels).join(", ")}]`,
  );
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
