// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTest } from '../test/support/tagged/compat.mjs';
import {
  dailyDate,
  dailyNames,
  main,
  obsPublicBaseUrl,
  reachable,
  updateDailyBody,
  upsertDownloadTable,
} from './obs-release-note.mjs';

// Same tags as every other `.ci` case, so this file is collected by the shared
// plan and run in the UT slice rather than being a step of its own.
const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64'] });

const HOST = 'https://sciencediscovery-releases.obs.cn-north-4.myhuaweicloud.com';
const GITCODE = 'https://gitcode.com/openJiuwen/sciencediscovery/releases/download/daily';
const DAILY_HEADER = ['| 日期 | 操作系统 | 包名 | 下载链接 |', '| --- | --- | --- | --- |'];
const RELEASE_HEADER = ['| 平台 / Platform | 文件 / Asset | 下载 / Download |', '| --- | --- | --- |'];
const dailyRow = (date, os, name, url) => `| ${date} | ${os} | ${name} | [下载](${url}) |`;
const releaseRow = (os, name, url) => `| ${os} | ${name} | [下载](${url}) |`;

const PLATFORMS = [
  ['mac-arm64.dmg', 'macOS (arm64)'],
  ['win-x64-setup.exe', 'Windows (x64)'],
  ['linux-x86_64', 'Linux (x86_64)'],
  ['linux-aarch64', 'Linux (aarch64)'],
];
const dailyBuild = (stamp) => PLATFORMS.map(([suffix, os]) => ({
  name: `ScienceDiscovery-${stamp}-${suffix}`,
  os,
  url: `${HOST}/daily/${stamp}/ScienceDiscovery-${stamp}-${suffix}`,
}));
const releaseBuild = (version) => PLATFORMS.map(([suffix, os]) => ({
  name: `ScienceDiscovery-${version}-${suffix}`,
  os,
  url: `${HOST}/release/${version}/ScienceDiscovery-${version}-${suffix}`,
}));
const urlOf = (build) => (name) => build.find((entry) => entry.name === name)?.url ?? null;

// ---- the Daily Builds table ------------------------------------------------

test('a daily row is repointed only when its package is readable from OBS', () => {
  const inObs = 'ScienceDiscovery-20261213-mac-arm64.dmg';
  const body = [
    '# Daily Builds',
    '',
    ...DAILY_HEADER,
    dailyRow('2026-12-13', 'macOS (arm64)', inObs, `${GITCODE}/${inObs}`),
    dailyRow('2026-12-12', 'Windows (x64)', 'ScienceDiscovery-20261212-win-x64-setup.exe', `${GITCODE}/ScienceDiscovery-20261212-win-x64-setup.exe`),
    '',
  ].join('\n');

  const { body: next, report } = updateDailyBody(body, {
    urlFor: (name) => (name === inObs ? `${HOST}/daily/20261213/${name}` : null),
  });

  assert.equal(next, [
    '# Daily Builds',
    '',
    ...DAILY_HEADER,
    dailyRow('2026-12-13', 'macOS (arm64)', inObs, `${HOST}/daily/20261213/${inObs}`),
    dailyRow('2026-12-12', 'Windows (x64)', 'ScienceDiscovery-20261212-win-x64-setup.exe', `${GITCODE}/ScienceDiscovery-20261212-win-x64-setup.exe`),
    '',
  ].join('\n'));
  assert.deepEqual(report, { added: [], rewritten: [inObs], current: [], kept: ['ScienceDiscovery-20261212-win-x64-setup.exe'] });
});

test('a build the daily table does not list gets its four rows on top, and only once', () => {
  const older = 'ScienceDiscovery-20261212-win-x64-setup.exe';
  const body = ['# Daily Builds', '', ...DAILY_HEADER, dailyRow('2026-12-12', 'Windows (x64)', older, `${GITCODE}/${older}`), ''].join('\n');
  const build = dailyBuild('20261213');

  const first = updateDailyBody(body, { packages: build, urlFor: urlOf(build) });
  const lines = first.body.split('\n');
  const start = lines.indexOf(DAILY_HEADER[1]) + 1;
  assert.deepEqual(lines.slice(start, start + 4), build.map((entry) => dailyRow('2026-12-13', entry.os, entry.name, entry.url)));
  assert.equal(lines[start + 4], dailyRow('2026-12-12', 'Windows (x64)', older, `${GITCODE}/${older}`));
  assert.deepEqual(first.report.added, build.map((entry) => entry.name));
  assert.deepEqual(first.report.kept, [older]);

  const second = updateDailyBody(first.body, { packages: build, urlFor: urlOf(build) });
  assert.equal(second.body, first.body);
  assert.deepEqual(second.report.added, []);
  assert.deepEqual(second.report.current, build.map((entry) => entry.name));
});

test('an unsigned DMG keeps a row of its own instead of displacing the signed one', () => {
  const body = ['# Daily Builds', '', ...DAILY_HEADER, ''].join('\n');
  const signed = dailyBuild('20261213')[0];
  const unsigned = {
    name: 'ScienceDiscovery-20261213-mac-arm64-unsigned.dmg',
    os: 'macOS (arm64, unsigned)',
    url: `${HOST}/daily/20261213/ScienceDiscovery-20261213-mac-arm64-unsigned.dmg`,
  };
  const { body: next } = updateDailyBody(body, { packages: [signed, unsigned], urlFor: urlOf([signed, unsigned]) });
  assert.ok(next.includes(dailyRow('2026-12-13', 'macOS (arm64)', signed.name, signed.url)));
  assert.ok(next.includes(dailyRow('2026-12-13', 'macOS (arm64, unsigned)', unsigned.name, unsigned.url)));
});

test('a daily body without a table gets one, and an empty body gets the title', () => {
  const build = dailyBuild('20261213');
  const rows = build.map((entry) => dailyRow('2026-12-13', entry.os, entry.name, entry.url));

  const prose = updateDailyBody('每日构建，见下表。\n', { packages: build, urlFor: urlOf(build) });
  assert.equal(prose.body, ['每日构建，见下表。', '', ...DAILY_HEADER, ...rows, ''].join('\n'));

  const empty = updateDailyBody('', { packages: build, urlFor: urlOf(build) });
  assert.equal(empty.body, ['# Daily Builds', '', ...DAILY_HEADER, ...rows, ''].join('\n'));
  assert.deepEqual(dailyNames(empty.body), build.map((entry) => entry.name));
  assert.deepEqual(dailyNames('没有表格。\n'), []);
});

test('the date of a daily row is the one its package name carries', () => {
  assert.equal(dailyDate('ScienceDiscovery-20261213-linux-x86_64'), '2026-12-13');
  assert.equal(dailyDate('ScienceDiscovery-0.4.2-linux-x86_64'), null);
  assert.throws(
    () => updateDailyBody('', { packages: [{ name: 'ScienceDiscovery-0.4.2-linux-x86_64', os: 'Linux (x86_64)', url: `${HOST}/x` }] }),
    /carries no YYYYMMDD date/u,
  );
});

// ---- a version's download table --------------------------------------------

test('a note without a download section gets one before its first heading', () => {
  const generated = [
    '**12 commits** · **3 pull requests**',
    '',
    '<!-- Highlights: what this release means, in a few lines, above the generated',
    '     sections below. A release nobody can read the point of is a tag with',
    '     binaries attached. Edit this release to add them, then delete this note. -->',
    '',
    "## What's Changed",
    '',
    '* fix a thing by @someone in https://github.com/openJiuwen-ai/sciencediscovery/pull/1',
    '',
    '## Contributors',
    '',
    '@someone',
    '',
  ].join('\n');
  const build = releaseBuild('0.4.2');

  const { body, report } = upsertDownloadTable(generated, { packages: build });
  const lines = body.split('\n');
  const heading = lines.indexOf('## 📥 下载 / Download');
  assert.deepEqual(lines.slice(heading, heading + 11), [
    '## 📥 下载 / Download',
    '',
    ...RELEASE_HEADER,
    ...build.map((entry) => releaseRow(entry.os, entry.name, entry.url)),
    '',
    '安装包统一托管在华为云 OBS，便于国内下载。',
    '',
  ]);
  assert.equal(lines[heading + 11], "## What's Changed");
  assert.ok(body.endsWith(generated.slice(generated.indexOf("## What's Changed"))));
  assert.deepEqual(report, { added: build.map((entry) => entry.name), rewritten: [], current: [] });
});

test('an existing download table is repointed in place, and what a person added survives', () => {
  const version = '0.4.0-rc1';
  const build = releaseBuild(version);
  const byName = new Map(build.map((entry) => [entry.name, entry]));
  const win = byName.get(`ScienceDiscovery-${version}-win-x64-setup.exe`);
  const linux = byName.get(`ScienceDiscovery-${version}-linux-x86_64`);
  const mac = byName.get(`ScienceDiscovery-${version}-mac-arm64.dmg`);
  const aarch64 = byName.get(`ScienceDiscovery-${version}-linux-aarch64`);
  const github = `https://github.com/openJiuwen-ai/sciencediscovery/releases/download/v${version}`;
  const note = [
    `# ScienceDiscovery v${version}`,
    '',
    '## 📥 下载 / Download',
    '',
    '| 平台 / Platform | 文件 / Asset | 下载 / Download | SHA256 |',
    '| --- | --- | --- | --- |',
    `| Windows (x64) | \`${win.name}\` | [下载](${github}/${win.name}) | \`6551f358\` |`,
    `| Linux (x86_64) 💡 | \`${linux.name}\` | [Download](${github}/${linux.name}) | \`de0d2ec5\` |`,
    '',
    '# 中文版',
    '',
    '正文。',
    '',
  ].join('\n');

  const { body, report } = upsertDownloadTable(note, { packages: build });
  const lines = body.split('\n');
  assert.ok(body.includes(`| Windows (x64) | \`${win.name}\` | [下载](${win.url}) | \`6551f358\` |`));
  assert.ok(body.includes(`| Linux (x86_64) 💡 | \`${linux.name}\` | [Download](${linux.url}) | \`de0d2ec5\` |`));
  assert.ok(!body.includes('github.com/openJiuwen-ai/sciencediscovery/releases/download'));
  // The packages the table lacked are appended inside it, above what follows.
  const next = lines.indexOf('# 中文版');
  assert.deepEqual(lines.slice(next - 3, next), [
    releaseRow('macOS (arm64)', mac.name, mac.url),
    releaseRow('Linux (aarch64)', aarch64.name, aarch64.url),
    '',
  ]);
  assert.ok(body.endsWith('# 中文版\n\n正文。\n'));
  assert.deepEqual(report.rewritten, [win.name, linux.name]);
  assert.deepEqual(report.added, [mac.name, aarch64.name]);

  const again = upsertDownloadTable(body, { packages: build });
  assert.equal(again.body, body);
  assert.deepEqual(again.report, { added: [], rewritten: [], current: [win.name, linux.name, mac.name, aarch64.name] });
});

test('a download section that has no table gets one under its heading', () => {
  const build = releaseBuild('0.4.2');
  const note = [
    '# ScienceDiscovery v0.4.2',
    '',
    '## 📥 下载 / Download',
    '',
    '安装包稍后上传。',
    '',
    '## 更新',
    '',
    '正文。',
    '',
  ].join('\n');

  const { body } = upsertDownloadTable(note, { packages: build });
  const lines = body.split('\n');
  const heading = lines.indexOf('## 📥 下载 / Download');
  assert.deepEqual(lines.slice(heading, heading + 8), [
    '## 📥 下载 / Download',
    '',
    ...RELEASE_HEADER,
    ...build.map((entry) => releaseRow(entry.os, entry.name, entry.url)),
  ]);
  assert.deepEqual(lines.slice(heading + 8, heading + 12), ['', '安装包稍后上传。', '', '## 更新']);
  assert.ok(body.endsWith('## 更新\n\n正文。\n'));
});

test('a bilingual note has both download tables repointed and no GitCode link left', () => {
  const version = '0.4.2';
  const build = releaseBuild(version);
  const gitcode = `https://gitcode.com/openJiuwen/sciencediscovery/releases/download/${version}`;
  const chinese = (entry, url) => `| ${entry.os} | ${entry.name} | [下载](${url}) |`;
  const english = (entry, url) => `| ${entry.os} | ${entry.name} | [Download](${url}) |`;
  const note = [
    `# ScienceDiscovery v${version}`,
    '',
    '## 📥 下载 / Download',
    '',
    '| 平台 / Platform | 文件 / Asset | 下载 / Download |',
    '| --- | --- | --- |',
    ...build.map((entry) => chinese(entry, `${gitcode}/${entry.name}`)),
    '',
    '安装包统一托管在 GitCode，便于国内下载。',
    '',
    '## English version',
    '',
    '## 📥 Download',
    '',
    '| Platform | Asset | Download |',
    '| --- | --- | --- |',
    ...build.map((entry) => english(entry, `${gitcode}/${entry.name}`)),
    '',
    'The installers are hosted on GitCode for faster downloads from mainland China.',
    '',
  ].join('\n');
  const expected = [
    `# ScienceDiscovery v${version}`,
    '',
    '## 📥 下载 / Download',
    '',
    '| 平台 / Platform | 文件 / Asset | 下载 / Download |',
    '| --- | --- | --- |',
    ...build.map((entry) => chinese(entry, entry.url)),
    '',
    '安装包统一托管在华为云 OBS，便于国内下载。',
    '',
    '## English version',
    '',
    '## 📥 Download',
    '',
    '| Platform | Asset | Download |',
    '| --- | --- | --- |',
    ...build.map((entry) => english(entry, entry.url)),
    '',
    'The installers are hosted on Huawei Cloud OBS for faster downloads from mainland China.',
    '',
  ].join('\n');

  const { body, report } = upsertDownloadTable(note, { packages: build });
  assert.equal(body, expected);
  assert.ok(!body.includes('gitcode.com'));
  assert.deepEqual(report, { added: [], rewritten: build.map((entry) => entry.name), current: [] });

  const again = upsertDownloadTable(body, { packages: build });
  assert.equal(again.body, body);
  assert.deepEqual(again.report, { added: [], rewritten: [], current: build.map((entry) => entry.name) });
});

test('a download section titled only in English is found', () => {
  const version = '0.4.1';
  const build = releaseBuild(version);
  const gitcode = `https://gitcode.com/openJiuwen/sciencediscovery/releases/download/${version}`;
  const note = [
    `# ScienceDiscovery v${version}`,
    '',
    '## 📥 Download',
    '',
    '| Platform | Asset | Download |',
    '| --- | --- | --- |',
    ...build.map((entry) => `| ${entry.os} | ${entry.name} | [Download](${gitcode}/${entry.name}) |`),
    '',
    "## What's Changed",
    '',
    '* a change',
    '',
  ].join('\n');

  const { body, report } = upsertDownloadTable(note, { packages: build });
  assert.ok(!body.includes('gitcode.com'));
  assert.ok(body.includes(`| ${build[0].os} | ${build[0].name} | [Download](${build[0].url}) |`));
  assert.ok(body.endsWith("## What's Changed\n\n* a change\n"));
  assert.equal((body.match(/^## .*下载.*$/gm) ?? []).length, 0, 'no extra Chinese table is invented');
  assert.deepEqual(report, { added: [], rewritten: build.map((entry) => entry.name), current: [] });
});

test('the public base URL follows the bucket name and an explicit public base', () => {
  const endpoint = 'obs.cn-southwest-2.myhuaweicloud.com';
  assert.equal(
    obsPublicBaseUrl({ bucket: 'sciencediscovery-releases', endpoint }),
    'https://sciencediscovery-releases.obs.cn-southwest-2.myhuaweicloud.com',
  );
  assert.equal(
    obsPublicBaseUrl({ bucket: 'sd.releases', endpoint }),
    'https://obs.cn-southwest-2.myhuaweicloud.com/sd.releases',
    'a bucket name with a dot is addressed by path',
  );
  assert.equal(
    obsPublicBaseUrl({ bucket: 'sd.releases', endpoint, publicBaseUrl: 'https://dl.example.com/' }),
    'https://dl.example.com',
    'an explicit public base wins, without a trailing slash',
  );
});

// ---- the command -----------------------------------------------------------

test('a link counts only when an anonymous HEAD answers 200', async () => {
  const answer = (statuses) => {
    const asked = [];
    const fetchImpl = async (url) => {
      asked.push(url);
      const status = statuses.shift() ?? 500;
      if (status === 0) throw new Error('network is down');
      return { status };
    };
    return { asked, fetchImpl };
  };
  const options = { sleep: async () => {} };

  const refused = answer([403]);
  assert.equal(await reachable('https://obs.example/a', { ...options, fetchImpl: refused.fetchImpl }), false);
  assert.deepEqual(refused.asked, ['https://obs.example/a'], 'a 4xx is an answer, not something to retry');

  const flaky = answer([503, 0, 200]);
  assert.equal(await reachable('https://obs.example/a', { ...options, fetchImpl: flaky.fetchImpl }), true);
  assert.equal(flaky.asked.length, 3);

  const down = answer([500, 500, 500]);
  assert.equal(await reachable('https://obs.example/a', { ...options, fetchImpl: down.fetchImpl }), false);
  assert.equal(down.asked.length, 3);
});

test('the daily command repoints what OBS serves, and refuses a build it cannot read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obs-release-note-'));
  try {
    const build = dailyBuild('20261213');
    const yesterday = 'ScienceDiscovery-20261212-win-x64-setup.exe';
    const older = 'ScienceDiscovery-20261211-linux-x86_64';
    writeFileSync(join(dir, 'body.md'), [
      '# Daily Builds',
      '',
      ...DAILY_HEADER,
      dailyRow('2026-12-13', 'macOS (arm64)', build[0].name, `${GITCODE}/${build[0].name}`),
      dailyRow('2026-12-12', 'Windows (x64)', yesterday, `${GITCODE}/${yesterday}`),
      dailyRow('2026-12-11', 'Linux (x86_64)', older, `${GITCODE}/${older}`),
      '',
    ].join('\n'));
    writeFileSync(join(dir, 'packages.json'), JSON.stringify(build));
    const served = new Set([...build.map((entry) => entry.url), `${HOST}/daily/20261212/${yesterday}`]);
    const out = [];
    const err = [];
    const io = {
      fetch: async (url) => ({ status: served.has(url) ? 200 : 404 }),
      out: (text) => out.push(text),
      err: (text) => err.push(text),
      sleep: async () => {},
    };
    const args = (output) => [
      'daily',
      '--body', join(dir, 'body.md'),
      '--packages', join(dir, 'packages.json'),
      '--base-url', `${HOST}/daily`,
      '--output', output,
    ];

    assert.equal(await main(args(join(dir, 'out.md')), io), 0);
    const next = readFileSync(join(dir, 'out.md'), 'utf8');
    assert.ok(next.includes(dailyRow('2026-12-13', 'macOS (arm64)', build[0].name, build[0].url)));
    assert.ok(next.includes(dailyRow('2026-12-12', 'Windows (x64)', yesterday, `${HOST}/daily/20261212/${yesterday}`)));
    assert.ok(next.includes(dailyRow('2026-12-11', 'Linux (x86_64)', older, `${GITCODE}/${older}`)), 'a date that is not in OBS keeps its link');
    assert.deepEqual(out, [
      ...build.slice(1).map((entry) => `added ${entry.name}\n`),
      `rewritten ${build[0].name}\n`,
      `rewritten ${yesterday}\n`,
      `kept ${older}\n`,
    ]);

    writeFileSync(join(dir, 'packages.json'), JSON.stringify(dailyBuild('20261214')));
    assert.equal(await main(args(join(dir, 'refused.md')), io), 1);
    assert.equal(existsSync(join(dir, 'refused.md')), false, 'a table is never written for a build nobody can download');
    assert.match(err.join(''), /^not readable from OBS: ScienceDiscovery-20261214-/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the release command writes nothing when a package is not readable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obs-release-note-'));
  try {
    const build = releaseBuild('0.4.2');
    writeFileSync(join(dir, 'body.md'), "# ScienceDiscovery v0.4.2\n\n## What's Changed\n\n* a change\n");
    writeFileSync(join(dir, 'packages.json'), JSON.stringify(build));
    const err = [];
    const args = ['release', '--body', join(dir, 'body.md'), '--packages', join(dir, 'packages.json'), '--output', join(dir, 'out.md')];
    const refused = {
      fetch: async (url) => ({ status: url.endsWith('linux-aarch64') ? 403 : 200 }),
      out: () => assert.fail('nothing may be written for an unreadable package'),
      err: (text) => err.push(text),
      sleep: async () => {},
    };
    assert.equal(await main(args, refused), 1);
    assert.equal(existsSync(join(dir, 'out.md')), false);
    assert.deepEqual(err, ['not readable from OBS: ScienceDiscovery-0.4.2-linux-aarch64\n']);

    const served = { ...refused, fetch: async () => ({ status: 200 }), out: () => {} };
    assert.equal(await main(args, served), 0);
    const next = readFileSync(join(dir, 'out.md'), 'utf8');
    assert.ok(next.includes('## 📥 下载 / Download'));
    assert.ok(next.includes(releaseRow('macOS (arm64)', build[0].name, build[0].url)));
    assert.ok(next.endsWith("## What's Changed\n\n* a change\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a command that is missing what it needs fails without touching a file', async () => {
  const io = { out: () => assert.fail('nothing may be written'), err: () => {}, fetch: async () => assert.fail('nothing may be fetched') };
  assert.equal(await main([], io), 2);
  assert.equal(await main(['weekly', '--body', 'body.md'], io), 2);
  assert.equal(await main(['daily', '--body', 'body.md'], io), 2);
  assert.equal(await main(['release', '--body', 'body.md'], io), 2);
});
