// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { subplan, validatePlan } from '../test/support/tagged/plan.mjs';
import { biomniCase, realShards } from '../test/support/tagged/execution.mjs';
import { l5Tasks } from './biomni-gate.mjs';

/** Optional comma-separated real case ids (e.g. DRB-59,TC-E2E-01). Empty/unset = full plan. */
export function parseRealCaseFilter(raw = process.env.CI_REAL_CASE_FILTER) {
  if (raw == null || String(raw).trim() === '') return null;
  const ids = [...new Set(String(raw).split(',').map(s => s.trim()).filter(Boolean))];
  if (!ids.length) return null;
  for (const id of ids) {
    if (!/^[A-Za-z0-9_.:/-]{1,80}$/.test(id)) throw new Error(`INVALID_REAL_CASE_FILTER: ${id}`);
  }
  return ids;
}

function realCaseId(entry) {
  const biomni = biomniCase(entry);
  if (biomni) return biomni;
  const title = decodeURIComponent(entry.id);
  return title.match(/\b(?:DRB-\d+|TC-E2E-01|PUCT-COMPRESS)\b/)?.[0] ?? title;
}

/** Keep only the named real cases (e.g. DRB-59). Records filter on the plan. */
export function applyRealCaseFilter(plan, filterIds) {
  if (!filterIds?.length) return plan;
  const byId = new Map();
  for (const entry of plan.entries) {
    const id = realCaseId(entry);
    const full = decodeURIComponent(entry.id);
    if (!byId.has(id)) byId.set(id, entry);
    if (!byId.has(full)) byId.set(full, entry);
  }
  const missing = filterIds.filter(id => !byId.has(id));
  if (missing.length) throw new Error(`REAL_CASE_FILTER_NOT_IN_PLAN: ${missing.join(',')}`);
  const seen = new Set();
  const matched = [];
  for (const id of filterIds) {
    const entry = byId.get(id);
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    matched.push(entry);
  }
  return subplan({ ...plan, realCaseFilter: [...filterIds] }, matched);
}

/** Optional comma-separated Biomni case ids (e.g. da-11-1,da-3-5). Empty/unset = full plan. */
export function parseBiomniCaseFilter(raw = process.env.CI_BIOMNI_CASE_FILTER) {
  if (raw == null || String(raw).trim() === '') return null;
  const ids = [...new Set(String(raw).split(',').map(s => s.trim()).filter(Boolean))];
  if (!ids.length) return null;
  for (const id of ids) {
    if (!/^da-\d+-\d+$/.test(id)) throw new Error(`INVALID_BIOMNI_CASE_FILTER: ${id}`);
  }
  return ids;
}

/** Keep only the named Biomni cases (drops basic / non-listed research). Records filter on the plan. */
export function applyBiomniCaseFilter(plan, filterIds) {
  if (!filterIds?.length) return plan;
  const wanted = new Set(filterIds);
  const byId = new Map();
  for (const entry of plan.entries) {
    const id = biomniCase(entry);
    if (id && wanted.has(id)) byId.set(id, entry);
  }
  const missing = filterIds.filter(id => !byId.has(id));
  if (missing.length) throw new Error(`BIOMNI_CASE_FILTER_NOT_IN_PLAN: ${missing.join(',')}`);
  // Preserve request order so research-N indices stay stable relative to the filter.
  const matched = filterIds.map(id => byId.get(id));
  return subplan({ ...plan, biomniCaseFilter: [...filterIds] }, matched);
}

export function buildRealMatrix(plan) {
  const matrix = { include: realShards(plan).map(({ name, keys }) => {
    const biomni = plan.entries.filter(e => keys.includes(e.key)).map(biomniCase).filter(Boolean);
    if (biomni.length > 1) throw new Error('Biomni requires one task per isolated worker');
    return { shard: name, timeout: biomni.length ? 360 : name === 'basic' ? 60 : 240, biomni_case: biomni[0] ?? '' };
  }) };
  if (!matrix.include.length || matrix.include.length > 256) throw new Error('Invalid real E2E matrix size');
  return matrix;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const planPath = process.argv[2];
  let plan = validatePlan(JSON.parse(readFileSync(planPath, 'utf8')));
  const biomniFilterIds = parseBiomniCaseFilter();
  const realFilterIds = parseRealCaseFilter();
  if (biomniFilterIds && realFilterIds) throw new Error('CONFLICTING_CASE_FILTERS');
  const filterIds = biomniFilterIds ?? realFilterIds;
  if (biomniFilterIds) {
    plan = applyBiomniCaseFilter(plan, biomniFilterIds);
    // Upload / report consume this path; rewrite so workers and accounting see the subset.
    writeFileSync(planPath, `${JSON.stringify(plan)}\n`);
  } else if (realFilterIds) {
    plan = applyRealCaseFilter(plan, realFilterIds);
    writeFileSync(planPath, `${JSON.stringify(plan)}\n`);
  } else if (['release', 'l5'].includes(plan.profile)) {
    const selected = plan.entries.map(biomniCase).filter(Boolean).sort();
    if (JSON.stringify(selected) !== JSON.stringify(l5Tasks.map(t => t.id).sort())) {
      throw new Error('BIOMNI_L5_CASE_SET_REQUIRED');
    }
  }
  const matrix = buildRealMatrix(plan);
  appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${JSON.stringify(matrix)}\n`);
  const filterNote = filterIds ? `; filter=${filterIds.join(',')}` : '';
  console.log(`${plan.profile}: ${plan.entries.length} identities, ${matrix.include.length} isolated workers; backend=${plan.execution.backend}${filterNote}`);
}
