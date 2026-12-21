// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

// Maintains release.yaml at the root of the OBS bucket: the manifest the
// desktop updater reads to decide whether a newer build exists.
//
// The manifest has two channels and keeps the shape of the hand-created file:
//
//   schema_version: 1
//   updated_at: ISO-8601 (+08:00)
//   default_channel: release
//   release: { latest_version, latest_package, packages: { <platform>: { file, path, sha256 } } }
//   daily:   { build_date, latest_package, packages: { <platform>: { file, path, sha256 } } }
//
// Each run owns exactly one channel. It maps the package files in the upload
// directory to platform keys, takes each SHA-256 from the .sha256 sidecar the
// build wrote beside the file, replaces that channel, and leaves the other
// channel, schema_version, default_channel and the leading comments untouched.
// The mac-arm64 package is required: latest_package names it, and a build
// without it fails instead of writing half a manifest.
//
// A channel never moves backwards. release is replaced only when the new
// x.y.z version is strictly greater than the existing latest_version; daily
// only when the new YYYYMMDD date is strictly later than build_date. A missing
// channel is initialized. An equal or older build prints "skipped" and exits
// 0 without uploading, so re-running an old tag cannot overwrite a newer
// manifest. Because the guard is strict, republishing the same version or date
// with different bytes is left alone; repair such a channel by hand (see
// .ci/README.md).
//
// The command reads the current manifest from the public URL (the root object
// is uploaded public-read), merges, uploads obs://<bucket>/release.yaml with
// -f -acl=public-read, and reads it back anonymously. It re-reads before the
// upload and retries a read-back conflict. OBS has no conditional PUT, so two
// runs that truly overlap can still race; the read-check, monotonic guard and
// read-back limit that window, and Nightly and Release runs do not normally
// overlap. Credentials are never printed: when no --config is supplied, a
// temporary obsutil config is created with mode 0600 and removed on exit.
//
// Usage:
//   node .ci/obs-release-manifest.mjs --channel <release|daily> \
//     --label <version|YYYYMMDD> --upload-dir <upload/> \
//     [--prefix <release/0.4.3|daily/20261217>] [--existing <file>] \
//     [--output <file>] [--dry-run]
//
// OBS settings come from --bucket/--endpoint/--public-base-url or OBS_BUCKET,
// OBS_ENDPOINT and OBS_PUBLIC_BASE_URL. --obsutil names the binary (default:
// OBSUTIL or obsutil on PATH); --config names a prepared obsutil config; without
// it OBS_ACCESS_KEY_ID, OBS_SECRET_ACCESS_KEY and an endpoint are required.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { obsPublicBaseUrl } from './obs-release-note.mjs';

export const SCHEMA_VERSION = 1;
export const DEFAULT_CHANNEL = 'release';
export const MANIFEST_KEY = 'release.yaml';
export const PLATFORM_ORDER = ['mac-arm64', 'win-x64', 'linux-x86_64', 'linux-aarch64'];
export const DEFAULT_HEADER = [
  '# ScienceDiscovery 升级清单',
  '# 由 .ci/obs-release-manifest.mjs 自动维护；手工回填时保持字段与格式。',
];

const PLATFORM_SUFFIXES = [
  ['mac-arm64.dmg', 'mac-arm64'],
  ['mac-arm64-unsigned.dmg', 'mac-arm64'],
  ['win-x64-setup.exe', 'win-x64'],
  ['linux-x86_64', 'linux-x86_64'],
  ['linux-aarch64', 'linux-aarch64'],
];

const ROOT_ORDER = ['schema_version', 'updated_at', 'default_channel', 'release', 'daily'];
const CHANNEL_ORDER = {
  release: ['latest_version', 'latest_package', 'packages'],
  daily: ['build_date', 'latest_package', 'packages'],
};
const PACKAGE_ORDER = ['file', 'path', 'sha256'];

const FETCH_ATTEMPTS = 3;
const UPLOAD_ATTEMPTS = 3;
const VERIFY_ATTEMPTS = 4;

// ---- versions and dates ----------------------------------------------------

/** Parse strict dotted x.y.z; a leading v is tolerated when reading a file. */
export function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/u.exec(value.trim());
  if (!match) return null;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (parts.some((part) => !Number.isSafeInteger(part) || part < 0)) return null;
  return parts;
}

export function compareSemver(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

/** Normalize YYYYMMDD, rejecting impossible calendar dates. */
export function normalizeBuildDate(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const match = /^(\d{4})(\d{2})(\d{2})$/u.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return text;
}

/** The Asia/Shanghai wall clock, written as ISO-8601 with an explicit +08:00. */
export function formatTimestamp(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error('updated_at needs a valid date');
  return new Date(date.getTime() + 8 * 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/u, '+08:00');
}

function requireChannelLabel(channel, label) {
  if (channel === 'release') {
    if (typeof label !== 'string' || !/^\d+\.\d+\.\d+$/u.test(label.trim())) {
      throw new Error(`release label must be a version such as 0.4.3, not ${JSON.stringify(label)}`);
    }
    return label.trim();
  }
  if (channel === 'daily') {
    if (typeof label !== 'string' || !/^\d{8}$/u.test(label.trim())) {
      throw new Error(`daily label must be a YYYYMMDD date, not ${JSON.stringify(label)}`);
    }
    const normalized = normalizeBuildDate(label);
    if (normalized === null) throw new Error(`daily label must be a real YYYYMMDD date, not ${JSON.stringify(label)}`);
    return normalized;
  }
  throw new Error(`channel must be release or daily, not ${JSON.stringify(channel)}`);
}

// ---- packages in upload/ ---------------------------------------------------

/** The platform key a package name maps to, or null for anything else. */
export function platformForFile(name, label) {
  if (typeof name !== 'string') return null;
  const prefix = `ScienceDiscovery-${label}-`;
  if (!name.startsWith(prefix)) return null;
  const suffix = name.slice(prefix.length);
  const match = PLATFORM_SUFFIXES.find(([candidate]) => candidate === suffix);
  return match ? match[1] : null;
}

/** Read a sha256sum sidecar: "<64 hex>  <file>" (an optional "*" is accepted). */
export function parseSha256Sidecar(text, file) {
  if (typeof text !== 'string') throw new Error(`checksum sidecar for ${file} is not text`);
  const lines = text.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) throw new Error(`checksum sidecar for ${file} is empty`);
  if (lines.length > 1) throw new Error(`checksum sidecar for ${file} carries more than one line`);
  const [hash, ...rest] = lines[0].split(/\s+/u);
  if (!/^[0-9a-fA-F]{64}$/u.test(hash ?? '')) {
    throw new Error(`checksum sidecar for ${file} does not start with a SHA-256`);
  }
  const named = rest.join(' ').replace(/^\*/u, '');
  if (named !== '' && named !== file) {
    throw new Error(`checksum sidecar for ${file} names ${named} instead`);
  }
  return hash.toLowerCase();
}

function normalizeSha256(value, file) {
  if (typeof value !== 'string' || !/^[0-9a-fA-F]{64}$/u.test(value.trim())) {
    throw new Error(`sha256 for ${file} must be 64 hexadecimal characters`);
  }
  return value.trim().toLowerCase();
}

function normalizePrefix(prefix) {
  if (typeof prefix !== 'string') throw new Error('prefix must be a non-empty string');
  const cleaned = prefix.trim().replace(/^\/+|\/+$/gu, '');
  if (cleaned === '') throw new Error('prefix must be a non-empty string');
  const parts = cleaned.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error(`prefix ${JSON.stringify(prefix)} must be a simple relative path`);
  }
  if (/^[a-z][a-z0-9+.-]*:/iu.test(cleaned)) {
    throw new Error(`prefix ${JSON.stringify(prefix)} must be a relative path`);
  }
  return parts.join('/');
}

/**
 * Map the package files in uploadDir to platform entries. The mac-arm64
 * package is required; every package file needs its .sha256 sidecar, and a
 * file that does not belong to this label or platform is an error rather than
 * a silently dropped platform.
 */
export function collectPackages({ channel, label, uploadDir, prefix } = {}) {
  const normalizedLabel = requireChannelLabel(channel, label);
  const normalizedPrefix = normalizePrefix(prefix ?? `${channel}/${normalizedLabel}`);
  if (typeof uploadDir !== 'string' || uploadDir === '') throw new Error('uploadDir is required');
  let entries;
  try {
    entries = readdirSync(uploadDir);
  } catch (error) {
    throw new Error(`cannot read upload directory ${uploadDir}: ${error.message}`);
  }
  entries = [...entries].sort();
  const sidecars = new Set(entries.filter((name) => name.endsWith('.sha256') && name.startsWith('ScienceDiscovery-')));
  for (const sidecar of sidecars) {
    const base = sidecar.slice(0, -'.sha256'.length);
    if (!entries.includes(base)) throw new Error(`orphan checksum sidecar ${sidecar} in ${uploadDir}`);
  }

  const mapped = [];
  const platformFiles = new Map();
  for (const file of entries) {
    if (file.endsWith('.sha256') || !file.startsWith('ScienceDiscovery-')) continue;
    const platform = platformForFile(file, normalizedLabel);
    if (platform === null) {
      throw new Error(`unexpected package ${file} in ${uploadDir}: expected ScienceDiscovery-${normalizedLabel}-<platform>`);
    }
    const sidecar = `${file}.sha256`;
    if (!sidecars.has(sidecar)) throw new Error(`missing checksum sidecar ${sidecar} for ${file}`);
    if (platformFiles.has(platform)) {
      throw new Error(`both ${platformFiles.get(platform)} and ${file} map to ${platform}`);
    }
    let text;
    try {
      text = readFileSync(join(uploadDir, sidecar), 'utf8');
    } catch (error) {
      throw new Error(`cannot read checksum sidecar ${sidecar}: ${error.message}`);
    }
    const sha256 = parseSha256Sidecar(text, file);
    platformFiles.set(platform, file);
    mapped.push({ platform, file, path: `${normalizedPrefix}/${file}`, sha256 });
  }

  if (!platformFiles.has('mac-arm64')) {
    throw new Error(
      `no mac-arm64 package in ${uploadDir} (expected ScienceDiscovery-${normalizedLabel}-mac-arm64.dmg `
      + 'or -mac-arm64-unsigned.dmg); refusing to write an incomplete manifest',
    );
  }

  const rank = (platform) => {
    const index = PLATFORM_ORDER.indexOf(platform);
    return index === -1 ? PLATFORM_ORDER.length : index;
  };
  return mapped.sort((left, right) => rank(left.platform) - rank(right.platform));
}

// ---- the YAML subset release.yaml uses -------------------------------------

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

function stripComment(text) {
  let quote = null;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quote === '"') {
      if (character === '\\') index += 1;
      else if (character === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (character === "'") {
        if (text[index + 1] === "'") index += 1;
        else quote = null;
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '#' && (index === 0 || /\s/u.test(text[index - 1]))) return text.slice(0, index);
  }
  return text;
}

function parseScalar(text, fail) {
  if (text.startsWith('"')) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed !== 'string') fail('quoted scalar must be a string');
      return parsed;
    } catch {
      fail('invalid double-quoted scalar');
    }
  }
  if (text.startsWith("'")) {
    if (text.length < 2 || !text.endsWith("'")) fail('unterminated single-quoted scalar');
    return text.slice(1, -1).replaceAll("''", "'");
  }
  if (/^[\[\]{}]/u.test(text)) fail('flow collections are not supported');
  return text;
}

/**
 * Parse the YAML subset the manifest uses: block mappings, quoted or bare
 * scalars, comments and blank lines. Lists, anchors and flow mappings are
 * rejected so a hand edit that this writer cannot preserve never turns into a
 * silently wrong update decision.
 */
export function parseManifest(source) {
  if (typeof source !== 'string') throw new Error('manifest must be YAML text');
  const root = {};
  const stack = [{ indent: -1, object: root }];
  const lines = source.replace(/^\uFEFF/u, '').split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    const lineNumber = index + 1;
    const fail = (message) => {
      throw new Error(`release.yaml line ${lineNumber}: ${message}`);
    };
    if (raw.trim() === '' || raw.trimStart().startsWith('#')) continue;
    if (raw.includes('\t')) fail('tabs are not supported in indentation');
    const indent = raw.length - raw.trimStart().length;
    const trimmed = raw.trimStart();
    if (trimmed.startsWith('-')) fail('lists are not supported');
    const colon = trimmed.indexOf(':');
    if (colon <= 0) fail('expected a key: value mapping');
    const key = trimmed.slice(0, colon).trim();
    if (!/^[A-Za-z0-9_.-]+$/u.test(key)) fail(`unsupported key '${key}'`);
    const valueText = stripComment(trimmed.slice(colon + 1)).trim();
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const parent = stack[stack.length - 1];
    if (indent <= parent.indent) fail('invalid indentation');
    if (Object.prototype.hasOwnProperty.call(parent.object, key)) fail(`duplicate key '${key}'`);
    if (valueText === '') {
      const child = {};
      parent.object[key] = child;
      stack.push({ indent, object: child });
      continue;
    }
    parent.object[key] = parseScalar(valueText, fail);
  }
  if (root.schema_version !== undefined && typeof root.schema_version === 'string' && /^\d+$/u.test(root.schema_version)) {
    root.schema_version = Number(root.schema_version);
  }
  return root;
}

function requireSchemaVersion(value) {
  if (value === undefined || value === null) return SCHEMA_VERSION;
  const text = String(value).trim();
  if (!/^\d+$/u.test(text) || Number(text) !== SCHEMA_VERSION) {
    throw new Error(`unsupported release.yaml schema_version ${JSON.stringify(value)}; expected ${SCHEMA_VERSION}`);
  }
  return Number(text);
}

function requireDefaultChannel(value) {
  if (value === undefined || value === null) return DEFAULT_CHANNEL;
  if (value !== 'release' && value !== 'daily') {
    throw new Error(`unknown release.yaml default_channel ${JSON.stringify(value)}; expected release or daily`);
  }
  return value;
}

/** The leading comment block of a manifest, preserved across rewrites. */
export function leadingComments(text) {
  if (typeof text !== 'string' || text === '') return [];
  const header = [];
  for (const line of text.replace(/^\uFEFF/u, '').split(/\r?\n/u)) {
    if (line.trim() === '') {
      if (header.length > 0) header.push('');
      continue;
    }
    if (line.trimStart().startsWith('#')) {
      header.push(line);
      continue;
    }
    break;
  }
  while (header.length > 0 && header.at(-1).trim() === '') header.pop();
  return header;
}

function normalizeHeader(header) {
  if (header === null) return [];
  const raw = Array.isArray(header) ? header : String(header).split(/\r?\n/u);
  const lines = raw.flatMap((line) => String(line).split(/\r?\n/u));
  while (lines.length > 0 && lines.at(-1).trim() === '') lines.pop();
  return lines.map((line) => {
    if (line.trim() === '') return '';
    return line.trimStart().startsWith('#') ? line : `# ${line}`;
  });
}

function orderedKeys(object, preferred) {
  const keys = [];
  for (const key of preferred) {
    if (Object.prototype.hasOwnProperty.call(object, key)) keys.push(key);
  }
  for (const key of Object.keys(object)) {
    if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}

function orderForPath(path) {
  if (path.length === 0) return ROOT_ORDER;
  if (path.length === 1 && (path[0] === 'release' || path[0] === 'daily')) return CHANNEL_ORDER[path[0]];
  if (path.length === 2 && (path[0] === 'release' || path[0] === 'daily') && path[1] === 'packages') return [];
  if (path.length === 3 && (path[0] === 'release' || path[0] === 'daily') && path[1] === 'packages') return PACKAGE_ORDER;
  return [];
}

function formatKey(key) {
  return /^[A-Za-z0-9_.-]+$/u.test(key) ? key : JSON.stringify(key);
}

function formatScalar(value, path) {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  const text = String(value);
  if (path.length === 1 && path[0] === 'schema_version') return text;
  if (path.length === 1 && path[0] === 'default_channel' && /^[A-Za-z0-9_-]+$/u.test(text)) return text;
  return JSON.stringify(text);
}

function emitMapping(object, indent, path) {
  const lines = [];
  for (const key of orderedKeys(object, orderForPath(path))) {
    const value = object[key];
    const keyPath = [...path, key];
    const prefix = ' '.repeat(indent);
    if (isPlainObject(value)) {
      if (path.length === 0 && lines.length > 0) lines.push('');
      lines.push(`${prefix}${formatKey(key)}:`);
      lines.push(...emitMapping(value, indent + 2, keyPath));
    } else if (Array.isArray(value)) {
      throw new Error(`release.yaml: ${keyPath.join('.')} is a list, which the manifest format does not carry`);
    } else {
      lines.push(`${prefix}${formatKey(key)}: ${formatScalar(value, keyPath)}`);
    }
  }
  return lines;
}

/** Render a manifest deterministically in the format the live file uses. */
export function formatManifest(manifest, { header } = {}) {
  const headerLines = normalizeHeader(header === undefined ? DEFAULT_HEADER : header);
  const body = emitMapping(manifest, 0, []);
  const lines = [...headerLines, ...body];
  return `${lines.join('\n')}\n`;
}

function validateChannelSpec(spec, channel, fail) {
  if (!isPlainObject(spec)) fail(`${channel} must be a mapping`);
  if (channel === 'release') {
    if (typeof spec.latest_version !== 'string' || parseSemver(spec.latest_version) === null) {
      fail(`${channel}.latest_version must be x.y.z`);
    }
  } else if (typeof spec.build_date !== 'string' || normalizeBuildDate(spec.build_date) === null) {
    fail(`${channel}.build_date must be YYYYMMDD`);
  }
  if (typeof spec.latest_package !== 'string' || spec.latest_package.trim() === '') {
    fail(`${channel}.latest_package must be a non-empty string`);
  }
  if (!isPlainObject(spec.packages) || Object.keys(spec.packages).length === 0) {
    fail(`${channel}.packages must be a non-empty mapping`);
  }
  for (const [platform, entry] of Object.entries(spec.packages)) {
    if (!isPlainObject(entry)) fail(`${channel}.packages.${platform} must be a mapping`);
    for (const field of ['file', 'path', 'sha256']) {
      if (typeof entry[field] !== 'string' || entry[field].trim() === '') {
        fail(`${channel}.packages.${platform}.${field} must be a non-empty string`);
      }
    }
    if (!/^[0-9a-fA-F]{64}$/u.test(entry.sha256)) {
      fail(`${channel}.packages.${platform}.sha256 is not a SHA-256`);
    }
    if (/[\\/]/u.test(entry.file) || entry.file === '.' || entry.file === '..') {
      fail(`${channel}.packages.${platform}.file must be a file name, not a path`);
    }
    if (/^[a-z][a-z0-9+.-]*:/iu.test(entry.path) || entry.path.startsWith('/') || entry.path.split('/').includes('..')) {
      fail(`${channel}.packages.${platform}.path must stay relative to the manifest URL`);
    }
    if (!entry.path.endsWith(`/${entry.file}`)) {
      fail(`${channel}.packages.${platform}.path must end with /${entry.file}`);
    }
  }
  const mac = spec.packages['mac-arm64'];
  if (!mac || spec.latest_package !== mac.file) {
    fail(`${channel}.latest_package must name ${channel}.packages.mac-arm64.file`);
  }
}

/** Check that the generated manifest carries every field the updater reads. */
export function validateManifest(manifest) {
  const fail = (message) => {
    throw new Error(`invalid release.yaml: ${message}`);
  };
  if (!isPlainObject(manifest)) fail('root must be a mapping');
  requireSchemaVersion(manifest.schema_version);
  if (typeof manifest.updated_at !== 'string'
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(manifest.updated_at)
    || Number.isNaN(Date.parse(manifest.updated_at))) {
    fail('updated_at must be an ISO-8601 timestamp');
  }
  requireDefaultChannel(manifest.default_channel);
  if (manifest.release === undefined && manifest.daily === undefined) {
    fail('at least one of release or daily must be present');
  }
  for (const channel of ['release', 'daily']) {
    if (manifest[channel] !== undefined) validateChannelSpec(manifest[channel], channel, fail);
  }
  return manifest;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  if (value === null || value === undefined) return value;
  return typeof value === 'object' ? String(value) : typeof value === 'string' ? value : String(value);
}

function parseExisting(existing) {
  if (existing === null || existing === undefined) return null;
  let manifest;
  if (typeof existing === 'string') {
    if (existing.trim() === '') return null;
    manifest = parseManifest(existing);
  } else if (isPlainObject(existing)) {
    manifest = clone(existing);
  } else {
    throw new Error('existing manifest must be YAML text, an object, or null');
  }
  requireSchemaVersion(manifest.schema_version);
  requireDefaultChannel(manifest.default_channel);
  for (const channel of ['release', 'daily']) {
    if (manifest[channel] !== undefined && !isPlainObject(manifest[channel])) {
      throw new Error(`existing ${channel} channel must be a mapping`);
    }
  }
  return manifest;
}

// ---- merge and monotonic guard ---------------------------------------------

/**
 * Compare the new label with the existing channel. update only when the
 * channel is missing or the new build is strictly newer; skip otherwise.
 */
export function decideUpdate({ channel, label, existing = null } = {}) {
  const normalized = requireChannelLabel(channel, label);
  const manifest = parseExisting(existing);
  const spec = manifest?.[channel];
  const previousRaw = channel === 'release' ? spec?.latest_version : spec?.build_date;
  const hasPrevious = previousRaw !== undefined && previousRaw !== null && String(previousRaw).trim() !== '';
  if (!hasPrevious) {
    return {
      action: 'update',
      channel,
      label: normalized,
      previous: null,
      manifest,
      reason: `no existing ${channel} channel`,
    };
  }
  const previous = String(previousRaw).trim();
  if (channel === 'release') {
    const existingVersion = parseSemver(previous);
    if (existingVersion === null) {
      throw new Error(`existing release.latest_version ${JSON.stringify(previousRaw)} is not a valid x.y.z version; refusing to compare`);
    }
    const nextVersion = parseSemver(normalized);
    if (compareSemver(nextVersion, existingVersion) > 0) {
      return { action: 'update', channel, label: normalized, previous, manifest, reason: `${normalized} > ${previous}` };
    }
    return { action: 'skip', channel, label: normalized, previous, manifest, reason: `${normalized} is not newer than ${previous}` };
  }
  const existingDate = normalizeBuildDate(previous);
  if (existingDate === null) {
    throw new Error(`existing daily.build_date ${JSON.stringify(previousRaw)} is not a YYYYMMDD date; refusing to compare`);
  }
  if (normalized > existingDate) {
    return { action: 'update', channel, label: normalized, previous, manifest, reason: `${normalized} > ${previous}` };
  }
  return { action: 'skip', channel, label: normalized, previous, manifest, reason: `${normalized} is not newer than ${previous}` };
}

function normalizePackages(input, { channel, label, prefix }) {
  if (input === null || input === undefined) {
    throw new Error('no packages supplied; refusing to write a manifest without packages');
  }
  const entries = [];
  const add = (platform, entry) => {
    if (!isPlainObject(entry)) throw new Error(`package entry for ${platform ?? '?'} must be an object`);
    const file = entry.file;
    if (typeof file !== 'string' || file === '') throw new Error(`package entry for ${platform ?? '?'} has no file`);
    const mapped = platformForFile(file, label);
    if (mapped === null) {
      throw new Error(`package ${file} does not match ScienceDiscovery-${label}-<platform>`);
    }
    if (platform !== undefined && platform !== mapped) {
      throw new Error(`package ${file} maps to ${mapped}, not ${platform}`);
    }
    entries.push({
      platform: mapped,
      file,
      path: `${prefix}/${file}`,
      sha256: normalizeSha256(entry.sha256, file),
    });
  };
  if (Array.isArray(input)) {
    for (const entry of input) add(entry?.platform, entry);
  } else if (isPlainObject(input)) {
    for (const [platform, entry] of Object.entries(input)) add(platform, entry);
  } else {
    throw new Error('packages must be an array or a mapping by platform');
  }

  const seen = new Map();
  for (const entry of entries) {
    if (seen.has(entry.platform)) {
      throw new Error(`both ${seen.get(entry.platform)} and ${entry.file} map to ${entry.platform}`);
    }
    seen.set(entry.platform, entry.file);
  }
  if (!seen.has('mac-arm64')) {
    throw new Error(`no mac-arm64 package (ScienceDiscovery-${label}-mac-arm64.dmg or -mac-arm64-unsigned.dmg); refusing to write an incomplete manifest`);
  }
  const rank = (platform) => {
    const index = PLATFORM_ORDER.indexOf(platform);
    return index === -1 ? PLATFORM_ORDER.length : index;
  };
  return entries.sort((left, right) => rank(left.platform) - rank(right.platform));
}

/**
 * Merge one channel into an existing manifest and render it. Pure: the upload
 * directory has already been read by collectPackages (or the caller supplies
 * packages in the same shape). A skipped result leaves the existing manifest
 * untouched and carries no new YAML to upload.
 */
export function buildManifest({
  channel,
  label,
  packages = null,
  prefix = undefined,
  existing = null,
  now = new Date(),
  header = undefined,
} = {}) {
  const normalizedLabel = requireChannelLabel(channel, label);
  const normalizedPrefix = normalizePrefix(prefix ?? `${channel}/${normalizedLabel}`);
  const decision = decideUpdate({ channel, label: normalizedLabel, existing });
  if (decision.action === 'skip') {
    return {
      skipped: true,
      changed: false,
      channel,
      label: normalizedLabel,
      prefix: normalizedPrefix,
      previous: decision.previous,
      reason: decision.reason,
      manifest: decision.manifest,
      packages: [],
      yaml: typeof existing === 'string' ? existing : null,
    };
  }

  const normalizedPackages = normalizePackages(packages, { channel, label: normalizedLabel, prefix: normalizedPrefix });
  const base = decision.manifest ? clone(decision.manifest) : {};
  const merged = { ...base };
  merged.schema_version = requireSchemaVersion(base.schema_version);
  merged.updated_at = formatTimestamp(now);
  merged.default_channel = requireDefaultChannel(base.default_channel);
  const previousChannel = isPlainObject(base[channel]) ? base[channel] : {};
  const packageMap = Object.fromEntries(normalizedPackages.map((entry) => [entry.platform, {
    file: entry.file,
    path: entry.path,
    sha256: entry.sha256,
  }]));
  merged[channel] = {
    ...previousChannel,
    ...(channel === 'release' ? { latest_version: normalizedLabel } : { build_date: normalizedLabel }),
    latest_package: normalizedPackages.find((entry) => entry.platform === 'mac-arm64').file,
    packages: packageMap,
  };

  validateManifest(merged);

  const existingHeader = typeof existing === 'string' ? leadingComments(existing) : [];
  const chosenHeader = existingHeader.length > 0 ? existingHeader : header;
  const yaml = formatManifest(merged, { header: chosenHeader });
  const reparsed = parseManifest(yaml);
  validateManifest(reparsed);
  if (JSON.stringify(canonical(merged)) !== JSON.stringify(canonical(reparsed))) {
    throw new Error('generated release.yaml did not round-trip through the YAML reader');
  }

  return {
    skipped: false,
    changed: true,
    channel,
    label: normalizedLabel,
    prefix: normalizedPrefix,
    previous: decision.previous,
    reason: decision.reason,
    manifest: merged,
    packages: normalizedPackages,
    yaml,
  };
}

/** Read uploadDir, apply the monotonic guard, and merge in one call. */
export function updateManifest({
  channel,
  label,
  uploadDir,
  prefix = undefined,
  existing = null,
  now = new Date(),
  header = undefined,
} = {}) {
  const normalizedLabel = requireChannelLabel(channel, label);
  const normalizedPrefix = normalizePrefix(prefix ?? `${channel}/${normalizedLabel}`);
  const decision = decideUpdate({ channel, label: normalizedLabel, existing });
  if (decision.action === 'skip') {
    return {
      skipped: true,
      changed: false,
      channel,
      label: normalizedLabel,
      prefix: normalizedPrefix,
      previous: decision.previous,
      reason: decision.reason,
      manifest: decision.manifest,
      packages: [],
      yaml: typeof existing === 'string' ? existing : null,
    };
  }
  const packages = collectPackages({ channel, label: normalizedLabel, uploadDir, prefix: normalizedPrefix });
  return buildManifest({
    channel,
    label: normalizedLabel,
    packages,
    prefix: normalizedPrefix,
    existing,
    now,
    header,
  });
}

// ---- the command -----------------------------------------------------------

const USAGE = `Usage:
  node .ci/obs-release-manifest.mjs --channel <release|daily> --label <version|YYYYMMDD> \\
    --upload-dir <dir> [--prefix <prefix>] [--existing <file>] [--existing-url <url>] \\
    [--output <file>] [--dry-run]

  --channel, --label     the channel this build publishes and its version/date
  --upload-dir           the upload/ directory publish-obs assembled
  --prefix               default <channel>/<label>
  --existing <file>      read the current manifest from a file (missing = initialize)
  --existing-url <url>   override the public manifest URL; default <base>/release.yaml
  --output <file>        write the generated YAML as well (never written when skipped)
  --dry-run              do not upload; print or write the generated YAML
  --obsutil <path>       obsutil binary (default: OBSUTIL or obsutil on PATH)
  --config <file>        prepared obsutil config; otherwise a temporary one is made
                         from OBS_ACCESS_KEY_ID/OBS_SECRET_ACCESS_KEY and the endpoint
  --bucket, --endpoint, --public-base-url
                         override OBS_BUCKET, OBS_ENDPOINT, OBS_PUBLIC_BASE_URL

  The current manifest is read anonymously from the public URL unless --existing
  is given. A skipped build exits 0 without uploading; upload or read-back
  failures exit non-zero.`;

const parseOptions = (argv) => {
  const parsed = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    if (!flag.startsWith('--') || argv[index + 1] === undefined) throw new Error(USAGE);
    parsed.set(flag.slice(2), argv[index + 1]);
  }
  return parsed;
};

const redact = (text, secrets) => {
  let result = String(text ?? '');
  for (const secret of secrets) {
    if (secret) result = result.split(secret).join('***');
  }
  return result.replace(/([-][ik]=)[^\s]+/gu, '$1***');
};

const outputOf = (result) => [result.stdout, result.stderr]
  .filter((text) => typeof text === 'string' && text.trim() !== '')
  .map((text) => text.trim())
  .join('\n');

function cacheBusted(url) {
  try {
    const parsed = new URL(url);
    if (parsed.search !== '') return url;
    parsed.searchParams.set('_manifest_ts', String(Date.now()));
    return parsed.toString();
  } catch {
    return url;
  }
}

async function fetchManifest(url, { fetchImpl, attempts = FETCH_ATTEMPTS, sleep }) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let response;
    try {
      response = await fetchImpl(cacheBusted(url), {
        method: 'GET',
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
        signal: AbortSignal.timeout(30000),
      });
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        await sleep(1000 * attempt);
        continue;
      }
      throw new Error(`could not read ${url}: ${error.message}`);
    }
    if (response.status === 200) {
      try {
        return await response.text();
      } catch (error) {
        lastError = error;
        if (attempt < attempts) {
          await sleep(1000 * attempt);
          continue;
        }
        throw new Error(`could not read ${url}: ${error.message}`);
      }
    }
    if (response.status === 404) return null;
    if (response.status >= 500 || response.status === 429 || response.status === 408) {
      lastError = new Error(`HTTP ${response.status}`);
      if (attempt < attempts) {
        await sleep(1000 * attempt);
        continue;
      }
      throw new Error(`could not read ${url}: HTTP ${response.status}`);
    }
    throw new Error(`${url} answered HTTP ${response.status}; refusing to treat the manifest as missing`);
  }
  throw new Error(`could not read ${url}: ${lastError?.message ?? 'unknown error'}`);
}

async function verifyPublicManifest(url, expected, { fetchImpl, attempts = VERIFY_ATTEMPTS, sleep }) {
  let last = { ok: false, status: 0, body: null, error: null };
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let response;
    try {
      response = await fetchImpl(cacheBusted(url), {
        method: 'GET',
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
        signal: AbortSignal.timeout(30000),
      });
    } catch (error) {
      last = { ok: false, status: 0, body: null, error: error.message };
      if (attempt < attempts) {
        await sleep(1000 * attempt);
        continue;
      }
      break;
    }
    if (response.status === 200) {
      let body;
      try {
        body = await response.text();
      } catch (error) {
        last = { ok: false, status: 200, body: null, error: error.message };
        if (attempt < attempts) {
          await sleep(1000 * attempt);
          continue;
        }
        break;
      }
      if (body === expected) return { ok: true, status: 200, body, error: null };
      // A different 200 is either a concurrent writer or a stale cache; the
      // caller re-reads the manifest and decides whether to retry or skip.
      return { ok: false, status: 200, body, error: null };
    }
    last = { ok: false, status: response.status, body: null, error: null };
    if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) break;
    if (attempt < attempts) await sleep(1000 * attempt);
  }
  return last;
}

/**
 * Runs the command and answers its exit code. `io` carries streams, fetch,
 * sleep, the clock and the process runner so cases can drive it without a
 * network or obsutil.
 */
export async function main(argv = process.argv.slice(2), io = {}) {
  const out = io.out ?? ((text) => process.stdout.write(text));
  const err = io.err ?? ((text) => process.stderr.write(text));
  const env = io.env ?? process.env;
  const fetchImpl = io.fetch ?? globalThis.fetch;
  const sleep = io.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const run = io.run ?? ((command, args, options) => spawnSync(command, args, options));
  const clock = () => (typeof io.now === 'function' ? io.now() : io.now ?? new Date());

  if (argv.includes('--help') || argv.includes('-h')) {
    out(`${USAGE}\n`);
    return 0;
  }
  const dryRun = argv.includes('--dry-run');
  let parsed;
  try {
    parsed = parseOptions(argv.filter((argument) => argument !== '--dry-run'));
  } catch {
    err(`${USAGE}\n`);
    return 2;
  }
  const channel = parsed.get('channel');
  const label = parsed.get('label');
  const uploadDir = parsed.get('upload-dir');
  if (!['release', 'daily'].includes(channel) || typeof label !== 'string' || typeof uploadDir !== 'string' || uploadDir === '') {
    err(`${USAGE}\n`);
    return 2;
  }
  let normalizedLabel;
  let prefix;
  try {
    normalizedLabel = requireChannelLabel(channel, label);
    prefix = normalizePrefix(parsed.get('prefix') ?? `${channel}/${normalizedLabel}`);
  } catch (error) {
    err(`${error.message}\n${USAGE}\n`);
    return 2;
  }

  const bucket = parsed.get('bucket') ?? env.OBS_BUCKET ?? '';
  const endpoint = parsed.get('endpoint') ?? env.OBS_ENDPOINT ?? '';
  const publicBase = (parsed.get('public-base-url') ?? env.OBS_PUBLIC_BASE_URL ?? '').trim().replace(/\/+$/u, '');
  const base = publicBase || (bucket && endpoint ? obsPublicBaseUrl({ bucket, endpoint, publicBaseUrl: '' }) : '');
  const existingFile = parsed.get('existing') ?? '';
  const existingUrl = parsed.get('existing-url') ?? (base ? `${base}/${MANIFEST_KEY}` : '');
  const manifestUrl = base ? `${base}/${MANIFEST_KEY}` : existingUrl;
  const outputFile = parsed.get('output') ?? '';
  if (!existingFile && !existingUrl) {
    err('the current manifest needs --existing <file> or an OBS base URL (--public-base-url or OBS_BUCKET/OBS_ENDPOINT)\n');
    return 2;
  }
  if (!dryRun && (!bucket || !base)) {
    err('uploading need --bucket (or OBS_BUCKET) and a public base URL to verify the manifest\n');
    return 2;
  }

  const readExistingFile = () => {
    try {
      return readFileSync(existingFile, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new Error(`cannot read existing manifest ${existingFile}: ${error.message}`);
    }
  };
  const readRemote = async () => {
    if (!existingUrl) throw new Error('no public URL configured to read the current manifest');
    return fetchManifest(existingUrl, { fetchImpl, sleep });
  };

  const obsutil = parsed.get('obsutil') ?? env.OBSUTIL ?? 'obsutil';
  const accessKey = env.OBS_ACCESS_KEY_ID ?? '';
  const secretKey = env.OBS_SECRET_ACCESS_KEY ?? '';
  const secrets = [accessKey, secretKey].filter(Boolean);
  let tempDir = null;
  let configPath = parsed.get('config') ?? '';

  const ensureUploadReady = () => {
    if (!configPath) {
      if (!accessKey || !secretKey || !endpoint) {
        throw new Error('uploading needs --config or OBS_ACCESS_KEY_ID/OBS_SECRET_ACCESS_KEY/OBS_ENDPOINT');
      }
      if (!tempDir) tempDir = mkdtempSync(join(tmpdir(), 'obs-release-manifest-'));
      configPath = join(tempDir, 'obsutil-config');
      writeFileSync(configPath, '', { mode: 0o600 });
      const prepared = run(obsutil, ['config', `-i=${accessKey}`, `-k=${secretKey}`, `-e=${endpoint}`, `-config=${configPath}`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (prepared.error) throw new Error(`could not run ${obsutil} config: ${prepared.error.message}`);
      if (prepared.status !== 0) {
        throw new Error(`obsutil config failed (exit ${prepared.status ?? 'signal'}): ${redact(outputOf(prepared), secrets)}`);
      }
    } else if (!existsSync(configPath)) {
      throw new Error(`obsutil config ${configPath} does not exist`);
    }
    if (!tempDir) tempDir = mkdtempSync(join(tmpdir(), 'obs-release-manifest-'));
  };

  const upload = (yaml) => {
    ensureUploadReady();
    const file = join(tempDir, MANIFEST_KEY);
    writeFileSync(file, yaml, { mode: 0o600 });
    const uploaded = run(obsutil, [
      'cp',
      file,
      `obs://${bucket}/${MANIFEST_KEY}`,
      '-f',
      '-acl=public-read',
      `-config=${configPath}`,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (uploaded.error) throw new Error(`could not run ${obsutil} cp: ${uploaded.error.message}`);
    if (uploaded.status !== 0) {
      throw new Error(`obsutil cp failed (exit ${uploaded.status ?? 'signal'}): ${redact(outputOf(uploaded), secrets)}`);
    }
  };

  const header = [
    '# ScienceDiscovery 升级清单',
    ...(bucket ? [`# 位置: obs://${bucket}/${MANIFEST_KEY}`] : []),
    ...(base ? [`# 公网: ${base}/${MANIFEST_KEY}`] : []),
    '# 由 .ci/obs-release-manifest.mjs 自动维护；手工回填时保持字段与格式。',
  ];

  try {
    let existingText;
    try {
      existingText = existingFile ? readExistingFile() : await readRemote();
      if (existingText === null && existingFile && !dryRun && existingUrl) {
        // A missing local --existing file must not silently discard the
        // channel already published: when a public URL is known, build on it.
        existingText = await readRemote();
      }
    } catch (error) {
      err(`${error.message}\n`);
      return 1;
    }

    for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS; attempt += 1) {
      if (attempt > 1) {
        try {
          if (existingUrl) {
            const remote = await readRemote();
            // In remote mode a 404 means there is no manifest yet. When a local
            // --existing file was the starting point, fall back to it instead of
            // dropping the other channel from the file we are about to write.
            existingText = remote !== null ? remote : (existingFile ? readExistingFile() : null);
          } else {
            existingText = readExistingFile();
          }
        } catch (error) {
          err(`${error.message}\n`);
          return 1;
        }
      }

      let result;
      try {
        result = updateManifest({
          channel,
          label: normalizedLabel,
          uploadDir,
          prefix,
          existing: existingText,
          now: clock(),
          header,
        });
      } catch (error) {
        err(`${error.message}\n`);
        return 1;
      }

      if (result.skipped) {
        out(`skipped ${result.channel} ${result.label}: ${result.reason}; nothing was uploaded\n`);
        return 0;
      }

      if (dryRun) {
        if (outputFile) {
          writeFileSync(outputFile, result.yaml);
          out(`dry-run: wrote ${outputFile}\n`);
          for (const entry of result.packages) out(`  ${entry.platform}: ${entry.file}\n`);
        } else {
          out(result.yaml);
        }
        return 0;
      }

      // Re-read just before writing: OBS has no conditional PUT, so this is
      // the narrowest window we can check before a last-writer-wins upload.
      // A local --existing file is a manually chosen baseline; only the public
      // URL mode can cheaply prove nobody else moved the manifest meanwhile.
      if (!existingFile) {
        let current;
        try {
          current = await readRemote();
        } catch (error) {
          err(`${error.message}\n`);
          return 1;
        }
        if ((current ?? '') !== (existingText ?? '')) {
          existingText = current;
          out('the manifest changed while this build was being prepared; re-reading and retrying\n');
          continue;
        }
      }

      const action = result.previous === null ? 'initialized' : 'updated';
      const range = result.previous === null ? result.label : `${result.previous} -> ${result.label}`;
      out(`${action} ${result.channel} ${range} (${result.packages.length} package(s))\n`);
      for (const entry of result.packages) out(`  ${entry.platform}: ${entry.file}\n`);
      if (outputFile) writeFileSync(outputFile, result.yaml);

      try {
        upload(result.yaml);
      } catch (error) {
        err(`${error.message}\n`);
        return 1;
      }

      const target = manifestUrl;
      let verified;
      try {
        verified = await verifyPublicManifest(target, result.yaml, { fetchImpl, sleep });
      } catch (error) {
        err(`${error.message}\n`);
        return 1;
      }
      if (verified.ok) {
        out(`uploaded obs://${bucket}/${MANIFEST_KEY} and verified ${target}\n`);
        return 0;
      }
      const detail = verified.status === 200
        ? 'the public copy differs from the uploaded YAML'
        : `the public copy answered HTTP ${verified.status || 'none'}${verified.error ? ` (${verified.error})` : ''}`;
      err(`${detail}; retrying (${attempt}/${UPLOAD_ATTEMPTS})\n`);
    }

    err(`could not publish ${MANIFEST_KEY} after ${UPLOAD_ATTEMPTS} attempts\n`);
    return 1;
  } catch (error) {
    err(`${error.message}\n`);
    return 1;
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}

// The command is normally run as `node .ci/obs-release-manifest.mjs`, and a
// checkout reached through a symlink resolves to its real path by the time the
// module knows its own URL. Both spellings are this file; anything else is an import.
const entry = process.argv[1];
if (entry && [pathToFileURL(entry).href, pathToFileURL(realpathSync(entry)).href].includes(import.meta.url)) {
  process.exitCode = await main();
}
