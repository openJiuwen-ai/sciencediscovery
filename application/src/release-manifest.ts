// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/**
 * Pure release-manifest logic for the OBS self-hosted updater (Option A).
 *
 * `release.yaml` lives at the OBS bucket root and carries two channels:
 *   - release (正式版): compared by dotted semver x.y.z
 *   - daily   (开发版): compared by the build date YYYYMMDD (Asia/Shanghai)
 *
 * This module has no Electron/Node I/O so it can be unit-tested with the
 * repository's plain Node test runner. The HTTP/download/install half lives
 * in release-updater.ts.
 */

export type UpdateChannel = "release" | "daily";

export const DEFAULT_UPDATE_CHANNEL: UpdateChannel = "release";
export const DEFAULT_RELEASE_MANIFEST_URL = "https://sciencediscovery-releases.obs.cn-southwest-2.myhuaweicloud.com/release.yaml";

export type ReleasePlatformKey = "win-x64" | "mac-arm64" | "mac-x64" | "linux-x86_64" | "linux-aarch64";

export interface ReleasePackage {
  file: string;
  path: string;
  sha256: string;
}

export interface ReleaseChannelSpec {
  latestVersion?: string;
  buildDate?: string;
  latestPackage?: string;
  packages: Record<string, ReleasePackage>;
}

export interface ReleaseManifest {
  schemaVersion: number;
  updatedAt?: string;
  defaultChannel: UpdateChannel;
  release?: ReleaseChannelSpec;
  daily?: ReleaseChannelSpec;
}

export interface LocalReleaseIdentity {
  appVersion?: string;
  /** Commit the installed build was produced from (version.json repoCommit). */
  repoCommit?: string;
  builtAt?: string;
  platform?: string;
}

export interface SelectReleaseOptions {
  channel: UpdateChannel;
  platform: NodeJS.Platform | string;
  arch: string;
  local: LocalReleaseIdentity;
  manifestUrl: string;
  /** Used when version.json has no appVersion. */
  appVersionFallback?: string;
}

export interface ReleaseUpdateInfo {
  available: boolean;
  channel: UpdateChannel;
  /** The value to show and to key dismissals by: x.y.z for release, YYYYMMDD for daily. */
  version: string;
  package: ReleasePackage;
  url: string;
}

export const UPDATE_ERROR_CODES = {
  manifestNotFound: "ERR_UPDATE_MANIFEST_NOT_FOUND",
  manifestInvalid: "ERR_UPDATE_MANIFEST_INVALID",
  network: "ERR_UPDATE_NETWORK",
  timeout: "ERR_UPDATE_TIMEOUT",
  platformUnsupported: "ERR_UPDATE_PLATFORM_UNSUPPORTED",
  packageMissing: "ERR_UPDATE_PACKAGE_MISSING",
  localVersionUnknown: "ERR_UPDATE_LOCAL_VERSION_UNKNOWN",
  localBuildDateUnknown: "ERR_UPDATE_LOCAL_BUILD_DATE_UNKNOWN",
  checksumMismatch: "ERR_UPDATE_CHECKSUM_MISMATCH",
  installFailed: "ERR_UPDATE_INSTALL_FAILED",
} as const;

export class ReleaseUpdateError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ReleaseUpdateError";
    this.code = code;
  }
}

export function isUpdateChannel(value: unknown): value is UpdateChannel {
  return value === "release" || value === "daily";
}

/** Parse a user/config channel; anything unknown is null so callers can fall back. */
export function parseUpdateChannel(value: unknown): UpdateChannel | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "release" || normalized === "stable" || normalized === "正式版") return "release";
  if (normalized === "daily" || normalized === "dev" || normalized === "开发版") return "daily";
  return null;
}

export function platformKeyFor(platform: string, arch: string): ReleasePlatformKey | null {
  const p = platform.trim().toLowerCase();
  const a = arch.trim().toLowerCase();
  if (p === "win32" && (a === "x64" || a === "amd64")) return "win-x64";
  if (p === "darwin" && a === "arm64") return "mac-arm64";
  if (p === "darwin" && (a === "x64" || a === "amd64")) return "mac-x64";
  if (p === "linux" && (a === "x64" || a === "amd64")) return "linux-x86_64";
  if (p === "linux" && a === "arm64") return "linux-aarch64";
  return null;
}

export type Semver = readonly [number, number, number];

/** Parse strict dotted x.y.z (a leading v is tolerated for local appVersion values). */
export function parseSemver(value: unknown): Semver | null {
  if (typeof value !== "string") return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value.trim());
  if (!match) return null;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
  if (parts.some((part) => !Number.isSafeInteger(part) || part < 0)) return null;
  return parts;
}

export function compareSemver(left: Semver, right: Semver): number {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

/** Normalize YYYYMMDD, rejecting impossible calendar dates. */
export function normalizeBuildDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return text;
}

/**
 * The daily label is an Asia/Shanghai calendar date (the nightly stamp uses
 * TZ=Asia/Shanghai), while version.json.builtAt is UTC. Comparing the raw
 * UTC date would be one day behind for every build after 16:00 UTC.
 */
export function buildDateInShanghai(builtAt: unknown): string | null {
  if (typeof builtAt !== "string" || builtAt.trim() === "") return null;
  const date = new Date(builtAt);
  if (Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const pick = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
  const normalized = `${pick("year")}${pick("month")}${pick("day")}`;
  return normalizeBuildDate(normalized);
}

/**
 * Parse the YAML subset release.yaml uses: block mappings, quoted or bare
 * scalars, comments and blank lines. Lists, anchors, multiline scalars and
 * flow mappings are rejected loudly so an unexpected hand edit never turns
 * into a silent wrong update decision.
 */
function parseYamlSubset(source: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  const stack: Array<{ indent: number; object: Record<string, unknown> }> = [{ indent: -1, object: root }];
  const lines = source.replace(/^\uFEFF/, "").split(/\r?\n/);
  const fail = (line: number, message: string): never => {
    throw new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestInvalid, `release.yaml line ${line}: ${message}`);
  };
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    const lineNumber = index + 1;
    if (raw.trim() === "" || raw.trimStart().startsWith("#")) continue;
    if (raw.includes("\t")) fail(lineNumber, "tabs are not supported in indentation");
    const indent = raw.length - raw.trimStart().length;
    if (indent % 2 !== 0) fail(lineNumber, "indentation must be a multiple of two spaces");
    const trimmed = raw.trimStart();
    if (trimmed.startsWith("-")) fail(lineNumber, "lists are not supported");
    const colon = trimmed.indexOf(":");
    if (colon <= 0) fail(lineNumber, "expected a key: value mapping");
    const key = trimmed.slice(0, colon).trim();
    if (!/^[A-Za-z0-9_.-]+$/.test(key)) fail(lineNumber, `unsupported key '${key}'`);
    const rest = trimmed.slice(colon + 1);
    const valueText = stripComment(rest).trim();
    if (valueText.startsWith("{") || valueText.startsWith("[")) fail(lineNumber, "flow mappings/lists are not supported");
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const parent = stack[stack.length - 1];
    if (indent <= parent.indent) fail(lineNumber, "invalid indentation");
    if (Object.prototype.hasOwnProperty.call(parent.object, key)) fail(lineNumber, `duplicate key '${key}'`);
    if (valueText === "") {
      const child: Record<string, unknown> = {};
      parent.object[key] = child;
      stack.push({ indent, object: child });
      continue;
    }
    parent.object[key] = parseScalar(valueText, (message) => fail(lineNumber, message));
  }
  return root;
}

function stripComment(text: string): string {
  let quote: "\"" | "'" | null = null;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote === "\"") {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === "\"") quote = null;
      continue;
    }
    if (quote === "'") {
      if (char === "'") {
        if (text[index + 1] === "'") index += 1;
        else quote = null;
      }
      continue;
    }
    if (char === "\"" || char === "'") { quote = char; continue; }
    if (char === "#" && (index === 0 || /\s/.test(text[index - 1]))) return text.slice(0, index);
  }
  return text;
}

function parseScalar(text: string, fail: (message: string) => never): string {
  if (text.startsWith("\"")) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed !== "string") fail("quoted scalar must be a string");
      return parsed;
    } catch {
      fail("unterminated or invalid double-quoted scalar");
    }
  }
  if (text.startsWith("'")) {
    if (!text.endsWith("'") || text.length < 2) fail("unterminated single-quoted scalar");
    return text.slice(1, -1).replaceAll("''", "'");
  }
  if (/[\[\]{}]/.test(text)) fail("flow collections are not supported");
  return text;
}

function asRecord(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestInvalid, `release.yaml: ${where} must be a mapping`);
  }
  return value as Record<string, unknown>;
}

function optionalString(value: unknown, where: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestInvalid, `release.yaml: ${where} must be a non-empty string`);
  }
  return value.trim();
}

function parseChannelSpec(value: unknown, name: "release" | "daily"): ReleaseChannelSpec {
  const record = asRecord(value, name);
  const packagesRaw = asRecord(record.packages, `${name}.packages`);
  const packages: Record<string, ReleasePackage> = {};
  for (const [platform, entryValue] of Object.entries(packagesRaw)) {
    const entry = asRecord(entryValue, `${name}.packages.${platform}`);
    const file = optionalString(entry.file, `${name}.packages.${platform}.file`);
    const relativePath = optionalString(entry.path, `${name}.packages.${platform}.path`);
    const sha256 = optionalString(entry.sha256, `${name}.packages.${platform}.sha256`);
    if (!file || !relativePath || !sha256) {
      throw new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestInvalid, `release.yaml: ${name}.packages.${platform} needs file, path and sha256`);
    }
    if (file === "." || file === ".." || /[/\\]/.test(file)) {
      throw new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestInvalid, `release.yaml: ${name}.packages.${platform}.file must be a plain file name`);
    }
    if (!/^[0-9a-f]{64}$/i.test(sha256)) {
      throw new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestInvalid, `release.yaml: ${name}.packages.${platform}.sha256 is not a SHA-256`);
    }
    if (/^[a-z]+:/i.test(relativePath) || relativePath.startsWith("/") || relativePath.split("/").some((part) => part === "..")) {
      throw new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestInvalid, `release.yaml: ${name}.packages.${platform}.path must stay relative to the manifest URL`);
    }
    packages[platform] = { file, path: relativePath, sha256: sha256.toLowerCase() };
  }
  const spec: ReleaseChannelSpec = { packages };
  const latestVersion = optionalString(record.latest_version, `${name}.latest_version`);
  const buildDate = optionalString(record.build_date, `${name}.build_date`);
  const latestPackage = optionalString(record.latest_package, `${name}.latest_package`);
  if (name === "release") {
    if (latestVersion !== undefined && parseSemver(latestVersion) === null) {
      throw new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestInvalid, "release.yaml: release.latest_version must be x.y.z");
    }
    if (latestVersion !== undefined) spec.latestVersion = latestVersion.replace(/^v/, "");
  } else {
    if (buildDate !== undefined && normalizeBuildDate(buildDate) === null) {
      throw new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestInvalid, "release.yaml: daily.build_date must be YYYYMMDD");
    }
    if (buildDate !== undefined) spec.buildDate = buildDate;
  }
  if (latestPackage !== undefined) spec.latestPackage = latestPackage;
  return spec;
}

export function parseReleaseManifest(source: string): ReleaseManifest {
  let raw: Record<string, unknown>;
  try {
    raw = parseYamlSubset(source);
  } catch (error) {
    if (error instanceof ReleaseUpdateError) throw error;
    throw new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestInvalid, `release.yaml: ${String(error)}`);
  }
  const schemaText = optionalString(raw.schema_version, "schema_version");
  const schemaVersion = schemaText === undefined ? Number.NaN : Number(schemaText);
  if (schemaVersion !== 1) {
    throw new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestInvalid, `release.yaml: unsupported schema_version '${schemaText ?? "missing"}'`);
  }
  const defaultRaw = raw.default_channel === undefined ? undefined : optionalString(raw.default_channel, "default_channel");
  const parsedDefault = defaultRaw === undefined ? DEFAULT_UPDATE_CHANNEL : parseUpdateChannel(defaultRaw);
  if (parsedDefault === null) {
    throw new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestInvalid, `release.yaml: unknown default_channel '${defaultRaw}'`);
  }
  const manifest: ReleaseManifest = {
    schemaVersion,
    defaultChannel: parsedDefault,
    ...(optionalString(raw.updated_at, "updated_at") !== undefined ? { updatedAt: optionalString(raw.updated_at, "updated_at") } : {}),
  };
  if (raw.release !== undefined) manifest.release = parseChannelSpec(raw.release, "release");
  if (raw.daily !== undefined) manifest.daily = parseChannelSpec(raw.daily, "daily");
  return manifest;
}

export function resolvePackageUrl(manifestUrl: string, relativePath: string): string {
  let base: URL;
  try {
    base = new URL(manifestUrl);
  } catch {
    throw new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestInvalid, `invalid manifest URL '${manifestUrl}'`);
  }
  let target: URL;
  try {
    target = new URL(relativePath, base);
  } catch {
    throw new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestInvalid, `invalid package path '${relativePath}'`);
  }
  if (target.protocol !== "https:" && target.protocol !== "http:") {
    throw new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestInvalid, `unsupported package URL protocol '${target.protocol}'`);
  }
  return target.toString();
}

/**
 * Decide whether the selected channel offers a strictly newer build than the
 * installed one. `version` is the value the card and the dismissed-version
 * store use: x.y.z for release and YYYYMMDD for daily.
 */
export function selectReleaseUpdate(manifest: ReleaseManifest, options: SelectReleaseOptions): ReleaseUpdateInfo {
  const channel = options.channel;
  const spec = channel === "release" ? manifest.release : manifest.daily;
  if (!spec) {
    throw new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestInvalid, `release.yaml has no ${channel} channel`);
  }
  const platformKey = platformKeyFor(options.platform, options.arch);
  if (platformKey === null) {
    throw new ReleaseUpdateError(UPDATE_ERROR_CODES.platformUnsupported, `unsupported platform ${options.platform}/${options.arch}`);
  }
  const entry = spec.packages[platformKey];
  if (!entry) {
    throw new ReleaseUpdateError(UPDATE_ERROR_CODES.packageMissing, `release.yaml: ${channel} has no package for ${platformKey}`);
  }
  const url = resolvePackageUrl(options.manifestUrl, entry.path);
  if (channel === "release") {
    const remote = parseSemver(spec.latestVersion);
    if (remote === null) {
      throw new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestInvalid, "release.yaml: release.latest_version is missing or not x.y.z");
    }
    const localText = (options.local.appVersion ?? options.appVersionFallback ?? "").trim();
    const local = parseSemver(localText);
    if (local === null) {
      throw new ReleaseUpdateError(UPDATE_ERROR_CODES.localVersionUnknown, `installed version '${localText}' is not x.y.z`);
    }
    const version = spec.latestVersion ?? `${remote[0]}.${remote[1]}.${remote[2]}`;
    return { available: compareSemver(remote, local) > 0, channel, version, package: entry, url };
  }
  const remoteDate = normalizeBuildDate(spec.buildDate);
  if (remoteDate === null) {
    throw new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestInvalid, "release.yaml: daily.build_date is missing or not YYYYMMDD");
  }
  const localDate = normalizeBuildDate(options.local.builtAt !== undefined ? buildDateInShanghai(options.local.builtAt) : undefined);
  if (localDate === null) {
    throw new ReleaseUpdateError(UPDATE_ERROR_CODES.localBuildDateUnknown, "installed version.json has no valid builtAt for a daily comparison");
  }
  return { available: remoteDate > localDate, channel, version: remoteDate, package: entry, url };
}
