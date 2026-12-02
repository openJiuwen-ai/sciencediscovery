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

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileDigest, validatePlan } from './plan.mjs';
import { assertPlaywrightCatalog } from './playwright-selection.mjs';
import { normalizeTags } from './tags.mjs';
import { hostPlatform, hostArch } from './environment.mjs';
import { backendName } from './execution.mjs';
import { PROVIDER_FAULT, detectProviderFaultFromErrors } from './provider-fault.mjs';
import { MANAGED_ENVIRONMENT_DISABLED } from './retry.mjs';
const root = fileURLToPath(new URL('../../../', import.meta.url));
// Historical identities keep the original research order and dashboard keys.
// Desktop smoke has its own workflow job and is outside this catalog.
const migratedSources = new Map(Object.entries({
  'biomnibench-da.real.spec.ts': 'biomnibench-da-swarm.spec.ts',
  'deepresearchbench.real.spec.ts': 'deepresearchbench-swarm.spec.ts',
  'evolve-compression.real.spec.ts': 'evolve-compression-real.spec.ts',
  'evolve-openevolve.real.spec.ts': 'evolve-openevolve-real.spec.ts',
  'evolve-rubric.real.spec.ts': 'evolve-rubric-real.spec.ts',
  'evolve-srbench.real.spec.ts': 'desktop-evolve-srbench-real.spec.ts',
  'issue-67-34-inline-cards.real.spec.ts': 'issue-67-34-inline-cards.spec.ts',
  'journey-basic-real-api.real.spec.ts': 'journey-basic-real-api.spec.ts',
  'journey-idea-tree-l5.real.spec.ts': 'journey-idea-tree-l5.spec.ts',
  'journey-idea-tree-real.real.spec.ts': 'journey-idea-tree-real.spec.ts',
  'journey-real-request.real.spec.ts': 'journey-real-request.spec.ts',
  'journey-runner-recovery-real.real.spec.ts': 'journey-runner-recovery-real.spec.ts',
  'literature-review-immune-liver.real.spec.ts': 'desktop-literature-review-immune-liver-real.spec.ts',
  'memory-declare.real.spec.ts': 'memory-declare-real.spec.ts',
  'research-team.real.spec.ts': 'science-research-team-real.spec.ts',
  'reviewer.real.spec.ts': 'reviewer-real.spec.ts',
}));

function descriptor(test) {
  if (test.tags.includes('@desktop-smoke')) return undefined;
  const source = relative(root, test.location.file).replaceAll('\\','/');
  const historical = migratedSources.get(basename(source));
  const desktopTitle = test.titlePath().filter(Boolean);
  const identity = historical ? ['real', historical, ...desktopTitle.slice(2)] : desktopTitle;
  const identitySource = historical ? `test/${historical}` : source;
  return { id: `playwright:${identitySource}::${identity.map(encodeURIComponent).join('/')}`,
    source, desktopTitle, sourceHash: fileDigest(readFileSync(resolve(root, source))), runner: 'playwright',
    requirements: test.annotations.filter(a=>a.type==='capability').map(a=>a.description).sort(),
    tags: normalizeTags(test.tags.filter(t=>t.startsWith('@') && t.includes(':')).map(t=>t.slice(1))) };
}
export default class TaggedReporter {
  results = []; errors = []; entries = new Map();
  started = new Set();
  planDigest;
  onBegin(_config, suite) {
    const tests = suite.allTests();
    const catalog = tests.map(descriptor).filter(Boolean);
    if (process.env.SCIENCE_TAG_PW_CATALOG) {
      writeFileSync(process.env.SCIENCE_TAG_PW_CATALOG, JSON.stringify({catalog},null,2));
      return;
    }
    const plan=validatePlan(JSON.parse(readFileSync(process.env.SCIENCE_TAG_PLAN,'utf8')));
    const entries = plan.entries.filter(entry => entry.runner === 'playwright');
    if (tests.length !== catalog.length) throw new Error('PLAYWRIGHT_PLAN_MISMATCH: collected Desktop smoke in a scheduled shard');
    assertPlaywrightCatalog(entries, catalog);
    this.entries = new Map(entries.map(entry => [entry.id, entry]));
    this.planDigest = plan.digest;
    this.checkpoint();
  }
  checkpoint(complete = false) {
    if (!this.planDigest) return;
    const path = process.env.SCIENCE_TAG_PW_REPORT;
    writeFileSync(`${path}.tmp`, JSON.stringify({
      planDigest: this.planDigest, complete, started: [...this.started],
      results: this.results, errors: this.errors,
    }));
    renameSync(`${path}.tmp`, path);
  }
  onTestBegin(test) {
    const entry = this.entries.get(descriptor(test)?.id);
    if (!entry) return;
    this.started.add(entry.key);
    this.checkpoint();
  }
  onTestEnd(test,result) {
    const d = descriptor(test), e = this.entries.get(d?.id);
    if (!e) { this.errors.push(`UNEXPECTED_RESULT: ${d?.id ?? test.title}`); return; }
    this.started.add(e.key);
    const errors=result.errors.map(error=>error.message);
    const managedEnvironmentDisabled = result.status === 'failed' && errors.some(error =>
      error?.startsWith(`${MANAGED_ENVIRONMENT_DISABLED}:`) || error?.startsWith(`Error: ${MANAGED_ENVIRONMENT_DISABLED}:`));
    // A live-model case that failed on a transient gateway fault is not the
    // product's failure. The provider's own words stay in `errors`; only the
    // outcome changes, so the accounting can tell the two apart.
    const fault=!managedEnvironmentDisabled&&e.tags.includes('model:real')&&result.status==='failed'
      ? detectProviderFaultFromErrors(errors) : null;
    this.results.push({key:e.key, outcome:fault?PROVIDER_FAULT:result.status==='passed'?'PASS':result.status==='skipped'?'SKIPPED':result.status==='interrupted'?'INTERRUPTED':'FAIL',
      ...(fault?{providerFault:fault}:{}),
      ...(errors.some(error => error?.includes('DESKTOP_UI_PREREQUISITE:')) ? { desktopUiPrerequisite: true } : {}),
      ...(managedEnvironmentDisabled ? { managedEnvironmentDisabled } : {}),
      durationMs:result.duration,
      actualTarget:{os:hostPlatform(process.platform),arch:hostArch(process.arch)},
      actualBackend:e.backend === 'hyperbot' ? process.env.SCIENCE_TAG_OBSERVED_BACKEND : backendName(process.env.CI_E2E_BACKEND ?? 'jiuwenswarm'),
      errors});
    this.checkpoint();
  }
  onError(error) {
    if (process.env.SCIENCE_TAG_PW_CATALOG) console.error(error.message);
    this.errors.push(error.message);
    this.checkpoint();
  }
  onEnd(result) {
    if(process.env.SCIENCE_TAG_PW_CATALOG || result?.status === 'interrupted') return;
    this.checkpoint(true);
    if(this.errors.length || this.results.length!==this.entries.size || this.results.some(r=>r.outcome!=='PASS')) return {status:'failed'};
  }
}
