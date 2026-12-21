// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

// The bucket-root release.yaml is the manifest the desktop updater reads.
// These cases pin the mapping, the merge (one channel at a time) and the
// monotonic guard that keeps a rerun from moving a channel backwards.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTest } from '../test/support/tagged/compat.mjs';
import {
  buildManifest,
  collectPackages,
  compareSemver,
  decideUpdate,
  formatManifest,
  formatTimestamp,
  leadingComments,
  main,
  normalizeBuildDate,
  parseManifest,
  parseSemver,
  parseSha256Sidecar,
  platformForFile,
  updateManifest,
  validateManifest,
} from './obs-release-manifest.mjs';

// Same tags as every other .ci case, so this file is collected by the shared
// plan and run in the UT slice rather than being a step of its own.
const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64'] });

const HOST = 'https://sciencediscovery-releases.obs.cn-southwest-2.myhuaweicloud.com';
const NOW = new Date('2026-12-17T03:25:00Z');
const NOW_ISO = '2026-12-17T11:25:00+08:00';
const HASH_A = 'a'.repeat(64);
const DEFAULT_HEADER = [
  '# ScienceDiscovery 升级清单',
  '# 由 .ci/obs-release-manifest.mjs 自动维护；手工回填时保持字段与格式。',
];
const PLATFORMS = [
  ['mac-arm64.dmg', 'mac-arm64'],
  ['win-x64-setup.exe', 'win-x64'],
  ['linux-x86_64', 'linux-x86_64'],
  ['linux-aarch64', 'linux-aarch64'],
];

const shaOf = (file) => createHash('sha256').update('bytes:' + file).digest('hex');

/** The four package names a build of label carries, in platform order. */
function buildFiles(label, options) {
  const unsigned = options?.unsigned === true;
  return PLATFORMS.map(([suffix, platform]) => {
    let file = 'ScienceDiscovery-' + label + '-' + suffix;
    if (unsigned && platform === 'mac-arm64') file = 'ScienceDiscovery-' + label + '-mac-arm64-unsigned.dmg';
    return { platform, file };
  });
}

/** An upload/ directory with the four files and the sidecars publish-obs writes. */
function makeUpload(t, label, options) {
  const dir = mkdtempSync(join(tmpdir(), 'obs-release-manifest-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entries = buildFiles(label, options);
  for (const entry of entries) {
    writeFileSync(join(dir, entry.file), 'bytes:' + entry.file);
    writeFileSync(join(dir, entry.file + '.sha256'), shaOf(entry.file) + '  ' + entry.file + '\n');
  }
  return { dir, entries };
}

function packagesOf(entries, prefix) {
  return entries.map((entry) => ({
    platform: entry.platform,
    file: entry.file,
    path: prefix + '/' + entry.file,
    sha256: shaOf(entry.file),
  }));
}

function channelLines(kind, label, hash) {
  const files = buildFiles(label);
  const lines = [kind + ':'];
  lines.push(kind === 'release' ? '  latest_version: "' + label + '"' : '  build_date: "' + label + '"');
  lines.push('  latest_package: "' + files[0].file + '"');
  lines.push('  packages:');
  for (const entry of files) {
    lines.push('    ' + entry.platform + ':');
    lines.push('      file: "' + entry.file + '"');
    lines.push('      path: "' + kind + '/' + label + '/' + entry.file + '"');
    lines.push('      sha256: "' + hash + '"');
  }
  return lines;
}

/** A live-style manifest with both channels, or just the requested ones. */
function existingManifest(options = {}) {
  const releaseVersion = options.release === undefined ? '0.4.3' : options.release;
  const dailyDate = options.daily === undefined ? '20261217' : options.daily;
  const defaultChannel = options.defaultChannel ?? 'release';
  const lines = [
    '# ScienceDiscovery 升级清单',
    '# 位置: obs://sciencediscovery-releases/release.yaml',
    '# 公网: ' + HOST + '/release.yaml',
    'schema_version: 1',
    'updated_at: "2026-12-17T11:25:00+08:00"',
    'default_channel: ' + defaultChannel,
  ];
  if (releaseVersion !== null) lines.push('', ...channelLines('release', releaseVersion, HASH_A));
  if (dailyDate !== null) lines.push('', ...channelLines('daily', dailyDate, HASH_A));
  lines.push('');
  return lines.join('\n');
}

function memoryFetch(remote) {
  return async (url) => {
    const name = new URL(url).pathname.split('/').pop();
    if (!remote.has(name)) return new Response('not found', { status: 404 });
    return new Response(remote.get(name), { status: 200 });
  };
}

// ---- pure helpers ----------------------------------------------------------

test('semver comparison is numeric, not lexical, and rejects non-x.y.z', () => {
  assert.deepEqual(parseSemver('0.4.3'), [0, 4, 3]);
  assert.deepEqual(parseSemver('v0.4.3'), [0, 4, 3]);
  assert.equal(parseSemver('0.4'), null);
  assert.equal(parseSemver('0.4.3-rc1'), null);
  assert.equal(parseSemver('latest'), null);
  assert.equal(compareSemver(parseSemver('0.10.0'), parseSemver('0.9.9')), 1);
  assert.equal(compareSemver(parseSemver('0.4.10'), parseSemver('0.4.9')), 1);
  assert.equal(compareSemver(parseSemver('0.4.3'), parseSemver('0.4.3')), 0);
  assert.equal(compareSemver(parseSemver('0.3.99'), parseSemver('0.4.3')), -1);
});

test('daily dates must be real YYYYMMDD and updated_at is +08:00', () => {
  assert.equal(normalizeBuildDate('20261217'), '20261217');
  assert.equal(normalizeBuildDate('20270229'), null);
  assert.equal(normalizeBuildDate('2026121'), null);
  assert.equal(normalizeBuildDate('not-a-date'), null);
  assert.equal(formatTimestamp(NOW), NOW_ISO);
  assert.equal(formatTimestamp('2026-12-17T03:25:00Z'), NOW_ISO);
  assert.throws(() => formatTimestamp('not-a-date'), /valid date/);
});

test('sha256 is read from the sidecar and malformed sidecars fail', () => {
  const upper = 'A'.repeat(64);
  assert.equal(parseSha256Sidecar(upper + '  ScienceDiscovery-0.4.3-mac-arm64.dmg\n', 'ScienceDiscovery-0.4.3-mac-arm64.dmg'), HASH_A);
  assert.equal(parseSha256Sidecar(upper + ' *ScienceDiscovery-0.4.3-mac-arm64.dmg\r\n', 'ScienceDiscovery-0.4.3-mac-arm64.dmg'), HASH_A);
  assert.equal(parseSha256Sidecar('  ' + upper + '\tScienceDiscovery-0.4.3-mac-arm64.dmg  \n', 'ScienceDiscovery-0.4.3-mac-arm64.dmg'), HASH_A);
  assert.equal(parseSha256Sidecar(upper, 'ScienceDiscovery-0.4.3-mac-arm64.dmg'), HASH_A);
  assert.throws(() => parseSha256Sidecar('abc  file.bin', 'file.bin'), /SHA-256/);
  assert.throws(() => parseSha256Sidecar(upper + '  other.bin', 'file.bin'), /names other\.bin/);
  assert.throws(() => parseSha256Sidecar('', 'file.bin'), /empty/);
  assert.throws(() => parseSha256Sidecar(upper + '\n' + upper, 'file.bin'), /more than one line/);
});

test('upload files map to platform keys, and the unsigned DMG shares mac-arm64', () => {
  assert.equal(platformForFile('ScienceDiscovery-0.4.3-mac-arm64.dmg', '0.4.3'), 'mac-arm64');
  assert.equal(platformForFile('ScienceDiscovery-0.4.3-mac-arm64-unsigned.dmg', '0.4.3'), 'mac-arm64');
  assert.equal(platformForFile('ScienceDiscovery-0.4.3-win-x64-setup.exe', '0.4.3'), 'win-x64');
  assert.equal(platformForFile('ScienceDiscovery-0.4.3-linux-x86_64', '0.4.3'), 'linux-x86_64');
  assert.equal(platformForFile('ScienceDiscovery-0.4.3-linux-aarch64', '0.4.3'), 'linux-aarch64');
  assert.equal(platformForFile('ScienceDiscovery-0.4.2-mac-arm64.dmg', '0.4.3'), null);
  assert.equal(platformForFile('ScienceDiscovery-0.4.3-mac-x64.dmg', '0.4.3'), null);
  assert.equal(platformForFile('ScienceDiscovery-0.4.3-mac-arm64.dmg.sha256', '0.4.3'), null);
});

// ---- initialization and one-channel merges ---------------------------------

test('first release initialization writes the full schema from the upload directory', (t) => {
  const { dir } = makeUpload(t, '0.4.3');
  const files = buildFiles('0.4.3');
  const result = updateManifest({ channel: 'release', label: '0.4.3', uploadDir: dir, existing: null, now: NOW });

  assert.equal(result.skipped, false);
  assert.equal(result.changed, true);
  assert.equal(result.previous, null);
  assert.equal(result.prefix, 'release/0.4.3');
  assert.deepEqual(result.packages, packagesOf(files, 'release/0.4.3'));

  const expected = [
    ...DEFAULT_HEADER,
    'schema_version: 1',
    'updated_at: "' + NOW_ISO + '"',
    'default_channel: release',
    '',
    'release:',
    '  latest_version: "0.4.3"',
    '  latest_package: "' + files[0].file + '"',
    '  packages:',
  ];
  for (const entry of files) {
    expected.push(
      '    ' + entry.platform + ':',
      '      file: "' + entry.file + '"',
      '      path: "release/0.4.3/' + entry.file + '"',
      '      sha256: "' + shaOf(entry.file) + '"',
    );
  }
  expected.push('');
  assert.equal(result.yaml, expected.join('\n'));

  const parsed = parseManifest(result.yaml);
  validateManifest(parsed);
  assert.equal(parsed.schema_version, 1);
  assert.equal(parsed.default_channel, 'release');
  assert.equal(parsed.updated_at, NOW_ISO);
  assert.equal(parsed.release.latest_version, '0.4.3');
  assert.equal(parsed.release.latest_package, files[0].file);
  assert.equal(parsed.release.packages['mac-arm64'].sha256, shaOf(files[0].file));
  assert.equal(parsed.release.packages['linux-aarch64'].path, 'release/0.4.3/' + files[3].file);
  assert.equal(parsed.daily, undefined);
  assert.ok(!result.yaml.includes('daily:'), 'a release-only upload does not invent a daily channel');
});

test('a release update replaces only release and keeps daily, schema, default_channel and header', (t) => {
  const { dir } = makeUpload(t, '0.4.4');
  const existing = existingManifest();
  const before = parseManifest(existing);
  const result = updateManifest({ channel: 'release', label: '0.4.4', uploadDir: dir, existing, now: NOW });

  assert.equal(result.skipped, false);
  assert.equal(result.previous, '0.4.3');
  assert.ok(result.yaml.startsWith(leadingComments(existing).join('\n') + '\n'), 'the manual header survives');
  assert.ok(result.yaml.includes(channelLines('daily', '20261217', HASH_A).join('\n')), 'the daily block is byte-for-byte kept');

  const parsed = parseManifest(result.yaml);
  validateManifest(parsed);
  assert.equal(parsed.schema_version, 1);
  assert.equal(parsed.default_channel, 'release');
  assert.equal(parsed.updated_at, NOW_ISO);
  assert.equal(parsed.release.latest_version, '0.4.4');
  assert.equal(parsed.release.latest_package, 'ScienceDiscovery-0.4.4-mac-arm64.dmg');
  assert.deepEqual(parsed.daily, before.daily);
});

test('a daily update replaces only daily and keeps a non-default default_channel', (t) => {
  const { dir } = makeUpload(t, '20261218');
  const existing = existingManifest({ defaultChannel: 'daily' });
  const before = parseManifest(existing);
  const result = updateManifest({ channel: 'daily', label: '20261218', uploadDir: dir, existing, now: NOW });

  assert.equal(result.skipped, false);
  assert.equal(result.previous, '20261217');
  assert.ok(result.yaml.includes(channelLines('release', '0.4.3', HASH_A).join('\n')), 'the release block is byte-for-byte kept');

  const parsed = parseManifest(result.yaml);
  validateManifest(parsed);
  assert.equal(parsed.schema_version, 1);
  assert.equal(parsed.default_channel, 'daily');
  assert.equal(parsed.updated_at, NOW_ISO);
  assert.deepEqual(parsed.release, before.release);
  assert.equal(parsed.daily.build_date, '20261218');
  assert.equal(parsed.daily.latest_package, 'ScienceDiscovery-20261218-mac-arm64.dmg');
  assert.equal(parsed.daily.packages['linux-x86_64'].path, 'daily/20261218/ScienceDiscovery-20261218-linux-x86_64');
  assert.equal(parsed.daily.packages['mac-arm64'].sha256, shaOf('ScienceDiscovery-20261218-mac-arm64.dmg'));
});

test('a missing channel is initialized without touching the one already present', (t) => {
  const { dir } = makeUpload(t, '20261218');
  const existing = existingManifest({ daily: null });
  const before = parseManifest(existing);
  const result = updateManifest({ channel: 'daily', label: '20261218', uploadDir: dir, existing, now: NOW });

  assert.equal(result.skipped, false);
  const parsed = parseManifest(result.yaml);
  validateManifest(parsed);
  assert.deepEqual(parsed.release, before.release);
  assert.equal(parsed.daily.build_date, '20261218');
  assert.equal(parsed.daily.latest_package, 'ScienceDiscovery-20261218-mac-arm64.dmg');
});

// ---- monotonic protection ---------------------------------------------------

test('release only moves forward by semver; older and equal builds skip untouched', (t) => {
  const existing = existingManifest();
  assert.equal(decideUpdate({ channel: 'release', label: '0.4.4', existing }).action, 'update');
  assert.equal(decideUpdate({ channel: 'release', label: '0.10.0', existing: existingManifest({ release: '0.9.9' }) }).action, 'update');
  assert.equal(decideUpdate({ channel: 'release', label: '0.4.10', existing: existingManifest({ release: '0.4.9' }) }).action, 'update');
  assert.equal(decideUpdate({ channel: 'release', label: '0.4.3', existing }).action, 'skip');
  assert.equal(decideUpdate({ channel: 'release', label: '0.4.2', existing }).action, 'skip');
  assert.equal(decideUpdate({ channel: 'release', label: '0.3.99', existing }).action, 'skip');

  const missing = join(tmpdir(), 'obs-release-manifest-no-upload');
  for (const label of ['0.4.3', '0.4.2']) {
    const result = updateManifest({ channel: 'release', label, uploadDir: missing, existing, now: NOW });
    assert.equal(result.skipped, true);
    assert.equal(result.changed, false);
    assert.equal(result.previous, '0.4.3');
    assert.equal(result.yaml, existing, 'the existing manifest text is returned unchanged');
    assert.deepEqual(result.packages, []);
  }

  assert.throws(() => decideUpdate({ channel: 'release', label: '0.4', existing }), /release label must be a version/);
  assert.throws(
    () => decideUpdate({ channel: 'release', label: '0.4.4', existing: existingManifest({ release: 'latest' }) }),
    /not a valid x\.y\.z version/,
  );

  const { dir } = makeUpload(t, '0.4.4');
  const updated = updateManifest({ channel: 'release', label: '0.4.4', uploadDir: dir, existing, now: NOW });
  assert.equal(updated.skipped, false);
  assert.equal(updated.previous, '0.4.3');
});

test('daily only moves forward by build date; older and equal builds skip untouched', (t) => {
  const existing = existingManifest();
  assert.equal(decideUpdate({ channel: 'daily', label: '20261218', existing }).action, 'update');
  assert.equal(decideUpdate({ channel: 'daily', label: '20270101', existing: existingManifest({ daily: '20261231' }) }).action, 'update');
  assert.equal(decideUpdate({ channel: 'daily', label: '20261217', existing }).action, 'skip');
  assert.equal(decideUpdate({ channel: 'daily', label: '20261216', existing }).action, 'skip');

  const missing = join(tmpdir(), 'obs-release-manifest-no-upload');
  for (const label of ['20261217', '20261216']) {
    const result = updateManifest({ channel: 'daily', label, uploadDir: missing, existing, now: NOW });
    assert.equal(result.skipped, true);
    assert.equal(result.changed, false);
    assert.equal(result.previous, '20261217');
    assert.equal(result.yaml, existing);
  }

  assert.throws(() => decideUpdate({ channel: 'daily', label: '20260230', existing }), /real YYYYMMDD date/);
  assert.throws(() => decideUpdate({ channel: 'daily', label: '2026121', existing }), /YYYYMMDD date/);
  assert.throws(
    () => decideUpdate({ channel: 'daily', label: '20261218', existing: existingManifest({ daily: 'not-a-date' }) }),
    /not a YYYYMMDD date/,
  );

  const { dir } = makeUpload(t, '20261218');
  const updated = updateManifest({ channel: 'daily', label: '20261218', uploadDir: dir, existing, now: NOW });
  assert.equal(updated.skipped, false);
  assert.equal(updated.previous, '20261217');
});

// ---- packages and the incomplete set ---------------------------------------

test('an unsigned DMG maps to mac-arm64, becomes latest_package and is used in paths', (t) => {
  const { dir } = makeUpload(t, '0.4.4', { unsigned: true });
  const unsigned = 'ScienceDiscovery-0.4.4-mac-arm64-unsigned.dmg';
  const packages = collectPackages({ channel: 'release', label: '0.4.4', uploadDir: dir });

  assert.deepEqual(packages.map((entry) => entry.platform), ['mac-arm64', 'win-x64', 'linux-x86_64', 'linux-aarch64']);
  assert.deepEqual(packages[0], {
    platform: 'mac-arm64',
    file: unsigned,
    path: 'release/0.4.4/' + unsigned,
    sha256: shaOf(unsigned),
  });

  const result = updateManifest({ channel: 'release', label: '0.4.4', uploadDir: dir, existing: existingManifest(), now: NOW });
  const parsed = parseManifest(result.yaml);
  validateManifest(parsed);
  assert.equal(parsed.release.latest_package, unsigned);
  assert.equal(parsed.release.packages['mac-arm64'].file, unsigned);
  assert.equal(parsed.release.packages['mac-arm64'].path, 'release/0.4.4/' + unsigned);
  assert.equal(parsed.release.packages['win-x64'].file, 'ScienceDiscovery-0.4.4-win-x64-setup.exe');
});

test('an explicit prefix is used for every package path', (t) => {
  const { dir } = makeUpload(t, '0.4.4');
  const packages = collectPackages({ channel: 'release', label: '0.4.4', uploadDir: dir, prefix: 'release/custom/' });
  assert.ok(packages.every((entry) => entry.path.startsWith('release/custom/')));
  const result = buildManifest({
    channel: 'release',
    label: '0.4.4',
    packages,
    prefix: 'release/custom',
    existing: existingManifest(),
    now: NOW,
  });
  const parsed = parseManifest(result.yaml);
  validateManifest(parsed);
  assert.equal(parsed.release.packages['mac-arm64'].path, 'release/custom/ScienceDiscovery-0.4.4-mac-arm64.dmg');
});

test('a signed and an unsigned DMG in one upload set are refused as ambiguous', (t) => {
  const { dir } = makeUpload(t, '0.4.4', { unsigned: true });
  const signed = 'ScienceDiscovery-0.4.4-mac-arm64.dmg';
  writeFileSync(join(dir, signed), 'bytes:' + signed);
  writeFileSync(join(dir, signed + '.sha256'), shaOf(signed) + '  ' + signed + '\n');
  assert.throws(() => collectPackages({ channel: 'release', label: '0.4.4', uploadDir: dir }), /both .* map to mac-arm64/);
});

test('a missing sidecar, an unexpected package or an orphan sidecar fails', (t) => {
  const first = makeUpload(t, '0.4.4');
  const win = 'ScienceDiscovery-0.4.4-win-x64-setup.exe';
  rmSync(join(first.dir, win + '.sha256'));
  assert.throws(
    () => collectPackages({ channel: 'release', label: '0.4.4', uploadDir: first.dir }),
    /missing checksum sidecar ScienceDiscovery-0\.4\.4-win-x64-setup\.exe\.sha256/,
  );

  const second = makeUpload(t, '0.4.4');
  const wrong = 'ScienceDiscovery-0.4.3-linux-x86_64';
  writeFileSync(join(second.dir, wrong), 'bytes');
  writeFileSync(join(second.dir, wrong + '.sha256'), shaOf(wrong) + '  ' + wrong + '\n');
  assert.throws(
    () => collectPackages({ channel: 'release', label: '0.4.4', uploadDir: second.dir }),
    /unexpected package ScienceDiscovery-0\.4\.3-linux-x86_64/,
  );

  const third = makeUpload(t, '0.4.4');
  writeFileSync(join(third.dir, 'ScienceDiscovery-0.4.4-win-x64-setup.exe.sha256.extra.sha256'), 'orphan');
  assert.throws(
    () => collectPackages({ channel: 'release', label: '0.4.4', uploadDir: third.dir }),
    /orphan checksum sidecar|unexpected package|missing checksum sidecar/,
  );
});

test('a build without a macOS package fails instead of writing half a manifest', (t) => {
  const { dir } = makeUpload(t, '0.4.4');
  for (const name of ['ScienceDiscovery-0.4.4-mac-arm64.dmg', 'ScienceDiscovery-0.4.4-mac-arm64.dmg.sha256']) {
    rmSync(join(dir, name));
  }
  assert.throws(
    () => collectPackages({ channel: 'release', label: '0.4.4', uploadDir: dir }),
    /no mac-arm64 package/,
  );
  assert.throws(
    () => updateManifest({ channel: 'release', label: '0.4.4', uploadDir: dir, existing: existingManifest(), now: NOW }),
    /no mac-arm64 package/,
  );
  const packages = packagesOf(buildFiles('0.4.4').filter((entry) => entry.platform !== 'mac-arm64'), 'release/0.4.4');
  assert.throws(
    () => buildManifest({ channel: 'release', label: '0.4.4', packages, existing: existingManifest(), now: NOW }),
    /no mac-arm64 package/,
  );
});

// ---- the YAML subset and its validation ------------------------------------

test('the generated YAML parses with the updater subset and validation rejects missing keys', (t) => {
  const { dir } = makeUpload(t, '0.4.4');
  const result = updateManifest({ channel: 'release', label: '0.4.4', uploadDir: dir, existing: existingManifest(), now: NOW });
  const parsed = parseManifest(result.yaml);
  validateManifest(parsed);

  const missingSha = parseManifest(result.yaml);
  delete missingSha.release.packages['mac-arm64'].sha256;
  assert.throws(() => validateManifest(missingSha), /sha256 must be a non-empty string/);

  const wrongLatest = parseManifest(result.yaml);
  wrongLatest.release.latest_package = 'ScienceDiscovery-0.4.4-win-x64-setup.exe';
  assert.throws(() => validateManifest(wrongLatest), /latest_package must name release\.packages\.mac-arm64\.file/);

  assert.throws(() => parseManifest('release:\n  - item\n'), /lists are not supported/);
  assert.throws(() => parseManifest('release:\n  latest_version: 0.4.3\n  latest_version: 0.4.4\n'), /duplicate key/);
  assert.throws(() => parseManifest('release: { latest_version: 1 }\n'), /flow collections are not supported/);

  const inline = parseManifest([
    "schema_version: 1 # root",
    "default_channel: 'release'",
    'release:',
    '  latest_version: "0.4.3" # the version',
    '',
  ].join('\n'));
  assert.equal(inline.schema_version, 1);
  assert.equal(inline.default_channel, 'release');
  assert.equal(inline.release.latest_version, '0.4.3');
});

test('formatManifest is deterministic and keeps a supplied header', () => {
  const manifest = {
    schema_version: 1,
    updated_at: NOW_ISO,
    default_channel: 'release',
    release: {
      latest_version: '0.4.3',
      latest_package: 'ScienceDiscovery-0.4.3-mac-arm64.dmg',
      packages: {
        'mac-arm64': {
          file: 'ScienceDiscovery-0.4.3-mac-arm64.dmg',
          path: 'release/0.4.3/ScienceDiscovery-0.4.3-mac-arm64.dmg',
          sha256: HASH_A,
        },
      },
    },
  };
  const withHeader = formatManifest(manifest, { header: ['# custom', 'second line'] });
  assert.equal(formatManifest(manifest, { header: ['# custom', 'second line'] }), withHeader);
  assert.ok(withHeader.startsWith('# custom\n# second line\nschema_version: 1\n'));
  assert.ok(withHeader.endsWith('\n'));
  const withoutHeader = formatManifest(manifest, { header: null });
  assert.ok(withoutHeader.startsWith('schema_version: 1\n'));
  assert.equal(parseManifest(withoutHeader).release.latest_version, '0.4.3');
});

// ---- the command -----------------------------------------------------------

test('the command skips an older build with exit 0 and uploads nothing', async (t) => {
  const { dir } = makeUpload(t, '0.4.2');
  const existingPath = join(dir, 'release.yaml');
  writeFileSync(existingPath, existingManifest());
  const out = [];
  const err = [];
  let fetches = 0;
  let runs = 0;
  const code = await main([
    '--channel', 'release', '--label', '0.4.2', '--upload-dir', dir,
    '--existing', existingPath,
    '--bucket', 'test-bucket', '--endpoint', 'obs.example', '--public-base-url', 'https://example.test',
  ], {
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    fetch: async () => { fetches += 1; return new Response('', { status: 500 }); },
    run: () => { runs += 1; return { status: 0, stdout: '', stderr: '' }; },
    sleep: async () => {},
  });
  assert.equal(code, 0);
  assert.match(out.join(''), /^skipped release 0\.4\.2: 0\.4\.2 is not newer than 0\.4\.3; nothing was uploaded/m);
  assert.equal(fetches, 0, 'a skip does not even read the public URL');
  assert.equal(runs, 0, 'a skip never invokes obsutil');
  assert.equal(err.join(''), '');
  assert.equal(readFileSync(existingPath, 'utf8'), existingManifest());
});

test('the command reads the public manifest, uploads with obsutil and verifies the public copy', async (t) => {
  const { dir } = makeUpload(t, '0.4.4');
  const remote = new Map([['release.yaml', existingManifest()]]);
  const config = join(dir, 'obsutil-config');
  writeFileSync(config, '', { mode: 0o600 });
  const calls = [];
  const run = (command, args) => {
    calls.push({ command, args });
    if (args[0] === 'cp') {
      const yaml = readFileSync(args[1], 'utf8');
      assert.ok(args.includes('-f'));
      assert.ok(args.includes('-acl=public-read'));
      assert.equal(args[2], 'obs://test-bucket/release.yaml');
      assert.ok(args.includes('-config=' + config));
      remote.set('release.yaml', yaml);
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const out = [];
  const err = [];
  const outputFile = join(dir, 'generated.yaml');
  const code = await main([
    '--channel', 'release', '--label', '0.4.4', '--upload-dir', dir,
    '--obsutil', '/opt/obsutil', '--config', config,
    '--bucket', 'test-bucket', '--endpoint', 'obs.example', '--public-base-url', 'https://example.test',
    '--output', outputFile,
  ], {
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    fetch: memoryFetch(remote),
    run,
    sleep: async () => {},
    now: NOW,
  });

  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, '/opt/obsutil');
  const uploaded = remote.get('release.yaml');
  const parsed = parseManifest(uploaded);
  validateManifest(parsed);
  assert.equal(parsed.updated_at, NOW_ISO);
  assert.equal(parsed.release.latest_version, '0.4.4');
  assert.deepEqual(parsed.daily, parseManifest(existingManifest()).daily);
  assert.equal(readFileSync(outputFile, 'utf8'), uploaded);
  assert.match(out.join(''), /updated release 0\.4\.3 -> 0\.4\.4 \(4 package\(s\)\)/);
  assert.match(out.join(''), /uploaded obs:\/\/test-bucket\/release\.yaml and verified https:\/\/example\.test\/release\.yaml/);
  assert.equal(err.join(''), '');
});

test('the command prepares a temporary obsutil config, removes it and never prints the keys', async (t) => {
  const { dir } = makeUpload(t, '0.4.4');
  const remote = new Map([['release.yaml', existingManifest()]]);
  const calls = [];
  let configPath = null;
  const run = (command, args) => {
    calls.push({ command, args });
    if (args[0] === 'config') {
      const flag = args.find((argument) => argument.startsWith('-config='));
      configPath = flag.slice('-config='.length);
      assert.ok(existsSync(configPath), 'the config exists while obsutil config runs');
      return { status: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'cp') {
      remote.set('release.yaml', readFileSync(args[1], 'utf8'));
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const out = [];
  const err = [];
  const env = {
    OBS_BUCKET: 'test-bucket',
    OBS_ENDPOINT: 'obs.example',
    OBS_PUBLIC_BASE_URL: 'https://example.test',
    OBS_ACCESS_KEY_ID: 'AK_SECRET_123',
    OBS_SECRET_ACCESS_KEY: 'SK_SECRET_456',
  };
  const code = await main([
    '--channel', 'release', '--label', '0.4.4', '--upload-dir', dir, '--obsutil', 'obsutil',
  ], {
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    env,
    fetch: memoryFetch(remote),
    run,
    sleep: async () => {},
    now: NOW,
  });

  assert.equal(code, 0);
  assert.equal(calls[0].args[0], 'config');
  assert.ok(calls[0].args.includes('-i=AK_SECRET_123'));
  assert.ok(calls[0].args.includes('-k=SK_SECRET_456'));
  assert.ok(calls[0].args.includes('-e=obs.example'));
  assert.equal(calls[1].args[0], 'cp');
  assert.ok(configPath, 'the temporary config path was seen');
  assert.equal(existsSync(configPath), false, 'the temporary config is removed on exit');
  const printed = out.join('') + err.join('');
  assert.ok(!printed.includes('AK_SECRET_123'));
  assert.ok(!printed.includes('SK_SECRET_456'));
  assert.equal(parseManifest(remote.get('release.yaml')).release.latest_version, '0.4.4');
});

test('a failing obsutil config redacts credentials and fails the job', async (t) => {
  const { dir } = makeUpload(t, '0.4.4');
  const out = [];
  const err = [];
  const env = {
    OBS_BUCKET: 'test-bucket',
    OBS_ENDPOINT: 'obs.example',
    OBS_PUBLIC_BASE_URL: 'https://example.test',
    OBS_ACCESS_KEY_ID: 'AK_SECRET_123',
    OBS_SECRET_ACCESS_KEY: 'SK_SECRET_456',
  };
  const code = await main([
    '--channel', 'release', '--label', '0.4.4', '--upload-dir', dir, '--obsutil', 'obsutil',
    '--existing', join(dir, 'missing-existing.yaml'),
  ], {
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    env,
    fetch: async () => new Response('', { status: 404 }),
    run: (command, args) => {
      if (args[0] === 'config') {
        return { status: 1, stdout: '', stderr: 'invalid -k=SK_SECRET_456 for -i=AK_SECRET_123' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
    sleep: async () => {},
    now: NOW,
  });
  assert.equal(code, 1);
  assert.match(err.join(''), /obsutil config failed/);
  const printed = out.join('') + err.join('');
  assert.ok(!printed.includes('AK_SECRET_123'));
  assert.ok(!printed.includes('SK_SECRET_456'));
});

test('a newer manifest written during the upload makes the command skip instead of downgrading it', async (t) => {
  const { dir } = makeUpload(t, '0.4.4');
  const remote = new Map([['release.yaml', existingManifest()]]);
  const config = join(dir, 'obsutil-config');
  writeFileSync(config, '', { mode: 0o600 });
  let copies = 0;
  const out = [];
  const err = [];
  const run = (command, args) => {
    if (args[0] === 'cp') {
      copies += 1;
      // Another run lands 0.4.5 right after our PUT, before our read-back.
      remote.set('release.yaml', existingManifest({ release: '0.4.5' }));
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const code = await main([
    '--channel', 'release', '--label', '0.4.4', '--upload-dir', dir,
    '--config', config, '--bucket', 'test-bucket', '--endpoint', 'obs.example',
    '--public-base-url', 'https://example.test',
  ], {
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    fetch: memoryFetch(remote),
    run,
    sleep: async () => {},
    now: NOW,
  });
  assert.equal(code, 0);
  assert.equal(copies, 1);
  assert.match(out.join(''), /skipped release 0\.4\.4: 0\.4\.4 is not newer than 0\.4\.5/);
  assert.equal(parseManifest(remote.get('release.yaml')).release.latest_version, '0.4.5');
});

test('a manifest changed between the read and the upload is re-read instead of overwritten', async (t) => {
  const { dir } = makeUpload(t, '0.4.4');
  const remote = new Map([['release.yaml', existingManifest()]]);
  const config = join(dir, 'obsutil-config');
  writeFileSync(config, '', { mode: 0o600 });
  let reads = 0;
  let copies = 0;
  const out = [];
  const err = [];
  const fetch = async (url) => {
    reads += 1;
    // First read (before building) sees 0.4.3; the pre-upload re-read sees a
    // sibling run's 0.4.5, so this build must go back through the guard.
    if (reads === 2) remote.set('release.yaml', existingManifest({ release: '0.4.5' }));
    return memoryFetch(remote)(url);
  };
  const run = (command, args) => {
    if (args[0] === 'cp') copies += 1;
    return { status: 0, stdout: '', stderr: '' };
  };
  const code = await main([
    '--channel', 'release', '--label', '0.4.4', '--upload-dir', dir,
    '--config', config, '--bucket', 'test-bucket', '--endpoint', 'obs.example',
    '--public-base-url', 'https://example.test',
  ], {
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    fetch,
    run,
    sleep: async () => {},
    now: NOW,
  });
  assert.equal(code, 0);
  assert.equal(copies, 0, 'the stale build is never uploaded');
  assert.match(out.join(''), /the manifest changed while this build was being prepared; re-reading and retrying/);
  assert.match(out.join(''), /skipped release 0\.4\.4: 0\.4\.4 is not newer than 0\.4\.5/);
  assert.equal(parseManifest(remote.get('release.yaml')).release.latest_version, '0.4.5');
});

test('a manifest that cannot be read back fails the command after retries', async (t) => {
  const { dir } = makeUpload(t, '0.4.4');
  const remote = new Map([['release.yaml', existingManifest()]]);
  const config = join(dir, 'obsutil-config');
  writeFileSync(config, '', { mode: 0o600 });
  let copies = 0;
  const out = [];
  const err = [];
  const code = await main([
    '--channel', 'release', '--label', '0.4.4', '--upload-dir', dir,
    '--config', config, '--bucket', 'test-bucket', '--endpoint', 'obs.example',
    '--public-base-url', 'https://example.test',
  ], {
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    fetch: memoryFetch(remote), // the object never changes, so read-back never matches
    run: (command, args) => {
      if (args[0] === 'cp') copies += 1;
      return { status: 0, stdout: '', stderr: '' };
    },
    sleep: async () => {},
    now: NOW,
  });
  assert.equal(code, 1);
  assert.equal(copies, 3);
  assert.match(err.join(''), /the public copy differs from the uploaded YAML/);
  assert.match(err.join(''), /could not publish release\.yaml after 3 attempts/);
});

test('--dry-run writes a merged manifest without touching OBS or obsutil', async (t) => {
  const { dir } = makeUpload(t, '0.4.4');
  const existingPath = join(dir, 'existing.yaml');
  writeFileSync(existingPath, existingManifest());
  const output = join(dir, 'next.yaml');
  const out = [];
  const err = [];
  const code = await main([
    '--channel', 'release', '--label', '0.4.4', '--upload-dir', dir,
    '--existing', existingPath, '--dry-run', '--output', output,
  ], {
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    fetch: async () => { throw new Error('dry-run must not use the network'); },
    run: () => { throw new Error('dry-run must not invoke obsutil'); },
    sleep: async () => {},
    now: NOW,
  });
  assert.equal(code, 0);
  assert.equal(err.join(''), '');
  assert.match(out.join(''), /dry-run: wrote /);
  const parsed = parseManifest(readFileSync(output, 'utf8'));
  validateManifest(parsed);
  assert.equal(parsed.updated_at, NOW_ISO);
  assert.equal(parsed.release.latest_version, '0.4.4');
  assert.deepEqual(parsed.daily, parseManifest(existingManifest()).daily);
  assert.equal(readFileSync(existingPath, 'utf8'), existingManifest());
});

test('a missing local --existing file still builds on the public manifest', async (t) => {
  const { dir } = makeUpload(t, '0.4.4');
  const remote = new Map([['release.yaml', existingManifest()]]);
  const config = join(dir, 'obsutil-config');
  writeFileSync(config, '', { mode: 0o600 });
  const out = [];
  const err = [];
  const code = await main([
    '--channel', 'release', '--label', '0.4.4', '--upload-dir', dir,
    '--existing', join(dir, 'not-downloaded.yaml'),
    '--config', config, '--bucket', 'test-bucket', '--endpoint', 'obs.example',
    '--public-base-url', 'https://example.test',
  ], {
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    fetch: memoryFetch(remote),
    run: (command, args) => {
      if (args[0] === 'cp') remote.set('release.yaml', readFileSync(args[1], 'utf8'));
      return { status: 0, stdout: '', stderr: '' };
    },
    sleep: async () => {},
    now: NOW,
  });
  assert.equal(code, 0);
  assert.equal(err.join(''), '');
  const parsed = parseManifest(remote.get('release.yaml'));
  validateManifest(parsed);
  assert.equal(parsed.release.latest_version, '0.4.4');
  assert.deepEqual(parsed.daily, parseManifest(existingManifest()).daily, 'the published daily channel is preserved');
  assert.match(out.join(''), /updated release 0\.4\.3 -> 0\.4\.4/);
});

test('the command rejects a missing channel, label or upload directory', async () => {
  const out = [];
  const err = [];
  const code = await main([], {
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    fetch: async () => new Response('', { status: 404 }),
    run: () => ({ status: 0 }),
  });
  assert.equal(code, 2);
  assert.match(err.join(''), /Usage:/);
});

// ---- workflow wiring -------------------------------------------------------

test('publish-obs updates release.yaml only after the upload links verified', () => {
  const workflow = readFileSync(new URL('../.github/workflows/publish-obs.yml', import.meta.url), 'utf8');
  const upload = workflow.indexOf('      - name: Upload to OBS\n');
  const verify = workflow.indexOf('      - name: Verify the public download links\n');
  const manifest = workflow.indexOf('      - name: Update the release manifest\n');
  const dailyNote = workflow.indexOf('      - name: Point the Daily Builds table at OBS\n');
  const releaseNote = workflow.indexOf('      - name: Add the download table to the release note\n');
  assert.ok(upload >= 0, 'Upload to OBS step is missing');
  assert.ok(verify > upload, 'Verify must follow Upload to OBS');
  assert.ok(manifest > verify, 'the manifest must move after the public links verified');
  assert.ok(manifest < dailyNote && manifest < releaseNote, 'the manifest moves before the release notes are edited');

  const block = workflow.slice(manifest, Math.min(dailyNote, releaseNote));
  assert.match(block, /^      - name: Update the release manifest\n        if: \$\{\{ inputs\.kind == 'release' \|\| inputs\.kind == 'daily' \}\}/m);
  assert.match(block, /node \.ci\/obs-release-manifest\.mjs/);
  assert.match(block, /--channel "\$OBS_KIND"/);
  assert.match(block, /--label "\$OBS_LABEL"/);
  assert.match(block, /--upload-dir upload/);
  assert.match(block, /--prefix "\$OBS_PREFIX"/);
  assert.match(block, /--obsutil "\$RUNNER_TEMP\/obsutil"/);
  assert.match(block, /--config "\$config"/);
  assert.match(block, /--public-base-url "\$OBS_BASE"/);
  assert.match(block, /umask 077/);
  assert.match(block, /trap 'rm -f "\$config"' EXIT/);
  assert.doesNotMatch(block, /secrets\./, 'credentials arrive through the job env, not the step text');
  assert.doesNotMatch(block, /set -x|echo .*OBS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY)/);
  assert.match(workflow, /for report in daily-report\.txt release-report\.txt manifest-report\.txt; do/);
});
