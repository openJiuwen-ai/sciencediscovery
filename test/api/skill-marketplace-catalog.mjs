// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
/** E2E-META
 * Purpose: a user opens the Skill marketplace and sees what the Skill hub lists, with each entry's state on this machine, even after the hub goes away or the app restarts.
 * Steps: owned hub fixture; read the catalog once; read it again from the cache; read one entry's document; stop the hub and read the last good catalog; restart the product and read the catalog from disk; anonymous and unreadable answers are refused.
 * Environment: immutable compiled Native API, fresh data directory, two ephemeral loopback ports, no model/Runner.
 * Type: owned loopback hub only; nothing leaves the machine. No real hub, model, WebSearch or Runner.
 * LLM: none
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none — the product's only outbound request goes to the owned hub fixture.
 * Credentials: generated own API token only; redacted from all evidence.
 * CostSideEffects: writes only inside the owned data directory; stops the owned API and hub.
 * Run: E2E_SKILL_MARKETPLACE_ISOLATED=1 node test/api/skill-marketplace-catalog.mjs
 * Boundary: the marketplace's read paths against the product's own HTTP surface. Installing a Skill, the desktop view and a real hub are not exercised here.
 */
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';

const directory = resolve('.tmp', 'skill-marketplace-catalog-' + randomUUID());
await mkdir(directory, {recursive: true});
const token = 'owned-api-' + randomUUID();
const steps = [], requests = [], hubRequests = [];
const redact = (value) => String(value).replaceAll(token, '[owned-secret]');
let outcome = 'BLOCKED', sha, origin, port, product, hub, hubServing = true, hubAnswer;
let logs = '';
class Blocked extends Error {}

// The hub as its API describes it: three Skills, one of which this app already ships.
const ABALIGN = 'biology/bioinformatics/abalign';
const ASTROPY = 'astronomy/astronomical_analysis/astropy';
const digest = (character) => character.repeat(64);
const catalogAnswer = () => ({
  code: 200, message: 'ok',
  data: {
    schemaVersion: 1, generatedAt: new Date().toISOString(), categories: {skill: []}, sources: {},
    assets: [
      { id: 'literature-searcher', kind: 'skill', name: 'literature-searcher', description: 'Ships with the app.', version: '1.0.0', download: {sha256: digest('0'), size: 900} },
      { kind: 'connector', id: 'pubmed', name: 'pubmed', download: {sha256: digest('0'), size: 1} },
      {
        id: ABALIGN, kind: 'skill', name: 'abalign', description: 'High-throughput MSA for antibody repertoires.', version: 'snapshot-20261125',
        source: 'mindscience', author: 'Yang Cao Lab', category: {domain: 'biology', subdomain: 'bioinformatics'},
        download: {sha256: digest('1'), size: 1859}, hardware: 'cpu', type: 'know-how',
        resources: [{path: 'references/usage.md', size: 120}],
      },
      {
        id: ASTROPY, kind: 'skill', name: 'astropy', description: 'Core astronomy data structures.', version: '1.0.0',
        category: {domain: 'astronomy', subdomain: 'astronomical_analysis'}, download: {sha256: digest('2'), size: 2400}, hardware: 'cpu-gpu', type: 'python-package',
      },
    ],
  },
});
hubAnswer = catalogAnswer();

async function listen(server) { await new Promise((done) => server.listen(0, '127.0.0.1', done)); return server.address().port; }

async function api(path, expected = 200, authorized = true) {
  const response = await fetch(origin + path, {
    method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: authorized ? {authorization: 'Bearer ' + token} : {},
  });
  const text = await response.text();
  const value = text ? JSON.parse(text) : undefined;
  requests.push({path, status: response.status, code: value?.code});
  assert.equal(response.status, expected, path + ': ' + (value?.code ?? response.status));
  assert.ok(!text.includes(token), 'Own token escaped public response');
  return value;
}

async function step(name, work) {
  try { await work(); steps.push({name, status: 'PASS'}); }
  catch (error) { steps.push({name, status: error instanceof Blocked ? 'BLOCKED' : 'FAIL', error: redact(error.message)}); throw error; }
}

/** Starts the compiled product with its own data directory and port, and waits for /health. */
async function startProduct() {
  const reservation = createServer();
  port = await listen(reservation);
  await new Promise((done) => reservation.close(done));
  origin = 'http://127.0.0.1:' + port;
  const env = {
    ...process.env, SCIENCE_AGENT_HOST: '127.0.0.1', SCIENCE_AGENT_PORT: String(port), SCIENCE_AGENT_AUTH_TOKEN: token,
    SCIENCE_DISCOVERY_DATA_DIR: resolve(directory, 'data'), SCIENCE_AGENT_DATA_DIR: resolve(directory, 'data'),
    SCIENCE_AGENT_SAMPLE_SESSION: '0', SCIENCE_AGENT_EXECUTOR: 'hyperbot',
    SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE: '0', SCIENCE_AGENT_MEMORY_GRAPH_URL: 'http://127.0.0.1:1',
    SCIENCE_AGENT_RUNNER_URL: 'http://127.0.0.1:1', SCIENCE_AGENT_SKILL_HUB_URL: 'http://127.0.0.1:' + hubPort,
  };
  // The owned hub is the only address this journey may contact.
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) env[key] = '';
  product = spawn(process.execPath, ['services/api/dist/server.js'], {env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
  for (const stream of [product.stdout, product.stderr]) stream.on('data', (data) => { logs += redact(data); });
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    if (product.exitCode !== null) throw new Blocked('Owned API exited');
    try { await fetch(origin + '/health', {signal: AbortSignal.timeout(2000)}); return; } catch {}
    await new Promise((done) => setTimeout(done, 200));
  }
  throw new Blocked('Owned API did not become ready');
}

async function stopProduct() {
  if (!product || product.exitCode !== null || product.signalCode !== null) return;
  product.kill();
  await Promise.race([new Promise((done) => product.once('exit', done)), new Promise((done) => setTimeout(done, 5000))]);
}

let hubPort;
try {
  await step('1. Start an owned hub and the immutable product against it', async () => {
    if (process.env.E2E_SKILL_MARKETPLACE_ISOLATED !== '1') throw new Blocked('Explicit owned isolation required');
    sha = execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();
    if (execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {encoding: 'utf8'}).trim()) throw new Blocked('Commit candidate first');
    hub = createServer((request, response) => {
      hubRequests.push({path: request.url, userAgent: request.headers['user-agent'] ?? null, authorization: request.headers.authorization ?? null});
      if (!hubServing) { request.socket.destroy(); return; }
      if (request.url === '/api/v1/catalog') {
        response.writeHead(200, {'content-type': 'application/json'});
        response.end(JSON.stringify(hubAnswer));
        return;
      }
      if (request.url === `/api/v1/assets/${encodeURIComponent(ABALIGN)}/readme?format=text`) {
        response.writeHead(200, {'content-type': 'text/markdown; charset=utf-8'});
        response.end('# Abalign\n\nAlign antibody repertoires.\n');
        return;
      }
      response.writeHead(404);
      response.end();
    });
    hubPort = await listen(hub);
    await startProduct();
    // Before anything else asks the hub: a caller without the token is refused
    // and the refusal never reaches the hub.
    const anonymous = await api('/api/skill-marketplace/catalog', 401, false);
    assert.equal(anonymous.error, 'Unauthorized');
    assert.deepEqual(hubRequests, []);
  });
  outcome = 'FAIL';
  let catalog, detail, lastGood;
  await step('2. Opening the marketplace lists the hub\'s Skills, without the one the app ships, each not installed', async () => {
    catalog = await api('/api/skill-marketplace/catalog');
    assert.equal(catalog.stale, false);
    assert.equal(catalog.refreshing, false);
    assert.match(catalog.snapshotId, /^[a-f0-9]{64}$/);
    // Listed by the hub's id, so the astronomy Skill comes before the biology one.
    assert.deepEqual(catalog.entries.map((entry) => entry.name), ['astropy', 'abalign']);
    assert.ok(catalog.entries.every((entry) => entry.installation.kind === 'not-installed'));
    const abalign = catalog.entries[1];
    assert.equal(abalign.download.sha256, digest('1'));
    assert.deepEqual(abalign.labels.domain, {en: 'Biology', zh: '生物学'});
    assert.deepEqual(catalog.entries[0].labels.hardware, {en: 'CPU + GPU', zh: 'CPU + GPU'});
    assert.deepEqual(hubRequests.map((request) => request.path), ['/api/v1/catalog']);
    assert.equal(hubRequests[0].userAgent, 'ScienceDiscovery-API');
    assert.equal(hubRequests[0].authorization, null);
    // The app's own Skill list is untouched by what the hub lists.
    assert.ok((await api('/api/skills')).some((skill) => skill.id === 'literature-searcher'));
    const cache = JSON.parse(await readFile(resolve(directory, 'data', 'skill-marketplace', 'catalog.json'), 'utf8'));
    assert.equal(cache.hub.data.assets.length, 4);
  });
  await step('3. Opening it again reads the cached catalog and does not ask the hub', async () => {
    const again = await api('/api/skill-marketplace/catalog');
    assert.equal(again.snapshotId, catalog.snapshotId);
    assert.equal(again.fetchedAt, catalog.fetchedAt);
    assert.equal(hubRequests.length, 1);
    // An explicit refresh is the one read that asks again.
    await api('/api/skill-marketplace/catalog?refresh=wait');
    assert.equal(hubRequests.length, 2);
  });
  await step('4. Opening one Skill shows the document the hub keeps for it', async () => {
    const path = '/api/skill-marketplace/entries/' + encodeURIComponent(ABALIGN) + '?snapshotId=' + catalog.snapshotId;
    detail = await api(path);
    assert.equal(detail.name, 'abalign');
    assert.equal(detail.instructions, '# Abalign\n\nAlign antibody repertoires.\n');
    assert.deepEqual(detail.resources, [{path: 'references/usage.md', size: 120}]);
    assert.equal(hubRequests.at(-1).path, `/api/v1/assets/${encodeURIComponent(ABALIGN)}/readme?format=text`);
  });
  await step('5. When the hub goes away an explicit refresh says so, and the last good catalog stays, marked as such', async () => {
    hubServing = false;
    const refused = await api('/api/skill-marketplace/catalog?refresh=wait', 503);
    assert.equal(refused.code, 'SKILL_HUB_UNAVAILABLE');
    const stale = await api('/api/skill-marketplace/catalog');
    assert.equal(stale.stale, true);
    assert.equal(stale.snapshotId, catalog.snapshotId);
    assert.deepEqual(stale.entries.map((entry) => entry.name), ['astropy', 'abalign']);
    // The document read before is still at hand; one never read cannot be fetched now.
    await api('/api/skill-marketplace/entries/' + encodeURIComponent(ABALIGN) + '?snapshotId=' + catalog.snapshotId);
    const unread = await api('/api/skill-marketplace/entries/' + encodeURIComponent(ASTROPY) + '?snapshotId=' + catalog.snapshotId, 503);
    assert.equal(unread.code, 'SKILL_HUB_UNAVAILABLE');
    // With nothing cached to fall back on, the same outage is an unavailable service.
    const noListing = await api('/api/skill-marketplace/entries/' + encodeURIComponent(ABALIGN) + '?snapshotId=' + '0'.repeat(64), 409);
    assert.equal(noListing.code, 'SKILL_MARKETPLACE_SNAPSHOT');
  });
  await step('6. A hub answer the marketplace cannot read is refused, and the last good catalog stays', async () => {
    hubServing = true;
    hubAnswer = {code: 200, message: 'ok', data: {schemaVersion: 2, assets: []}};
    const unreadable = await api('/api/skill-marketplace/catalog?refresh=wait', 502);
    assert.equal(unreadable.code, 'SKILL_HUB_INVALID_RESPONSE');
    lastGood = await api('/api/skill-marketplace/catalog');
    assert.equal(lastGood.stale, true);
    assert.equal(lastGood.snapshotId, catalog.snapshotId);
  });
  await step('7. After a restart the first opening is answered from the catalog kept on disk', async () => {
    hubServing = false;
    await stopProduct();
    hubRequests.length = 0;
    await startProduct();
    const restarted = await api('/api/skill-marketplace/catalog');
    assert.equal(restarted.snapshotId, catalog.snapshotId);
    // The time of the last good answer, which the explicit refresh in step 3 moved forward.
    assert.equal(restarted.fetchedAt, lastGood.fetchedAt);
    assert.deepEqual(restarted.entries.map((entry) => entry.name), ['astropy', 'abalign']);
  });
  outcome = 'PASS';
} catch (error) {
  outcome = error instanceof Blocked ? 'BLOCKED' : 'FAIL';
  process.exitCode = 1;
} finally {
  try { await stopProduct(); } catch { outcome = 'FAIL'; process.exitCode = 1; }
  if (product && product.exitCode === null && product.signalCode === null) { outcome = 'FAIL'; process.exitCode = 1; }
  if (hub) await new Promise((done) => { hub.closeAllConnections(); hub.close(done); });
  await writeFile(resolve(directory, 'startup.log'), logs);
  await writeFile(resolve(directory, 'report.json'), JSON.stringify({
    outcome, sha, steps, requests, hubRequests: hubRequests.map(({path, userAgent}) => ({path, userAgent})),
    boundary: 'Marketplace read paths against an owned loopback hub; no install, no desktop view, no real hub',
    serverExit: {code: product?.exitCode, signal: product?.signalCode},
  }, null, 2));
  await writeFile(resolve(directory, 'report.md'), `# Skill marketplace catalog: ${outcome}\n\nCommit: ${sha ?? 'unknown'}\n\n` +
    steps.map((entry) => '- ' + entry.name + ': ' + entry.status + (entry.error ? ' — ' + entry.error : '')).join('\n') + '\n');
  console.log(JSON.stringify({outcome, sha, report: resolve(directory, 'report.md')}));
}
