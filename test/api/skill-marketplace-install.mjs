// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
/** E2E-META
 * Purpose: a user installs a Skill from the marketplace, keeps it up to date as the hub republishes it, removes it, and installs it again, all on this machine's Skill catalog.
 * Steps: author and export two seed packages through the product, then install from the owned hub; verify list, detail, versions and revision provenance; install the same release again; let the hub republish the Skill and install the update; refuse a package whose digest the listing does not match; uninstall through the existing route; reinstall.
 * Environment: immutable compiled Native API, fresh data directory, two ephemeral loopback ports, no model/Runner.
 * Type: owned loopback hub only; nothing leaves the machine. No real hub, model, WebSearch or Runner.
 * LLM: none
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none — the product's only outbound request goes to the owned hub fixture.
 * Credentials: generated own API token only; redacted from all evidence.
 * CostSideEffects: writes only inside the owned data directory; stops the owned API and hub.
 * Run: E2E_SKILL_MARKETPLACE_ISOLATED=1 node test/api/skill-marketplace-install.mjs
 * Boundary: the install route and the Skill catalog behind it. The desktop view and a real hub are not exercised here.
 */
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';

const directory = resolve('.tmp', 'skill-marketplace-install-' + randomUUID());
await mkdir(directory, {recursive: true});
const token = 'owned-api-' + randomUUID();
const steps = [], requests = [], hubRequests = [];
const redact = (value) => String(value).replaceAll(token, '[owned-secret]');
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
let outcome = 'BLOCKED', sha, origin, port, product, hub, catalog, snapshotId;
let logs = '';
let abalignPackage, astropyDigest = '0'.repeat(64);
let abalignV2Package = Buffer.alloc(0), communityPackage = Buffer.alloc(0);
class Blocked extends Error {}

const ABALIGN = 'biology/bioinformatics/abalign';
const ASTROPY = 'astronomy/astronomical_analysis/astropy';
const COMMUNITY = 'biology/bioinformatics/pdb-nanobody-verify';
const COMMUNITY_DISPLAY_NAME = '单域抗体结构核验';
const V1 = '# Abalign\n\nAlign antibody repertoires.\n';
const V2 = '# Abalign\n\nAlign antibody repertoires, now with paired-chain support.\n';

const catalogAnswer = () => ({
  code: 200, message: 'ok',
  data: {
    schemaVersion: 1, generatedAt: new Date().toISOString(), categories: {skill: []}, sources: {},
    assets: [
      {
        id: ABALIGN, kind: 'skill', name: 'abalign', description: 'High-throughput MSA for antibody repertoires.', version: 'snapshot-20261125',
        source: 'mindscience', author: 'Yang Cao Lab', category: {domain: 'biology', subdomain: 'bioinformatics'},
        download: {sha256: digest(abalignPackage), size: abalignPackage.length}, hardware: 'cpu', type: 'know-how',
      },
      {
        id: ASTROPY, kind: 'skill', name: 'astropy', description: 'Core astronomy data structures.', version: '1.0.0',
        category: {domain: 'astronomy', subdomain: 'astronomical_analysis'},
        download: {sha256: astropyDigest, size: abalignV2Package.length}, hardware: 'cpu-gpu', type: 'python-package',
      },
      {
        id: COMMUNITY, kind: 'skill', name: COMMUNITY_DISPLAY_NAME, description: 'Community Skill with a display name.', version: '0.1.1',
        source: 'community', author: 'Antibody team', category: {domain: 'biology', subdomain: 'bioinformatics'},
        download: {sha256: digest(communityPackage), size: communityPackage.length}, hardware: 'cpu', type: 'know-how',
      },
    ],
  },
});

async function listen(server) { await new Promise((done) => server.listen(0, '127.0.0.1', done)); return server.address().port; }

async function call(method, path, {body, expected = 200, authorized = true} = {}) {
  const response = await fetch(origin + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: authorized
      ? {authorization: 'Bearer ' + token, ...(body === undefined ? {} : {'content-type': 'application/json'})}
      : {},
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  });
  const text = await response.text();
  let value;
  try { value = text ? JSON.parse(text) : undefined; } catch { value = undefined; }
  requests.push({method, path, status: response.status, code: value?.code});
  assert.equal(response.status, expected, method + ' ' + path + ': ' + (value?.code ?? value?.error ?? response.status));
  assert.ok(!text.includes(token), 'Own token escaped public response');
  return value;
}

async function bytes(method, path) {
  const response = await fetch(origin + path, {method, redirect: 'error', signal: AbortSignal.timeout(30000), headers: {authorization: 'Bearer ' + token}});
  requests.push({method, path, status: response.status});
  assert.equal(response.status, 200, method + ' ' + path + ': ' + response.status);
  return Buffer.from(await response.arrayBuffer());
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
    SCIENCE_AGENT_SAMPLE_SESSION: '0', SCIENCE_AGENT_EXECUTOR: 'native',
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
  await step('1. The hub lists two Skills and the product is running against it', async () => {
    if (process.env.E2E_SKILL_MARKETPLACE_ISOLATED !== '1') throw new Blocked('Explicit owned isolation required');
    sha = execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();
    if (execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {encoding: 'utf8'}).trim()) throw new Blocked('Commit candidate first');
    hub = createServer((request, response) => {
      hubRequests.push({path: request.url, userAgent: request.headers['user-agent'] ?? null});
      const artifact = request.url?.match(/^\/api\/v1\/artifacts\/([^/]+)\/content\?version=/u);
      if (request.url === '/api/v1/catalog') {
        response.writeHead(200, {'content-type': 'application/json'});
        response.end(JSON.stringify(catalogAnswer()));
        return;
      }
      if (request.url?.startsWith('/api/v1/assets/') && request.url.includes('/readme')) {
        response.writeHead(200, {'content-type': 'text/markdown; charset=utf-8'});
        response.end('# ' + decodeURIComponent(request.url.split('/')[4] ?? '') + '\n\nA Skill.\n');
        return;
      }
      if (artifact) {
        const id = decodeURIComponent(artifact[1]);
        const body = id === ABALIGN ? abalignPackage : id === ASTROPY ? abalignV2Package : id === COMMUNITY ? communityPackage : undefined;
        if (!body) { response.writeHead(404); response.end(); return; }
        response.writeHead(200, {'content-type': 'application/octet-stream', 'content-length': String(body.length)});
        response.end(body);
        return;
      }
      response.writeHead(404);
      response.end();
    });
    hubPort = await listen(hub);
    await startProduct();

    // The two packages are built with the product's own authoring and export
    // routes, so the hub serves bytes a real Skill package would be.
    const seed = async (instructions) => {
      await call('POST', '/api/skills', {body: {name: 'abalign', description: 'A seeded Skill.', instructions}, expected: 201});
      const zip = await bytes('GET', '/api/skills/abalign/package');
      await call('DELETE', '/api/skills/abalign');
      return zip;
    };
    abalignPackage = await seed(V1);
    await call('POST', '/api/skills', {body: {name: 'abalign', description: 'A seeded Skill.', instructions: V1}, expected: 201});
    await call('PUT', '/api/skills/abalign', {body: {name: 'abalign', description: 'A seeded Skill.', instructions: V2, expectedRevision: 1}});
    // A second package for the listing that will advertise a digest it cannot produce.
    abalignV2Package = await bytes('GET', '/api/skills/abalign/package');
    await call('DELETE', '/api/skills/abalign');

    // A community package whose hub entry publishes a display name instead of its package name.
    await call('POST', '/api/skills', {body: {name: 'pdb-nanobody-verify', description: 'A seeded community Skill.', instructions: '# PDB nanobody verify'}, expected: 201});
    communityPackage = await bytes('GET', '/api/skills/pdb-nanobody-verify/package');
    await call('DELETE', '/api/skills/pdb-nanobody-verify');
    assert.ok(!(await call('GET', '/api/skills')).some((skill) => skill.id === 'abalign' || skill.id === 'pdb-nanobody-verify'));

    catalog = await call('GET', '/api/skill-marketplace/catalog');
    snapshotId = catalog.snapshotId;
    assert.deepEqual(catalog.entries.map((entry) => entry.name), ['astropy', 'abalign', 'pdb-nanobody-verify']);
    const community = catalog.entries.find((entry) => entry.assetId === COMMUNITY);
    assert.equal(community.displayName, COMMUNITY_DISPLAY_NAME);
    assert.equal(catalog.entries[1].displayName, 'abalign');
    assert.ok(catalog.entries.every((entry) => entry.installation.kind === 'not-installed'));
  });
  outcome = 'FAIL';
  await step('2. Installing one entry writes revision 1, and every read shows the files the hub served', async () => {
    const installed = await call('POST', '/api/skill-marketplace/install', {body: {assetId: ABALIGN, snapshotId}, expected: 201});
    assert.equal(installed.status, 'imported');
    assert.equal(installed.skill.id, 'abalign');
    assert.equal(installed.skill.currentRevision, 1);
    assert.equal(installed.skill.skillHub?.assetId, ABALIGN);
    assert.equal(installed.skill.skillHub?.sha256, digest(abalignPackage));
    // The package was fetched from the artifact route the listing names.
    assert.equal(hubRequests.at(-1).path, `/api/v1/artifacts/${encodeURIComponent(ABALIGN)}/content?version=snapshot-20261125`);

    assert.ok((await call('GET', '/api/skills')).some((skill) => skill.id === 'abalign'));
    const detail = await call('GET', '/api/skills/abalign');
    // The catalog trims the body it stores, so compare its text, not its edges.
    assert.ok(detail.instructions.includes('Align antibody repertoires.'));
    const versions = await call('GET', '/api/skills/abalign/versions');
    assert.deepEqual(versions.map((version) => version.revision), [1]);

    // On disk the revision records the release it was measured against.
    const revision = JSON.parse(await readFile(resolve(directory, 'data', 'skills', 'abalign', 'revisions', '1', 'revision.json'), 'utf8'));
    assert.equal(revision.provenance.source, 'skill-hub');
    assert.equal(revision.provenance.skillHub.sha256, digest(abalignPackage));
    assert.ok((await readFile(resolve(directory, 'data', 'skills', 'abalign', 'revisions', '1', 'package', 'SKILL.md'), 'utf8')).includes('Align antibody repertoires.'));

    // The catalog's state is projected from the install, not cached with the answer.
    const after = await call('GET', '/api/skill-marketplace/catalog');
    const entry = after.entries.find((candidate) => candidate.name === 'abalign');
    assert.deepEqual(entry.installation, {kind: 'installed', locallyModified: false, revision: 1, skillId: 'abalign', updateAvailable: false});
  });
  await step('3. Installing the same release again answers unchanged and writes no revision', async () => {
    const before = (await call('GET', '/api/skills/abalign/versions')).length;
    const again = await call('POST', '/api/skill-marketplace/install', {body: {assetId: ABALIGN, snapshotId}});
    assert.equal(again.status, 'unchanged');
    assert.equal(again.skill.currentRevision, 1);
    assert.equal((await call('GET', '/api/skills/abalign/versions')).length, before);
  });
  await step('4. When the hub republishes the Skill, the catalog offers an update and installing it writes revision 2', async () => {
    // The hub's next release is the package the product exported from revision 2 of the seed.
    abalignPackage = abalignV2Package;
    const refreshed = await call('GET', '/api/skill-marketplace/catalog?refresh=wait');
    snapshotId = refreshed.snapshotId;
    const entry = refreshed.entries.find((candidate) => candidate.name === 'abalign');
    assert.deepEqual(entry.installation, {kind: 'installed', locallyModified: false, revision: 1, skillId: 'abalign', updateAvailable: true});

    const updated = await call('POST', '/api/skill-marketplace/install', {body: {assetId: ABALIGN, snapshotId}, expected: 201});
    assert.equal(updated.status, 'updated');
    assert.equal(updated.skill.currentRevision, 2);
    assert.equal(updated.skill.skillHub?.sha256, digest(abalignPackage));
    // The version list is newest first.
    assert.deepEqual((await call('GET', '/api/skills/abalign/versions')).map((version) => version.revision), [2, 1]);
    assert.ok((await call('GET', '/api/skills/abalign')).instructions.includes('paired-chain support'));
  });
  await step('5. A package whose bytes do not match the listing is refused, and nothing is installed', async () => {
    // astropy is listed with a digest no served byte can produce.
    const refreshed = await call('GET', '/api/skill-marketplace/catalog?refresh=wait');
    const refused = await call('POST', '/api/skill-marketplace/install', {body: {assetId: ASTROPY, snapshotId: refreshed.snapshotId}, expected: 409});
    assert.equal(refused.code, 'SKILL_HUB_CONTENT_CHANGED');
    assert.ok(!(await call('GET', '/api/skills')).some((skill) => skill.id === 'astropy'));
  });
  await step('6. Uninstalling through the existing route removes it, and the catalog says not installed again', async () => {
    const removed = await call('DELETE', '/api/skills/abalign');
    assert.equal(removed.deleted, 'abalign');
    assert.ok(!(await call('GET', '/api/skills')).some((skill) => skill.id === 'abalign'));
    const after = await call('GET', '/api/skill-marketplace/catalog');
    const entry = after.entries.find((candidate) => candidate.name === 'abalign');
    assert.equal(entry.installation.kind, 'not-installed');
  });
  await step('7. Installing it again starts over at revision 1', async () => {
    const reinstalled = await call('POST', '/api/skill-marketplace/install', {body: {assetId: ABALIGN, snapshotId}, expected: 201});
    assert.equal(reinstalled.status, 'imported');
    assert.equal(reinstalled.skill.currentRevision, 1);
    assert.ok((await call('GET', '/api/skills')).some((skill) => skill.id === 'abalign'));
  });
  await step('8. A community entry with a non-ASCII display name installs under its package name and keeps the display name', async () => {
    const listed = await call('GET', '/api/skill-marketplace/catalog');
    const community = listed.entries.find((entry) => entry.assetId === COMMUNITY);
    assert.equal(community.name, 'pdb-nanobody-verify');
    assert.equal(community.displayName, COMMUNITY_DISPLAY_NAME);
    assert.equal(community.installation.kind, 'not-installed');
    const installed = await call('POST', '/api/skill-marketplace/install', {body: {assetId: COMMUNITY, snapshotId: listed.snapshotId}, expected: 201});
    assert.equal(installed.status, 'imported');
    assert.equal(installed.skill.id, 'pdb-nanobody-verify');
    assert.equal(installed.skill.skillHub?.assetId, COMMUNITY);
    assert.ok((await call('GET', '/api/skills')).some((skill) => skill.id === 'pdb-nanobody-verify'));
    const after = await call('GET', '/api/skill-marketplace/catalog');
    const entry = after.entries.find((candidate) => candidate.assetId === COMMUNITY);
    assert.equal(entry.displayName, COMMUNITY_DISPLAY_NAME);
    assert.equal(entry.installation.kind, 'installed');
    assert.equal(entry.installation.skillId, 'pdb-nanobody-verify');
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
    outcome, sha, steps, requests, hubRequests,
    boundary: 'Install route and Skill catalog against an owned loopback hub; no desktop view, no real hub',
    serverExit: {code: product?.exitCode, signal: product?.signalCode},
  }, null, 2));
  await writeFile(resolve(directory, 'report.md'), `# Skill marketplace install: ${outcome}\n\nCommit: ${sha ?? 'unknown'}\n\n` +
    steps.map((entry) => '- ' + entry.name + ': ' + entry.status + (entry.error ? ' — ' + entry.error : '')).join('\n') + '\n');
  console.log(JSON.stringify({outcome, sha, report: resolve(directory, 'report.md')}));
}
