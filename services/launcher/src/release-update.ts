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

/**
 * Self-update for the Linux single-file release binary.
 *
 * The Linux artifact is one executable with no Electron shell or About page,
 * so `ScienceDiscovery update` is its whole update surface. It reads the OBS
 * `release.yaml` manifest (fixed default URL, overridable for mirrors/tests),
 * compares the current payload build metadata with the selected channel, then
 * downloads, SHA-256 checks and atomically swaps the running executable.
 *
 * Design notes:
 *  - The pure decisions (YAML parsing, validation, version/date comparison and
 *    package selection) are separated from I/O so they can be tested without a
 *    network or a real release binary.
 *  - Replacement writes the download beside the executable, backs up the old
 *    binary, and renames the staged file over `process.execPath`. Renaming a
 *    running Linux executable is safe: the running process keeps its old inode
 *    until it exits, and the next launch picks up the new file.
 *  - A failure before the final rename removes the staged file and restores the
 *    backup if the executable path went missing; no half-downloaded binary is
 *    left behind.
 */
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, createReadStream } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import {
  DEFAULT_UPDATE_CHANNEL,
  UPDATE_CHANNELS,
  isUpdateChannel,
  type UpdateChannel,
} from "./cli-options.js";
import { readPayloadManifest } from "./payload-store.js";

/** Fixed default manifest location; mirrors/tests override via the env var below. */
export const DEFAULT_UPDATE_MANIFEST_URL = "https://sciencediscovery-releases.obs.cn-southwest-2.myhuaweicloud.com/release.yaml";
export const UPDATE_MANIFEST_URL_ENV = "SCIENCE_DISCOVERY_UPDATE_MANIFEST_URL";
export const UPDATE_CHANNEL_FILE = "update-channel";
export const RELEASE_MANIFEST_SCHEMA_VERSION = 1;

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const MANIFEST_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface ReleasePackage {
  /** Display name of the artifact, e.g. ScienceDiscovery-0.4.3-linux-x86_64. */
  file: string;
  /** Package path relative to the manifest URL. */
  path: string;
  /** Lower-case hex SHA-256 of the artifact. */
  sha256: string;
}

export interface ReleaseChannel {
  latest_version: string;
  latest_package?: string;
  packages: Record<string, ReleasePackage>;
}

export interface DailyChannel {
  build_date: string;
  latest_package?: string;
  packages: Record<string, ReleasePackage>;
}

export interface ReleaseManifest {
  schema_version: number;
  updated_at?: string;
  default_channel?: UpdateChannel;
  release?: ReleaseChannel;
  daily?: DailyChannel;
}

/** The subset of the payload manifest the update decision reads. */
export interface LocalUpdateManifest {
  version?: string;
  appVersion?: string;
  builtAt?: string;
  buildDate?: string;
}

export interface Semver {
  major: number;
  minor: number;
  patch: number;
}

// ---------------------------------------------------------------------------
// Strict YAML subset
// ---------------------------------------------------------------------------

type YamlMap = Record<string, unknown>;

interface YamlLine {
  indent: number;
  number: number;
  text: string;
}

function yamlError(source: string, line: number, message: string): Error {
  return new Error(`${source}:${line}: ${message}`);
}

/**
 * Parse the small YAML subset used by release.yaml: nested mappings, plain and
 * double-quoted scalars, comments and blank lines. Anything else (sequences,
 * flow collections, anchors, block scalars, tabs, single quotes, document
 * markers) is rejected with a source line instead of being guessed at.
 */
function parseReleaseYaml(raw: string, source: string): YamlMap {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const lines: YamlLine[] = [];
  for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
    const lineNumber = index + 1;
    if (rawLine.includes("\t")) {
      throw yamlError(source, lineNumber, "tab characters are not supported; indent with spaces");
    }
    const contentWithIndent = rawLine.replace(/^ +/, "");
    if (!contentWithIndent || contentWithIndent.startsWith("#")) continue;
    const indent = rawLine.length - contentWithIndent.length;
    const content = contentWithIndent.trimEnd();
    if (/^(---|\.\.\.)(?:\s|$)/.test(content)) {
      throw yamlError(source, lineNumber, "YAML document markers (--- / ...) are not supported");
    }
    lines.push({ indent, number: lineNumber, text: content });
  }
  if (lines.length === 0) throw new Error(`${source}: the manifest is empty; expected a YAML mapping.`);
  if (lines[0]!.indent !== 0) {
    throw yamlError(source, lines[0]!.number, "the top-level mapping must start at column 1");
  }
  const parsed = parseYamlBlock(lines, 0, 0, source);
  if (parsed.next < lines.length) {
    const extra = lines[parsed.next]!;
    throw yamlError(source, extra.number, "unexpected content after the top-level mapping");
  }
  return parsed.value;
}

function parseYamlBlock(
  lines: readonly YamlLine[],
  start: number,
  indent: number,
  source: string,
): { value: YamlMap; next: number } {
  const value: YamlMap = {};
  let index = start;
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.indent < indent) break;
    if (line.indent > indent) {
      throw yamlError(source, line.number, `unexpected indentation; expected ${indent} spaces`);
    }
    if (/^-(?:\s|$)/.test(line.text)) {
      throw yamlError(source, line.number, "YAML sequences are not supported (expected a mapping)");
    }
    if (/^[\[{]/.test(line.text)) {
      throw yamlError(source, line.number, "flow collections ([...] / {...}) are not supported");
    }
    if (/^[&*!%@`]/.test(line.text)) {
      throw yamlError(source, line.number, "anchors, aliases, tags and reserved indicators are not supported");
    }
    const colon = line.text.indexOf(":");
    if (colon <= 0) {
      throw yamlError(source, line.number, "expected a 'key: value' mapping entry");
    }
    const key = line.text.slice(0, colon).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) {
      throw yamlError(
        source,
        line.number,
        `unsupported mapping key ${JSON.stringify(key)}; keys must be plain identifiers`,
      );
    }
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      throw yamlError(source, line.number, `duplicate key ${JSON.stringify(key)}`);
    }
    const rest = line.text.slice(colon + 1);
    if (rest.length > 0 && !rest.startsWith(" ")) {
      throw yamlError(source, line.number, "expected a space after ':'");
    }
    const rawValue = rest.trimStart();
    index += 1;
    if (rawValue === "" || rawValue.startsWith("#")) {
      if (index < lines.length && lines[index]!.indent > indent) {
        const childIndent = lines[index]!.indent;
        const child = parseYamlBlock(lines, index, childIndent, source);
        value[key] = child.value;
        index = child.next;
      } else {
        throw yamlError(
          source,
          line.number,
          `key ${JSON.stringify(key)} has no value and no nested mapping`,
        );
      }
    } else {
      value[key] = parseYamlScalar(rawValue, line.number, source);
    }
  }
  return { value, next: index };
}

function parseYamlScalar(rawValue: string, line: number, source: string): string {
  const value = rawValue.trim();
  if (value.startsWith('"')) return parseDoubleQuoted(value, line, source);
  if (value.startsWith("'")) {
    throw yamlError(source, line, "single-quoted strings are not supported; use double quotes");
  }
  if (value.startsWith("|") || value.startsWith(">")) {
    throw yamlError(source, line, "block scalars (| and >) are not supported");
  }
  if (/^[\[{&*!%@`]/.test(value)) {
    throw yamlError(
      source,
      line,
      "flow collections, anchors, aliases, tags and directives are not supported",
    );
  }
  if (/^-(?:\s|$)/.test(value)) {
    throw yamlError(source, line, "YAML sequences are not supported");
  }
  let scalar = value;
  const comment = /\s#/.exec(scalar);
  if (comment) scalar = scalar.slice(0, comment.index).trimEnd();
  if (!scalar) throw yamlError(source, line, "expected a scalar value");
  return scalar;
}

function readHexEscape(input: string, index: number, length: number, line: number, source: string): string {
  const hex = input.slice(index, index + length);
  if (hex.length !== length || !/^[0-9a-fA-F]+$/.test(hex)) {
    throw yamlError(source, line, "invalid hexadecimal escape in a double-quoted string");
  }
  const codePoint = Number.parseInt(hex, 16);
  if (!Number.isFinite(codePoint) || codePoint > 0x10ffff) {
    throw yamlError(source, line, "hexadecimal escape is outside the Unicode range");
  }
  return String.fromCodePoint(codePoint);
}

function parseDoubleQuoted(input: string, line: number, source: string): string {
  let result = "";
  let index = 1;
  let closed = false;
  while (index < input.length) {
    const char = input[index]!;
    if (char === '"') {
      index += 1;
      closed = true;
      break;
    }
    if (char !== "\\") {
      result += char;
      index += 1;
      continue;
    }
    index += 1;
    if (index >= input.length) break;
    const escape = input[index]!;
    index += 1;
    switch (escape) {
      case "\\": result += "\\"; break;
      case '"': result += '"'; break;
      case "/": result += "/"; break;
      case "n": result += "\n"; break;
      case "r": result += "\r"; break;
      case "t": result += "\t"; break;
      case "b": result += "\b"; break;
      case "f": result += "\f"; break;
      case "0": result += "\0"; break;
      case "x": result += readHexEscape(input, index, 2, line, source); index += 2; break;
      case "u": result += readHexEscape(input, index, 4, line, source); index += 4; break;
      case "U": result += readHexEscape(input, index, 8, line, source); index += 8; break;
      default:
        throw yamlError(source, line, `unsupported escape sequence \\${escape} in a double-quoted string`);
    }
  }
  if (!closed) throw yamlError(source, line, "unterminated double-quoted string");
  const trailing = input.slice(index).trim();
  if (trailing && !trailing.startsWith("#")) {
    throw yamlError(source, line, `unexpected content after a double-quoted string: ${trailing}`);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Manifest schema
// ---------------------------------------------------------------------------

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(map: Record<string, unknown>, key: string, path: string, source: string): string {
  const value = map[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${source}: ${path}.${key} must be a non-empty string.`);
  }
  return value.trim();
}

function optionalString(map: Record<string, unknown>, key: string, path: string, source: string): string | undefined {
  const value = map[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${source}: ${path}.${key} must be a non-empty string when present.`);
  }
  return value.trim();
}

function parsePackages(value: unknown, section: string, source: string): Record<string, ReleasePackage> {
  if (value === undefined) throw new Error(`${source}: ${section}.packages is required.`);
  if (!isMapping(value)) {
    throw new Error(`${source}: ${section}.packages must be a mapping of platform keys to package entries.`);
  }
  const platforms = Object.keys(value);
  if (platforms.length === 0) {
    throw new Error(`${source}: ${section}.packages must contain at least one platform package.`);
  }
  const packages: Record<string, ReleasePackage> = {};
  for (const platform of platforms) {
    const raw = value[platform];
    const path = `${section}.packages.${platform}`;
    if (!isMapping(raw)) {
      throw new Error(`${source}: ${path} must be a mapping with file, path and sha256.`);
    }
    const file = requiredString(raw, "file", path, source);
    const packagePath = requiredString(raw, "path", path, source);
    const sha256 = requiredString(raw, "sha256", path, source).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha256)) {
      throw new Error(`${source}: ${path}.sha256 must be a 64-character hexadecimal SHA-256 digest.`);
    }
    packages[platform] = { file, path: packagePath, sha256 };
  }
  return packages;
}

function parseReleaseChannel(value: unknown, source: string): ReleaseChannel {
  if (!isMapping(value)) throw new Error(`${source}: release must be a mapping.`);
  const latestVersion = requiredString(value, "latest_version", "release", source);
  if (!parseSemver(latestVersion)) {
    throw new Error(
      `${source}: release.latest_version must be a numeric x.y.z version, got ${JSON.stringify(latestVersion)}.`,
    );
  }
  const latestPackage = optionalString(value, "latest_package", "release", source);
  const packages = parsePackages(value.packages, "release", source);
  return {
    latest_version: latestVersion,
    ...(latestPackage !== undefined ? { latest_package: latestPackage } : {}),
    packages,
  };
}

function parseDailyChannel(value: unknown, source: string): DailyChannel {
  if (!isMapping(value)) throw new Error(`${source}: daily must be a mapping.`);
  const buildDate = requiredString(value, "build_date", "daily", source);
  if (!isValidBuildDate(buildDate)) {
    throw new Error(
      `${source}: daily.build_date must be a valid YYYYMMDD date, got ${JSON.stringify(buildDate)}.`,
    );
  }
  const latestPackage = optionalString(value, "latest_package", "daily", source);
  const packages = parsePackages(value.packages, "daily", source);
  return {
    build_date: buildDate,
    ...(latestPackage !== undefined ? { latest_package: latestPackage } : {}),
    packages,
  };
}

/**
 * Parse and validate release.yaml. Only schema_version 1 is understood; a
 * future schema is rejected rather than partially interpreted.
 */
export function parseReleaseManifest(raw: string, source = "release manifest"): ReleaseManifest {
  const root = parseReleaseYaml(raw, source);
  const rawSchema = root.schema_version;
  if (rawSchema === undefined) throw new Error(`${source}: schema_version is required.`);
  if (typeof rawSchema !== "string" || !/^\d+$/.test(rawSchema)) {
    throw new Error(`${source}: schema_version must be an integer, got ${JSON.stringify(rawSchema)}.`);
  }
  const schemaVersion = Number(rawSchema);
  if (schemaVersion !== RELEASE_MANIFEST_SCHEMA_VERSION) {
    throw new Error(
      `${source}: unsupported schema_version ${schemaVersion}; this updater understands schema_version ${RELEASE_MANIFEST_SCHEMA_VERSION}.`,
    );
  }
  const updatedAt = optionalString(root, "updated_at", "manifest", source);
  const defaultChannel = optionalString(root, "default_channel", "manifest", source);
  if (defaultChannel !== undefined && !isUpdateChannel(defaultChannel)) {
    throw new Error(
      `${source}: default_channel must be release or daily, got ${JSON.stringify(defaultChannel)}.`,
    );
  }
  const release = root.release === undefined ? undefined : parseReleaseChannel(root.release, source);
  const daily = root.daily === undefined ? undefined : parseDailyChannel(root.daily, source);
  if (!release && !daily) {
    throw new Error(`${source}: manifest contains neither a release nor a daily channel.`);
  }
  return {
    schema_version: schemaVersion,
    ...(updatedAt !== undefined ? { updated_at: updatedAt } : {}),
    ...(defaultChannel !== undefined ? { default_channel: defaultChannel as UpdateChannel } : {}),
    ...(release ? { release } : {}),
    ...(daily ? { daily } : {}),
  };
}

// ---------------------------------------------------------------------------
// Versions, dates and package selection
// ---------------------------------------------------------------------------

export function parseSemver(value: string): Semver | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value.trim());
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (![major, minor, patch].every(Number.isSafeInteger)) return undefined;
  return { major, minor, patch };
}

/** Numeric x.y.z comparison; returns -1, 0 or 1. */
export function compareSemver(left: string, right: string): number {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a) throw new Error(`Invalid version ${JSON.stringify(left)}; expected numeric x.y.z.`);
  if (!b) throw new Error(`Invalid version ${JSON.stringify(right)}; expected numeric x.y.z.`);
  for (const part of ["major", "minor", "patch"] as const) {
    if (a[part] !== b[part]) return a[part] > b[part] ? 1 : -1;
  }
  return 0;
}

export function isValidBuildDate(value: string): boolean {
  if (!/^\d{8}$/.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4, 6));
  const day = Number(value.slice(6, 8));
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

/** Compare two YYYYMMDD build dates; returns -1, 0 or 1. */
export function compareBuildDates(left: string, right: string): number {
  if (!isValidBuildDate(left)) {
    throw new Error(`Invalid build date ${JSON.stringify(left)}; expected YYYYMMDD.`);
  }
  if (!isValidBuildDate(right)) {
    throw new Error(`Invalid build date ${JSON.stringify(right)}; expected YYYYMMDD.`);
  }
  return left === right ? 0 : left > right ? 1 : -1;
}

/**
 * Convert a UTC ISO timestamp to the Asia/Shanghai calendar date. Shanghai has
 * been UTC+8 with no daylight saving since 1991, so a fixed offset is exact
 * and avoids depending on the build/run host timezone or ICU data.
 */
export function buildDateFromBuiltAt(builtAt: string): string | undefined {
  const milliseconds = Date.parse(builtAt.trim());
  if (!Number.isFinite(milliseconds)) return undefined;
  const date = new Date(milliseconds + SHANGHAI_OFFSET_MS);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString().slice(0, 10).replace(/-/g, "");
}

export type LocalSource = "appVersion" | "version" | "buildDate" | "builtAt";

export interface LocalValue {
  value: string;
  source: LocalSource;
}

/** Current release version: appVersion first, then a semver payload version. */
export function localReleaseVersion(local: LocalUpdateManifest): LocalValue | undefined {
  const appVersion = local.appVersion?.trim();
  if (appVersion && parseSemver(appVersion)) return { value: appVersion, source: "appVersion" };
  const version = local.version?.trim();
  if (version && parseSemver(version)) return { value: version, source: "version" };
  return undefined;
}

/** Current daily build date: buildDate, then builtAt (Shanghai), then nightly-YYYYMMDD version. */
export function localDailyBuildDate(local: LocalUpdateManifest): LocalValue | undefined {
  const buildDate = local.buildDate?.trim();
  if (buildDate && isValidBuildDate(buildDate)) return { value: buildDate, source: "buildDate" };
  const builtAt = local.builtAt?.trim();
  if (builtAt) {
    const converted = buildDateFromBuiltAt(builtAt);
    if (converted) return { value: converted, source: "builtAt" };
  }
  const version = local.version?.trim();
  if (version) {
    const match = /nightly-(\d{8})(?:-|$)/.exec(version);
    if (match && isValidBuildDate(match[1]!)) return { value: match[1]!, source: "version" };
  }
  return undefined;
}

/** Map the host platform/architecture onto the manifest Linux package keys. */
export function updatePlatformKey(platform: string = process.platform, arch: string = process.arch): string {
  if (platform !== "linux") {
    throw new Error(`Self-update is only supported for the Linux single-file binary (this host is ${platform}).`);
  }
  switch (arch) {
    case "x64": return "linux-x86_64";
    case "arm64": return "linux-aarch64";
    default:
      throw new Error(`Self-update does not support architecture ${arch}; supported: x64, arm64.`);
  }
}

export function selectPackageForPlatform(
  section: { packages: Record<string, ReleasePackage> },
  platformKey: string,
): ReleasePackage {
  const selected = section.packages[platformKey];
  if (!selected) {
    const available = Object.keys(section.packages).sort();
    throw new Error(
      `The update manifest has no package for ${platformKey} (available: ${available.length ? available.join(", ") : "none"}).`,
    );
  }
  return selected;
}

function channelTarget(
  manifest: ReleaseManifest,
  channel: UpdateChannel,
): { section: ReleaseChannel | DailyChannel; target: string } {
  if (channel === "release") {
    if (!manifest.release) throw new Error("The update manifest has no release channel section.");
    const target = manifest.release.latest_version.trim();
    if (!parseSemver(target)) {
      throw new Error(`The update manifest release.latest_version is not a numeric x.y.z version: ${JSON.stringify(target)}.`);
    }
    return { section: manifest.release, target };
  }
  if (channel === "daily") {
    if (!manifest.daily) throw new Error("The update manifest has no daily channel section.");
    const target = manifest.daily.build_date.trim();
    if (!isValidBuildDate(target)) {
      throw new Error(`The update manifest daily.build_date is not a valid YYYYMMDD date: ${JSON.stringify(target)}.`);
    }
    return { section: manifest.daily, target };
  }
  throw new Error(`Unsupported update channel: ${String(channel)}.`);
}

export interface UpdateAvailableDecision {
  status: "update-available";
  channel: UpdateChannel;
  current: string;
  target: string;
  currentSource: LocalSource;
  platformKey: string;
  package: ReleasePackage;
}

export interface UpToDateDecision {
  status: "up-to-date";
  channel: UpdateChannel;
  current: string;
  target: string;
  currentSource: LocalSource;
}

export interface LocalUnknownDecision {
  status: "local-unknown";
  channel: UpdateChannel;
  target: string;
  message: string;
}

export type UpdateDecision = UpdateAvailableDecision | UpToDateDecision | LocalUnknownDecision;

export interface EvaluateUpdateInput {
  manifest: ReleaseManifest;
  channel: UpdateChannel;
  local: LocalUpdateManifest;
  platform?: string;
  arch?: string;
  /** Explicit manifest platform key; overrides platform/arch lookup in tests. */
  platformKey?: string;
}

/** Compare the local payload with the selected channel and choose the package when newer. */
export function evaluateUpdate(input: EvaluateUpdateInput): UpdateDecision {
  const { manifest, channel, local } = input;
  const { section, target } = channelTarget(manifest, channel);

  if (channel === "release") {
    const current = localReleaseVersion(local);
    if (!current) {
      return {
        status: "local-unknown",
        channel,
        target,
        message: `Cannot determine the local release version: the payload manifest has no usable appVersion and its version ${JSON.stringify(local.version ?? null)} is not numeric x.y.z. No update was installed.`,
      };
    }
    if (compareSemver(target, current.value) <= 0) {
      return { status: "up-to-date", channel, current: current.value, target, currentSource: current.source };
    }
    const platformKey = input.platformKey ?? updatePlatformKey(input.platform, input.arch);
    return {
      status: "update-available",
      channel,
      current: current.value,
      target,
      currentSource: current.source,
      platformKey,
      package: selectPackageForPlatform(section, platformKey),
    };
  }

  const current = localDailyBuildDate(local);
  if (!current) {
    return {
      status: "local-unknown",
      channel,
      target,
      message: "Cannot determine the local daily build date: the payload manifest has no usable buildDate, builtAt, or nightly-YYYYMMDD version. No update was installed.",
    };
  }
  if (compareBuildDates(target, current.value) <= 0) {
    return { status: "up-to-date", channel, current: current.value, target, currentSource: current.source };
  }
  const platformKey = input.platformKey ?? updatePlatformKey(input.platform, input.arch);
  return {
    status: "update-available",
    channel,
    current: current.value,
    target,
    currentSource: current.source,
    platformKey,
    package: selectPackageForPlatform(section, platformKey),
  };
}

// ---------------------------------------------------------------------------
// Channel persistence
// ---------------------------------------------------------------------------

export function updateChannelFile(dataDir: string): string {
  return join(resolve(dataDir), UPDATE_CHANNEL_FILE);
}

function parseUpdateChannel(raw: string, source: string): UpdateChannel {
  const channel = raw.trim();
  if (!isUpdateChannel(channel)) {
    throw new Error(
      `${source} contains ${channel ? JSON.stringify(channel) : "an empty value"}; expected ${UPDATE_CHANNELS.join(" or ")}.`,
    );
  }
  return channel;
}

export async function readUpdateChannel(dataDir: string): Promise<UpdateChannel | undefined> {
  const file = updateChannelFile(dataDir);
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return undefined;
    throw new Error(`Could not read the saved update channel from ${file}: ${describeError(error)}`);
  }
  return parseUpdateChannel(raw, file);
}

export async function writeUpdateChannel(dataDir: string, channel: UpdateChannel): Promise<string> {
  const file = updateChannelFile(dataDir);
  const directory = resolve(dataDir);
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await mkdir(directory, { recursive: true });
    await writeFile(temporary, `${channel}\n`, { mode: 0o600 });
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw new Error(`Could not save the update channel to ${file}: ${describeError(error)}`);
  }
  return file;
}

export interface ResolvedUpdateChannel {
  channel: UpdateChannel;
  source: "argument" | "file" | "default";
  file: string;
}

/**
 * Resolve the effective channel: an explicit `--channel` wins and is saved,
 * otherwise the saved choice applies, otherwise release.
 */
export async function resolveUpdateChannel(options: {
  requested?: UpdateChannel;
  dataDir: string;
}): Promise<ResolvedUpdateChannel> {
  if (options.requested !== undefined) {
    const file = await writeUpdateChannel(options.dataDir, options.requested);
    return { channel: options.requested, source: "argument", file };
  }
  const file = updateChannelFile(options.dataDir);
  const persisted = await readUpdateChannel(options.dataDir);
  return {
    channel: persisted ?? DEFAULT_UPDATE_CHANNEL,
    source: persisted === undefined ? "default" : "file",
    file,
  };
}

// ---------------------------------------------------------------------------
// Manifest URL and HTTP
// ---------------------------------------------------------------------------

function validateHttpUrl(candidate: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`${label} is not a valid URL: ${JSON.stringify(candidate)}.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} must use http or https: ${candidate}.`);
  }
  return parsed.toString();
}

/**
 * Resolve the manifest URL: explicit override, then
 * SCIENCE_DISCOVERY_UPDATE_MANIFEST_URL, then the fixed Huawei Cloud OBS URL.
 */
export function resolveUpdateManifestUrl(
  env: NodeJS.ProcessEnv = process.env,
  override?: string,
): string {
  const explicit = override?.trim();
  const fromEnvironment = env[UPDATE_MANIFEST_URL_ENV]?.trim();
  const candidate = explicit || fromEnvironment || DEFAULT_UPDATE_MANIFEST_URL;
  const label = explicit
    ? "Update manifest URL"
    : fromEnvironment ? UPDATE_MANIFEST_URL_ENV : "Default update manifest URL";
  return validateHttpUrl(candidate, label);
}

/** Resolve a package path relative to the manifest URL; absolute URLs are refused. */
export function resolvePackageUrl(manifestUrl: string, packagePath: string): string {
  const raw = packagePath.trim();
  if (!raw) throw new Error("The update manifest package path is empty.");
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw) || raw.startsWith("//")) {
    throw new Error(
      `The update package path must be relative to the manifest URL, got ${JSON.stringify(packagePath)}.`,
    );
  }
  const base = validateHttpUrl(manifestUrl, "Update manifest URL");
  let resolved: URL;
  try {
    resolved = new URL(raw, base);
  } catch (error) {
    throw new Error(
      `Could not resolve package path ${JSON.stringify(packagePath)} against ${manifestUrl}: ${describeError(error)}`,
    );
  }
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
    throw new Error(`The resolved update package URL must use http or https: ${resolved.toString()}.`);
  }
  return resolved.toString();
}

/** Fetch and parse release.yaml; network and HTTP failures carry the URL. */
export async function fetchReleaseManifest(
  url: string,
  fetchImpl: FetchLike = fetch,
): Promise<ReleaseManifest> {
  const manifestUrl = validateHttpUrl(url, "Update manifest URL");
  let response: Response;
  try {
    response = await fetchImpl(manifestUrl, {
      headers: { "cache-control": "no-cache", pragma: "no-cache" },
      signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`Could not fetch the update manifest from ${manifestUrl}: ${describeError(error)}`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    const status = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
    throw new Error(`Could not fetch the update manifest from ${manifestUrl}: ${status}.`);
  }
  let raw: string;
  try {
    raw = await response.text();
  } catch (error) {
    throw new Error(`Could not read the update manifest from ${manifestUrl}: ${describeError(error)}`);
  }
  return parseReleaseManifest(raw, manifestUrl);
}

function contentLength(header: string | null): number | undefined {
  if (!header) return undefined;
  const value = Number(header);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export interface DownloadPackageOptions {
  url: string;
  destination: string;
  expectedSha256: string;
  /** Artifact name used in progress messages; defaults to the URL basename. */
  label?: string;
  fetchImpl?: FetchLike;
  onProgress?: (message: string) => void;
  timeoutMs?: number;
  /** Test hook: replace the staging-file write, e.g. to simulate ENOSPC without filling the disk. */
  writeChunk?: (
    file: Awaited<ReturnType<typeof open>>,
    chunk: Buffer,
    offset: number,
    length: number,
  ) => Promise<{ bytesWritten: number }>;
}

export interface DownloadedPackage {
  bytes: number;
  sha256: string;
}

/**
 * Stream one package to `destination`, verify its SHA-256, and remove the
 * partial file on any failure. The caller chooses a destination beside the
 * executable so the later rename stays on one filesystem.
 */
export async function downloadPackage(options: DownloadPackageOptions): Promise<DownloadedPackage> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = validateHttpUrl(options.url, "Update package URL");
  const label = options.label ?? (basename(new URL(url).pathname) || "update package");
  const expected = options.expectedSha256.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) {
    throw new Error(`Invalid expected SHA-256 digest for ${label}: ${JSON.stringify(options.expectedSha256)}.`);
  }

  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(options.destination, "wx", 0o600);
  } catch (error) {
    throw new Error(
      `Could not create the update staging file at ${options.destination}: ${describeError(error)}. `
      + `Check that ${dirname(options.destination)} is writable.`,
    );
  }

  const writeChunk = options.writeChunk ?? ((
    handle: Awaited<ReturnType<typeof open>>,
    part: Buffer,
    start: number,
    length: number,
  ) => handle.write(part, start, length));
  let keep = false;
  let fileClosed = false;
  let downloaded = 0;
  try {
    options.onProgress?.(`Downloading ${label}...`);
    let response: Response;
    try {
      response = await fetchImpl(url, {
        signal: AbortSignal.timeout(options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS),
      });
    } catch (error) {
      throw new Error(`Could not download ${label} from ${url}: ${describeError(error)}`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      const status = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
      throw new Error(`Could not download ${label} from ${url}: ${status}.`);
    }
    const body = response.body;
    if (!body) {
      throw new Error(`Could not download ${label} from ${url}: the server returned no response body.`);
    }
    const total = contentLength(response.headers.get("content-length"));
    let reportedPercent = -1;
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        let offset = 0;
        while (offset < chunk.length) {
          const { bytesWritten } = await writeChunk(file, chunk, offset, chunk.length - offset);
          offset += bytesWritten;
        }
        downloaded += chunk.length;
        if (total) {
          const percent = Math.min(100, Math.floor((downloaded / total) * 100));
          if (percent >= reportedPercent + 10) {
            reportedPercent = percent;
            options.onProgress?.(`  ${percent}% (${formatBytes(downloaded)} / ${formatBytes(total)})`);
          }
        }
      }
    } catch (error) {
      throw new Error(`Download of ${label} from ${url} failed: ${describeError(error)}`);
    } finally {
      reader.releaseLock();
    }
    await file.sync();
    await file.close();
    fileClosed = true;
    options.onProgress?.(`Downloaded ${label} (${formatBytes(downloaded)}).`);
    const actual = await sha256File(options.destination);
    if (actual !== expected) {
      throw new Error(
        `SHA-256 mismatch for ${label}: expected ${expected}, got ${actual}. The download was discarded.`,
      );
    }
    options.onProgress?.(`Verified SHA-256 for ${label}.`);
    keep = true;
    return { bytes: downloaded, sha256: actual };
  } finally {
    if (!fileClosed) await file.close().catch(() => undefined);
    if (!keep) await rm(options.destination, { force: true }).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Executable resolution and atomic replacement
// ---------------------------------------------------------------------------

export interface ResolveExecutablePathOptions {
  /** Explicit path; skips /proc/self/exe discovery. Used by tests and callers that already know it. */
  executablePath?: string;
  /** Override for /proc/self/exe, used to test deleted/replaced detection. */
  procSelfExe?: string;
  /** Fallback when /proc/self/exe is unavailable; defaults to process.execPath. */
  fallbackPath?: string;
}

async function canonicalizePath(path: string): Promise<string> {
  const absolute = resolve(path);
  try {
    return await realpath(absolute);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return absolute;
    if (isErrno(error, "EACCES")) {
      throw new Error(`Cannot inspect executable path ${absolute}: permission denied.`);
    }
    throw new Error(`Cannot inspect executable path ${absolute}: ${describeError(error)}`);
  }
}

/**
 * Find the executable to replace. Prefer /proc/self/exe (the running inode path),
 * fall back to process.execPath, and explain the `(deleted)` case explicitly:
 * it means the binary was unlinked or swapped while this process was running,
 * so there may be no path left to update.
 */
export async function resolveExecutablePath(options: ResolveExecutablePathOptions = {}): Promise<string> {
  if (options.executablePath !== undefined) {
    if (!options.executablePath.trim()) throw new Error("Executable path is empty.");
    return canonicalizePath(options.executablePath);
  }

  let procTarget: string | undefined;
  try {
    procTarget = await readlink(options.procSelfExe ?? "/proc/self/exe");
  } catch {
    // Not Linux, or /proc is unavailable: fall through to process.execPath.
  }
  if (procTarget) {
    const deletedSuffix = " (deleted)";
    if (procTarget.endsWith(deletedSuffix)) {
      const original = procTarget.slice(0, -deletedSuffix.length);
      if (await pathExists(original)) return canonicalizePath(original);
      throw new Error(
        `Cannot determine where to install the update: /proc/self/exe reports ${JSON.stringify(procTarget)}. `
        + "The running binary was deleted or replaced while running and the original path is gone; "
        + "start the installed ScienceDiscovery binary again and rerun update.",
      );
    }
    return canonicalizePath(procTarget);
  }

  const fallback = options.fallbackPath ?? process.execPath;
  if (!fallback?.trim()) {
    throw new Error(
      "Cannot determine the current executable path: /proc/self/exe is unavailable and process.execPath is empty.",
    );
  }
  return canonicalizePath(fallback);
}

export interface InstallTarget {
  executablePath: string;
  directory: string;
  mode: number;
}

/**
 * Resolve and preflight the executable before downloading anything, so a
 * missing file, non-regular target or read-only install directory fails
 * immediately with an actionable message rather than after a long download.
 */
export async function resolveInstallTarget(options: ResolveExecutablePathOptions = {}): Promise<InstallTarget> {
  const executablePath = await resolveExecutablePath(options);
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(executablePath);
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      throw new Error(
        `Cannot update ${executablePath}: the executable no longer exists (it may have been moved or deleted).`,
      );
    }
    if (isErrno(error, "EACCES")) {
      throw new Error(`Cannot update ${executablePath}: permission denied while inspecting the file.`);
    }
    throw new Error(`Cannot update ${executablePath}: ${describeError(error)}`);
  }
  if (!info.isFile()) {
    throw new Error(`Cannot update ${executablePath}: it is not a regular file.`);
  }
  const directory = dirname(executablePath);
  try {
    await access(directory, fsConstants.W_OK | fsConstants.X_OK);
  } catch (error) {
    if (isErrno(error, "EACCES", "EPERM", "EROFS")) {
      throw new Error(
        `Cannot write the update beside ${executablePath}: directory ${directory} is not writable (${describeError(error)}). `
        + "Move ScienceDiscovery to a writable directory or rerun with sufficient permissions.",
      );
    }
    throw new Error(`Cannot write the update beside ${executablePath}: ${describeError(error)}`);
  }
  return { executablePath, directory, mode: info.mode & 0o777 };
}

async function backupExecutable(executablePath: string, backupPath: string, mode: number): Promise<void> {
  // A hard link is free and preserves the old inode exactly; fall back to a
  // copy where hard links are unavailable (some overlay/network filesystems).
  try {
    await link(executablePath, backupPath);
    return;
  } catch {
    // fall through
  }
  try {
    await copyFile(executablePath, backupPath, fsConstants.COPYFILE_EXCL);
    await chmod(backupPath, mode);
  } catch (error) {
    await rm(backupPath, { force: true }).catch(() => undefined);
    throw new Error(`Could not back up ${executablePath} to ${backupPath}: ${describeError(error)}`);
  }
}

async function syncDirectory(directory: string): Promise<void> {
  try {
    const handle = await open(directory, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Best-effort durability; not every filesystem supports fsync on a directory.
  }
}

export interface ReplaceExecutableOptions {
  executablePath: string;
  /** Downloaded file, already verified, in the same directory as the executable. */
  stagedPath: string;
  onProgress?: (message: string) => void;
  /** Test hook called after the backup exists and before the final rename. */
  beforeRename?: (state: { executablePath: string; backupPath: string }) => Promise<void> | void;
}

export interface ReplaceExecutableResult {
  executablePath: string;
  backupPath: string;
  backupRemoved: boolean;
}

/**
 * Atomically replace the executable with the staged file.
 *
 * The old binary is linked/copied to a sibling backup first. The staged file
 * is then renamed over `executablePath`, which on Linux atomically swaps the
 * directory entry while the running process keeps its old inode. If anything
 * fails before that rename, the backup is removed when the original is still
 * in place, or renamed back when it is not; the staged file is always removed.
 */
export async function replaceExecutable(options: ReplaceExecutableOptions): Promise<ReplaceExecutableResult> {
  const stagedPath = resolve(options.stagedPath);
  let target: InstallTarget | undefined;
  let backupPath: string | undefined;
  let backupCreated = false;
  let installed = false;

  try {
    target = await resolveInstallTarget({ executablePath: options.executablePath });
    if (dirname(stagedPath) !== target.directory) {
      throw new Error(
        `the staged update ${stagedPath} must be in the same directory as ${target.executablePath}`,
      );
    }
    try {
      await chmod(stagedPath, 0o755);
    } catch (error) {
      throw new Error(`could not make the downloaded update executable (${describeError(error)})`);
    }
    backupPath = `${target.executablePath}.backup-${process.pid}-${randomBytes(5).toString("hex")}`;
    await backupExecutable(target.executablePath, backupPath, target.mode);
    backupCreated = true;
    options.onProgress?.(`Backed up the current binary to ${backupPath}.`);
    await options.beforeRename?.({ executablePath: target.executablePath, backupPath });
    options.onProgress?.(`Installing the updated binary at ${target.executablePath}...`);
    await rename(stagedPath, target.executablePath);
    installed = true;
  } catch (error) {
    const destination = target?.executablePath ?? options.executablePath;
    let message = `Could not replace ${destination}: ${describeError(error).replace(/\.+$/, "")}.`;
    if (!installed) {
      if (backupCreated && backupPath) {
        try {
          if (target && await pathExists(target.executablePath)) {
            await rm(backupPath, { force: true });
            message += " The previous binary is unchanged.";
          } else if (target) {
            await rename(backupPath, target.executablePath);
            message += ` Restored the previous binary from ${backupPath}.`;
          }
        } catch (rollbackError) {
          message += ` Rollback failed: ${describeError(rollbackError)}. The previous binary is preserved at ${backupPath}.`;
        }
      }
      await rm(stagedPath, { force: true }).catch(() => undefined);
    }
    throw new Error(message);
  }

  if (!target || !backupPath) {
    throw new Error(`Could not replace ${options.executablePath}: replacement state was incomplete.`);
  }
  await syncDirectory(target.directory);
  let backupRemoved = false;
  try {
    await unlink(backupPath);
    backupRemoved = true;
  } catch (error) {
    options.onProgress?.(
      `Warning: the update was installed, but the backup at ${backupPath} could not be removed: ${describeError(error)}.`,
    );
  }
  return { executablePath: target.executablePath, backupPath, backupRemoved };
}

// ---------------------------------------------------------------------------
// Command orchestration
// ---------------------------------------------------------------------------

export interface RunUpdateOptions {
  channel: UpdateChannel;
  check: boolean;
  localManifest: LocalUpdateManifest;
  manifestUrl?: string;
  env?: NodeJS.ProcessEnv;
  executablePath?: string;
  platform?: string;
  arch?: string;
  platformKey?: string;
  fetchImpl?: FetchLike;
  /** Status and progress lines (stderr in the CLI). */
  onProgress?: (message: string) => void;
  /** Result lines (stdout in the CLI); falls back to onProgress when omitted. */
  onOutput?: (message: string) => void;
  /** Emit one machine-readable JSON result on stdout instead of human lines. */
  json?: boolean;
  /** JSON result sink; defaults to onOutput(JSON.stringify(result)) when json is set. */
  onJson?: (payload: UpdateJsonResult) => void;
  beforeReplace?: ReplaceExecutableOptions["beforeRename"];
}

export type UpdateOutcome = "up-to-date" | "update-available" | "updated" | "local-unknown";

/** Schema version of the `--json` result; bump only for breaking field changes. */
export const UPDATE_JSON_SCHEMA_VERSION = 1 as const;

export interface UpdateJsonPackage {
  file: string;
  path: string;
  sha256: string;
}

/**
 * Stable machine-readable result for `update --json`. `stdout` carries exactly
 * this object (one JSON document); progress, status and errors stay on stderr.
 *
 * `current` is the local release version or build date (null when it cannot be
 * determined); `target` and `version` carry the channel's latest value (the
 * desktop updater exposes the same value as `updateInfo.version`).
 */
export interface UpdateJsonResult {
  schemaVersion: typeof UPDATE_JSON_SCHEMA_VERSION;
  outcome: UpdateOutcome;
  channel: UpdateChannel;
  current: string | null;
  currentSource: LocalSource | null;
  target: string;
  version: string;
  exitCode: number;
  updateAvailable: boolean;
  checkOnly: boolean;
  updated: boolean;
  restartRequired: boolean;
  platform: string | null;
  package: UpdateJsonPackage | null;
  message: string;
}

export interface UpdateRunResult {
  exitCode: number;
  outcome: UpdateOutcome;
  decision: UpdateDecision;
  /** Present when `json` was requested; the exact object written to stdout. */
  json?: UpdateJsonResult;
}

function formatUpToDate(decision: UpToDateDecision): string {
  if (decision.channel === "release") {
    return `ScienceDiscovery ${decision.current} is up to date on the release channel (latest ${decision.target}).`;
  }
  return `Daily build ${decision.current} is up to date on the daily channel (latest ${decision.target}).`;
}

function formatUpdateAvailable(decision: UpdateAvailableDecision): string {
  if (decision.channel === "release") {
    return `Update available on the release channel: ${decision.current} -> ${decision.target}.`;
  }
  return `Update available on the daily channel: build ${decision.current} -> ${decision.target}.`;
}

function buildUpdateJson(options: {
  outcome: UpdateOutcome;
  channel: UpdateChannel;
  decision: UpdateDecision;
  exitCode: number;
  checkOnly: boolean;
  message: string;
}): UpdateJsonResult {
  const { outcome, channel, decision, exitCode, checkOnly, message } = options;
  const current = decision.status === "local-unknown" ? null : decision.current;
  const currentSource = decision.status === "local-unknown" ? null : decision.currentSource;
  const selected = decision.status === "update-available" ? decision : undefined;
  return {
    schemaVersion: UPDATE_JSON_SCHEMA_VERSION,
    outcome,
    channel,
    current,
    currentSource,
    target: decision.target,
    version: decision.target,
    exitCode,
    updateAvailable: outcome === "update-available" || outcome === "updated",
    checkOnly,
    updated: outcome === "updated",
    restartRequired: outcome === "updated",
    platform: selected?.platformKey ?? null,
    package: selected
      ? { file: selected.package.file, path: selected.package.path, sha256: selected.package.sha256 }
      : null,
    message,
  };
}

/**
 * Run one update check or installation and return the CLI exit code.
 *
 * Exit codes: 0 for up-to-date, a completed check, a successful install, or a
 * daily build whose local date cannot be determined (treated as no update);
 * 1 for a release build whose local version cannot be determined. Operational
 * failures (network, manifest, checksum, filesystem) throw with a message that
 * main.ts prints before exiting 1. With `json`, completed outcomes write one
 * JSON document through `onJson` (stdout in the CLI); errors still throw and
 * are reported on stderr with a non-zero exit code.
 */
export async function runUpdate(options: RunUpdateOptions): Promise<UpdateRunResult> {
  const progress = options.onProgress ?? (() => undefined);
  const output = options.onOutput ?? options.onProgress ?? (() => undefined);
  const jsonOutput = options.onJson ?? ((payload: UpdateJsonResult) => output(JSON.stringify(payload)));
  const env = options.env ?? process.env;
  const manifestUrl = resolveUpdateManifestUrl(env, options.manifestUrl);

  progress(`Checking for updates on the ${options.channel} channel...`);
  const manifest = await fetchReleaseManifest(manifestUrl, options.fetchImpl);
  const decision = evaluateUpdate({
    manifest,
    channel: options.channel,
    local: options.localManifest,
    platform: options.platform,
    arch: options.arch,
    platformKey: options.platformKey,
  });

  const complete = (
    outcome: UpdateOutcome,
    exitCode: number,
    humanLines: readonly string[],
    message: string,
  ): UpdateRunResult => {
    if (options.json) {
      const json = buildUpdateJson({
        outcome,
        channel: decision.channel,
        decision,
        exitCode,
        checkOnly: options.check,
        message,
      });
      jsonOutput(json);
      return { exitCode, outcome, decision, json };
    }
    for (const line of humanLines) output(line);
    return { exitCode, outcome, decision };
  };

  if (decision.status === "local-unknown") {
    const exitCode = decision.channel === "daily" ? 0 : 1;
    // A release build that cannot identify its own version is an error exit;
    // keep the human explanation on stderr as well as in the JSON result.
    if (options.json && exitCode !== 0) progress(decision.message);
    return complete(
      "local-unknown",
      exitCode,
      [decision.message],
      decision.message,
    );
  }
  if (decision.status === "up-to-date") {
    const message = formatUpToDate(decision);
    return complete("up-to-date", 0, [message], message);
  }

  const availability = formatUpdateAvailable(decision);
  if (options.check) {
    return complete(
      "update-available",
      0,
      [
        availability,
        `Package: ${decision.package.file}`,
        `Run "ScienceDiscovery update --channel ${decision.channel}" to install it.`,
      ],
      availability,
    );
  }

  if (!options.json) {
    output(availability);
  }

  const target = await resolveInstallTarget({ executablePath: options.executablePath });
  const packageUrl = resolvePackageUrl(manifestUrl, decision.package.path);
  const stagingPath = join(
    target.directory,
    `.${basename(target.executablePath)}.update-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  try {
    await downloadPackage({
      url: packageUrl,
      destination: stagingPath,
      expectedSha256: decision.package.sha256,
      label: decision.package.file,
      fetchImpl: options.fetchImpl,
      onProgress: progress,
    });
    await replaceExecutable({
      executablePath: target.executablePath,
      stagedPath: stagingPath,
      onProgress: progress,
      beforeRename: options.beforeReplace,
    });
  } catch (error) {
    await rm(stagingPath, { force: true }).catch(() => undefined);
    throw error;
  }

  const updatedLine = `Updated ScienceDiscovery ${decision.current} -> ${decision.target}. `
    + "Restart ScienceDiscovery to use the new version.";
  return complete(
    "updated",
    0,
    [
      updatedLine,
      "The running process continues on the old binary; start a new ScienceDiscovery process to run the update.",
    ],
    updatedLine,
  );
}

export interface RunUpdateCommandOptions extends Omit<RunUpdateOptions, "channel" | "localManifest"> {
  /** Explicit --channel; persisted into the data directory when present. */
  channel?: UpdateChannel;
  dataDir: string;
  localManifest?: LocalUpdateManifest;
  /** Container to read the payload manifest from; defaults to process.execPath. */
  containerPath?: string;
}

export interface RunUpdateCommandResult extends UpdateRunResult {
  channel: UpdateChannel;
  channelSource: ResolvedUpdateChannel["source"];
  channelFile: string;
}

/**
 * Full `ScienceDiscovery update`: resolve/persist the channel, read the local
 * payload metadata, then run the check/install. Kept separate from cli.ts so
 * tests can drive the whole command without touching process.argv.
 */
export async function runUpdateCommand(options: RunUpdateCommandOptions): Promise<RunUpdateCommandResult> {
  const env = options.env ?? process.env;
  const progress = options.onProgress ?? (() => undefined);
  const selected = await resolveUpdateChannel({
    requested: options.channel,
    dataDir: options.dataDir,
  });
  if (options.channel !== undefined) {
    progress(`Update channel set to ${selected.channel} (saved to ${selected.file}).`);
  }
  const localManifest = options.localManifest ?? await readPayloadManifest({
    env,
    containerPath: options.containerPath,
    onProgress: progress,
  });
  const result = await runUpdate({
    ...options,
    channel: selected.channel,
    localManifest,
    env,
  });
  return {
    ...result,
    channel: selected.channel,
    channelSource: selected.source,
    channelFile: selected.file,
  };
}

// ---------------------------------------------------------------------------
// Small error helpers
// ---------------------------------------------------------------------------

function errnoCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function isErrno(error: unknown, ...codes: string[]): boolean {
  const code = errnoCode(error);
  return code !== undefined && codes.includes(code);
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message && !error.message.includes(cause.message)) {
      return `${error.message} (${cause.message})`;
    }
    return error.message;
  }
  return String(error);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isErrno(error, "ENOENT", "ENOTDIR")) return false;
    throw error;
  }
}
