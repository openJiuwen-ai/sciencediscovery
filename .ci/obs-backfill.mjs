// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

// Copies the daily packages GitCode already publishes into OBS, so the whole
// Daily Builds table can point at OBS and not only the dates from tonight on.
// Run it once, from a machine that has obsutil on PATH:
//
//   OBS_ACCESS_KEY_ID=... OBS_SECRET_ACCESS_KEY=... GITCODE_TOKEN=... \
//     node .ci/obs-backfill.mjs --bucket <bucket> --endpoint <endpoint> [--dry-run]
//
// One file at a time, and each is removed from disk as soon as OBS has it: the
// table holds tens of gigabytes. A package that is already readable from OBS is
// skipped, so the script can be interrupted and run again. The notes are then
// repointed from what OBS actually serves, the rule the nightly job applies.
// With GH_TOKEN set the `daily` release on GitHub is repointed as well; without
// it only the GitCode note is.

import { spawnSync } from 'node:child_process';
import { createWriteStream, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dailyNames, dailyStamp, obsPublicBaseUrl, reachable, updateDailyBody } from './obs-release-note.mjs';

const GITCODE_API = 'https://api.gitcode.com/api/v5/repos';
const GITHUB_API = 'https://api.github.com/repos';
const GITHUB_HEADERS = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };

const USAGE = `Usage:
  OBS_ACCESS_KEY_ID=... OBS_SECRET_ACCESS_KEY=... GITCODE_TOKEN=... \\
    node .ci/obs-backfill.mjs --bucket <bucket> --endpoint <endpoint> [--public-base-url <https://...>] [--dry-run]

  --gitcode-repo <owner/name>   default openJiuwen/sciencediscovery
  --github-repo <owner/name>    default openJiuwen-ai/sciencediscovery
  --public-base-url <url>       public base of the bucket; defaults to OBS_PUBLIC_BASE_URL,
                                or the virtual-host / path-style URL the name implies
  --tag <tag>                   default daily`;

const parseOptions = (argv) => {
  const parsed = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    if (!argv[index].startsWith('--') || argv[index + 1] === undefined) throw new Error(USAGE);
    parsed.set(argv[index].slice(2), argv[index + 1]);
  }
  return parsed;
};

const request = async (url, { token, headers = {}, ...init } = {}) => {
  const response = await fetch(url, {
    ...init,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
  });
  if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${url} answered ${response.status}`);
  return response;
};

const main = async () => {
  const options = parseOptions(process.argv.slice(2).filter((argument) => argument !== '--dry-run'));
  const dryRun = process.argv.includes('--dry-run');
  const bucket = options.get('bucket');
  const endpoint = options.get('endpoint');
  const repo = options.get('gitcode-repo') ?? 'openJiuwen/sciencediscovery';
  const githubRepo = options.get('github-repo') ?? 'openJiuwen-ai/sciencediscovery';
  const tag = options.get('tag') ?? 'daily';
  const publicBase = options.get('public-base-url') ?? process.env.OBS_PUBLIC_BASE_URL ?? '';
  const { OBS_ACCESS_KEY_ID: accessKey, OBS_SECRET_ACCESS_KEY: secretKey, GITCODE_TOKEN: gitcodeToken, GH_TOKEN: githubToken } = process.env;
  if (!bucket || !endpoint || !accessKey || !secretKey || !gitcodeToken) {
    console.error(USAGE);
    return 2;
  }

  const base = obsPublicBaseUrl({ bucket, endpoint, publicBaseUrl: publicBase });
  const keyOf = (name) => `daily/${dailyStamp(name)}/${name}`;
  const release = await (await request(`${GITCODE_API}/${repo}/releases/${tag}`, { token: gitcodeToken })).json();
  // The note is replaced, not appended to, so a response that carries no body
  // must stop the script rather than empty the table.
  if (typeof release.body !== 'string') throw new Error(`${repo}@${tag} carries no release body`);
  const assets = (release.assets ?? []).filter((asset) => asset.type === 'attach' && dailyStamp(asset.name));
  console.log(`${assets.length} package(s) on ${repo}@${tag}`);
  if (dryRun) {
    for (const asset of assets) {
      const inObs = await reachable(`${base}/${keyOf(asset.name)}`);
      console.log(`${inObs ? 'already in OBS' : 'would copy    '}  ${keyOf(asset.name)}`);
    }
    return 0;
  }

  const directory = mkdtempSync(join(tmpdir(), 'obs-backfill-'));
  let copied = 0;
  let skipped = 0;
  let failed = 0;
  try {
    for (const asset of assets) {
      const key = keyOf(asset.name);
      if (await reachable(`${base}/${key}`)) {
        skipped += 1;
        console.log(`already in OBS  ${key}`);
        continue;
      }
      const file = join(directory, asset.name);
      try {
        const download = await request(`https://gitcode.com/${repo}/releases/download/${tag}/${encodeURIComponent(asset.name)}`, { token: gitcodeToken });
        await pipeline(Readable.fromWeb(download.body), createWriteStream(file));
        const upload = spawnSync('obsutil', [
          'cp', file, `obs://${bucket}/${key}`, '-f', '-acl=public-read', '-vmd5', '-vlength',
          `-i=${accessKey}`, `-k=${secretKey}`, `-e=${endpoint}`,
        ], { stdio: ['ignore', 'ignore', 'inherit'] });
        if (upload.status !== 0) throw new Error(`obsutil exited ${upload.status ?? 'on a signal'}`);
        if (!(await reachable(`${base}/${key}`))) throw new Error(`${base}/${key} is not readable after the upload`);
        copied += 1;
        console.log(`copied          ${key} (${statSync(file).size} bytes)`);
      } catch (error) {
        failed += 1;
        console.error(`FAILED          ${key}: ${error.message}`);
      } finally {
        rmSync(file, { force: true });
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  console.log(`copied ${copied}, already in OBS ${skipped}, failed ${failed}`);

  // What the notes point at is decided by OBS, not by what was copied: a row
  // whose package is not readable there keeps the link it had.
  const repoint = async (body) => {
    const urls = new Map();
    for (const name of dailyNames(body)) {
      const url = `${base}/${keyOf(name)}`;
      if (await reachable(url)) urls.set(name, url);
    }
    return updateDailyBody(body, { urlFor: (name) => urls.get(name) ?? null });
  };

  const gitcodeBody = release.body;
  const gitcode = await repoint(gitcodeBody);
  if (gitcode.body !== gitcodeBody) {
    await request(`${GITCODE_API}/${repo}/releases/${tag}`, {
      method: 'PATCH',
      token: gitcodeToken,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tag_name: tag, name: release.name, body: gitcode.body }),
    });
    console.log(`GitCode ${repo}@${tag}: ${gitcode.report.rewritten.length} row(s) repointed, ${gitcode.report.kept.length} kept`);
  } else {
    console.log(`GitCode ${repo}@${tag}: nothing to repoint`);
  }

  if (githubToken) {
    const github = await (await request(`${GITHUB_API}/${githubRepo}/releases/tags/${tag}`, { token: githubToken, headers: GITHUB_HEADERS })).json();
    const githubBody = github.body ?? '';
    const repointed = await repoint(githubBody);
    if (repointed.body !== githubBody) {
      await request(`${GITHUB_API}/${githubRepo}/releases/${github.id}`, {
        method: 'PATCH',
        token: githubToken,
        headers: { ...GITHUB_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: repointed.body }),
      });
      console.log(`GitHub ${githubRepo}@${tag}: ${repointed.report.rewritten.length} row(s) repointed, ${repointed.report.kept.length} kept`);
    } else {
      console.log(`GitHub ${githubRepo}@${tag}: nothing to repoint`);
    }
  } else {
    console.log('GH_TOKEN is not set; the GitHub daily note was left as it is');
  }
  return failed ? 1 : 0;
};

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
