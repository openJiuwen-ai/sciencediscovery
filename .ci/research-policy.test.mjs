// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTest } from '../test/support/tagged/compat.mjs';
import { profiles, slices } from '../test/support/tagged/profiles.mjs';
import { compileSelector, normalizeTags } from '../test/support/tagged/tags.mjs';
import { createPlan } from '../test/support/tagged/plan.mjs';
import { preflight } from '../test/support/tagged/environment.mjs';
import { planGrep } from '../test/support/tagged/playwright-selection.mjs';
const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64', 'arch:arm64'] });

test('Swarm UT defaults to platform task delegation and preserves an explicit native override', () => {
  const source = readFileSync(new URL('../scripts/with-jiuwenswarm.sh', import.meta.url), 'utf8');
  assert.ok(source.includes('export SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS="${SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS:-task}"'));
});

test('Docker and binaries build patched Swarm; service start only verifies it', () => {
  for (const path of ['Dockerfile', 'scripts/binary-release/build-payload.sh']) {
    const source = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
    assert.match(source, /build-swarm-wheel\.sh/);
    assert.match(source, /swarm-patches\.py"? verify/);
  }
  const service = readFileSync(new URL('../scripts/jiuwenswarm.sh', import.meta.url), 'utf8');
  const start = service.split('cmd_start() {')[1].split('\ncmd_')[0];
  assert.match(start, /verify_compatibility_patches/);
  assert.doesNotMatch(start, /apply_compatibility_patches/);
});

test('five cumulative policies partition into L1, UT, ST, mocked and real slices', () => {
  for (let tier=1;tier<=5;tier++) for (const category of ['ut','st','e2e']) {
    const tags=normalizeTags([`category:${category}`,`tier:l${tier}`,`model:${tier<=2?'mock':'real'}`,'os:linux','arch:amd64', 'arch:arm64']);
    for(let level=1;level<=5;level++) {
      assert.equal(compileSelector(profiles[`l${level}`].selector)(tags), tier<=level&&(tier<=2||category==='e2e'));
    }
    const matches=Object.entries(slices).filter(([name,selector])=>name!=='shared'&&compileSelector(selector)(tags));
    if(tier<=2||category==='e2e') assert.deepEqual(matches.map(([name])=>name),[tier===1?'l1':tier>2?'e2e-real':category]);
  }
  for(const [alias,tier] of Object.entries({pr:2,merge:3,daily:4,release:5})) assert.equal(profiles[alias].selector,profiles[`l${tier}`].selector);
});

test('daily excludes quarantined real journeys before freezing the plan', () => {
  const quarantined = normalizeTags(['category:e2e', 'model:real', 'judge:llm', 'os:linux', 'arch:amd64', 'arch:arm64', 'status:quarantined']);
  assert.equal(compileSelector(profiles.daily.selector)(quarantined), false);
  assert.equal(compileSelector('category:e2e and model:real and status:quarantined')(quarantined), true);
});

test('OR-ed daily policy cannot leak UT identities into its real E2E slice', () => {
  const selector=compileSelector(`(${profiles.daily.selector}) and (${slices['e2e-real']})`);
  assert.equal(selector(normalizeTags(['category:ut','os:linux','arch:amd64', 'arch:arm64'])),false);
});

test('real prerequisites fail closed, independent of catalog selection', async () => {
  const plan=createPlan([{id:'live',source:'test/live.spec.ts',sourceHash:'a'.repeat(64),runner:'playwright',
    tags:['category:e2e','model:real','judge:llm','tier:l4','os:linux','arch:amd64', 'arch:arm64']}],
    {revision:'test',selector:profiles.daily.selector,targets:[{os:'linux',arch:'amd64'}]});
  const checked=await preflight(plan,{platform:'linux',arch:'x64',env:{}});
  assert.equal(checked.ok,false);
  assert.ok(checked.problems.some(p=>p.requirement==='E2E_LLM_TOKEN'));
  assert.ok(checked.problems.some(p=>p.requirement==='E2E_JUDGE_TOKEN'));
});

test('frozen Playwright title matches inherited tags but not unplanned sibling tests', () => {
  const regex=planGrep([{runner:'playwright',id:'playwright:test/a.spec.ts::real/a.spec.ts/group/a%20task%20(1)'}]);
  assert.ok(regex.test('real a.spec.ts group @model:real @os:linux a task (1) @real'));
  assert.ok(!regex.test('real a.spec.ts group @model:real a different task @real'));
  assert.throws(()=>planGrep([]));
});

/** The jobs of a workflow file, keyed by the two-space-indented names under `jobs:`. */
function workflowJobs(path) {
  const text = readFileSync(new URL(path, import.meta.url), 'utf8');
  const jobs = new Map();
  let name;
  for (const line of text.slice(text.indexOf('\njobs:\n') + 7).split('\n')) {
    if (/^[A-Za-z]/.test(line)) break;
    const key = /^  ([\w-]+):\s*$/.exec(line);
    if (key) jobs.set(name = key[1], '');
    else if (name) jobs.set(name, `${jobs.get(name)}${line}\n`);
  }
  return jobs;
}

const allJobs = () => ['ci.yml', 'real-e2e.yml'].flatMap(file =>
  [...workflowJobs(`../.github/workflows/${file}`)].map(([name, job]) => [`${file}: ${name}`, job]));

// Which environment supplies the credentials, and what it must hold, is .ci/README.md's job, not this test's.
test('real-model credentials reach only jobs that take them from an environment and never run for pull requests', () => {
  const credentialed = allJobs()
    .filter(([, job]) => /\bsecrets\.E2E_(?:LLM|JUDGE)_TOKEN\b/.test(job));
  assert.ok(credentialed.length, 'a job runs the real-model journeys');
  for (const [name, job] of credentialed) {
    assert.match(job, /^    environment: \S/m, `${name} takes its credentials from a GitHub environment`);
    assert.match(job, /^    if: .*github\.event_name != 'pull_request'/m, `${name} never runs for a pull request`);
  }
});

test('no job-level env uses the runner context, which GitHub provides only to steps', () => {
  for (const [name, job] of allJobs()) {
    const env = /^    env:\n(?:      .*\n|\s*\n)*/m.exec(job)?.[0] ?? '';
    assert.doesNotMatch(env, /\$\{\{[^}]*\brunner\./, `${name}: jobs.<job_id>.env`);
  }
});

for (const script of ['core-wheel.test.py', 'swarm-patches.test.py']) {
  test(`upstream core and Swarm compatibility regression: ${script}`, () => {
    const result = spawnSync(process.env.PYTHON ?? 'python3', [`scripts/${script}`], {
      cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8', timeout: 60_000,
    });
    assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
  });
}
