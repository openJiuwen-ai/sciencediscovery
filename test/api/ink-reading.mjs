// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
/** E2E-META
 * Purpose: a researcher draws a formula on the sketchpad and has it read, has an attached photo read the same way, is refused a model that does not read images, and is told plainly where reading is not installed.
 * Steps: owned API with a stand-in reading library; check the reader is available; refuse a text-only model; read strokes; upload a PNG and read it; check the spend and that the Session still answers a turn; restart the API with the library hidden and see the refusal.
 * Environment: immutable compiled product API with the in-process fake JiuwenSwarm adapter, fresh data, ephemeral loopback ports, the gateway Python environment, test/fixtures/stevin-ink-standin first on PYTHONPATH (test/fixtures/stevin-ink-absent for the last step).
 * Type: mocked. The ink worker, its loopback grant and the API routes are real; the reading library is a stand-in that makes one real chat-completions call with an image; the vision model and the chat model are owned loopback stubs. No real model, library, Runner or memory graph.
 * Credentials: generated own API token and synthetic model keys only; redact all evidence.
 * CostSideEffects: create/delete exact own model/Project fixtures, stop owned processes. No cost.
 * Run: E2E_INK_READING_ISOLATED=1 node test/api/ink-reading.mjs  (E2E_API_ENTRY names another compiled server.js)
 * Boundary: the API path from the pad's request through the worker, the grant and the model to the reading and the usage ledger; no browser layout, no recognition quality.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { delimiter, resolve } from 'node:path';
import { startStubModel } from '../contract/stub-model.mjs';
import { startFakeSwarmAdapter } from '../../services/api/dist/testing/fake-swarm-adapter.fixture.js';

const directory = resolve('.tmp', 'ink-reading-' + randomUUID());
await mkdir(directory, { recursive: true });
const startedAt = new Date().toISOString(), token = 'owned-api-' + randomUUID(), visionKey = 'synthetic-vision-' + randomUUID();
const steps = [], requests = [], visionCalls = [];
const redact = (value) => [token, visionKey].reduce((text, secret) => text.replaceAll(secret, '[owned-secret]'), String(value));
let outcome = 'BLOCKED', sha, origin, product, vision, stub, adapter, project, session, textModel, visionModel, chatModel, python, logs = '';
class Blocked extends Error {}

const READ_ANSWER = '$\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}$';
// A 1x1 PNG, as a photo the person attached.
const PHOTO = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const stroke = (id, y) => ({ id, pointerId: 1, pointerType: 'pen', t0: Date.now(),
  points: [[10, y, 0.4, 0, 0, 0], [30, y + 2, 0.6, 0, 0, 12], [60, y + 1, 0.5, 0, 0, 25]] });

async function listen(server) { await new Promise((done) => server.listen(0, '127.0.0.1', done)); return server.address().port; }
async function call(path, body, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(origin + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(150000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'Idempotency-Key': randomUUID() },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const value = await response.json();
  requests.push({ method, path, status: response.status, code: value.code });
  assert.ok(!JSON.stringify(value).includes(visionKey), 'The provider key escaped a public response');
  return { status: response.status, value };
}
async function api(path, body, method, expected = body === undefined ? 200 : 201) {
  const { status, value } = await call(path, body, method);
  assert.equal(status, expected, path + ': ' + (value.code ?? value.error ?? status));
  return value;
}
async function step(name, work) {
  try { await work(); steps.push({ name, status: 'PASS' }); }
  catch (error) { steps.push({ name, status: error instanceof Blocked ? 'BLOCKED' : 'FAIL', error: redact(error.message) }); throw error; }
}
async function until(read, accept, what, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + what);
    await new Promise((done) => setTimeout(done, 200));
  }
}
async function startProduct(withLibrary) {
  const reservation = createServer(), port = await listen(reservation);
  await new Promise((done) => reservation.close(done));
  origin = 'http://127.0.0.1:' + port;
  // stevin-ink is a dependency of the gateway, so its environment has the real library: the stand-in is put before it,
  // and without the library a package that refuses to import hides it.
  const pythonPath = [resolve(withLibrary ? 'test/fixtures/stevin-ink-standin' : 'test/fixtures/stevin-ink-absent'), resolve('services/gateway/src')].join(delimiter);
  const env = { ...process.env, SCIENCE_AGENT_PORT: String(port), SCIENCE_AGENT_AUTH_TOKEN: token,
    SCIENCE_DISCOVERY_DATA_DIR: resolve(directory, 'data'), SCIENCE_AGENT_DATA_DIR: resolve(directory, 'data'),
    SCIENCE_AGENT_SAMPLE_SESSION: '0', SCIENCE_AGENT_EXECUTOR: 'jiuwenswarm', SCIENCE_AGENT_ADAPTER_URL: adapter.url,
    SCIENCE_AGENT_JIUWENSWARM_TOOLS: 'ours', SCIENCE_AGENT_JIUWENSWARM_SKILLS: 'ours', SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS: 'task',
    SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE: '0',
    SCIENCE_AGENT_MEMORY_GRAPH_URL: 'http://127.0.0.1:1', SCIENCE_AGENT_RUNNER_URL: 'http://127.0.0.1:1',
    SCIENCE_AGENT_GATEWAY_PYTHON_PATH: python, PYTHONPATH: pythonPath };
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) env[name] = '';
  product = spawn(process.execPath, [process.env.E2E_API_ENTRY || 'services/api/dist/server.js'], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [product.stdout, product.stderr]) stream.on('data', (data) => { logs += redact(data); });
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    if (product.exitCode !== null) throw new Blocked('Owned API exited');
    try { await api('/health'); return; } catch {}
    await new Promise((done) => setTimeout(done, 200));
  }
  throw new Blocked('Owned API did not become ready');
}
async function stopProduct() {
  if (product && product.exitCode === null && product.signalCode === null) {
    product.kill();
    await Promise.race([new Promise((done) => product.once('exit', done)), new Promise((done) => setTimeout(done, 5000))]);
  }
}
const read = (body) => call('/api/sessions/' + session.id + '/ink/read', body);

try {
  await step('1. Start the product with the stand-in reading library, an owned vision model and an owned chat model', async () => {
    if (process.env.E2E_INK_READING_ISOLATED !== '1') throw new Blocked('Explicit owned isolation required');
    sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    if (execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' }).trim()) throw new Blocked('Commit candidate first');
    python = [process.env.SCIENCE_AGENT_GATEWAY_PYTHON_PATH, resolve('.sciencediscovery-data/envs/gateway/bin/python'), resolve('services/gateway/.venv/bin/python')]
      .find((candidate) => candidate && existsSync(candidate));
    if (!python) throw new Blocked('The gateway Python environment is missing: run ./scripts/start-stack.sh --mode local once, or uv sync in services/gateway');
    vision = createServer(async (request, response) => {
      let raw = ''; for await (const part of request) raw += part;
      const body = JSON.parse(raw);
      const parts = body.messages?.[0]?.content ?? [];
      const image = parts.find((part) => part.type === 'image_url')?.image_url?.url ?? '';
      visionCalls.push({ authorized: request.headers.authorization === 'Bearer ' + visionKey, model: body.model, parts: parts.map((part) => part.type),
        prompt: parts.find((part) => part.type === 'text')?.text, imageBytes: Buffer.from(image.split(',')[1] ?? '', 'base64').length,
        photo: image.endsWith(PHOTO.toString('base64')) });
      const content = READ_ANSWER;
      if (body.stream) {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: null, index: 0 }], created: 1, id: 'v', model: body.model, object: 'chat.completion.chunk' }) + '\n\n');
        response.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop', index: 0 }], created: 1, id: 'v', model: body.model, object: 'chat.completion.chunk', usage: { completion_tokens: 12, prompt_tokens: 300, total_tokens: 312 } }) + '\n\n');
        return response.end('data: [DONE]\n\n');
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ message: { content } }], usage: { completion_tokens: 12, prompt_tokens: 300, total_tokens: 312 } }));
    });
    const visionOrigin = 'http://127.0.0.1:' + await listen(vision) + '/v1';
    stub = await startStubModel({ main: [{ text: 'The sum of the first n integers is n(n+1)/2.' }] });
    adapter = await startFakeSwarmAdapter();
    await startProduct(true);
    textModel = await api('/api/models', { vision: false, apiToken: 'synthetic-text', baseUrl: 'http://127.0.0.1:1/v1', model: 'text-only', name: 'Owned text-only model' });
    visionModel = await api('/api/models', { vision: true, apiToken: visionKey, baseUrl: visionOrigin, model: 'owned-vision', name: 'Owned vision model' });
    chatModel = await api('/api/models', { vision: false, apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: 'Owned chat model' });
    project = await api('/api/projects', { name: 'Ink reading ' + randomUUID() });
    session = await api('/api/projects/' + project.id + '/sessions', { title: 'Owned ink reading', modelId: chatModel.id });
  });
  outcome = 'FAIL';

  await step('2. The reader says it is available and offers the mathematics profile', async () => {
    const status = await api('/api/ink');
    assert.equal(status.available, true);
    assert.deepEqual(status.profiles.map((profile) => profile.id), ['mathematics']);
  });

  await step('3. A model that does not read images is refused in a sentence, before any model is called', async () => {
    const refused = await read({ modelId: textModel.id, source: { kind: 'strokes', strokes: [stroke('s1', 20)] } });
    assert.equal(refused.status, 409);
    assert.equal(refused.value.code, 'INK_MODEL_NOT_VISION');
    assert.match(refused.value.error, /Owned text-only model is not marked as reading images/);
    assert.equal(visionCalls.length, 0);
  });

  await step('4. Strokes are read by the vision model through the grant; the items come back in the same call when asked', async () => {
    const reading = await read({ items: true, modelId: visionModel.id, profile: 'mathematics', source: { kind: 'strokes', strokes: [stroke('s1', 20), stroke('s2', 60)] } });
    assert.equal(reading.status, 200, reading.value.error);
    assert.deepEqual({ ok: reading.value.ok, kind: reading.value.kind, text: reading.value.text, model: reading.value.modelName, profile: reading.value.profile },
      { ok: true, kind: 'expression', text: READ_ANSWER, model: 'Owned vision model', profile: 'mathematics' });
    assert.deepEqual(reading.value.items, [{ kind: 'claim', text: READ_ANSWER }]);
    assert.ok(reading.value.png);
    assert.deepEqual({ authorized: visionCalls[0].authorized, model: visionCalls[0].model, parts: visionCalls[0].parts, prompt: visionCalls[0].prompt },
      { authorized: true, model: 'owned-vision', parts: ['text', 'image_url'], prompt: 'Read 2 strokes as mathematics.' });
  });

  await step('5. An attached photo is uploaded and read the same way, by its place in the workspace', async () => {
    const form = new FormData(); form.append('files', new Blob([PHOTO], { type: 'image/png' }), 'blackboard.png');
    const uploaded = await fetch(origin + '/api/sessions/' + session.id + '/workspace/upload?conflict=rename', { method: 'POST', headers: { authorization: 'Bearer ' + token }, body: form });
    assert.equal(uploaded.status, 201);
    const path = (await uploaded.json()).uploaded[0].path;
    const reading = await read({ modelId: visionModel.id, source: { kind: 'workspace-file', path } });
    assert.equal(reading.status, 200, reading.value.error);
    assert.equal(reading.value.text, READ_ANSWER);
    assert.equal(visionCalls.at(-1).photo, true, 'the model was shown the uploaded photo');
    const escape = await read({ modelId: visionModel.id, source: { kind: 'workspace-file', path: '../../catalog.png' } });
    assert.equal(escape.status, 400);
  });

  await step('6. The spend is the Session\'s, and the Session still answers a turn', async () => {
    const usage = await api('/api/sessions/' + session.id + '/usage');
    assert.ok(JSON.stringify(usage).includes('Owned vision model'), 'the reading\'s model appears in the Session\'s usage');
    const run = await api('/api/sessions/' + session.id + '/runs', { content: 'What is the sum I just drew? ' + READ_ANSWER });
    const settled = await until(() => api('/api/sessions/' + session.id + '/runs/' + run.id),
      (value) => ['completed', 'failed', 'cancelled', 'interrupted'].includes(value.status), 'the run to end', 120000);
    assert.equal(settled.status, 'completed', redact(settled.error ?? ''));
  });

  await step('7. With the library hidden the reader says it is not installed, and a reading is refused with that sentence', async () => {
    await stopProduct();
    await startProduct(false);
    const status = await api('/api/ink');
    assert.equal(status.available, false);
    assert.match(status.why, /not installed/);
    const refused = await read({ modelId: visionModel.id, source: { kind: 'strokes', strokes: [stroke('s1', 20)] } });
    assert.equal(refused.status, 503);
    assert.equal(refused.value.code, 'INK_UNAVAILABLE');
    assert.match(refused.value.error, /not installed/);
  });
  outcome = 'PASS';
} catch (error) { outcome = error instanceof Blocked ? 'BLOCKED' : 'FAIL'; process.exitCode = 1; }
finally {
  try {
    if (product && product.exitCode === null) {
      if (project) await api('/api/projects/' + project.id, { confirmationId: project.id }, 'DELETE', 200);
      for (const model of [textModel, visionModel, chatModel]) if (model) await api('/api/models/' + model.id, undefined, 'DELETE', 200);
    }
  } catch { outcome = 'FAIL'; process.exitCode = 1; steps.push({ name: 'Delete exact owned fixtures', status: 'FAIL' }); }
  await stopProduct();
  if (product && product.exitCode === null && product.signalCode === null) { outcome = 'FAIL'; process.exitCode = 1; }
  if (vision) await new Promise((done) => { vision.close(done); vision.closeAllConnections(); });
  await adapter?.close();
  await stub?.stop();
  await writeFile(resolve(directory, 'startup.log'), logs);
  await writeFile(resolve(directory, 'report.json'), JSON.stringify({
    outcome, sha, startedAt, endedAt: new Date().toISOString(), origin,
    config: { executor: 'jiuwenswarm', readingLibrary: 'test/fixtures/stevin-ink-standin', runner: 'deliberately unavailable', memoryGraph: false, realModels: false },
    ownedFixtures: { projectId: project?.id, sessionId: session?.id, models: [textModel?.id, visionModel?.id, chatModel?.id] },
    steps, requests, visionCalls,
    boundary: 'The worker, the grant and the routes are real, and the Session turn runs on the fake JiuwenSwarm adapter; the reading library is a stand-in and the models are owned stubs. No recognition quality, no browser evidence.',
    serverExit: { code: product?.exitCode, signal: product?.signalCode, pid: product?.pid },
  }, null, 2));
  await writeFile(resolve(directory, 'report.md'), `# Ink reading: ${outcome}\n\nCommit: ${sha ?? 'unknown'}\n\n${steps.map((item) => '- ' + item.name + ': ' + item.status + (item.error ? ' — ' + item.error : '')).join('\n')}\n`);
  console.log(JSON.stringify({ outcome, sha, report: resolve(directory, 'report.md') }));
}
