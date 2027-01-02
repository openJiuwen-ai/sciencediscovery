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

/** Actual public research entry -> authenticated Python sidecar -> run-pinned proxy -> native provider.
 * Run: node test/api/idea-research-protocol-journey.mjs
 * Exported runner also accepts responseFormat: 'json' to verify JSON replies to streamed requests.
 * Requires built API and the repository's locked services/evolve/.venv (UT preparation supplies it).
 * Isolated API + real research sidecar only; no Runner, SDK, full stack, research content or paid calls.
 * Steps: start isolated services/auth controls; register each native model without probes; create research;
 * observe completed/scored persisted graph with unknown usage; verify token isolation and manual-only resume.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
export async function runIdeaResearchProtocolJourney({ pythonExecutable = resolve(repoRoot, 'services/evolve/.venv/bin/python'), responseFormat = 'sse' } = {}) {
  assert.ok(['sse', 'json'].includes(responseFormat));
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', cwd: repoRoot }).trim();
  const root = resolve(repoRoot, '.tmp', `idea-research-protocol-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  const secret = randomUUID(), internal = randomUUID(), providerKey = randomUUID();
  const children = [], steps = [], requests = [];
  let outcome = 'FAIL', origin, sidecarOrigin, gate;
  const redact = value => String(value).replaceAll(secret, '[redacted]').replaceAll(internal, '[redacted]').replaceAll(providerKey, '[redacted]');
  const until = async (fn, timeout = 20000) => { const end = Date.now() + timeout; for (;;) { const result = await fn(); if (result) return result; if (Date.now() > end) throw new Error('Timed out waiting for research result'); await new Promise(r => setTimeout(r, 30)); } };
  const start = async (command, args, env, pattern, name) => {
    const instrumentation = Object.fromEntries(['NODE_V8_COVERAGE', 'COVERAGE_PROCESS_START', 'SCIENCE_COVERAGE_DATA_DIR', 'SCIENCE_COVERAGE_PROCESS_LOG'].filter(key => process.env[key]).map(key => [key, process.env[key]]));
    const child = spawn(command, args, { cwd: repoRoot, env: { PATH: process.env.PATH, NODE_OPTIONS: '--max-old-space-size=768', ...instrumentation, ...env, ...(instrumentation.COVERAGE_PROCESS_START ? { PYTHONPATH: resolve(repoRoot, 'test/support/tagged/python/coverage-hook') + ':' + (env.PYTHONPATH ?? '') } : {}) }, stdio: ['ignore', 'pipe', 'pipe'] });
    const state = { child, name, log: '', url: '', error: null, closed: false }; children.push(state);
    child.once('error', error => { state.error = error; });
    child.once('close', () => { state.closed = true; });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', b => { state.log += redact(b); state.url ||= b.toString().match(pattern)?.[1] ?? ''; });
    await until(() => { if (state.error) throw new Error(`${name} could not start: ${redact(state.error.message)}`); if (state.closed) throw new Error(`${name} exited: ${state.log}`); return state.url; }, 120000);
    return state.url;
  };
  const provider = createServer(async (req, res) => {
    let raw = ''; for await (const b of req) raw += b;
    const body = JSON.parse(raw), protocol = req.url === '/v1/messages' ? 'anthropic-messages' : req.url === '/v1/responses' ? 'openai-responses' : 'openai-chat-completions';
    assert.equal(req.headers[protocol === 'anthropic-messages' ? 'x-api-key' : 'authorization'], protocol === 'anthropic-messages' ? providerKey : `Bearer ${providerKey}`);
    // A finished background research wakes the idle Agent with its completion
    // notice; that Agent turn is not a research-provider request and must not
    // consume the hold gate used by the research protocol steps.
    const agentTurn = Array.isArray(body.tools) && body.tools.length > 0;
    if (!agentTurn) requests.push({ protocol, path: req.url, model: body.model, stream: body.stream, responseFormat });
    if (!agentTurn && gate) { const held = gate; gate = undefined; await held; }
    const rawSystem = protocol === 'anthropic-messages' ? body.system : protocol === 'openai-responses' ? body.instructions : body.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
    const system = typeof rawSystem === 'string' ? rawSystem : JSON.stringify(rawSystem ?? '');
    const value = system.includes('matching: {"candidates"') ? { candidates: [{ parentId: 'ROOT', hypothesis: 'Synthetic hypothesis' }], reason: 'One bounded synthetic comparison' }
      : system.includes('"score":1.0') ? { text: 'Synthetic independent assessment', score: 8 }
      : system.includes('"strengths":[]') ? { text: 'Synthetic aggregation', strengths: [], failureModes: [], uncertainties: [], evidenceGaps: [], recommendedNextMoves: [], constraintFlags: [], confidence: 0.5 }
      : { text: 'Synthetic design or propagation' };
    const text = JSON.stringify(value);
    if (body.stream && responseFormat === 'sse') {
      const frames = protocol === 'anthropic-messages' ? [
        { type: 'message_start', message: { role: 'assistant', content: [] } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' },
      ] : protocol === 'openai-responses' ? [
        { type: 'response.output_text.delta', delta: text },
        { type: 'response.completed', response: { status: 'completed' } },
      ] : [{ choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }] }];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''));
      return;
    }
    const reply = protocol === 'anthropic-messages' ? { type: 'message', role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' }
      : protocol === 'openai-responses' ? { object: 'response', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] }
      : { choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
  });
  await new Promise(r => provider.listen(0, '127.0.0.1', r));
  const providerOrigin = `http://127.0.0.1:${provider.address().port}`;
  const step = async (name, expected, work) => { try { const actual = await work(); steps.push({ name, expected, actual, status: 'PASS' }); } catch (e) { steps.push({ name, expected, actual: redact(e.stack), status: 'FAIL' }); throw e; } };
  let api;
  try {
    await step('1. Start owned API and real research sidecar', 'Healthy isolated services, internal/public auth enforced, no model requests', async () => {
      sidecarOrigin = await start(pythonExecutable, ['-m', 'uvicorn', 'sciencediscovery_evolve.server:app', '--host', '127.0.0.1', '--port', '0'], { SCIENCE_AGENT_DATA_DIR: resolve(root, 'sidecar'), SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN: internal, PYTHONPATH: resolve(repoRoot, 'services/evolve/src') }, /Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/, 'sidecar');
      const portReservation = createServer();
      await new Promise(r => portReservation.listen(0, '127.0.0.1', r));
      const apiPort = portReservation.address().port;
      await new Promise(r => portReservation.close(r));
      origin = await start(process.execPath, [resolve(repoRoot, 'services/api/dist/server.js')], { SCIENCE_AGENT_DATA_DIR: resolve(root, 'api'), SCIENCE_AGENT_AUTH_TOKEN: secret, SCIENCE_AGENT_HOST: '127.0.0.1', SCIENCE_AGENT_PORT: String(apiPort), SCIENCE_AGENT_EVOLVE_URL: sidecarOrigin, SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN: internal, SCIENCE_AGENT_RUNNER_URL: 'http://127.0.0.1:1', SCIENCE_AGENT_MEMORY_GRAPH_URL: 'http://127.0.0.1:1', SCIENCE_AGENT_SAMPLE_SESSION: '0' }, /listening on (http:\/\/127\.0\.0\.1:\d+)/, 'api');
      api = async (path, body, method = body ? 'POST' : 'GET') => { const r = await fetch(origin + path, { method, headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10000) }); const text = await r.text(); assert.ok(!text.includes(providerKey) && !text.includes(internal)); return { status: r.status, body: JSON.parse(text) }; };
      assert.equal((await fetch(origin + '/api/models')).status, 401);
      assert.equal((await fetch(sidecarOrigin + '/idea-tree/research/command', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
      assert.deepEqual((await api('/api/models')).body, []); assert.equal(requests.length, 0);
      return 'Fresh model registry; public/internal unauthorized requests refused';
    });
    for (const apiProtocol of ['openai-chat-completions', 'openai-responses', 'anthropic-messages']) {
      let session, research, modelId;
      await step(`2. Register ${apiProtocol} without automatic calls`, 'Qualified saved native model, no provider probes', async () => {
        const before = requests.length;
        const model = await api('/api/models', { model: `synthetic-${apiProtocol}`, name: 'Synthetic research model', baseUrl: providerOrigin + '/v1', apiProtocol, apiToken: providerKey, proxyPolicy: 'none' }); assert.equal(model.status, 201);
        // One Project per protocol: Project names are unique, and this loop
        // runs the same journey once for each family.
        const project = await api('/api/projects', { name: `Synthetic research ${apiProtocol}` });
        session = (await api(`/api/projects/${project.body.id}/sessions`, { title: 'Synthetic native research', modelId: model.body.id })).body;
        modelId = model.body.id;
        assert.equal(requests.length, before); return 'Saved explicit protocol and token; zero probes';
      });
      await step(`3. Create and complete public ${apiProtocol} research`, 'Real Python stages finish with scored persisted graph and unknown billing', async () => {
        const before = requests.length;
        let release; gate = new Promise(r => { release = r; });
        const r = await api(`/api/sessions/${session.id}/idea-tree/research`, { content: '/idea-tree Synthetic bounded hypothesis comparison', settings: { explorationIntensity: 'quick', maxNodes: 2, maxDepth: 1, maxTokens: 600000 } }); assert.equal(r.status, 200, JSON.stringify(r.body));
        research = r.body.research;
        await until(() => requests.length > before);
        // A session selection change cannot redirect an issued research grant.
        const other = await api('/api/models', { model: 'must-not-be-called', name: 'Different session selection', baseUrl: 'http://127.0.0.1:1/v1', apiProtocol, apiToken: 'synthetic-other' });
        try { assert.equal((await api(`/api/sessions/${session.id}`, { modelId: other.body.id }, 'PATCH')).status, 200); } finally { release(); }
        const view = await until(async () => { const r = await api(`/api/sessions/${session.id}/idea-tree/research`, { operation: 'get', researchId: research.id }); assert.equal(r.status, 200); return ['running', 'pausing'].includes(r.body.research.status) ? null : r.body; });
        assert.equal(view.research.status, 'completed', JSON.stringify(view.research)); assert.equal(view.research.usageKnown, false); assert.ok(view.research.unreportedBudgetEstimate > 0);
        const candidate = view.graph.nodes.find(n => n.kind === 'candidate'); assert.ok(candidate); assert.equal(candidate.score, 8); assert.equal(candidate.cycleComplete, true);
        assert.ok(requests.length - before >= 6); assert.ok(requests.slice(before).every(r => r.protocol === apiProtocol && r.model === `synthetic-${apiProtocol}` && r.stream === true));
        const persisted = await api(`/api/sessions/${session.id}/idea-tree/research`); assert.equal(persisted.body.items[0].research.status, 'completed');
        const usage = await api(`/api/sessions/${session.id}/usage`); assert.equal(usage.status, 200); assert.ok(JSON.stringify(usage.body).includes('provider-not-reported')); assert.ok(!JSON.stringify(usage.body).includes('"costUsd":0'));
        return `Completed with scored persisted candidate; ${requests.length - before} streamed requests with ${responseFormat} responses; usage/cost unknown`;
      });
      await step(`3b. Stop a live ${apiProtocol} research while its model response is held`, 'Queued pause/end are visible, end is not lost, and the settled status arrives without the response', async () => {
        const before = requests.length;
        let release; gate = new Promise(r => { release = r; });
        try {
          // Step 3 moved the session to an unused model; the new research needs
          // the registered one back before it can reach the held provider call.
          assert.equal((await api(`/api/sessions/${session.id}`, { modelId }, 'PATCH')).status, 200);
          const created = await api(`/api/sessions/${session.id}/idea-tree/research`, { content: '/idea-tree Synthetic stop semantics', settings: { explorationIntensity: 'quick', maxNodes: 2, maxDepth: 1, maxTokens: 600000 } });
          assert.equal(created.status, 200, JSON.stringify(created.body));
          const held = created.body.research;
          await until(() => requests.length > before);
          const pausing = await api(`/api/sessions/${session.id}/idea-tree/research`, { operation: 'pause', researchId: held.id });
          assert.equal(pausing.status, 200);
          assert.equal(pausing.body.research.status, 'pausing');
          assert.equal(pausing.body.research.pendingStop, 'pause');
          assert.equal(pausing.body.research.stopPollMs, 250);
          // `end` queued behind the pause must not be lost to an intermediate paused state.
          const ending = await api(`/api/sessions/${session.id}/idea-tree/research`, { operation: 'end', researchId: held.id });
          // Over HTTP the two commands are separate requests, so the engine's
          // 250 ms stop poll can settle the pause before `end` arrives. The
          // cross-process path deliberately does not pin that intermediate
          // answer: it is either `pausing` with the end still queued, or the end
          // already won and answered `ended`. Any other answer (a lost end
          // leaving `paused`, for example) still fails below.
          assert.ok(['pausing', 'ended'].includes(ending.body.research.status), `unexpected end answer: ${JSON.stringify(ending.body.research)}`);
          if (ending.body.research.status === 'pausing') assert.equal(ending.body.research.pendingStop, 'end');
          const settled = await until(async () => {
            const r = await api(`/api/sessions/${session.id}/idea-tree/research`, { operation: 'get', researchId: held.id });
            return r.body.research.status === 'ended' ? r.body.research : null;
          }, 5000);
          assert.equal(settled.reason, 'Ended by user');
          assert.equal(settled.pendingStop ?? null, null);
          assert.equal(requests.length, before + 1, 'the held call is abandoned instead of retried or awaited');
          return 'Ended by user and dropped its queued mark while the provider response was still held';
        } finally { release(); }
      });
      await step(`4. Check ${apiProtocol} research isolation and ended lifecycle`, 'API user token cannot buy run completions; completed research never auto-resumes', async () => {
        const before = requests.length;
        const denied = await api(`/internal/evolve-llm/${research.id}/v1/chat/completions`, { messages: [{ role: 'user', content: 'synthetic unauthorized' }] }); assert.equal(denied.status, 401);
        const resumed = await api(`/api/sessions/${session.id}/idea-tree/research`, { operation: 'continue', researchId: research.id }); assert.equal(resumed.status, 400); assert.match(resumed.body.error, /not resumable/);
        assert.equal(requests.length, before); return 'Run token boundary and manual lifecycle preserved';
      });
    }
    outcome = 'PASS';
  } finally {
    for (const state of [...children].reverse()) {
      if (!state.closed) {
        state.child.kill('SIGTERM');
        await until(() => state.closed, 5000).catch(async () => { state.child.kill('SIGKILL'); await until(() => state.closed, 5000); });
      }
    }
    provider.closeAllConnections(); await new Promise(r => provider.close(r));
    for (const state of children) await writeFile(resolve(root, `${state.name}.log`), state.log);
    await writeFile(resolve(root, 'steps.json'), JSON.stringify({ sha, outcome, steps, requests, paidRequests: 0 }, null, 2));
    await writeFile(resolve(root, 'report.md'), `# Public IdeaTree native-family journey: ${outcome}\n\nSHA: ${sha}\nProvider responses: ${responseFormat}\nAPI: ${origin}\nSidecar: ${sidecarOrigin}\nNo Runner/full stack or paid providers.\n\n${steps.map(s => `- ${s.name}: ${s.status}\n  Expected: ${s.expected}\n  Actual: ${s.actual}`).join('\n')}\n`);
    console.log(JSON.stringify({ sha, outcome, report: resolve(root, 'report.md') }));
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await runIdeaResearchProtocolJourney();
