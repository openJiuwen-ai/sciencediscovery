// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createTest } from '../compat.mjs';
import { createPlan } from '../plan.mjs';
import { assertPlaywrightCatalog } from '../playwright-selection.mjs';

const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64'] });
const catalog = [{
  id: 'playwright:test/journey-basic-real-api.spec.ts::real/journey-basic-real-api.spec.ts/L3-response',
  source: 'apps/desktop/e2e-real/journey-basic-real-api.real.spec.ts',
  sourceHash: '1'.repeat(64),
  desktopTitle: ['desktop-real-chromium', 'journey-basic-real-api.real.spec.ts', 'L3-response'],
  tags: ['category:e2e', 'os:linux', 'arch:amd64', 'tier:l3', 'model:real'],
  requirements: [],
  runner: 'playwright',
}];
const plan = createPlan(catalog, {
  revision: 'fixture', targets: [{ os: 'linux', arch: 'amd64' }], execution: { backend: 'jiuwenswarm' },
});
const collected = catalog.map(entry => ({ ...entry, tags: plan.entries[0].tags }));

test('a frozen Desktop shard accepts an unchanged Playwright catalog', () => {
  assert.doesNotThrow(() => assertPlaywrightCatalog(plan.entries, collected));
});

test('a frozen Desktop shard rejects changed, missing and duplicate descriptors', () => {
  for (const changed of [
    { runner: 'node' }, { sourceHash: '2'.repeat(64) }, { desktopTitle: ['different project'] },
    { tags: [...collected[0].tags, 'fixture:research'] }, { requirements: ['managed-python'] },
  ]) {
    assert.throws(() => assertPlaywrightCatalog(plan.entries, [{ ...collected[0], ...changed }]), /COLLECTION_DRIFT/);
  }
  assert.throws(() => assertPlaywrightCatalog(plan.entries, []), /PLAYWRIGHT_PLAN_MISMATCH/);
  assert.throws(() => assertPlaywrightCatalog(plan.entries, [collected[0], collected[0]]), /PLAYWRIGHT_PLAN_MISMATCH/);
});
