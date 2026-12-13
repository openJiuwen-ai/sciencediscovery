// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { canonical } from '../test/support/tagged/plan.mjs';
import { biomniCase, realShards } from '../test/support/tagged/execution.mjs';
import { allowsUnknownJudgeUsage, MEASUREMENT_VERSION } from '../test/benchmarks/biomnibench-da/metrics.mjs';

const manifestBytes = readFileSync(new URL('../test/benchmarks/biomnibench-da/manifest.json', import.meta.url));
export const dataset = JSON.parse(manifestBytes);
export const manifestHash = createHash('sha256').update(manifestBytes).digest('hex');
const excludedL5CaseIds = new Set(JSON.parse(readFileSync(new URL('../test/benchmarks/biomnibench-da/l5-excluded.json', import.meta.url))));
const l5CaseIds = new Set(dataset.tasks.filter(task => !excludedL5CaseIds.has(task.id)).map(task => task.id));
export const l5Tasks = dataset.tasks.filter(task => l5CaseIds.has(task.id));
const resourceKeys = ['tool_calls', 'tool_rounds', 'peak_rss_bytes', 'e2e_ms', 'generation_tokens', 'judge_tokens', 'total_tokens'];
// Total tokens and tool rounds remain required diagnostics, without regression limits.
const gatedResourceKeys = resourceKeys.filter(key => !['total_tokens', 'tool_rounds'].includes(key));
const positive = value => typeof value === 'number' && Number.isFinite(value) && value > 0;
const pick = (doc, keys) => Object.fromEntries(keys.filter(k => doc?.[k] !== undefined).map(k => [k, doc[k]]));
const rubricProjection = doc => pick(doc, ['channel', 'version', 'git_blob_oid', 'sha256']);

export function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b), position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position), upper = Math.ceil(position);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

export function aggregateMetrics(results) {
  if (!results.length) return null;
  const measurements = results.map(r => r.measurements);
  const sum = key => measurements.reduce((s, m) => s + m[key], 0);
  return { mean_score: sum('score') / results.length, min_score: Math.min(...measurements.map(m => m.score)),
    total_tokens: sum('total_tokens'), generation_tokens: sum('generation_tokens'), judge_tokens: sum('judge_tokens'),
    reported_total_tokens: sum('total_tokens'), token_usage_complete: results.every(r => r.judge_usage?.complete !== false),
    total_tokens_basis: results.some(r => r.judge_usage?.complete === false) ? 'known-lower-bound' : 'complete',
    unknown_judge_attempts: results.reduce((s, r) => s + (r.judge_usage?.unknown_attempts ?? 0), 0),
    tool_rounds: sum('tool_rounds'), tool_calls: sum('tool_calls'), sum_e2e_ms: sum('e2e_ms'),
    max_peak_rss_bytes: Math.max(...measurements.map(m => m.peak_rss_bytes)),
    p95_peak_rss_gib: percentile(measurements.map(m => m.peak_rss_bytes / 1024 ** 3), 0.95) };
}

export function temporaryVerdict(summary, policy) {
  const warnings = [], problems = [], metrics = [];
  const { reference_case_count: reference, active_case_count: active } = policy.temporary_population ?? {};
  if (!Number.isSafeInteger(reference) || !Number.isSafeInteger(active)
      || reference < active || active !== l5Tasks.length) {
    return { warnings, problems: ['INVALID_TEMPORARY_POPULATION_POLICY'], metrics, population: null };
  }
  const population = { reference_case_count: reference, active_case_count: active,
    sum_budget_scale: active / reference, mean_and_p95_reference: 'historical-population-not-remeasured' };
  for (const key of ['mean_score', 'sum_e2e_ms', 'p95_peak_rss_gib']) {
    const historical = policy.temporary_baseline?.[key];
    // Preserve historical observations; normalize only additive resource budgets.
    const scale = key === 'sum_e2e_ms' ? population.sum_budget_scale : 1;
    const base = historical * scale, rule = policy.thresholds?.[key === 'mean_score' ? 'score_drop' : key];
    if (!positive(historical) || !positive(base) || !rule || ![rule.warning, rule.block].every(positive) || rule.block <= rule.warning
        || (key === 'p95_peak_rss_gib' && ![rule.warning_min_gib, rule.block_min_gib].every(positive))) {
      problems.push('INVALID_TEMPORARY_BASELINE_POLICY'); continue;
    }
    const memory = key === 'p95_peak_rss_gib';
    const limit = level => key === 'mean_score' ? base - rule[level]
      : base + Math.max(base * rule[level], memory ? rule[`${level}_min_gib`] : 0);
    const warning = limit('warning'), block = limit('block'), actual = summary?.[key];
    const crossed = value => key === 'mean_score' ? actual <= value + 1e-9 : actual >= value - 1e-9;
    const lowerBound = key === 'total_tokens' && summary?.token_usage_complete === false;
    const status = actual === undefined ? 'incomplete' : crossed(block) ? 'blocked' : crossed(warning) || lowerBound ? 'warning' : 'passed';
    metrics.push({ metric: key, historical_baseline: historical, budget_scale: scale, baseline: base, warning, block, actual: actual ?? null, status,
      ...(key === 'total_tokens' ? { usage_complete: !lowerBound, actual_basis: lowerBound ? 'known-lower-bound' : 'complete' } : {}) });
    if (status === 'blocked') problems.push(`${key.toUpperCase()}_REGRESSION`);
    else if (status === 'warning' && crossed(warning)) warnings.push(`${key.toUpperCase()}_WARNING`);
    if (lowerBound) warnings.push('JUDGE_USAGE_INCOMPLETE');
  }
  return { warnings, problems, metrics, population };
}

// This is the only Biomni projection published as the score artifact. Never
// copy arbitrary diagnostics, prompts, judge explanations or provider objects.
export function projectMetrics(doc) {
  const out = pick(doc, ['schema_version', 'benchmark', 'case_id', 'key', 'revision', 'integration_status']);
  out.identity = pick(doc.identity, ['dataset_revision', 'manifest_sha256', 'evaluator_revision', 'measurement_version', 'generator_model', 'judge_model', 'backend', 'run_budget_ms', 'workspace_budget_bytes']);
  out.identity.machine = pick(doc.identity?.machine, ['os', 'arch', 'kernel', 'cpu', 'cores', 'memory_bytes', 'node']);
  out.measurements = pick(doc.measurements, ['score', ...resourceKeys, 'reported_total_tokens', 'total_tokens_basis', 'memory_samples', 'memory_interval_ms', 'memory_scope', 'judge_ms', 'generation_input_tokens', 'generation_output_tokens', 'judge_input_tokens', 'judge_output_tokens']);
  out.evaluation = pick(doc.evaluation, ['status', 'score', 'gating']);
  if (doc.team_workflow) {
    const fields = ['engineer_completed', 'independent_review_recorded', 'writer_completed_after_review', 'team_skill_read', 'team_workflow_read'];
    out.team_workflow = pick(doc.team_workflow, fields.filter(key => typeof doc.team_workflow[key] === 'boolean'));
  }
  if (doc.evaluation?.rubric) out.evaluation.rubric = rubricProjection(doc.evaluation.rubric);
  // Informational only. Never put a local score into measurements.score.
  if (doc.local_evaluation) {
    out.local_evaluation = { ...pick(doc.local_evaluation, ['status', 'score']), gating: false,
      rubric: rubricProjection(doc.local_evaluation.rubric) };
  }
  if (doc.judge_usage) out.judge_usage = pick(doc.judge_usage, ['complete', 'unknown_attempts', 'reported_attempts', 'transport_unknown_attempts', 'blocking_unknown_attempts', 'scope']);
  return out;
}

export function validateMetrics(doc, entry, plan) {
  const rubric = doc?.evaluation?.rubric;
  // Historical schema-2 evidence predates explicit provenance. New scorecards
  // carry it; reject a diagnostic or local variant in the official gate field.
  if (rubric) {
    const pin = dataset.tasks.find(t => t.id === biomniCase(entry))?.files.find(f => f.path === 'tests/rubric.txt');
    if (rubric.channel !== 'official' || rubric.version !== `upstream-${dataset.revision}`
        || rubric.git_blob_oid !== pin?.oid) throw new Error('OFFICIAL_RUBRIC_REQUIRED');
  }
  if (doc?.judge_usage?.complete === false && !allowsUnknownJudgeUsage(doc.judge_usage)) throw new Error('UNREPORTED_JUDGE_TOKENS');
  if (doc?.schema_version !== 2 || doc.benchmark !== 'biomnibench-da' || doc.case_id !== biomniCase(entry)
      || doc.key !== entry.key || doc.revision !== plan.revision || doc.integration_status !== 'passed') throw new Error('METRIC_IDENTITY_OR_DELIVERY');
  const id = doc.identity, m = doc.measurements;
  if (id?.dataset_revision !== dataset.revision || id.manifest_sha256 !== manifestHash || id.measurement_version !== MEASUREMENT_VERSION
      || id.evaluator_revision !== plan.evaluatorRevision || id.backend !== plan.execution?.backend
      || !id.generator_model || id.generator_model !== plan.execution?.model || !id.judge_model || id.judge_model !== plan.execution?.judge
      || !positive(id.run_budget_ms) || !positive(id.workspace_budget_bytes) || !positive(id.machine?.memory_bytes) || !positive(id.machine?.cores)
      || id.machine.os !== 'linux' || id.machine.arch !== ({ amd64: 'x64', arm64: 'arm64' }[entry.target.arch]) || !id.machine.cpu || !id.machine.kernel || !id.machine.node) throw new Error('METRIC_CONFIGURATION');
  if (doc.evaluation?.status !== 'scored' || doc.evaluation.gating !== true || typeof m?.score !== 'number' || !Number.isFinite(m.score)
      || m.score < 0 || m.score > 100 || doc.evaluation.score !== m.score) throw new Error('MISSING_VALID_SCORE');
  if (resourceKeys.some(k => !positive(m[k])) || !positive(m.memory_samples) || !positive(m.memory_interval_ms)
      || m.memory_scope !== 'isolated-local-worker-rss-sum' || m.tool_rounds > m.tool_calls
      || m.total_tokens !== m.generation_tokens + m.judge_tokens) throw new Error('MISSING_RESOURCE_METRICS');
  if ((m.reported_total_tokens !== undefined && m.reported_total_tokens !== m.total_tokens)
      || (m.total_tokens_basis !== undefined && m.total_tokens_basis !== (doc.judge_usage?.complete === false ? 'known-lower-bound' : 'complete'))
      || (doc.judge_usage?.complete === false && (m.reported_total_tokens !== m.total_tokens || m.total_tokens_basis !== 'known-lower-bound'))) {
    throw new Error('INVALID_TOKEN_USAGE_BASIS');
  }
  if (!positive(m.judge_ms) || ['generation_input_tokens', 'generation_output_tokens', 'judge_input_tokens', 'judge_output_tokens']
      .some(k => !Number.isSafeInteger(m[k]) || m[k] < 0)) throw new Error('INCOMPLETE_TOKEN_OR_JUDGE_METRICS');
  for (const k of ['tool_calls', 'tool_rounds', 'peak_rss_bytes', 'generation_tokens', 'judge_tokens', 'total_tokens', 'memory_samples']) {
    if (!Number.isSafeInteger(m[k])) throw new Error('INVALID_METRIC_COUNT');
  }
  return projectMetrics(doc);
}

export function evaluateSuite(plan, documents, policy, baseline) {
  const expected = plan.entries.filter(e => biomniCase(e));
  const realFiltered = Array.isArray(plan.realCaseFilter) && plan.realCaseFilter.length > 0;
  if (!expected.length && (realFiltered || !['release', 'l5'].includes(plan.profile))) return undefined;
  const problems = [], results = [], caseStatuses = [], ids = expected.map(biomniCase);
  // Manual re-runs may stamp biomniCaseFilter or realCaseFilter and keep only those cases; skip the full L5 set gate then.
  const biomniFiltered = Array.isArray(plan.biomniCaseFilter) && plan.biomniCaseFilter.length > 0;
  const filtered = realFiltered || biomniFiltered;
  if (biomniFiltered) {
    if (canonical([...ids].sort()) !== canonical([...plan.biomniCaseFilter].sort())) problems.push('BIOMNI_CASE_FILTER_PLAN_MISMATCH');
  } else if (!realFiltered && canonical([...ids].sort()) !== canonical(l5Tasks.map(t => t.id).sort())) {
    problems.push('BIOMNI_L5_CASE_SET_REQUIRED');
  }
  if (!['candidate', 'compare', 'temporary'].includes(policy?.mode)) problems.push('INVALID_BASELINE_POLICY');
  if (policy?.mode === 'candidate' && (policy.baseline !== null || baseline)) problems.push('CANDIDATE_MUST_NOT_USE_BASELINE');
  for (const entry of expected) {
    const matches = documents.filter(doc => doc.case_id === biomniCase(entry));
    const state = { case_id: biomniCase(entry), status: 'incomplete', delivery: matches[0]?.integration_status ?? 'missing',
      evaluation: matches[0]?.evaluation?.status ?? 'missing', measurements: matches.length === 1 ? projectMetrics(matches[0]).measurements : {},
      local_evaluation: matches.length === 1 ? projectMetrics(matches[0]).local_evaluation : undefined, reason: null };
    if (matches.length === 1) state.judge_usage = projectMetrics(matches[0]).judge_usage;
    caseStatuses.push(state);
    if (matches.length !== 1) { state.reason = 'MISSING_OR_DUPLICATE_METRICS'; problems.push(`${biomniCase(entry)}: ${state.reason}`); continue; }
    try { results.push(validateMetrics(matches[0], entry, plan)); state.status = 'completed'; }
    catch (error) { state.reason = error.message; problems.push(`${biomniCase(entry)}: ${error.message}`); }
  }
  if (documents.some(doc => !ids.includes(doc.case_id))) problems.push('UNEXPECTED_BIOMNI_METRICS');
  if (policy?.mode === 'compare') {
    if (baseline?.status !== 'approved' || baseline?.benchmark !== 'biomnibench-da' || !baseline?.approved_by || !baseline?.approved_at
        || canonical(baseline.cases?.map(c => c.case_id).sort()) !== canonical([...ids].sort())) problems.push('APPROVED_COMPLETE_BASELINE_REQUIRED');
    if (![policy.score_drop_points, policy.resource_increase_ratio].every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0)) problems.push('INVALID_BASELINE_TOLERANCE');
    if (!problems.length) for (const current of results) {
      const previous = baseline.cases.find(c => c.case_id === current.case_id);
      if (previous.judge_usage?.complete === false) { problems.push(`${current.case_id}: INCOMPLETE_BASELINE_TOKEN_USAGE`); continue; }
      // Baseline product revision differs; input/evaluator/model/machine/budgets must not.
      try { validateMetrics({ ...previous, key: current.key, revision: plan.revision }, expected.find(e => biomniCase(e) === current.case_id), plan); }
      catch { problems.push(`${current.case_id}: INVALID_BASELINE_METRICS`); continue; }
      if (canonical(current.identity) !== canonical(previous.identity)) { problems.push(`${current.case_id}: INCOMPARABLE_BASELINE`); continue; }
      if (current.measurements.score < previous.measurements.score - policy.score_drop_points) problems.push(`${current.case_id}: SCORE_REGRESSION`);
      for (const key of gatedResourceKeys) if (current.measurements[key] > previous.measurements[key] * (1 + policy.resource_increase_ratio)) problems.push(`${current.case_id}: ${key.toUpperCase()}_REGRESSION`);
    }
  }
  const summary = aggregateMetrics(results);
  // Filtered re-runs are diagnostic: do not apply full-population temporary budgets.
  const thresholds = (!filtered && policy?.mode === 'temporary')
    ? temporaryVerdict(results.length === l5Tasks.length ? summary : null, policy)
    : { warnings: [], problems: [], metrics: [], population: null };
  if (filtered) thresholds.warnings.push('FILTERED_BIOMNI_SUITE');
  if (summary?.token_usage_complete === false && !thresholds.warnings.includes('JUDGE_USAGE_INCOMPLETE')) thresholds.warnings.push('JUDGE_USAGE_INCOMPLETE');
  problems.push(...thresholds.problems);
  const complete = problems.length === 0;
  const expectedCount = filtered ? ids.length : l5Tasks.length;
  return { schema_version: 1, benchmark: 'biomnibench-da',
    scope: filtered ? `filtered-${ids.length}` : `public-${l5Tasks.length}-active`, dataset_scope: dataset.scope,
    excluded_case_ids: [...excludedL5CaseIds], revision: plan.revision,
    status: complete ? policy.mode === 'candidate' ? 'baseline_candidate' : policy.mode === 'temporary' ? thresholds.warnings.length ? 'temporary_baseline_warning' : 'temporary_baseline_passed' : thresholds.warnings.length ? 'non_regression_warning' : 'non_regression_passed' : 'failed',
    non_regression_certified: complete && !filtered && policy.mode === 'compare' && summary?.token_usage_complete !== false,
    expected: expectedCount, measured: results.length,
    problems, warnings: thresholds.warnings, thresholds: thresholds.metrics, case_statuses: caseStatuses,
    baseline_kind: policy?.mode, baseline_population: thresholds.population, cases: results, summary,
    summary_complete: !filtered && results.length === l5Tasks.length };
}

export function renderSuite(report) {
  const format = value => Number.isFinite(value) ? String(Math.round(value * 1000) / 1000) : '—';
  const limits = report.thresholds.map(m => `| ${m.metric} | ${m.actual_basis === 'known-lower-bound' ? '≥ ' : ''}${format(m.actual)} | ${format(m.historical_baseline)} | ${format(m.budget_scale)} | ${format(m.baseline)} | ${format(m.warning)} | ${format(m.block)} | ${m.status} |`).join('\n');
  const population = report.baseline_population;
  const provenance = population ? ` Historical reference: ${population.reference_case_count} cases; active population: ${population.active_case_count}. Additive resource budgets scale by ${population.sum_budget_scale}. Mean score and P95 retain the historical reference and have not been remeasured on the active population.` : '';
  const rows = report.case_statuses.map(c => {
    const m = c.measurements, value = (key, scale = 1) => Number.isFinite(m[key]) ? (m[key] / scale).toFixed(2) : '—';
    const local = c.local_evaluation;
    const localScore = local?.status === 'scored' && Number.isFinite(local.score) ? format(local.score) : '—';
    const tokenNote = c.judge_usage?.complete === false ? `≥ ${value('total_tokens')} (${c.judge_usage.unknown_attempts} attempts unknown)` : value('total_tokens');
    return `| ${c.case_id} | ${c.status} | ${c.delivery} | ${c.evaluation} | ${value('score')} | ${localScore} | ${tokenNote} | ${value('peak_rss_bytes', 1024 ** 3)} | ${value('e2e_ms', 60000)} | ${value('tool_calls')} / ${value('tool_rounds')} | ${c.reason ?? ''} |`;
  });
  return `### Biomni L5 active cases: ${report.status}\n\nCompleted metrics: ${report.measured}/${report.expected}. Partial means are diagnostic only. Baseline: ${report.baseline_kind}.${provenance} Gates and release figures use official scores only. Local-variant scores are informational; — means unavailable.\n\n| Metric (time in ms) | Actual | Historical reference | Budget scale | Effective reference | Warning | Block | Status |\n|---|---|---|---|---|---|---|---|\n${limits}\n\n| Case | Status | Delivery | Evaluation | Official score | Local-variant score (non-gating) | Tokens | Peak RSS GiB | Research min | Tool calls / rounds | Reason |\n|---|---|---|---|---|---|---|---|---|---|---|\n${rows.join('\n')}\n\n${report.warnings.map(w => `- ${w}`).join('\n')}\n`;
}

export function usesFinalBiomniAttempt(entry, result, attemptDirectory) {
  if (result?.outcome !== 'PASS' || result.passed_after_retry !== true) return true;
  // The tagged browser runner writes retries under real-<fixture>-retry.
  const fixture = entry.tags.find(tag => tag.startsWith('fixture:'))?.split(':')[1] ?? 'standard';
  return attemptDirectory === `real-${fixture}-retry`;
}

export function collectSuite(plan, root, policy, baseline, caseResults = []) {
  const documents = [];
  const results = new Map(caseResults.map(result => [result.key, result]));
  for (const shard of realShards(plan)) {
    const entries = new Map(plan.entries.filter(e => shard.keys.includes(e.key) && biomniCase(e))
      .map(e => [biomniCase(e), e]));
    if (!entries.size) continue;
    const directory = join(root, `real-e2e-results-${shard.name}`);
    function visit(path) {
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        const target = join(path, entry.name);
        if (entry.isDirectory()) visit(target);
        else if (entry.isFile() && entry.name === 'benchmark-metrics.json') {
          const doc = JSON.parse(readFileSync(target, 'utf8'));
          if (doc.benchmark !== 'biomnibench-da') continue;
          const planned = entries.get(doc.case_id);
          const attemptDirectory = relative(directory, target).split(sep)[0];
          if (!planned || usesFinalBiomniAttempt(planned, results.get(planned.key), attemptDirectory)) {
            documents.push(doc);
          }
        }
      }
    }
    try { visit(directory); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return evaluateSuite(plan, documents, policy, baseline);
}
