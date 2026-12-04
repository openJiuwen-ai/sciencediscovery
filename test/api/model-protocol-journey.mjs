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

/**
 * E2E-META
 * Purpose: Consent to protocol checks, preserve manual selection, complete Agent turns with unknown usage.
 * Steps: Start isolated production API CLI; register loopback provider; refuse unconsented probe; check three families; update selection; create Session; submit and continue Agent turns; inspect results.
 * Environment: Built committed worktree and isolated API with .tmp data. Defaults to native. With --hyperbot, uses SCIENCE_E2E_HYPERBOT_HOME and an Agent Core Worker.
 * Type: mocked
 * LLM: journey-owned deterministic loopback three-protocol fixture, missing usage.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none; Runner/sidecars are not needed for text-only turns.
 * Credentials: random synthetic local credentials held in memory.
 * CostSideEffects: temporary local API process and records; no paid requests.
 * Run: node --import tsx test/api/model-protocol-journey.mjs [--hyperbot] [--extended-history]
 */
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DEFAULT_MODEL_API_VARIANT } from '../../packages/schema/dist/index.js';
import { protocolProvider } from '../helpers/protocol-provider.ts';
import { prepareHyperbotRuntime } from '../helpers/hyperbot-runtime.mjs';
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const dirtyCandidate = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' }).trim();
const diagnostic = process.env.E2E_DIAGNOSTIC_DIRTY === '1';
if (!diagnostic) assert.equal(dirtyCandidate, '', 'Commit candidate before E2E');
const root = resolve('.tmp', `model-protocol-journey-${randomUUID()}`);
await mkdir(root, { recursive: true });
const token = randomUUID();
const hyperbot = process.argv.includes('--hyperbot') ? await prepareHyperbotRuntime(resolve(root, 'hyperbot')) : undefined;
const backend = hyperbot ? 'hyperbot' : 'native';
const turns = process.argv.includes('--extended-history') ? 11 : 2;
const provider = await protocolProvider('all', { usage: 'missing' });
let hyperbotProcess;
const steps = [];
let logs = '', origin, outcome = 'FAIL';
const redact = value => String(value).replaceAll(token, '[redacted]').replaceAll(process.cwd(), '<worktree>');
// The opt-in browser step drives the web UI; the API's default static
// directory is the desktop bundle, so pin this owned stack to the web build.
const child = spawn(process.execPath, ['services/api/dist/server.js'], { stdio: ['ignore', 'pipe', 'pipe'], env: {
  PATH: process.env.PATH, SCIENCE_AGENT_PORT: '0', SCIENCE_AGENT_HOST: '127.0.0.1', SCIENCE_AGENT_DATA_DIR: resolve(root, 'data'), SCIENCE_AGENT_WEB_DIR: 'apps/web/dist',
  SCIENCE_AGENT_AUTH_TOKEN: token, SCIENCE_AGENT_RUNNER_URL: 'http://127.0.0.1:1', SCIENCE_AGENT_MODEL_CATALOG_PATH: resolve(root, 'absent-catalog'),
  SCIENTIFIC_ENVS: '0', SCIENCE_AGENT_NPU_BROKER: '0', SCIENCE_AGENT_MEMORY_GRAPH_URL: 'http://127.0.0.1:1', SCIENCE_AGENT_EVOLVE_URL: 'http://127.0.0.1:1',
  ...hyperbot?.env,
} });
for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs += redact(chunk); const match = chunk.toString().match(/listening on (http:\/\/127\.0\.0\.1:\d+)/); if (match) origin = match[1]; });
async function until(fn, ms = 15000) { const deadline = Date.now() + ms; for (;;) { const value = await fn(); if (value) return value; if (Date.now() > deadline) throw new Error('Timed out awaiting observable result'); await new Promise(r => setTimeout(r, 40)); } }
async function request(path, body, method = body ? 'POST' : 'GET') {
  const response = await fetch(`${origin}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(20000) });
  const text = await response.text(); return { status: response.status, text, body: JSON.parse(text) };
}
async function step(name, expected, work) { try { const actual = await work(); steps.push({ name, expected, actual, status: 'PASS' }); } catch (error) { steps.push({ name, expected, actual: redact(error.stack), status: 'FAIL' }); throw error; } }
try {
  await step('1. Start isolated API CLI', 'Healthy API, empty model/provider registry, and explicitly selected backend', async () => {
    await until(() => { if (child.exitCode !== null) throw new Error(logs); return origin; });
    await until(async () => {
      if (child.exitCode !== null) throw new Error(logs);
      return (await fetch(`${origin}/health`)).status === 200;
    });
    hyperbotProcess = await hyperbot?.start(origin, { url: provider.baseUrl, token, model: 'synthetic' });
    assert.deepEqual((await request('/api/models')).body, []);
    assert.deepEqual((await request('/api/providers')).body.providers, []);
    return `API healthy at ${origin}; ${hyperbot ? 'Hyperbot' : 'native'} backend and fresh model/provider registry verified`;
  });
  for (const apiProtocol of ['openai-chat-completions', 'openai-responses', 'anthropic-messages']) {
    let model;
    await step(`2. Register ${apiProtocol} and refuse a check without consent`, 'No provider request before consent', async () => {
      model = (await request('/api/models', { name: `Synthetic ${apiProtocol}`, model: 'synthetic', baseUrl: provider.baseUrl, apiProtocol, apiToken: token, proxyPolicy: 'none' })).body;
      const before = provider.requests.length;
      assert.equal((await request(`/api/models/${model.id}/test`, {})).status, 400);
      assert.equal(provider.requests.length, before);
      return 'Saved selection; unconsented check refused locally';
    });
    await step(`3. Explicitly check ${apiProtocol}`, 'All three protocols report independent capabilities; usage unknown; saved choice unchanged', async () => {
      const result = await request(`/api/models/${model.id}/test`, { consent: true, compatibility: true });
      assert.equal(result.status, 200); assert.ok(result.body.protocols.every(p => p.basic.ok && p.streaming.ok && p.tools.ok && p.usage === 'unknown'));
      const saved = (await request('/api/models')).body.find(m => m.id === model.id); assert.equal(saved.apiProtocol, apiProtocol);
      const beforeOverride = provider.requests.length;
      const override = apiProtocol === 'openai-responses' ? 'openai-chat-completions' : 'openai-responses';
      assert.equal((await request(`/api/models/${model.id}`, { name: model.name, model: model.model, baseUrl: model.baseUrl, apiProtocol: override, apiVariant: DEFAULT_MODEL_API_VARIANT[override] }, 'PUT')).status, 200);
      assert.equal((await request('/api/models')).body.find(m => m.id === model.id).apiProtocol, override);
      assert.equal(provider.requests.length, beforeOverride, 'Saving a manual override must not automatically spend tokens');
      assert.equal((await request(`/api/models/${model.id}`, { name: model.name, model: model.model, baseUrl: model.baseUrl, apiProtocol, apiVariant: DEFAULT_MODEL_API_VARIANT[apiProtocol] }, 'PUT')).status, 200);

      assert.doesNotMatch(result.text, new RegExp(token));
      return 'Three protocol matrices pass; usage stays unknown; no protocol switch';
    });
    await step(`4. Complete and continue an Agent session using ${apiProtocol}`, `${turns} successful Agent turns with preserved history and unknown usage`, async () => {
      const project = (await request('/api/projects', { name: `Protocol ${apiProtocol}` })).body;
      const session = (await request(`/api/projects/${project.id}/sessions`, { title: 'Synthetic protocol journey', modelId: model.id, approvalMode: 'always_allow' })).body;
      const before = provider.requests.length;
      for (let i = 0; i < turns; i++) {
        const response = await fetch(`${origin}/api/sessions/${session.id}/messages`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ content: `Synthetic turn ${i}` }), signal: AbortSignal.timeout(20000) });
        assert.equal(response.status, 200); const stream = await response.text(); assert.match(stream, /"type":"run.completed"/); assert.doesNotMatch(stream, /"type":"run.failed"/);
      }
      const path = apiProtocol === 'openai-responses' ? '/responses' : apiProtocol === 'anthropic-messages' ? '/messages' : '/chat/completions';
      const invocations = provider.requests.slice(before).filter(request => request.path.endsWith(path));
      assert.equal(invocations.length, turns);
      const last = invocations.at(-1).body;
      assert.match(JSON.stringify(last.messages ?? last.input), /Synthetic turn 0/);
      const detail = await request(`/api/sessions/${session.id}`); assert.equal(detail.status, 200); assert.match(detail.text, /OK/);
      return `${turns} Agent runs completed and the last request retained the first user turn`;
    });
  }
  if (process.argv.includes('--browser')) await step('5. Browser consent and matrix journey', 'Consent, capability details and responsive layouts pass through the shipped UI', async () => {
    const browser = spawn('npm', ['run', 'test:mocked', '--', 'journey-model-compatibility.spec.ts', '--workers=1'], { cwd: resolve('.e2e'), env: { PATH: process.env.PATH, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH, CI_E2E_BACKEND: hyperbot ? 'hyperbot' : 'legacy', E2E_OUTPUT_DIR: resolve(root, 'test-results'), E2E_HTML_REPORT: resolve(root, 'playwright-report'), E2E_JOURNEY_REPORTS: resolve(root, 'journey-reports'), E2E_BASE_URL: origin, E2E_API_TOKEN: token, NODE_OPTIONS: '--max-old-space-size=768' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; for (const stream of [browser.stdout, browser.stderr]) stream.on('data', chunk => { output += redact(chunk); });
    const exit = await new Promise(r => browser.once('close', r)); await writeFile(resolve(root, 'browser.log'), output);
    assert.equal(exit, 0, output); return 'Pinned browser journey passed';
  });
  outcome = 'PASS';
} finally {
  if (diagnostic && outcome === 'PASS') outcome = 'DIAGNOSTIC_PASS';
  await writeFile(resolve(root, 'report.md'), `# Model protocol API journey: ${outcome}\n\nSHA: ${sha}${diagnostic ? ' (dirty diagnostic; not immutable acceptance)' : ''}\nBackend: ${backend}\n\n${steps.map(s => `- ${s.name}: ${s.status}\n  Expected: ${s.expected}\n  Actual: ${s.actual}`).join('\n')}\n`);
  await writeFile(resolve(root, 'steps.json'), JSON.stringify({ sha, outcome, steps }, null, 2));
  await writeFile(resolve(root, 'api.log'), logs);
  child.kill('SIGTERM'); await until(() => child.exitCode !== null, 20000).catch(() => child.kill('SIGKILL'));
  await hyperbotProcess?.close();
  await provider.close(); await rm(resolve(root, 'data'), { recursive: true, force: true });
  if (hyperbot) await rm(resolve(root, 'hyperbot'), { recursive: true, force: true });
  console.log(JSON.stringify({ sha, backend, outcome, report: resolve(root, 'report.md') }));
}
