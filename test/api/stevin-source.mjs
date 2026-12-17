// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
/** E2E-META
 * Purpose: a researcher's Agent reads a page of a local Stevin, is refused work Stevin does not allow, is denied by the user, and relays that Stevin is not running.
 * Steps: owned API with the committed `stevin` MCP server entry; owned fake stevin-mcp and scripted model; enable the source for one Session; four turns through permission decisions; stop the fake; one more turn.
 * Environment: immutable compiled Native API, fresh data, own extensions file holding only the repository's `stevin` entry, three ephemeral loopback ports, the gateway Python environment.
 * Type: mocked. The bundled stdio bridge is real; Stevin and the model are owned loopback fixtures. No real Stevin, model, Runner or memory graph.
 * Credentials: generated own API token and a synthetic Stevin token only; redact all evidence.
 * CostSideEffects: create/delete exact own model/Project fixtures, restore own defaults, stop owned processes. No cost.
 * Run: E2E_STEVIN_SOURCE_ISOLATED=1 node test/api/stevin-source.mjs
 * Boundary: the Agent path from Session enablement through permission, broker, bridge and normalized result; no Lean kernel, no signature, no browser layout.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startStubModel } from '../contract/stub-model.mjs';

const directory = resolve('.tmp', 'stevin-source-stack-' + randomUUID());
await mkdir(directory, { recursive: true });
const startedAt = new Date().toISOString(), token = 'owned-api-' + randomUUID(), key = 'synthetic-stevin-' + randomUUID();
const steps = [], requests = [], stevinCalls = [];
const redact = (value) => [token, key].reduce((text, secret) => text.replaceAll(secret, '[owned-secret]'), String(value));
let outcome = 'BLOCKED', sha, origin, stevinOrigin, product, stevin, stub, project, session, model, baseline, logs = '';
class Blocked extends Error {}

const PAGE = 'http://127.0.0.1:8765/?board=number-theory&page=2';
const LEAN = 'import Mathlib\n\nnamespace Page\n\ntheorem claim_add_zero : ∀ n : ℕ, n + 0 = n := by sorry\n\nend Page\n';
const row = (ref, more = {}) => ({
  id: 'stevin:number-theory/2/' + ref, type: 'stevin.row', board: 'number-theory', page: '2', ref, claimId: 'c-' + ref, kind: 'claim',
  text: 'For every natural number $n$, $n + 0 = n$.', marks: ['open'], smallPrint: 'no evidence yet', complete: true,
  writtenBy: 'program:sciencediscovery', statement: null, signer: null, verbs: ['formalise', 'prove'], running: [], failed: null, seq: 41, url: PAGE, ...more,
});
const rows = [
  row('c1', { marks: ['proved'], writtenBy: 'mathematician', signer: 'A. Mathematician',
    statement: { id: 'st-1', theorem: 'claim_add_zero', lean: LEAN, readback: 'For every natural number n, n + 0 = n.', signed: true } }),
  row('c2', { text: 'Every even natural number greater than 2 is the sum of two primes.' }),
];
const NOT_SIGNED = 'the statement is not signed: the mathematician reads it back and signs it on the page before any proof search';
/** What the owned Stevin answers to each tool: a result, or a refusal in Stevin's words. */
const answers = {
  stevin_status: () => ({ data: { commit: 'owned', kernel: { available: true }, money: { dailyUsd: 10, spentTodayUsd: 0 }, hold: null } }),
  page_read: () => ({ data: { board: 'number-theory', page: '2', seq: 41, url: PAGE, kind: 'research', rows } }),
  row_request: () => ({ data: { error: NOT_SIGNED, status: 409, url: PAGE }, refused: true }),
};

async function listen(server) { await new Promise((done) => server.listen(0, '127.0.0.1', done)); return server.address().port; }
async function api(path, body, method = body === undefined ? 'GET' : 'POST', expected = body === undefined ? 200 : 201) {
  const response = await fetch(origin + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(20000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'Idempotency-Key': randomUUID() },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const value = await response.json();
  requests.push({ method, path, status: response.status, code: value.code });
  assert.equal(response.status, expected, path + ': ' + (value.code ?? value.error ?? response.status));
  assert.ok(!JSON.stringify(value).includes(key), 'The synthetic Stevin token escaped a public response');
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
const invocations = () => api('/api/sessions/' + session.id + '/mcp/invocations');
/** One user turn: send it, answer the permission card when one is expected, wait for the run's end. */
async function turn(content, decision) {
  const run = await api('/api/sessions/' + session.id + '/runs', { content });
  let asked;
  if (decision) {
    asked = (await until(() => api('/api/permission-requests?sessionId=' + session.id),
      (list) => list.some((request) => request.state === 'pending'), 'the permission card')).find((request) => request.state === 'pending');
    await api('/api/permission-requests/' + asked.id + '/decision', { decision }, 'POST', 200);
  }
  const settled = await until(() => api('/api/sessions/' + session.id + '/runs/' + run.id),
    (value) => ['completed', 'failed', 'cancelled', 'interrupted'].includes(value.status), 'the run to end', 120000);
  assert.equal(settled.status, 'completed', redact(settled.error ?? ''));
  return asked;
}
/** The text of the last tool result the model was given. */
const lastToolResult = () => String(stub.lastMessages().findLast((message) => message.role === 'tool')?.content ?? '');
const offered = (name) => stub.requests.filter((request) => request.route === 'main').map((request) => request.toolNames.includes(name));

try {
  await step('1. Start the product with the committed Stevin server entry, an owned Stevin and an owned model', async () => {
    if (process.env.E2E_STEVIN_SOURCE_ISOLATED !== '1') throw new Blocked('Explicit owned isolation required');
    sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    if (execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' }).trim()) throw new Blocked('Commit candidate first');
    const python = [process.env.SCIENCE_AGENT_GATEWAY_PYTHON_PATH, resolve('.sciencediscovery-data/envs/gateway/bin/python'), resolve('services/gateway/.venv/bin/python')]
      .find((candidate) => candidate && existsSync(candidate));
    if (!python) throw new Blocked('The gateway Python environment is missing: run ./scripts/start-stack.sh --mode local once, or uv sync in services/gateway');
    const committed = JSON.parse(await readFile('extensions_config.json', 'utf8')).mcpServers.stevin;
    assert.ok(committed, 'extensions_config.json declares no stevin server');
    const extensions = resolve(directory, 'extensions.json');
    await writeFile(extensions, JSON.stringify({ mcpServers: { stevin: committed } }));

    stevin = createServer(async (request, response) => {
      let raw = ''; for await (const part of request) raw += part;
      let rpc; try { rpc = JSON.parse(raw); } catch {}
      const authorized = request.headers.authorization === 'Bearer ' + key;
      stevinCalls.push({ httpMethod: request.method, path: request.url, tool: rpc?.params?.name, arguments: rpc?.params?.arguments,
        authorized, client: request.headers['x-stevin-client'], protocol: request.headers['mcp-protocol-version'] });
      const send = (status, value) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
      if (!authorized) return send(401, { error: 'this service belongs to another installation' });
      if (request.method !== 'POST' || request.url !== '/mcp' || rpc?.method !== 'tools/call') return send(404, { error: 'unexpected owned fixture operation' });
      const answer = answers[rpc.params.name]?.(rpc.params.arguments);
      if (!answer) return send(200, { jsonrpc: '2.0', id: rpc.id, error: { code: -32602, message: 'Unknown tool: ' + rpc.params.name } });
      send(200, { jsonrpc: '2.0', id: rpc.id, result: { resultType: 'complete', content: [{ type: 'text', text: JSON.stringify(answer.data) }], structuredContent: answer.data, isError: Boolean(answer.refused) } });
    });
    stevinOrigin = 'http://127.0.0.1:' + await listen(stevin);
    stub = await startStubModel({ main: [
      { tool: 'mcp__stevin__page_read', arguments: { board: 'number-theory', page: '2' } },
      { text: 'Row c1 is proved; row c2 is open.' },
      { tool: 'tool_search', arguments: { query: 'select:mcp__stevin__row_request' } },
      { tool: 'mcp__stevin__row_request', arguments: { board: 'number-theory', page: '2', row: 'c2', verb: 'prove' } },
      { text: 'Stevin wants the statement signed on its page first.' },
      { tool: 'mcp__stevin__page_read', arguments: { board: 'number-theory', page: '2' } },
      { text: 'You did not allow me to read the page.' },
      { tool: 'mcp__stevin__stevin_status', arguments: {} },
      { text: 'Stevin is not running; start it with ./stevinctl start in Stevin\'s checkout.' },
    ] });

    const reservation = createServer(), port = await listen(reservation);
    await new Promise((done) => reservation.close(done));
    origin = 'http://127.0.0.1:' + port;
    const env = { ...process.env, SCIENCE_AGENT_PORT: String(port), SCIENCE_AGENT_AUTH_TOKEN: token,
      SCIENCE_DISCOVERY_DATA_DIR: resolve(directory, 'data'), SCIENCE_AGENT_DATA_DIR: resolve(directory, 'data'),
      SCIENCE_AGENT_SAMPLE_SESSION: '0', SCIENCE_AGENT_EXECUTOR: 'native', SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE: '0',
      SCIENCE_AGENT_MEMORY_GRAPH_URL: 'http://127.0.0.1:1', SCIENCE_AGENT_RUNNER_URL: 'http://127.0.0.1:1',
      SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH: extensions, SCIENCE_AGENT_GATEWAY_PYTHON_PATH: python,
      SCIENCE_AGENT_STEVIN_URL: stevinOrigin + '/mcp', SCIENCE_AGENT_STEVIN_TOKEN: key };
    for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) env[name] = '';
    product = spawn(process.execPath, ['services/api/dist/server.js'], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [product.stdout, product.stderr]) stream.on('data', (data) => { logs += redact(data); });
    let ready = false; const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      if (product.exitCode !== null) throw new Blocked('Owned API exited');
      try { await api('/health'); ready = true; break; } catch {}
      await new Promise((done) => setTimeout(done, 200));
    }
    if (!ready) throw new Blocked('Owned API did not become ready');
    baseline = await api('/api/settings');
    model = await api('/api/models', { vision: false, apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: 'Owned Stevin journey model' });
    project = await api('/api/projects', { name: 'Stevin source ' + randomUUID() });
    session = await api('/api/projects/' + project.id + '/sessions', { title: 'Owned Stevin source' });
  });
  outcome = 'FAIL';

  await step('2. Stevin is a listed source with its sixteen tools, and off until the Session enables it', async () => {
    const source = await until(() => api('/api/mcp/sources/stevin'), (value) => value.status.status === 'ready', 'the Stevin source to be ready', 45000);
    assert.equal(source.manifest.displayName, 'Stevin');
    assert.equal(source.manifest.enabledByDefault, false);
    assert.equal(source.status.availableTools.length, 16);
    assert.deepEqual(source.status.missingTools, []);
    assert.ok(!(baseline.effective.enabledConnectorIds ?? []).includes('stevin'));
    const path = '/api/sessions/' + session.id + '/settings';
    const settings = await api(path);
    await api(path, { ...settings.overrides, enabledConnectorIds: ['stevin'], modelId: model.id }, 'PUT', 200);
    assert.deepEqual((await api(path)).effective.enabledConnectorIds, ['stevin']);
    // Listing a source and enabling it start no work in Stevin.
    assert.equal(stevinCalls.length, 0);
  });

  await step('3. Allowed once, the Agent reads a page: rows arrive as records cited by Stevin\'s own ids', async () => {
    const asked = await turn('Read page number-theory/2 in Stevin and say which rows are proved.', 'allow_once');
    assert.equal(asked.action, 'connector');
    assert.equal(asked.resource, 'stevin:page_read');
    assert.equal(asked.summary, 'Read the rows of Stevin\'s page number-theory/2');
    assert.deepEqual(offered('mcp__stevin__page_read').slice(0, 2), [true, true]);
    const call = stevinCalls.at(-1);
    assert.deepEqual({ tool: call.tool, arguments: call.arguments, authorized: call.authorized, client: call.client },
      { tool: 'page_read', arguments: { board: 'number-theory', page: '2' }, authorized: true, client: 'sciencediscovery' });
    const invocation = (await invocations()).at(-1);
    assert.deepEqual({ sourceId: invocation.sourceId, toolId: invocation.toolId, status: invocation.status, resultCount: invocation.resultCount, cacheHit: invocation.cache.hit },
      { sourceId: 'stevin', toolId: 'page_read', status: 'succeeded', resultCount: 2, cacheHit: false });
    const seen = lastToolResult();
    for (const expected of ['number-theory/2/c1', 'stevin:number-theory/2/c1', 'proved; statement signed by A. Mathematician; read at seq 41', 'claim_add_zero', 'number-theory/2/c2']) {
      assert.ok(seen.includes(expected), 'the model was not shown: ' + expected);
    }
    assert.ok(!seen.includes(key));
  });

  await step('4. A tool that starts work is found by name, asks by its verb, and Stevin\'s refusal reaches the Agent in Stevin\'s words', async () => {
    const before = stevinCalls.length;
    const asked = await turn('Ask Stevin to prove row c2 of number-theory/2.', 'allow_once');
    assert.equal(asked.resource, 'stevin:row_request.prove');
    assert.match(asked.summary, /Start Stevin's prove on row c2 of number-theory\/2, on Stevin's own model key and daily limit/);
    const [beforeSearch, afterSearch] = offered('mcp__stevin__row_request').slice(2, 4);
    assert.deepEqual([beforeSearch, afterSearch], [false, true]);
    assert.equal(stevinCalls.length, before + 1);
    const invocation = (await invocations()).at(-1);
    assert.equal(invocation.toolId, 'row_request');
    assert.equal(invocation.status, 'failed');
    assert.equal(invocation.error.message, 'Stevin: ' + NOT_SIGNED + ' (page: ' + PAGE + ')');
    assert.ok(lastToolResult().includes(NOT_SIGNED));
    assert.equal((await api('/api/mcp/sources/stevin/status')).status, 'ready');
  });

  await step('5. Denied, the call never reaches Stevin and the Session stays usable', async () => {
    const before = stevinCalls.length;
    const asked = await turn('Read page number-theory/2 in Stevin again.', 'deny');
    assert.equal(asked.resource, 'stevin:page_read');
    assert.equal(stevinCalls.length, before);
    const invocation = (await invocations()).at(-1);
    assert.deepEqual({ toolId: invocation.toolId, status: invocation.status, code: invocation.error.code },
      { toolId: 'page_read', status: 'failed', code: 'PERMISSION_DENIED' });
  });

  await step('6. With Stevin stopped, the Agent is told in one sentence how to start it, and the source is not marked broken', async () => {
    await new Promise((done) => { stevin.close(done); stevin.closeAllConnections(); });
    stevin = undefined;
    await turn('Is Stevin running? Check its status.', 'allow_once');
    const sentence = 'Stevin is not running at ' + stevinOrigin + "/mcp; start it with ./stevinctl start in Stevin's checkout, which starts its MCP server too";
    const invocation = (await invocations()).at(-1);
    assert.equal(invocation.toolId, 'stevin_status');
    assert.equal(invocation.status, 'failed');
    assert.equal(invocation.error.message, sentence);
    assert.ok(lastToolResult().includes(sentence));
    assert.ok(!/Traceback|ConnectError|httpx/.test(lastToolResult()));
    const status = await api('/api/mcp/sources/stevin/status');
    assert.equal(status.status, 'ready');
    assert.equal(status.availableTools.length, 16);
    assert.deepEqual(stub.remaining(), { main: 0, subagent: 0 });
  });
  outcome = 'PASS';
} catch (error) { outcome = error instanceof Blocked ? 'BLOCKED' : 'FAIL'; process.exitCode = 1; }
finally {
  try {
    if (baseline) await api('/api/settings', baseline.overrides, 'PUT', 200);
    if (project) await api('/api/projects/' + project.id, { confirmationId: project.id }, 'DELETE', 200);
    if (model) await api('/api/models/' + model.id, undefined, 'DELETE', 200);
  } catch { outcome = 'FAIL'; process.exitCode = 1; steps.push({ name: 'Restore/delete exact owned fixtures', status: 'FAIL' }); }
  if (product && product.exitCode === null && product.signalCode === null) {
    product.kill();
    await Promise.race([new Promise((done) => product.once('exit', done)), new Promise((done) => setTimeout(done, 5000))]);
  }
  if (product && product.exitCode === null && product.signalCode === null) { outcome = 'FAIL'; process.exitCode = 1; }
  if (stevin) await new Promise((done) => { stevin.close(done); stevin.closeAllConnections(); });
  await stub?.stop();
  await writeFile(resolve(directory, 'startup.log'), logs);
  await writeFile(resolve(directory, 'report.json'), JSON.stringify({
    outcome, sha, startedAt, endedAt: new Date().toISOString(), origin, stevinOrigin,
    config: { executor: 'native', extensions: 'own file with the committed stevin entry', runner: 'deliberately unavailable', memoryGraph: false, realStevin: false, realModels: false },
    ownedFixtures: { projectId: project?.id, sessionId: session?.id, modelId: model?.id },
    steps, requests, stevinCalls, modelRequests: stub?.requests.map((request) => ({ route: request.route, step: request.step, stevinTools: request.toolNames?.filter((name) => name.startsWith('mcp__stevin__')) })),
    boundary: 'The bundled bridge is real; Stevin and the model are owned fixtures. No Lean kernel, signature, memory graph, Runner or browser evidence.',
    serverExit: { code: product?.exitCode, signal: product?.signalCode, pid: product?.pid },
  }, null, 2));
  await writeFile(resolve(directory, 'report.md'), `# Stevin source: ${outcome}\n\nCommit: ${sha ?? 'unknown'}\n\n${steps.map((item) => '- ' + item.name + ': ' + item.status + (item.error ? ' — ' + item.error : '')).join('\n')}\n`);
  console.log(JSON.stringify({ outcome, sha, report: resolve(directory, 'report.md') }));
}
