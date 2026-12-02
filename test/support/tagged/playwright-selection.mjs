// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { canonical } from './plan.mjs';

const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Compare the descriptor emitted by Playwright with the same fields from the
// frozen plan. Keys, targets, and backend details belong only to the plan.
export function assertPlaywrightCatalog(entries, catalog) {
  const byId = new Map(catalog.map(entry => [entry.id, entry]));
  if (catalog.length !== entries.length || byId.size !== catalog.length) {
    throw new Error(`PLAYWRIGHT_PLAN_MISMATCH: expected ${entries.length}, collected ${catalog.length} (${byId.size} unique)`);
  }
  for (const expected of entries) {
    const actual = byId.get(expected.id);
    if (!actual) throw new Error(`COLLECTION_DRIFT: missing ${expected.id}`);
    const changed = ['source', 'sourceHash', 'desktopTitle', 'runner', 'tags', 'requirements']
      .filter(field => canonical(actual[field]) !== canonical(expected[field]));
    if (changed.length) throw new Error(`COLLECTION_DRIFT: ${expected.id} changed ${changed.join(', ')}`);
  }
}

/** Playwright inserts inherited suite tags between describe titles in grep text. */
export function planGrep(entries) {
  const titles = entries.filter(e => e.runner === 'playwright').map(e =>
    e.id.split('::')[1].split('/').map(decodeURIComponent).map(escape).join('(?: @\\S+)* '));
  if (!titles.length) throw new Error('No browser identities in worker plan');
  return new RegExp(`^(?:${titles.join('|')})(?: |$)`);
}
