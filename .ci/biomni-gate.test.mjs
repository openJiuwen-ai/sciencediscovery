// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createTest } from '../test/support/tagged/compat.mjs';
import { createPlan, subplan, verifyResults } from '../test/support/tagged/plan.mjs';
import { prepareRealE2EResults } from './prepare-real-e2e-results.mjs';
import { caseExecutionSummary } from './case-execution.mjs';
import { profiles } from '../test/support/tagged/profiles.mjs';
import { biomniCase, realShards } from '../test/support/tagged/execution.mjs';
import { applyBiomniCaseFilter, applyRealCaseFilter, buildRealMatrix, LONG_RUNNING_REAL_CASES, parseBiomniCaseFilter, parseRealCaseFilter } from './real-matrix.mjs';
import { PROVIDER_FAULT } from '../test/support/tagged/provider-fault.mjs';
import { dataset, l5Tasks, manifestHash, evaluateSuite, projectMetrics, validateMetrics, renderSuite } from './biomni-gate.mjs';
import { generationTokens, judgeTokens, teamWorkflowEvidence, toolMetrics, orphanedChildExecutions, settled, selectedProcesses, MEASUREMENT_VERSION } from '../test/benchmarks/biomnibench-da/metrics.mjs';
const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64', 'arch:arm64'] });
const biomniSpec = 'apps/desktop/e2e-real/biomnibench-da.real.spec.ts';
const catalog = l5Tasks.map(t => ({ id: `playwright:${biomniSpec}::BiomniBench-${t.id}%20analysis`,
  source: biomniSpec, sourceHash: 'a'.repeat(64), runner: 'playwright',
  tags: ['category:e2e','model:real','judge:llm','os:linux','arch:amd64','tier:l5','status:external'] }));
const plan = { ...createPlan(catalog, { revision: 'candidate', profile: 'release', selector: profiles.release.selector,
  targets: [{ os: 'linux', arch: 'amd64' }], execution: { backend: 'jiuwenswarm', model: 'generator', judge: 'judge' } }), evaluatorRevision: 'evaluator' };
const policy = { mode: 'candidate', baseline: null, score_drop_points: 0, resource_increase_ratio: 0 };
const documents = () => plan.entries.map(e => ({ schema_version: 2, benchmark: 'biomnibench-da', case_id: biomniCase(e), key: e.key, revision: plan.revision,
  integration_status: 'passed', evaluation: { status: 'scored', score: 80, gating: true },
  identity: { dataset_revision: dataset.revision, manifest_sha256: manifestHash, evaluator_revision: plan.evaluatorRevision,
    measurement_version: MEASUREMENT_VERSION, generator_model: 'generator', judge_model: 'judge', backend: 'jiuwenswarm',
    run_budget_ms: 1000, workspace_budget_bytes: 40 * 1024 ** 3,
    machine: { os: 'linux', arch: 'x64', cpu: 'cpu', cores: 8, memory_bytes: 64000, kernel: 'kernel', node: 'v22' } },
  measurements: { score: 80, tool_calls: 12, tool_rounds: 5, peak_rss_bytes: 10000, e2e_ms: 1000, generation_tokens: 100,
    judge_tokens: 20, total_tokens: 120, generation_input_tokens: 80, generation_output_tokens: 20,
    judge_input_tokens: 15, judge_output_tokens: 5, judge_ms: 100, memory_samples: 2, memory_interval_ms: 1000, memory_scope: 'isolated-local-worker-rss-sum' } }));

test('the active public cases are L5-only, partitioned exactly once', () => {
  assert.equal(dataset.tasks.length, 50);
  assert.equal(catalog.length, 45);
  for (const profile of ['pr','merge','daily']) assert.throws(() => createPlan(catalog, { revision: 'test', targets: [{os:'linux',arch:'amd64'}], selector: profiles[profile].selector }), /EMPTY_SELECTION/);
  assert.equal(realShards(plan).length, 45);
  assert.equal(new Set(realShards(plan).flatMap(s => s.keys)).size, 45);
});

test('Biomni workers receive the 40 GiB workspace and three-hour run budgets', () => {
  const workflow = readFileSync(new URL('../.github/workflows/real-e2e.yml', import.meta.url), 'utf8');
  assert.match(workflow, /SCIENCE_AGENT_MAX_WORKSPACE_BYTES:.*'42949672960'/);
  assert.match(workflow, /E2E_BIOMNI_RUN_TIMEOUT_MS:.*'10800000'/);
  assert.match(workflow, /E2E_LLM_THINKING_EFFORT:.*matrix\.biomni_case.*'low'/);
  assert.match(workflow, /BIOMNI_JUDGE_THINKING_EFFORT:.*matrix\.biomni_case.*'low'/);
  const journey = readFileSync(new URL('../apps/desktop/e2e-real/biomnibench-da.real.spec.ts', import.meta.url), 'utf8');
  assert.match(journey, /E2E_BIOMNI_RUN_TIMEOUT_MS", 10_800_000/);
  assert.match(journey, /SCIENCE_AGENT_MAX_WORKSPACE_BYTES", 40 \* 1024 \*\* 3/);
});

test('complete evidence creates an unapproved candidate, including a valid zero score', () => {
  const docs = documents(); docs[0].measurements.score = 0; docs[0].evaluation.score = 0;
  const result = evaluateSuite(plan, docs, policy);
  assert.equal(result.status, 'baseline_candidate');
  assert.equal(result.non_regression_certified, false);
  assert.equal(result.measured, 45); assert.equal(result.summary.min_score, 0);
});

test('a scored delivery without engineering or review receipts remains eligible for the suite', () => {
  const docs = documents();
  const workflow = teamWorkflowEvidence([], [], 'hyperbot', 'science-research-team');
  assert.deepEqual(workflow, { engineer_completed: false, independent_review_recorded: false,
    writer_completed_after_review: false, team_skill_read: false, team_workflow_read: false });
  docs[0].team_workflow = workflow;
  assert.equal(evaluateSuite(plan, docs, policy).status, 'baseline_candidate');
  assert.deepEqual(projectMetrics(docs[0]).team_workflow, workflow);
  assert.equal(projectMetrics(docs[0]).evaluation.score, 80);
});

test('team evidence records ordered, completed specialist work separately from the grade', () => {
  const children = [
    { id: 'a', specialistId: 'builtin-code-engineer', status: 'completed', turnCount: 1, finishedAt: '01' },
    { id: 'b', specialistId: 'builtin-result-evaluator', status: 'completed', turnCount: 1,
      createdAt: '02', finishedAt: '03', structuredResult: 'ACCEPT_AND_PROCEED' },
    { id: 'c', specialistId: 'builtin-report-writer', status: 'completed', turnCount: 1, createdAt: '04' },
  ];
  assert.deepEqual(teamWorkflowEvidence(children, [], 'jiuwenswarm', 'team'), {
    engineer_completed: true, independent_review_recorded: true, writer_completed_after_review: true });
  children[1].status = 'timed_out';
  assert.equal(teamWorkflowEvidence(children, [], 'jiuwenswarm', 'team').writer_completed_after_review, false);
});

test('missing, duplicate, foreign, incomplete and non-finite metrics fail closed', () => {
  for (const mutate of [d => d.pop(), d => d.push(d[0]), d => d[0].case_id = 'foreign', d => delete d[0].measurements,
    d => d[0].measurements.peak_rss_bytes = null, d => d[0].measurements.e2e_ms = Infinity, d => d[0].evaluation.status = 'error',
    d => d[0].evaluation.gating = false, d => d[0].measurements.total_tokens++, d => d[0].revision = 'other',
    d => d[0].identity.evaluator_revision = 'other', d => d[0].identity.generator_model = 'other',
    d => delete d[0].identity.workspace_budget_bytes]) {
    const docs = documents(); mutate(docs); assert.equal(evaluateSuite(plan, docs, policy).status, 'failed');
  }
  assert.equal(evaluateSuite({ ...plan, entries: plan.entries.slice(1) }, documents().slice(1), policy).status, 'failed');
});

test('comparison requires approval, compatible configuration, per-task score and resource bounds', () => {
  const baseline = { ...evaluateSuite(plan, documents(), policy), status: 'approved', approved_by: 'maintainer', approved_at: '2026-10-13' };
  const compare = { ...policy, mode: 'compare', baseline: 'approved.json' };
  assert.equal(evaluateSuite(plan, documents(), compare, baseline).non_regression_certified, true);
  for (const field of ['tool_calls','peak_rss_bytes','e2e_ms','generation_tokens','judge_tokens']) {
    const docs = documents(); docs[0].measurements[field]++;
    docs[0].measurements.total_tokens = docs[0].measurements.generation_tokens + docs[0].measurements.judge_tokens;
    assert.equal(evaluateSuite(plan, docs, compare, baseline).status, 'failed');
  }
  const lower = documents(); lower[0].measurements.score--; lower[0].evaluation.score--;
  assert.match(evaluateSuite(plan, lower, compare, baseline).problems.join(), /SCORE_REGRESSION/);
  const different = documents(); different[0].identity.machine.cpu = 'different';
  assert.match(evaluateSuite(plan, different, compare, baseline).problems.join(), /INCOMPARABLE/);
  assert.equal(evaluateSuite(plan, documents(), compare, {...baseline, status:'baseline_candidate'}).status, 'failed');
  assert.equal(evaluateSuite(plan, documents(), compare).status, 'failed');
  assert.equal(evaluateSuite(plan, documents(), {...compare, resource_increase_ratio:NaN}, baseline).status, 'failed');
});

test('score projection drops prompt, credential and judge narrative fields', () => {
  const doc = documents()[0]; doc.prompt = 'secret'; doc.identity.provider = { token: 'secret' };
  doc.evaluation.criteria = { reason: 'secret' }; doc.measurements.raw = 'secret';
  assert.doesNotMatch(JSON.stringify(projectMetrics(doc)), /secret|criteria|provider/);
});

test('official and local scores stay separate through publication and gating', () => {
  const docs = documents();
  const task = dataset.tasks.find(t => t.id === docs[0].case_id);
  docs[0].evaluation.rubric = { channel: 'official', version: `upstream-${dataset.revision}`,
    git_blob_oid: task.files.find(f => f.path === 'tests/rubric.txt').oid, sha256: 'a'.repeat(64) };
  docs[0].local_evaluation = { status: 'scored', score: 100, gating: true,
    rubric: { channel: 'local-variant', version: 'local-rubric-v1', git_blob_oid: 'b'.repeat(40), sha256: 'c'.repeat(64), secret: 'secret' },
    criteria: { reason: 'secret' }, provider: { token: 'secret' } };
  const result = evaluateSuite(plan, docs, policy);
  assert.equal(result.summary.mean_score, 80);
  assert.equal(result.cases[0].local_evaluation.score, 100);
  assert.equal(result.cases[0].local_evaluation.gating, false);
  assert.doesNotMatch(JSON.stringify(projectMetrics(docs[0])), /secret|criteria|provider/);
  assert.match(renderSuite(result), /Official score \| Local-variant score \(non-gating\)/);
  assert.match(renderSuite(result), /80\.00 \| 100/);
  const before = result.status;
  docs[0].local_evaluation = { status: 'error', score: null };
  assert.equal(evaluateSuite(plan, docs, policy).status, before);
  docs[0].evaluation.rubric.channel = 'local-variant';
  assert.match(evaluateSuite(plan, docs, policy).problems.join(), /OFFICIAL_RUBRIC_REQUIRED/);
  docs[0].evaluation.rubric.channel = 'official';
  docs[0].evaluation.rubric.git_blob_oid = '0'.repeat(40);
  assert.match(evaluateSuite(plan, docs, policy).problems.join(), /OFFICIAL_RUBRIC_REQUIRED/);
});

test('tokens include all invocation attempts and judge retries without double counting totals', () => {
  const invocation = { id:'1', usageStatus:'reported', inputTokens:10, outputTokens:3, totalTokens:13 };
  assert.equal(generationTokens({invocations:[invocation,{...invocation,id:'2'}]},['1']).total,13);
  assert.throws(() => generationTokens({invocations:[{...invocation,totalTokens:null}]}), /UNREPORTED/);
  assert.throws(() => generationTokens({invocations:[invocation,invocation]}), /DUPLICATE/);
  const attempt = {usage:{prompt_tokens:10,completion_tokens:2,total_tokens:12}};
  assert.equal(judgeTokens([attempt,attempt]).total,24);
  const partial = judgeTokens([attempt,{usage:null}]);
  assert.equal(partial.total,12);
  assert.equal(partial.complete,false);
  assert.equal(partial.unknown_attempts,1);
  assert.equal(partial.reported_attempts,1);
  const docs = documents(); docs[0].judge_usage = partial;
  assert.match(evaluateSuite(plan,docs,policy).problems.join(),/UNREPORTED_JUDGE_TOKENS/);
});

test('tool rounds deduplicate lifecycle events, group parallel calls and include child streams', () => {
  const evidence = {agentId:'main',agentRunId:'r',turn:1};
  const record = (type,id,e=evidence) => ({event:{type,trace:{id},evidence:e}});
  const child = {event:{type:'subagent.step',step:{kind:'tool',toolCallId:'a'},evidence:{...evidence,agentId:'child'}}};
  assert.deepEqual(toolMetrics([record('tool.started','a'),record('tool.completed','a'),record('tool.started','b'),child]), {tool_calls:3,tool_rounds:2});
  assert.throws(() => toolMetrics([record('tool.started','a',{})]), /EVIDENCE/);
  assert.throws(() => toolMetrics([{event:{type:'run.history.truncated'}}]), /TRUNCATED/);
});

test('background executions, timers, children and queued wakes prevent early completion', () => {
  const done = {runs:[{status:'completed'}],children:[],activity:{executions:[],transfers:[],timers:[]}};
  const expired = { ...done, children: [{ id: 'expired', status: 'timed_out' }], activity: { ...done.activity,
    executions: [{ id: 'job', agentId: 'subagent:expired', state: 'running' }] } };
  assert.deepEqual(orphanedChildExecutions(expired), ['job']);
  assert.deepEqual(orphanedChildExecutions({ ...expired, activity: { ...expired.activity, timers: [{ state: 'scheduled' }] } }), []);
  assert.deepEqual(orphanedChildExecutions({ ...expired, children: [{ id: 'expired', status: 'running' }] }), []);
  assert.equal(settled(done),true);
  for (const kind of ['executions','transfers','timers']) assert.equal(settled({...done,activity:{...done.activity,[kind]:[{state:'pending'}]}}),false);
  assert.equal(settled({...done,children:[{status:'running'}]}),false);
  assert.equal(settled({...done,runs:[...done.runs,{status:'queued'}]}),false);
  assert.throws(() => settled({...done,activity:{}}), /INCOMPLETE/);
});

test('memory scope includes sandbox descendants but excludes unrelated host processes', () => {
  const rows = [{pid:10,ppid:1,matches:true},{pid:11,ppid:10,matches:false},{pid:12,ppid:11,matches:false},{pid:13,ppid:1,matches:false}];
  assert.deepEqual(selectedProcesses(rows).map(r=>r.pid),[10,11,12]);
});

test('Linux memory sampler records a positive measurement for an isolated worker process', () => {
  const script = `import { startMemorySampler } from './test/benchmarks/biomnibench-da/metrics.mjs';
    const sampler = await startMemorySampler(process.env.SCIENCE_DISCOVERY_DATA_DIR, 20);
    await new Promise(r => setTimeout(r, 50)); console.log(JSON.stringify(await sampler.stop()));`;
  const result = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, SCIENCE_DISCOVERY_DATA_DIR: `/tmp/biomni-sampler-${process.pid}` }, encoding: 'utf8', timeout: 10000,
  }));
  assert.ok(result.peak_rss_bytes > 0); assert.ok(result.samples >= 2);
  assert.equal(result.scope, 'isolated-local-worker-rss-sum');
});

test('suite reports all missing workers even when no artifact directory exists', t => {
  const root = mkdtempSync(join(tmpdir(), 'biomni-no-artifacts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const parentPath = join(root, 'plan.json');
  writeFileSync(parentPath, JSON.stringify(subplan(plan, plan.entries)));
  const resultRoot = join(root, 'missing-results');
  const report = fileURLToPath(new URL('./real-report.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [report, parentPath, resultRoot], { cwd: root, encoding: 'utf8' });
  assert.equal(run.status, 1, run.stderr);
  assert.doesNotMatch(run.stderr, /ENOENT/);
  const verdict = JSON.parse(readFileSync(join(resultRoot, 'verdict.json')));
  assert.equal(verdict.status, 'FAIL');
  assert.equal(verdict.planned, 45);
  assert.equal(verdict.executed, 0);
  assert.equal(verdict.problems.filter(p => p.includes('SHARD_EVIDENCE_MISSING')).length, 45);
  // #1695: the reconciliation publishes one certification line for the suite.
  // Echoing every problem under it doubled each one, so the count above read 90.
  const certification = verdict.problems.filter(p => p.startsWith('BIOMNI_NON_REGRESSION_NOT_CERTIFIED:'));
  assert.equal(certification.length, 1);
  assert.match(certification[0], /^BIOMNI_NON_REGRESSION_NOT_CERTIFIED: \d+ real-suite problems$/);
  assert.equal(new Set(verdict.problems).size, verdict.problems.length);
  assert.equal(verdict.biomni.non_regression_certified, false);
  assert.equal(verdict.biomni.measured, 0);
  assert.ok(existsSync(join(resultRoot, 'biomni-gate.md')));
});

test('matrix, score packaging and suite accounting preserve all metrics and reject stale partial candidates', async t => {
  const root = mkdtempSync(join(tmpdir(), 'biomni-gate-'));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  const parent = subplan(plan, plan.entries), parentPath = join(root,'plan.json');
  writeFileSync(parentPath,JSON.stringify(parent));
  const githubOutput=join(root,'matrix.txt');
  execFileSync(process.execPath,[fileURLToPath(new URL('./real-matrix.mjs',import.meta.url)),parentPath],{env:{...process.env,GITHUB_OUTPUT:githubOutput}});
  const matrix=JSON.parse(readFileSync(githubOutput,'utf8').trim().slice('matrix='.length));
  assert.equal(matrix.include.length,45);
  assert.deepEqual(matrix.include.map(e=>e.biomni_case).sort(),l5Tasks.map(t=>t.id).sort());
  const docs=documents();
  for(const shard of realShards(parent)) {
    const worker=subplan(parent,parent.entries.filter(e=>shard.keys.includes(e.key)));
    const directory=join(root,`real-e2e-results-${shard.name}`,'e2e-real/tagged');mkdirSync(directory,{recursive:true});
    writeFileSync(join(directory,'plan.json'),JSON.stringify(worker));
    writeFileSync(join(directory,'summary.json'),JSON.stringify(verifyResults(worker,worker.entries.map(e=>({key:e.key,outcome:'PASS',actualTarget:e.target,actualBackend:e.backend})))));
    const doc=docs.find(d=>d.key===worker.entries[0].key);
    writeFileSync(join(directory,'../benchmark-metrics.json'),JSON.stringify(projectMetrics(doc)));
  }
  const report=fileURLToPath(new URL('./real-report.mjs',import.meta.url));
  const policyPath=join(root,'candidate-policy.json');writeFileSync(policyPath,JSON.stringify(policy));
  const run=()=>spawnSync(process.execPath,[report,parentPath,root,policyPath],{cwd:root,encoding:'utf8'});
  const first=run();assert.equal(first.status,0,first.stderr);
  const candidate=join(root,'biomni-baseline-candidate.json');
  assert.equal(JSON.parse(readFileSync(candidate)).cases.length,45);
  await prepareRealE2EResults(root);
  const projected=JSON.parse(readFileSync(join(root,'.tmp/real-e2e-results/research-1/e2e-real/benchmark-metrics.json')));
  assert.deepEqual(projected.measurements,docs[0].measurements);

  const shardRoot = join(root, 'real-e2e-results-research-1');
  const tagged = join(shardRoot, 'e2e-real/tagged');
  const worker = JSON.parse(readFileSync(join(tagged, 'plan.json')));
  const original = docs.find(d => d.key === worker.entries[0].key);
  const firstPath = join(shardRoot, 'real-standard/e2e-real/test-results/case/benchmark-metrics.json');
  const retryPath = join(shardRoot, 'real-standard-retry/e2e-real/test-results/case/benchmark-metrics.json');
  const extraRetryPath = join(shardRoot, 'real-standard-retry/e2e-real/test-results/duplicate/benchmark-metrics.json');
  const retryMetrics = { ...original, evaluation: { ...original.evaluation, score: 93 },
    measurements: { ...original.measurements, score: 93, generation_tokens: 140, generation_input_tokens: 120, total_tokens: 160 } };
  function saveMetrics(path, metrics) {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, JSON.stringify(projectMetrics(metrics)));
  }
  const verdict = () => JSON.parse(readFileSync(join(root, 'verdict.json')));
  const assertMissingOrDuplicate = () => {
    assert.equal(run().status, 1);
    assert.equal(existsSync(candidate), false);
    assert.ok(verdict().problems.includes(`${original.case_id}: MISSING_OR_DUPLICATE_METRICS`));
  };
  rmSync(join(shardRoot, 'e2e-real/benchmark-metrics.json'));
  saveMetrics(firstPath, { ...original, integration_status: 'failed' });
  saveMetrics(retryPath, retryMetrics);
  assertMissingOrDuplicate(); // Two documents without a successful retry record are ambiguous.

  const [entry] = worker.entries;
  const recovered = { key: entry.key, outcome: 'PASS', actualTarget: entry.target, actualBackend: entry.backend,
    retriedAfterRetry: true, passed_after_retry: true, firstAttempt: { outcome: 'FAIL' } };
  writeFileSync(join(tagged, 'summary.json'), JSON.stringify(verifyResults(worker, [recovered])));
  const retry = run();
  assert.equal(retry.status, 0, retry.stdout + retry.stderr);
  assert.equal(verdict().biomni.measured, 45);
  assert.equal(verdict().biomni.summary.total_tokens, 44 * 120 + 160);
  const reportCases = JSON.parse(readFileSync(candidate)).cases;
  assert.equal(reportCases.find(doc => doc.case_id === original.case_id).measurements.score, 93);
  const row = caseExecutionSummary(parent, root, verdict()).table.rows.find(row => row.case === original.case_id);
  assert.equal(row.score, '93');
  assert.equal(row.total_tokens, '160');

  saveMetrics(extraRetryPath, retryMetrics);
  assertMissingOrDuplicate();
  rmSync(extraRetryPath);
  rmSync(retryPath);
  assertMissingOrDuplicate(); // Do not fall back to the failed first attempt.
});

// #1695: the contract belongs to the CLI, not to the helper, so this drives
// `.ci/real-report.mjs` on a plan whose 45 Biomni cases all pass while one
// ordinary L3 case fails — the situation that was reported as a `failed` gate.
test('a failing non-Biomni case withdraws the certification without rewriting the gate status', t => {
  const root = mkdtempSync(join(tmpdir(), 'biomni-gate-product-failure-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const basic = { id: 'playwright:test/journey-basic-real-api.spec.ts::Journey%20basic',
    source: 'test/journey-basic-real-api.spec.ts', sourceHash: 'b'.repeat(64), runner: 'playwright',
    tags: ['category:e2e','tier:l3','os:linux','arch:amd64','fixture:standard','isolation:fresh'] };
  // The release selector is L5-only, so this plan names no selector: it carries
  // the 45 Biomni cases plus one ordinary L3 case, which is the whole point.
  const mixed = { ...createPlan([...catalog, basic], { revision: 'candidate', profile: 'release',
    selector: '', targets: [{ os: 'linux', arch: 'amd64' }],
    execution: { backend: 'jiuwenswarm', model: 'generator', judge: 'judge' } }), evaluatorRevision: 'evaluator' };
  const parent = subplan(mixed, mixed.entries);
  const parentPath = join(root, 'plan.json');
  writeFileSync(parentPath, JSON.stringify(parent));
  const docs = documents(), workers = new Map();
  for (const shard of realShards(parent)) {
    const worker = subplan(parent, parent.entries.filter(entry => shard.keys.includes(entry.key)));
    const directory = join(root, `real-e2e-results-${shard.name}`, 'e2e-real');
    mkdirSync(join(directory, 'tagged'), { recursive: true });
    writeFileSync(join(directory, 'tagged/plan.json'), JSON.stringify(worker));
    workers.set(shard.name, worker);
    const failing = shard.name === 'basic';
    const results = worker.entries.map(entry => ({ key: entry.key, outcome: failing ? 'FAIL' : 'PASS',
      actualTarget: entry.target, actualBackend: entry.backend }));
    writeFileSync(join(directory, 'tagged/summary.json'), JSON.stringify(verifyResults(worker, results)));
    if (!failing) writeFileSync(join(directory, 'benchmark-metrics.json'),
      JSON.stringify(projectMetrics(docs.find(doc => doc.key === worker.entries[0].key))));
  }
  const report = fileURLToPath(new URL('./real-report.mjs', import.meta.url));
  const policyPath = join(root, 'candidate-policy.json');
  writeFileSync(policyPath, JSON.stringify(policy));
  const run = () => spawnSync(process.execPath, [report, parentPath, root, policyPath], { cwd: root, encoding: 'utf8' });
  const verdict = () => JSON.parse(readFileSync(join(root, 'verdict.json'), 'utf8'));
  const certification = gate => gate.problems.filter(problem => problem.startsWith('BIOMNI_NON_REGRESSION_NOT_CERTIFIED: '));

  const failedRun = run();
  assert.equal(failedRun.status, 1, failedRun.stdout + failedRun.stderr);
  const productFailure = verdict();
  const failedEntry = workers.get('basic').entries[0];
  assert.equal(productFailure.status, 'FAIL');
  assert.equal(productFailure.biomni.status, 'baseline_candidate', 'another suite rewrote the Biomni gate status');
  assert.equal(productFailure.biomni.measured, 45);
  assert.equal(productFailure.biomni.non_regression_certified, false);
  assert.deepEqual(certification(productFailure), [`BIOMNI_NON_REGRESSION_NOT_CERTIFIED: FAIL: ${failedEntry.key}`]);
  assert.equal(new Set(productFailure.problems).size, productFailure.problems.length);

  // The same plan with a gateway fault instead: only the certification line goes.
  const basicWorker = workers.get('basic');
  writeFileSync(join(root, 'real-e2e-results-basic', 'e2e-real', 'tagged', 'summary.json'), JSON.stringify(verifyResults(
    basicWorker, basicWorker.entries.map(entry => ({ key: entry.key, outcome: PROVIDER_FAULT,
      actualTarget: entry.target, actualBackend: entry.backend })))));
  const faultRun = run();
  assert.equal(faultRun.status, 1, faultRun.stdout + faultRun.stderr);
  const fault = verdict();
  assert.equal(fault.status, 'PROVIDER_FAULT');
  assert.deepEqual(certification(fault), []);
  // The Biomni block in the verdict is exactly the gate's own report, so a fault
  // must leave it byte-identical: only the suite's product failure moves it.
  assert.deepEqual(fault.biomni, productFailure.biomni);
});

// The frozen execution target must agree with the measured host architecture.
test('ARM64 metrics keep their actual architecture and reject a mismatched host', () => {
  const entry = { ...plan.entries[0], target: { os: 'linux', arch: 'arm64' } };
  const doc = documents()[0];
  doc.identity.machine.arch = 'arm64';
  assert.equal(validateMetrics(doc, entry, plan).identity.machine.arch, 'arm64');
  doc.identity.machine.arch = 'x64';
  assert.throws(() => validateMetrics(doc, entry, plan), /METRIC_CONFIGURATION/);
});

test('default release stays AMD64 and explicit ARM64 selects exactly 45 active Biomni cases', () => {
  // Both architectures are declared; a run without `--target-arch` plans the
  // first one, so the default release plan stays AMD64.
  assert.deepEqual(profiles.release.targets[0], { os: 'linux', arch: 'amd64' });
  assert.ok(profiles.release.targets.some(target => target.arch === 'arm64'));
  const portable = catalog.map(e => ({ ...e, tags: [...e.tags, 'arch:arm64'] }));
  const arm = createPlan(portable, { revision: 'candidate', profile: 'release',
    selector: profiles.release.selector, targets: [{ os: 'linux', arch: 'arm64' }],
    execution: { backend: 'jiuwenswarm', model: 'generator', judge: 'judge' } });
  assert.equal(arm.entries.length, 45);
  assert.ok(arm.entries.every(e => e.target.arch === 'arm64'));
});

test('CI_BIOMNI_CASE_FILTER keeps only named Biomni cases and skips the full L5 matrix gate', t => {
  assert.equal(parseBiomniCaseFilter(''), null);
  assert.equal(parseBiomniCaseFilter('  '), null);
  assert.deepEqual(parseBiomniCaseFilter('da-11-1, da-3-5,da-11-1'), ['da-11-1', 'da-3-5']);
  assert.throws(() => parseBiomniCaseFilter('not-a-case'), /INVALID_BIOMNI_CASE_FILTER/);

  const ids = ['da-11-1', 'da-15-2', 'da-20-3', 'da-3-5', 'da-4-1', 'da-6-2'];
  const missing = ids.filter(id => !l5Tasks.some(t => t.id === id));
  assert.deepEqual(missing, [], 'fixture ids must remain in the active L5 set');

  const filtered = applyBiomniCaseFilter(plan, ids);
  assert.deepEqual(filtered.biomniCaseFilter, ids);
  assert.deepEqual(filtered.entries.map(biomniCase), ids);
  assert.equal(realShards(filtered).length, ids.length);
  assert.ok(realShards(filtered).every(s => s.name.startsWith('research-')));
  const matrix = buildRealMatrix(filtered);
  assert.equal(matrix.include.length, ids.length);
  assert.deepEqual(matrix.include.map(e => e.biomni_case), ids);
  assert.ok(matrix.include.every(e => e.timeout === 360));

  assert.throws(() => applyBiomniCaseFilter(plan, ['da-99-99']), /BIOMNI_CASE_FILTER_NOT_IN_PLAN/);

  // Script path: filter rewrites the plan artifact and omits BIOMNI_L5_CASE_SET_REQUIRED.
  const root = mkdtempSync(join(tmpdir(), 'biomni-filter-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const parentPath = join(root, 'plan.json');
  writeFileSync(parentPath, JSON.stringify(subplan(plan, plan.entries)));
  const githubOutput = join(root, 'matrix.txt');
  execFileSync(process.execPath, [fileURLToPath(new URL('./real-matrix.mjs', import.meta.url)), parentPath], {
    env: { ...process.env, GITHUB_OUTPUT: githubOutput, CI_BIOMNI_CASE_FILTER: ids.join(',') },
  });
  const rewritten = JSON.parse(readFileSync(parentPath, 'utf8'));
  assert.deepEqual(rewritten.biomniCaseFilter, ids);
  assert.equal(rewritten.entries.length, ids.length);
  const scriptMatrix = JSON.parse(readFileSync(githubOutput, 'utf8').trim().slice('matrix='.length));
  assert.equal(scriptMatrix.include.length, ids.length);
  assert.deepEqual(scriptMatrix.include.map(e => e.biomni_case), ids);

  const docs = documents().filter(d => ids.includes(d.case_id));
  const report = evaluateSuite(rewritten, docs, { mode: 'temporary', baseline: null,
    temporary_population: { reference_case_count: 50, active_case_count: 45 },
    temporary_baseline: { mean_score: 67.7, sum_e2e_ms: 1, p95_peak_rss_gib: 1 },
    thresholds: { score_drop: { warning: 3, block: 5 }, sum_e2e_ms: { warning: 0.3, block: 0.5 },
      p95_peak_rss_gib: { warning: 0.2, block: 0.3, warning_min_gib: 1, block_min_gib: 2 } } });
  assert.ok(!report.problems.includes('BIOMNI_L5_CASE_SET_REQUIRED'));
  assert.equal(report.expected, ids.length);
  assert.equal(report.measured, ids.length);
  assert.ok(report.warnings.includes('FILTERED_BIOMNI_SUITE'));
  assert.equal(report.scope, `filtered-${ids.length}`);
  assert.equal(report.summary_complete, false);
  assert.equal(report.non_regression_certified, false);

  // Worker path: full plan + same filter + --shard research-N must match the
  // filtered parent shard keys (run 47973865720 failed with SHARD_IDENTITY_MISMATCH
  // when workers sliced the unfiltered L5 catalog by ordinal).
  const parentShards = realShards(filtered);
  assert.deepEqual(parentShards.map(s => s.name), ids.map((_, i) => `research-${i + 1}`));
  for (const row of matrix.include) {
    const workerBase = applyBiomniCaseFilter(plan, ids);
    const selected = realShards(workerBase).find(s => s.name === row.shard);
    assert.ok(selected, `missing worker shard ${row.shard}`);
    const parentSelected = parentShards.find(s => s.name === row.shard);
    assert.deepEqual(selected.keys, parentSelected.keys);
    const workerEntries = workerBase.entries.filter(e => selected.keys.includes(e.key));
    assert.deepEqual(workerEntries.map(biomniCase), [row.biomni_case]);
    assert.equal(biomniCase(workerEntries[0]), row.biomni_case);
  }
  // Unfiltered research-1 is not the first filter id (proves remapping matters).
  const unfilteredFirst = biomniCase(plan.entries.filter(e => !e.tags.includes('tier:l3'))[0]);
  assert.notEqual(unfilteredFirst, ids[0]);
  assert.equal(matrix.include[0].biomni_case, ids[0]);

  const workflow = readFileSync(new URL('../.github/workflows/full-hyperbot-e2e.yml', import.meta.url), 'utf8');
  assert.match(workflow, /CI_BIOMNI_CASE_FILTER: \$\{\{ inputs\.biomni-cases \}\}/);
  assert.match(workflow, /CI_REAL_CASE_FILTER: \$\{\{ inputs\.research-cases \}\}/);
  assert.match(workflow, /SCIENCE_E2E_HYPERBOT_HOME:/);
  assert.match(workflow, /provision-hyperbot-e2e\.sh/);
  assert.match(workflow, /CI_BIOMNI_CASE_ID: \$\{\{ matrix\.biomni_case \}\}/);
  assert.match(workflow, /name: real-e2e-results-\$\{\{ matrix\.shard \}\}\s+path: \.tmp\/real-e2e-results/);
  assert.match(workflow, /pattern: real-e2e-results-\*\s+path: \.ci-real-results/);
});

test('CI_REAL_CASE_FILTER selects named research cases such as DRB-59', t => {
  assert.equal(parseRealCaseFilter(''), null);
  assert.deepEqual(parseRealCaseFilter('DRB-59, DRB-58, DRB-59'), ['DRB-59', 'DRB-58']);
  assert.throws(() => parseRealCaseFilter('bad$case'), /INVALID_REAL_CASE_FILTER/);
  assert.equal(LONG_RUNNING_REAL_CASES.length, 20);
  assert.deepEqual(parseRealCaseFilter('long-running'), LONG_RUNNING_REAL_CASES);

  const extraCases = [
    ['deepresearchbench.real.spec.ts', 'DRB-58%20medium-hard%20delegated%20research%20integration'],
    ['deepresearchbench.real.spec.ts', 'DRB-59%20easy%20delegated%20research%20integration'],
    ['deepresearchbench.real.spec.ts', 'DRB-64%20medium%20delegated%20research%20integration'],
    ['deepresearchbench.real.spec.ts', 'DRB-75%20very-hard%20delegated%20research%20integration'],
    ['research-team.real.spec.ts', 'TC-E2E-01%20research%20team%20with%20custom%20Specialist%20and%20MCP%20signoff'],
    ['evolve-rubric.real.spec.ts', 'a%20judged%20search%20records%20the%20rubric-driven%20scores'],
    ['literature-review-immune-liver.real.spec.ts', 'desktop%20literature%20review%3A%20adult%20vs%20pediatric%20liver%20immune%20pathways%20with%20a%2014-pathway%20chart'],
  ].map(([file, title], index) => {
    const source = `apps/desktop/e2e-real/${file}`;
    return {
      id: `playwright:${source}::${title}`,
      source, sourceHash: String(index).repeat(64).slice(0, 64), runner: 'playwright',
      tags: ['category:e2e', 'model:real', 'os:linux', 'arch:amd64', file === 'research-team.real.spec.ts' ? 'tier:l5' : 'tier:l4'],
    };
  });
  const ideaTreeCase = {
    id: 'playwright:test/journey-idea-tree-l5.spec.ts::real/journey-idea-tree-l5.spec.ts/L5%20Idea%20Tree%3A%20Resume%20a%20materials%20research',
    source: 'apps/desktop/e2e-real/journey-idea-tree-l5.real.spec.ts',
    sourceHash: 'a'.repeat(64),
    runner: 'playwright',
    tags: ['category:e2e', 'model:real', 'os:linux', 'arch:amd64', 'tier:l5'],
  };
  const mixedPlan = createPlan([...catalog, ...extraCases, ideaTreeCase], { revision: 'candidate', profile: 'l5', selector: profiles.l5.selector,
    targets: [{ os: 'linux', arch: 'amd64' }], execution: { backend: 'hyperbot', model: 'generator', judge: 'judge' } });
  const longFiltered = applyRealCaseFilter(mixedPlan, parseRealCaseFilter('long-running'));
  assert.deepEqual(longFiltered.entries.map(entry => {
    const title = decodeURIComponent(entry.id).split('::').at(-1);
    return biomniCase(entry) ?? title.match(/^(DRB-\d+|TC-E2E-01) /)?.[1]
      ?? (entry.id === ideaTreeCase.id ? 'Resume a materials research' : entry.source.split('/').at(-1).replace('.spec.ts', ''));
  }), LONG_RUNNING_REAL_CASES);
  assert.throws(() => applyRealCaseFilter(mixedPlan, ['DRB-7']), /REAL_CASE_FILTER_NOT_IN_PLAN/);
  assert.throws(() => applyRealCaseFilter(mixedPlan, ['deepresearchbench.real']), /REAL_CASE_FILTER_AMBIGUOUS: .*DRB-/);
  const mixed = applyRealCaseFilter(mixedPlan, ['DRB-59', 'da-11-1']);
  const doc = documents().find(doc => doc.case_id === 'da-11-1');
  doc.key = mixed.entries.find(entry => biomniCase(entry) === doc.case_id).key;
  doc.identity.backend = mixed.execution.backend;
  const partial = evaluateSuite({ ...mixed, evaluatorRevision: plan.evaluatorRevision }, [doc], { mode: 'temporary' });
  assert.deepEqual(partial.problems, []);
  assert.equal(partial.scope, 'filtered-1');
  assert.equal(partial.expected, 1);
  assert.equal(partial.measured, 1);
  assert.equal(partial.status, 'temporary_baseline_warning');
  assert.ok(partial.warnings.includes('FILTERED_BIOMNI_SUITE'));
  assert.equal(partial.summary_complete, false);
  assert.equal(partial.non_regression_certified, false);
  const filtered = applyRealCaseFilter(mixedPlan, ['DRB-59']);
  assert.deepEqual(filtered.realCaseFilter, ['DRB-59']);
  assert.equal(filtered.entries.length, 1);
  assert.match(filtered.entries[0].id, /DRB-59/);
  assert.throws(() => applyRealCaseFilter(mixedPlan, ['DRB-999']), /REAL_CASE_FILTER_NOT_IN_PLAN/);

  const root = mkdtempSync(join(tmpdir(), 'real-filter-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const parentPath = join(root, 'plan.json');
  writeFileSync(parentPath, JSON.stringify(subplan(mixedPlan, mixedPlan.entries)));
  const githubOutput = join(root, 'matrix.txt');
  execFileSync(process.execPath, [fileURLToPath(new URL('./real-matrix.mjs', import.meta.url)), parentPath], {
    env: { ...process.env, GITHUB_OUTPUT: githubOutput, CI_REAL_CASE_FILTER: 'DRB-59' },
  });
  const rewritten = JSON.parse(readFileSync(parentPath, 'utf8'));
  assert.deepEqual(rewritten.realCaseFilter, ['DRB-59']);
  assert.equal(rewritten.entries.length, 1);
  const scriptMatrix = JSON.parse(readFileSync(githubOutput, 'utf8').trim().slice('matrix='.length));
  assert.deepEqual(scriptMatrix.include, [{ shard: 'research-1', timeout: 300, biomni_case: '' }]);
  assert.equal(evaluateSuite(rewritten, [], { mode: 'temporary', baseline: null }), undefined);
});
