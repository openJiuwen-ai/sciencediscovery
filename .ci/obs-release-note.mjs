// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

// Points the download tables of a release note at Huawei Cloud OBS.
//
// Two tables exist, and they are not the same table:
//
//   daily    The Daily Builds body: one row per date and platform. Every row
//            whose package is anonymously readable from OBS is repointed there,
//            and a build whose rows the body does not carry yet is added, so the
//            GitHub copy of that body needs no writer of its own.
//   release  A version's release note: every download table it carries (the
//            Chinese and the English one, say) lists the four packages of that
//            version. Tables are added where the note has none, and each table's
//            rows are repointed.
//
// No link is written before an anonymous HEAD answered 200 for it. A row whose
// package is not in OBS keeps the link it had — a release note must not point at
// an object nobody can download — and a build whose own packages are not
// readable fails the command instead of publishing a table that does not work.
//
// Usage:
//   node .ci/obs-release-note.mjs daily --body <file> --base-url <https://host/daily> \
//     [--packages <json>] [--output <file>]
//   node .ci/obs-release-note.mjs release --body <file> --packages <json> \
//     [--output <file>]
//
// --packages is the build's own packages as [{ name, os, url }]. It is optional
// in daily mode, where a body is then repointed without anything being added.
// In daily mode every other name the body lists is looked up under --base-url at
// the date its name carries; in release mode nothing but those packages is
// touched.

import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const DAILY_TITLE = '# Daily Builds';
export const DAILY_COLUMNS = ['日期', '操作系统', '包名', '下载链接'];
export const RELEASE_COLUMNS = ['平台 / Platform', '文件 / Asset', '下载 / Download'];
export const DOWNLOAD_HEADING = '## 📥 下载 / Download';
export const DOWNLOAD_NOTE = '安装包统一托管在华为云 OBS，便于国内下载。';

const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
const isRow = (line) => /^\s*\|/.test(line);
const isSeparator = (line) => isRow(line) && cells(line).every((cell) => /^:?-{3,}:?$/.test(cell));
const row = (values) => `| ${values.join(' | ')} |`;
const assetOf = (cell) => /^`?(ScienceDiscovery-[^`]+)`?$/.exec(cell)?.[1] ?? null;
const linkOf = (cell) => /^\[([^\]]*)\]\(([^)]*)\)$/.exec(cell);

// ---- the Daily Builds table ------------------------------------------------

/** The YYYYMMDD stamp a daily package name carries. */
export const dailyStamp = (name) => /^ScienceDiscovery-(\d{8})-/.exec(name)?.[1] ?? null;

/** The date a daily package name carries, as the table writes it. */
export const dailyDate = (name) => {
  const stamp = dailyStamp(name);
  return stamp ? `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}` : null;
};

const dailyHeader = (line) => {
  const value = cells(line);
  return isRow(line) && value.length === DAILY_COLUMNS.length && value[2] === DAILY_COLUMNS[2];
};

/** Where the rows of the daily table are, or null when the body has no table. */
function dailyTable(lines) {
  const header = lines.findIndex(dailyHeader);
  if (header === -1 || !isSeparator(lines[header + 1] ?? '')) return null;
  let end = header + 2;
  while (end < lines.length && isRow(lines[end])) end += 1;
  return { start: header + 2, end };
}

/** Every package name the daily table lists, in table order and without repeats. */
export const dailyNames = (body) => {
  const lines = body.split('\n');
  const table = dailyTable(lines);
  if (!table) return [];
  const names = [];
  for (let index = table.start; index < table.end; index += 1) {
    const value = cells(lines[index]);
    const name = value.length === DAILY_COLUMNS.length ? assetOf(value[2]) : null;
    if (name) names.push(name);
  }
  return [...new Set(names)];
};

/**
 * Repoints the daily table at OBS and adds the rows of a build it lacks.
 *
 * `urlFor` answers the OBS URL of a package the body already lists, or a falsy
 * value when that package is not readable from OBS; such a row keeps its link.
 * Only the link cell of a row is ever rewritten.
 */
export function updateDailyBody(body, { packages = [], urlFor = () => null } = {}) {
  const lines = body.split('\n');
  while (lines.length > 1 && lines.at(-1) === '') lines.pop();
  const report = { added: [], rewritten: [], current: [], kept: [] };
  let table = dailyTable(lines);
  if (!table) {
    const header = [row(DAILY_COLUMNS), row(DAILY_COLUMNS.map(() => '---'))];
    if (body.trim() === '') lines.splice(0, lines.length, DAILY_TITLE, '', ...header);
    else lines.push('', ...header);
    table = dailyTable(lines);
  }

  const listed = new Set();
  for (let index = table.start; index < table.end; index += 1) {
    const value = cells(lines[index]);
    const name = value.length === DAILY_COLUMNS.length ? assetOf(value[2]) : null;
    if (!name) continue;
    listed.add(name);
    const url = urlFor(name);
    if (!url) {
      report.kept.push(name);
      continue;
    }
    const link = linkOf(value[3]);
    if (link?.[2] === url) {
      report.current.push(name);
      continue;
    }
    value[3] = `[${link?.[1] ?? '下载'}](${url})`;
    lines[index] = row(value);
    report.rewritten.push(name);
  }

  const missing = packages.filter((entry) => !listed.has(entry.name));
  if (missing.length) {
    lines.splice(table.start, 0, ...missing.map((entry) => {
      const date = dailyDate(entry.name);
      if (!date) throw new Error(`${entry.name} carries no YYYYMMDD date`);
      return row([date, entry.os, entry.name, `[下载](${entry.url})`]);
    }));
    report.added.push(...missing.map((entry) => entry.name));
  }

  const next = `${lines.join('\n').replace(/\n*$/, '')}\n`;
  return { body: next, changed: next !== body, report };
}

// ---- a version's download table --------------------------------------------

const downloadHeading = (line) => /^##\s+(?:\S+\s+)?(?:下载(?:\s*\/\s*Download)?|Download(?:\s*\/\s*下载)?)\s*$/i.test(line);
const releaseHeader = (line) => {
  const value = cells(line);
  return isRow(line) && value.length >= RELEASE_COLUMNS.length && /Asset|文件/.test(value[1]);
};
const obsHosting = (line) => line
  .replace('安装包统一托管在 GitCode', '安装包统一托管在华为云 OBS')
  .replace('The installers are hosted on GitCode', 'The installers are hosted on Huawei Cloud OBS');

/**
 * Adds the download table of a version to its release note, or repoints every
 * download table the note already has — a bilingual note carries one per
 * language, and both are the same packages.
 *
 * Only the link cell of a row whose asset is one of `packages` is rewritten: the
 * platform label a person wrote, a link text in another language and any column
 * beyond the link (a SHA256 column, say) are left exactly as they were. A
 * package a table does not list is appended to that table. A sentence that says
 * the installers are hosted on GitCode is corrected to OBS, since the links in
 * the same note now point there.
 */
export function upsertDownloadTable(body, { packages = [] } = {}) {
  const lines = body.split('\n');
  while (lines.length > 1 && lines.at(-1) === '') lines.pop();
  const report = { added: [], rewritten: [], current: [] };
  const record = (state, name) => {
    if (!report[state].includes(name)) report[state].push(name);
  };
  const byName = new Map(packages.map((entry) => [entry.name, entry]));

  const headings = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (downloadHeading(lines[index])) headings.push(index);
  }

  if (headings.length === 0) {
    const section = [
      DOWNLOAD_HEADING,
      '',
      row(RELEASE_COLUMNS),
      row(RELEASE_COLUMNS.map(() => '---')),
      ...packages.map((entry) => row([entry.os, entry.name, `[下载](${entry.url})`])),
      '',
      DOWNLOAD_NOTE,
    ];
    const first = lines.findIndex((line) => /^##\s/.test(line));
    if (first === -1) {
      if (body.trim() !== '') lines.push('');
      lines.push(...section);
    } else {
      lines.splice(first, 0, ...section, '');
    }
    for (const entry of packages) record('added', entry.name);
  } else {
    // Bottom-up, so a table that gains rows shifts only the lines below it and
    // the indices of the tables and headings still to visit stay valid.
    for (const heading of headings.sort((a, b) => b - a)) {
      let end = heading + 1;
      while (end < lines.length && !/^##\s/.test(lines[end])) end += 1;

      const headers = [];
      for (let index = heading + 1; index < end - 1; index += 1) {
        if (releaseHeader(lines[index]) && isSeparator(lines[index + 1])) headers.push(index);
      }
      if (headers.length === 0) {
        lines.splice(heading + 1, 0, '', row(RELEASE_COLUMNS), row(RELEASE_COLUMNS.map(() => '---')));
        headers.push(heading + 2);
      }

      for (const header of headers.sort((a, b) => b - a)) {
        let last = header + 1;
        const listed = new Set();
        let index = header + 2;
        while (index < lines.length && isRow(lines[index])) {
          last = index;
          const value = cells(lines[index]);
          const name = value.length >= RELEASE_COLUMNS.length ? assetOf(value[1]) : null;
          if (name) {
            listed.add(name);
            const entry = byName.get(name);
            if (entry) {
              const link = linkOf(value[2]);
              if (link?.[2] === entry.url) {
                record('current', name);
              } else {
                value[2] = `[${link?.[1] ?? '下载'}](${entry.url})`;
                lines[index] = row(value);
                record('rewritten', name);
              }
            }
          }
          index += 1;
        }
        const missing = packages.filter((entry) => !listed.has(entry.name));
        if (missing.length) {
          lines.splice(last + 1, 0, ...missing.map((entry) => row([entry.os, entry.name, `[下载](${entry.url})`])));
          for (const entry of missing) record('added', entry.name);
        }
      }
    }
  }

  for (let index = 0; index < lines.length; index += 1) lines[index] = obsHosting(lines[index]);

  const next = `${lines.join('\n').replace(/\n*$/, '')}\n`;
  return { body: next, changed: next !== body, report };
}

/**
 * The public base URL of the bucket: an explicit setting wins, a bucket name
 * with a dot is addressed by path because it cannot match the endpoint's
 * wildcard certificate, and every other bucket uses virtual hosting. The
 * workflow derives the same value in publish-obs.yml.
 */
export const obsPublicBaseUrl = ({ bucket, endpoint, publicBaseUrl = '' }) => {
  const configured = (publicBaseUrl ?? '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  return bucket.includes('.') ? `https://${endpoint}/${bucket}` : `https://${bucket}.${endpoint}`;
};

// ---- the command -----------------------------------------------------------

const USAGE = `Usage:
  obs-release-note.mjs daily --body <file> --base-url <https://host/daily> [--packages <json>] [--output <file>]
  obs-release-note.mjs release --body <file> --packages <json> [--output <file>]`;

const parseOptions = (argv) => {
  const parsed = new Map();
  for (let index = 0; index < argv.length; index += 2) parsed.set(argv[index].replace(/^--/, ''), argv[index + 1]);
  return parsed;
};

const readPackages = (file) => {
  const packages = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(packages) || packages.some((entry) => !entry?.name || !entry?.os || !entry?.url)) {
    throw new Error(`${file} must hold [{ name, os, url }]`);
  }
  return packages;
};

async function pool(items, limit, worker) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) await worker(queue.shift());
  }));
}

/**
 * Whether an anonymous HEAD answers 200 for a URL. A 4xx is an answer — the
 * object is not readable and asking again will not change that — while a
 * timeout or a 5xx is retried.
 */
export async function reachable(url, {
  fetchImpl = globalThis.fetch,
  attempts = 3,
  timeoutMs = 30000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let status = 0;
    try {
      status = (await fetchImpl(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })).status;
    } catch {
      status = 0;
    }
    if (status === 200) return true;
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) return false;
    if (attempt < attempts) await sleep(1000 * attempt);
  }
  return false;
}

/**
 * Runs the command and answers its exit code. `io` carries the streams, the
 * fetch and the backoff, so a case can drive it without a network.
 */
export async function main(argv = process.argv.slice(2), io = {}) {
  const out = io.out ?? ((text) => process.stdout.write(text));
  const err = io.err ?? ((text) => process.stderr.write(text));
  const fetchImpl = io.fetch ?? globalThis.fetch;
  const sleep = io.sleep;
  const [mode, ...rest] = argv;
  const parsed = parseOptions(rest);
  const bodyFile = parsed.get('body');
  const packagesFile = parsed.get('packages');
  if (!['daily', 'release'].includes(mode) || !bodyFile || (mode === 'release' && !packagesFile)) {
    err(`${USAGE}\n`);
    return 2;
  }

  let body;
  let packages = [];
  try {
    body = readFileSync(bodyFile, 'utf8');
    if (packagesFile) packages = readPackages(packagesFile);
  } catch (error) {
    err(`${error.message}\n`);
    return 2;
  }

  let result;
  if (mode === 'daily') {
    const base = (parsed.get('base-url') ?? '').replace(/\/+$/, '');
    if (!base) {
      err(`--base-url is required in daily mode\n${USAGE}\n`);
      return 2;
    }
    const urls = new Map();
    await pool([...new Set([...dailyNames(body), ...packages.map((entry) => entry.name)])], 8, async (name) => {
      const stamp = dailyStamp(name);
      if (!stamp) return;
      const url = `${base}/${stamp}/${name}`;
      if (await reachable(url, { fetchImpl, sleep })) urls.set(name, url);
    });
    const unreadable = packages.filter((entry) => !urls.has(entry.name)).map((entry) => entry.name).sort();
    if (unreadable.length) {
      err(`not readable from OBS: ${unreadable.join(', ')}\n`);
      return 1;
    }
    result = updateDailyBody(body, {
      packages: packages.map((entry) => ({ ...entry, url: urls.get(entry.name) })),
      urlFor: (name) => urls.get(name) ?? null,
    });
  } else {
    const unreadable = [];
    await pool(packages, 4, async (entry) => {
      if (!(await reachable(entry.url, { fetchImpl, sleep }))) unreadable.push(entry.name);
    });
    if (unreadable.length) {
      err(`not readable from OBS: ${unreadable.sort().join(', ')}\n`);
      return 1;
    }
    result = upsertDownloadTable(body, { packages });
  }

  const output = parsed.get('output');
  if (output) writeFileSync(output, result.body);
  else out(result.body);
  for (const [state, names] of Object.entries(result.report)) {
    for (const name of names) out(`${state} ${name}\n`);
  }
  return 0;
}

// The command is normally run as `node .ci/obs-release-note.mjs`, and a checkout
// reached through a symlink resolves to its real path by the time the module
// knows its own URL. Both spellings are this file; anything else is an import.
const entry = process.argv[1];
if (entry && [pathToFileURL(entry).href, pathToFileURL(realpathSync(entry)).href].includes(import.meta.url)) {
  process.exitCode = await main();
}
