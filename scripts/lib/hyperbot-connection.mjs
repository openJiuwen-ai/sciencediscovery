// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

/**
 * The Hyperbot connection settings a person saves from the product.
 *
 * Windows and Linux Hyperbot packages connect to an external headless Hyperbot
 * service. Before this file existed the only way to tell the stack where that
 * service is was `SCIENCE_AGENT_HYPERBOT_*` environment variables, which a
 * normal installer user cannot set. The desktop writes these settings to
 * `<dataDir>/hyperbot/connection.json`; `scripts/start-stack.mjs` and the
 * shell's `bootstrap.ts` read them back and fill in only the variables that are
 * not already set, so an operator's environment still wins.
 *
 * This module is plain JavaScript because all three callers must share one
 * file layout: the packaged start-stack script, the esbuild-bundled Electron
 * shell, and their tests. It only reads and maps the file; format validation of
 * the values themselves lives in `services/api` (`hyperbotConfigFromEnv`),
 * which is the component that consumes them.
 *
 * Precedence: non-empty environment > writable data-directory file > the
 * read-only preset shipped under `<repositoryRoot>/config/hyperbot/`. An empty
 * environment value counts as unset, which is how a form submits "not set".
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** Environment variable for each writable field, in the order a form shows them. */
export const HYPERBOT_CONNECTION_ENV = {
  url: "SCIENCE_AGENT_HYPERBOT_URL",
  token: "SCIENCE_AGENT_HYPERBOT_TOKEN",
  modelRoute: "SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE",
  model: "SCIENCE_AGENT_HYPERBOT_MODEL",
  gatewayToken: "SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN",
  ownerToken: "SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN",
  botId: "SCIENCE_AGENT_HYPERBOT_BOT_ID",
};

/** Every environment variable the connection file can contribute. */
export const HYPERBOT_CONNECTION_ENV_NAMES = [
  ...Object.values(HYPERBOT_CONNECTION_ENV),
  "SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG",
  "SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION",
  "SCIENCE_AGENT_HYPERBOT_UNLIMITED_MODEL_TURNS",
];

const STRING_FIELDS = ["url", "token", "modelRoute", "model", "gatewayToken", "ownerToken", "botId"];
const CONNECTION_FILE_DIRECTORY = "hyperbot";
const CONNECTION_FILE_NAME = "connection.json";

/**
 * Where the writable file lives. `SCIENCE_AGENT_HYPERBOT_CONFIG` may point it
 * elsewhere; that is the escape hatch for a deployment whose data directory is
 * managed outside the product.
 */
export function hyperbotConnectionPath({ dataDir, env = process.env }) {
  const override = env.SCIENCE_AGENT_HYPERBOT_CONFIG?.trim();
  if (override) return resolve(override);
  return join(dataDir, CONNECTION_FILE_DIRECTORY, CONNECTION_FILE_NAME);
}

/** The read-only file shipped with the install (`<backend>/config/hyperbot/`). */
export function hyperbotConnectionPresetPath(repositoryRoot) {
  return join(repositoryRoot, "config", CONNECTION_FILE_DIRECTORY, CONNECTION_FILE_NAME);
}

function malformed(path, detail) {
  return new Error(`Invalid Hyperbot connection file ${path}: ${detail}`);
}

/**
 * Read one file into the field shape, throwing a message that names the path
 * and the offending field. Unknown keys are ignored: a newer file written by a
 * newer build must stay readable.
 */
export function parseHyperbotConnectionFile(path, text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw malformed(path, "the JSON could not be parsed");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw malformed(path, "the top level must be an object");
  }
  const values = {};
  for (const field of STRING_FIELDS) {
    const value = parsed[field];
    if (value === undefined || value === null || value === "") continue;
    if (typeof value !== "string") throw malformed(path, `"${field}" must be a string`);
    values[field] = value.trim();
  }
  if (parsed.toolCatalog !== undefined && parsed.toolCatalog !== null) {
    const catalog = parsed.toolCatalog;
    if (typeof catalog !== "object" || Array.isArray(catalog)) {
      throw malformed(path, '"toolCatalog" must be an object');
    }
    const id = typeof catalog.id === "string" ? catalog.id.trim() : "";
    const version = typeof catalog.version === "string" ? catalog.version.trim() : "";
    if (!id || !version) throw malformed(path, '"toolCatalog" needs a non-empty "id" and "version"');
    values.toolCatalog = { id, version };
  }
  if (parsed.unlimitedModelTurns !== undefined && parsed.unlimitedModelTurns !== null) {
    if (typeof parsed.unlimitedModelTurns !== "boolean") {
      throw malformed(path, '"unlimitedModelTurns" must be a boolean');
    }
    values.unlimitedModelTurns = parsed.unlimitedModelTurns;
  }
  return values;
}

/** The fields of one existing file, or `undefined` when it does not exist. */
export function readHyperbotConnectionFile(path) {
  if (!existsSync(path)) return undefined;
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw malformed(path, `the file could not be read (${error instanceof Error ? error.message : String(error)})`);
  }
  return parseHyperbotConnectionFile(path, text);
}

/** The environment contribution of a set of fields, without touching `process.env`. */
export function hyperbotConnectionEnv(values) {
  const env = {};
  for (const [field, name] of Object.entries(HYPERBOT_CONNECTION_ENV)) {
    const value = values[field];
    if (typeof value === "string" && value !== "") env[name] = value;
  }
  if (values.toolCatalog) {
    env.SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG = values.toolCatalog.id;
    env.SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION = values.toolCatalog.version;
  }
  if (values.unlimitedModelTurns === true) env.SCIENCE_AGENT_HYPERBOT_UNLIMITED_MODEL_TURNS = "1";
  return env;
}

function isEmpty(value) {
  return value === undefined || String(value).trim() === "";
}

/**
 * Read the writable file and then the read-only preset, and return the
 * environment variables an unset process environment is missing.
 *
 * A malformed file is reported through `error` instead of thrown: the stack
 * must still start so the product can show the readable message, and the file
 * is ignored in that case rather than half-applied.
 */
export function loadHyperbotConnectionEnv({ dataDir, repositoryRoot, env = process.env }) {
  const writable = hyperbotConnectionPath({ dataDir, env });
  const preset = hyperbotConnectionPresetPath(repositoryRoot);
  let values;
  let source;
  let path;
  try {
    const fromFile = readHyperbotConnectionFile(writable);
    if (fromFile) {
      values = fromFile;
      source = "file";
      path = writable;
    }
  } catch (error) {
    return { env: {}, source: null, path: writable, error: error instanceof Error ? error.message : String(error) };
  }
  if (!values || Object.keys(values).length === 0) {
    try {
      const fromPreset = readHyperbotConnectionFile(preset);
      if (fromPreset && Object.keys(fromPreset).length > 0) {
        values = fromPreset;
        source = "preset";
        path = preset;
      }
    } catch (error) {
      return { env: {}, source: null, path: preset, error: error instanceof Error ? error.message : String(error) };
    }
  }
  const contribution = values ? hyperbotConnectionEnv(values) : {};
  // An environment value that is set (even to a different value) wins field by
  // field; the file only fills the gaps.
  const filled = {};
  for (const [name, value] of Object.entries(contribution)) {
    if (isEmpty(env[name])) filled[name] = value;
  }
  const anyEnv = Object.values(HYPERBOT_CONNECTION_ENV).some((name) => !isEmpty(env[name]));
  return {
    env: filled,
    source: anyEnv ? "env" : (values ? source : null),
    path,
  };
}

/**
 * Fill a target environment in place (used by start-stack, which spawns every
 * child from `process.env`). Returns what was read for logging.
 */
export function applyHyperbotConnectionEnv(targetEnv, options = {}) {
  const result = loadHyperbotConnectionEnv({ ...options, env: targetEnv });
  Object.assign(targetEnv, result.env);
  return result;
}

/** The connection fields still missing, as the stable identifiers the UI maps
 *  to labels. `model` stands for "MODEL or GATEWAY_TOKEN". */
export function hyperbotConnectionMissing(env = process.env) {
  const missing = [];
  if (isEmpty(env.SCIENCE_AGENT_HYPERBOT_URL)) missing.push("url");
  if (isEmpty(env.SCIENCE_AGENT_HYPERBOT_TOKEN)) missing.push("token");
  if (isEmpty(env.SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE)) missing.push("modelRoute");
  if (isEmpty(env.SCIENCE_AGENT_HYPERBOT_MODEL) && isEmpty(env.SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN)) {
    missing.push("model");
  }
  return missing;
}
