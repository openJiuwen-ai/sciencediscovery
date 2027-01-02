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
 * Hyperbot connection settings saved by the product.
 *
 * The Windows and Linux packages select the Hyperbot executor but connect to a
 * headless Hyperbot service the user has to point at. These settings live in
 * `<dataDir>/hyperbot/connection.json` (written by the desktop's Hyperbot
 * settings page) with a read-only preset under `<repositoryRoot>/config/hyperbot/`.
 * `scripts/lib/hyperbot-connection.mjs` reads the same layout for `start-stack`
 * and the Electron shell; this module is the API's reader and the only place
 * that validates the values, by reusing `hyperbotConfigFromEnv` rather than
 * keeping a second copy of its rules.
 *
 * Precedence: a non-empty environment value wins, then the writable file, then
 * the preset. Missing fields mean "not configured"; malformed values are an
 * error the caller surfaces with the file path and field name.
 */

import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { hyperbotConfigFromEnv, type HyperbotAgentConfig } from "./hyperbot-agent.js";

export type HyperbotConnectionSource = "env" | "file" | "preset";

export interface HyperbotConnectionValues {
  botId?: string;
  gatewayToken?: string;
  /** Human principal credential used to resolve Hyperbot action approvals. */
  ownerToken?: string;
  model?: string;
  modelRoute?: string;
  token?: string;
  toolCatalog?: { id: string; version: string };
  unlimitedModelTurns?: boolean;
  url?: string;
}

/** Fields left out are kept; `null` clears one. Same shape the desktop sends. */
export interface HyperbotConnectionPatch {
  botId?: string | null;
  gatewayToken?: string | null;
  ownerToken?: string | null;
  model?: string | null;
  modelRoute?: string | null;
  token?: string | null;
  toolCatalog?: { id: string; version: string } | null;
  unlimitedModelTurns?: boolean | null;
  url?: string | null;
}

export interface HyperbotConnectionStatus {
  configured: boolean;
  managed?: boolean;
  /** Stable field identifiers still absent. `model` stands for "MODEL or GATEWAY_TOKEN". */
  missing: string[];
  source: HyperbotConnectionSource | null;
  hasToken: boolean;
  hasGatewayToken: boolean;
  hasOwnerToken: boolean;
  url?: string;
  modelRoute?: string;
  model?: string;
  botId?: string;
  toolCatalog?: { id: string; version: string };
  unlimitedModelTurns?: boolean;
  /** A malformed file/value, if one stopped the settings from being used. */
  error?: string;
  /** Whether this installation actually runs the Hyperbot executor. */
  enabled: boolean;
}

export interface ResolvedHyperbotConnection {
  /** Environment with the file values filled in for unset variables. */
  env: NodeJS.ProcessEnv;
  source: HyperbotConnectionSource | null;
  path?: string;
  error?: string;
  /** File values that were read (before environment precedence), for the status body. */
  values?: HyperbotConnectionValues;
}

/** Same layout as `scripts/lib/hyperbot-connection.mjs`. */
const ENV_BY_FIELD = {
  url: "SCIENCE_AGENT_HYPERBOT_URL",
  token: "SCIENCE_AGENT_HYPERBOT_TOKEN",
  modelRoute: "SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE",
  model: "SCIENCE_AGENT_HYPERBOT_MODEL",
  gatewayToken: "SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN",
  ownerToken: "SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN",
  botId: "SCIENCE_AGENT_HYPERBOT_BOT_ID",
} as const;

const FILE_DIRECTORY = "hyperbot";
const FILE_NAME = "connection.json";
const moduleDirectory = dirname(fileURLToPath(import.meta.url));
/** `services/api/src|dist/agent-run` → the repository/backend root. */
const defaultRepositoryRoot = resolve(moduleDirectory, "../../../..");

function malformed(path: string, detail: string): Error {
  return new Error(`Invalid Hyperbot connection file ${path}: ${detail}`);
}

export function hyperbotConnectionPath(options: {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  configPath?: string;
}): string {
  const override = options.configPath?.trim() || options.env?.SCIENCE_AGENT_HYPERBOT_CONFIG?.trim();
  return override ? resolve(override) : resolve(options.dataDir, FILE_DIRECTORY, FILE_NAME);
}

export function hyperbotConnectionPresetPath(repositoryRoot = defaultRepositoryRoot): string {
  return resolve(repositoryRoot, "config", FILE_DIRECTORY, FILE_NAME);
}

/** Parse the JSON body of one file, rejecting a wrong shape with the path and field named. */
export function parseHyperbotConnectionFile(path: string, text: string): HyperbotConnectionValues {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw malformed(path, "the JSON could not be parsed");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw malformed(path, "the top level must be an object");
  }
  const record = parsed as Record<string, unknown>;
  const values: HyperbotConnectionValues = {};
  for (const field of ["url", "token", "modelRoute", "model", "gatewayToken", "ownerToken", "botId"] as const) {
    const value = record[field];
    if (value === undefined || value === null || value === "") continue;
    if (typeof value !== "string") throw malformed(path, `"${field}" must be a string`);
    const trimmed = value.trim();
    if (trimmed) values[field] = trimmed;
  }
  const catalog = record.toolCatalog;
  if (catalog !== undefined && catalog !== null) {
    if (typeof catalog !== "object" || Array.isArray(catalog)) throw malformed(path, '"toolCatalog" must be an object');
    const { id, version } = catalog as Record<string, unknown>;
    if (typeof id !== "string" || !id.trim() || typeof version !== "string" || !version.trim()) {
      throw malformed(path, '"toolCatalog" needs a non-empty "id" and "version"');
    }
    values.toolCatalog = { id: id.trim(), version: version.trim() };
  }
  if (record.unlimitedModelTurns !== undefined && record.unlimitedModelTurns !== null) {
    if (typeof record.unlimitedModelTurns !== "boolean") {
      throw malformed(path, '"unlimitedModelTurns" must be a boolean');
    }
    values.unlimitedModelTurns = record.unlimitedModelTurns;
  }
  return values;
}

/** Read one existing file; `undefined` when it does not exist. */
export function readHyperbotConnectionFile(path: string): HyperbotConnectionValues | undefined {
  if (!existsSync(path)) return undefined;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw malformed(path, `the file could not be read (${error instanceof Error ? error.message : String(error)})`);
  }
  return parseHyperbotConnectionFile(path, text);
}

/** The variables one file's fields contribute. */
export function hyperbotConnectionEnv(values: HyperbotConnectionValues): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [field, name] of Object.entries(ENV_BY_FIELD)) {
    const value = values[field as keyof typeof ENV_BY_FIELD];
    if (typeof value === "string" && value !== "") env[name] = value;
  }
  if (values.toolCatalog) {
    env.SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG = values.toolCatalog.id;
    env.SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION = values.toolCatalog.version;
  }
  if (values.unlimitedModelTurns === true) env.SCIENCE_AGENT_HYPERBOT_UNLIMITED_MODEL_TURNS = "1";
  return env;
}

/**
 * Validate the provided fields with `hyperbotConfigFromEnv` itself.
 *
 * A form saves what the person has filled in so far, so absent fields are
 * replaced with valid sentinels for the check. Only the provided values are
 * validated; nothing is persisted from the sentinels.
 */
export function validateHyperbotConnectionValues(values: HyperbotConnectionValues): void {
  const env: NodeJS.ProcessEnv = {
    SCIENCE_AGENT_EXECUTOR: "hyperbot",
    SCIENCE_AGENT_HYPERBOT_URL: "https://hyperbot.invalid",
    SCIENCE_AGENT_HYPERBOT_TOKEN: "hyperbot-validation-sentinel-token",
    SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "science-text",
    SCIENCE_AGENT_HYPERBOT_MODEL: "sentinel",
    ...hyperbotConnectionEnv(values),
  };
  // `gatewayToken` must differ from `token`; when both are sentinels that check
  // would reject a valid partial form, so only a provided gateway token is compared
  // with the placeholder, and a provided token replaces the placeholder anyway.
  if (values.gatewayToken && !values.token) env.SCIENCE_AGENT_HYPERBOT_TOKEN = "hyperbot-sentinel-token-different";
  if (!hyperbotConfigFromEnv(env)) throw new Error("Incomplete Hyperbot connection settings");
}

function isEmpty(value: string | undefined): boolean {
  return value === undefined || value.trim() === "";
}

/** Bundled Hyperbot launchers provide a complete, read-only bundled connection. */
export function isManagedHyperbotConnection(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SCIENCE_AGENT_HYPERBOT_CONNECTION_MANAGED === "1";
}

/**
 * Resolve the effective environment: process environment first, then the
 * writable file, then the preset. A malformed file is reported in `error` and
 * its values are not applied, so the API keeps running and the UI can explain.
 */
export function resolveHyperbotConnection(options: {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  repositoryRoot?: string;
  configPath?: string;
}): ResolvedHyperbotConnection {
  const environment = { ...(options.env ?? process.env) };
  if (isManagedHyperbotConnection(environment)) return { env: environment, source: "env" };
  const repositoryRoot = options.repositoryRoot ?? defaultRepositoryRoot;
  const writable = hyperbotConnectionPath({ dataDir: options.dataDir, env: environment, configPath: options.configPath });
  const preset = hyperbotConnectionPresetPath(repositoryRoot);
  let values: HyperbotConnectionValues | undefined;
  let source: HyperbotConnectionSource | null = null;
  let path: string | undefined;
  try {
    values = readHyperbotConnectionFile(writable);
    if (values && Object.keys(values).length > 0) {
      validateHyperbotConnectionValues(values);
      source = "file";
      path = writable;
    } else {
      values = undefined;
    }
    if (!values) {
      const fromPreset = readHyperbotConnectionFile(preset);
      if (fromPreset && Object.keys(fromPreset).length > 0) {
        validateHyperbotConnectionValues(fromPreset);
        values = fromPreset;
        source = "preset";
        path = preset;
      }
    }
  } catch (error) {
    return {
      env: environment,
      source: null,
      path: path ?? writable,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const contribution = values ? hyperbotConnectionEnv(values) : {};
  // Read the precedence before filling: after the loop every field the file
  // supplied is present in `environment`, which would report "env" for a file.
  const anyEnv = Object.values(ENV_BY_FIELD).some((name) => !isEmpty(environment[name]));
  for (const [name, value] of Object.entries(contribution)) {
    if (isEmpty(environment[name])) environment[name] = value;
  }
  return {
    env: environment,
    source: anyEnv ? "env" : source,
    ...(path ? { path } : {}),
    ...(values ? { values } : {}),
  };
}

/**
 * The status the desktop reads: whether the connection is usable, which fields
 * are still absent, and where the values came from. Tokens are never returned.
 */
export function hyperbotConnectionStatus(
  resolved: ResolvedHyperbotConnection,
  config: HyperbotAgentConfig | undefined,
  enabled: boolean,
): HyperbotConnectionStatus {
  const env = resolved.env;
  const url = env.SCIENCE_AGENT_HYPERBOT_URL?.trim();
  const token = env.SCIENCE_AGENT_HYPERBOT_TOKEN?.trim();
  const modelRoute = env.SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE?.trim();
  const model = env.SCIENCE_AGENT_HYPERBOT_MODEL?.trim();
  const gatewayToken = env.SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN?.trim();
  const botId = env.SCIENCE_AGENT_HYPERBOT_BOT_ID?.trim();
  const toolCatalogId = env.SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG?.trim();
  const toolCatalogVersion = env.SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION?.trim();
  return {
    enabled,
    configured: config !== undefined,
    ...(isManagedHyperbotConnection(env) ? { managed: true } : {}),
    missing: hyperbotConnectionMissing(env),
    source: resolved.source,
    hasToken: Boolean(token),
    hasGatewayToken: Boolean(gatewayToken),
    hasOwnerToken: Boolean(env.SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN?.trim()),
    ...(url ? { url } : {}),
    ...(modelRoute ? { modelRoute } : {}),
    ...(model ? { model } : {}),
    ...(botId ? { botId } : {}),
    ...(toolCatalogId && toolCatalogVersion ? { toolCatalog: { id: toolCatalogId, version: toolCatalogVersion } } : {}),
    ...(env.SCIENCE_AGENT_HYPERBOT_UNLIMITED_MODEL_TURNS?.trim() === "1" ? { unlimitedModelTurns: true } : {}),
    ...(resolved.error ? { error: resolved.error } : {}),
  };
}

/** The connection fields still absent, as the UI's stable identifiers. */
export function hyperbotConnectionMissing(env: NodeJS.ProcessEnv): string[] {
  const missing: string[] = [];
  if (isEmpty(env.SCIENCE_AGENT_HYPERBOT_URL)) missing.push("url");
  if (isEmpty(env.SCIENCE_AGENT_HYPERBOT_TOKEN)) missing.push("token");
  if (isEmpty(env.SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE)) missing.push("modelRoute");
  if (isEmpty(env.SCIENCE_AGENT_HYPERBOT_MODEL) && isEmpty(env.SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN)) {
    missing.push("model");
  }
  return missing;
}

/**
 * The status of the process's own connection, reading the file each time so a
 * save made while the service runs applies to the next message and health read.
 */
export function currentHyperbotConnection(options: {
  dataDir: string;
  enabled: boolean;
  env?: NodeJS.ProcessEnv;
  repositoryRoot?: string;
}): { resolved: ResolvedHyperbotConnection; config?: HyperbotAgentConfig; status: HyperbotConnectionStatus } {
  const resolved = resolveHyperbotConnection(options);
  if (!options.enabled) {
    return { resolved, status: hyperbotConnectionStatus(resolved, undefined, false) };
  }
  let config: HyperbotAgentConfig | undefined;
  let error = resolved.error;
  try {
    config = hyperbotConfigFromEnv(resolved.env);
  } catch (reason) {
    // A malformed environment value is the operator's explicit setting; report
    // it as an unconfigured connection instead of failing the health route.
    error = reason instanceof Error ? reason.message : String(reason);
  }
  const status = hyperbotConnectionStatus(resolved, config, true);
  return { resolved, ...(config ? { config } : {}), status: error ? { ...status, error } : status };
}

/**
 * #3170: whether a new run would execute on Hyperbot's fixed route. That route
 * hands the turn to the host, which retries under its own deployment settings;
 * no local gateway sees the run's `modelCallPolicy`, so the run-creation route
 * refuses a policy for it instead of accepting one that silently does not apply.
 * Resolves the connection the way `configuredAgentExecutor` does, so a
 * connection saved from the settings page counts too (#2173).
 */
export function hyperbotFixedModeSelected(dataDir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const resolved = resolveHyperbotConnection({ dataDir, env });
  if (resolved.error) return false;
  try {
    return hyperbotConfigFromEnv(resolved.env)?.mode === "fixed";
  } catch {
    // A malformed value is reported by the health route; here it only means "not a
    // fixed route we can attribute a policy to", so the run keeps its own error.
    return false;
  }
}

/**
 * Write the merged fields to the writable file with mode 0600. `undefined`
 * leaves a field as it is, `null` clears it, an empty string is a no-op (a form
 * that was left blank keeps the saved value).
 */
export async function writeHyperbotConnection(options: {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  patch: HyperbotConnectionPatch;
}): Promise<HyperbotConnectionValues> {
  const path = hyperbotConnectionPath({ dataDir: options.dataDir, env: options.env });
  let existing: HyperbotConnectionValues = {};
  try { existing = readHyperbotConnectionFile(path) ?? {}; } catch { /* replace a malformed file with the validated patch */ }
  const values: HyperbotConnectionValues = { ...existing };
  const stringFields = ["url", "token", "modelRoute", "model", "gatewayToken", "ownerToken", "botId"] as const;
  for (const field of stringFields) {
    if (!(field in options.patch)) continue;
    const value = options.patch[field];
    if (value === null) delete values[field];
    else if (value === undefined) continue;
    else if (typeof value !== "string") throw new Error(`"${field}" must be a string or null`);
    else if (value.trim()) values[field] = value.trim();
  }
  if ("toolCatalog" in options.patch) {
    const catalog = options.patch.toolCatalog;
    if (catalog === null) delete values.toolCatalog;
    else if (catalog === undefined) { /* keep */ }
    else {
      if (typeof catalog !== "object" || Array.isArray(catalog)) throw new Error('"toolCatalog" must be an object or null');
      const { id, version } = catalog as Record<string, unknown>;
      if (typeof id !== "string" || !id.trim() || typeof version !== "string" || !version.trim()) {
        throw new Error('"toolCatalog" needs a non-empty "id" and "version"');
      }
      values.toolCatalog = { id: id.trim(), version: version.trim() };
    }
  }
  if ("unlimitedModelTurns" in options.patch) {
    const value = options.patch.unlimitedModelTurns;
    if (value === null) delete values.unlimitedModelTurns;
    else if (value === undefined) { /* keep */ }
    else if (typeof value !== "boolean") throw new Error('"unlimitedModelTurns" must be a boolean or null');
    else values.unlimitedModelTurns = value;
  }
  validateHyperbotConnectionValues(values);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(values, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
  await chmod(path, 0o600).catch(() => undefined);
  return values;
}
