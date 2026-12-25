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

import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";

// [windows-desktop] the master key's at-rest format follows the platform
// adapter (posix = raw 32 bytes behind 0600, win32 = DPAPI-wrapped), keeping
// this module free of platform branches.
import { renameReplace, restrictToOwner, secretProtector } from "../platform/os/index.js";
import type { SecretProtector } from "../platform/os/types.js";

import type {
  CreateModelProfileRequest,
  ModelApiProtocol,
  ModelApiVariant,
  ModelConnectivityTestCategory,
  ModelConnectivityTestRecord,
  ModelEndpointFacts,
  ModelFactOverrides,
  ModelProfile,
  ModelThinkingEffort,
  ModelThinkingMode,
  UpdateModelProfileRequest,
  UserModelPricing,
} from "@sciencediscovery/schema";
import {
  constrainCatalogThinking,
  DEFAULT_MODEL_API_VARIANT,
  lookupModelCatalog,
  MAX_MODEL_CONNECTIVITY_TIMEOUT_MS,
  MIN_MODEL_CONNECTIVITY_TIMEOUT_MS,
  MODEL_API_VARIANTS,
} from "@sciencediscovery/schema";
import { cleanLabel } from "@sciencediscovery/governance";

const MODEL_SECRET_KEY_BYTES = 32;
const MODEL_SECRET_VERSION = "v1";

/**
 * [F5] The stored model-secret key cannot be unwrapped (typically copied from
 * another Windows account or machine). Carves a stable `code` so the http
 * dispatcher matches the diagnosis structurally instead of by prose — a
 * wording change must never silently downgrade the forwarded
 * MODEL_SECRET_KEY_UNREADABLE response to a generic 500.
 */
export class ModelSecretKeyError extends Error {
  readonly code = "MODEL_SECRET_KEY_UNREADABLE";
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ModelSecretKeyError";
  }
}

/** A token count the user typed. Rejected rather than clamped: silently
 *  turning 1.5 or -1 into something else would store a number the user never
 *  stated and then show it back as fact. */
function factTokenCount(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive whole number of tokens`);
  }
  return value;
}

function factRate(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a price per million tokens that is zero or greater`);
  }
  return value;
}

function normalizeUserPricing(value: unknown): UserModelPricing | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("The model price is invalid");
  const pricing = value as Partial<UserModelPricing>;
  if (pricing.currency !== "CNY" && pricing.currency !== "USD") {
    throw new Error("The model price currency must be CNY or USD");
  }
  const input = factRate(pricing.input, "The model input price");
  const output = factRate(pricing.output, "The model output price");
  // Input and output together are what every price display needs; a half
  // price would render as a confident number beside a blank.
  if (input === undefined || output === undefined) {
    throw new Error("The model price must state both an input and an output rate");
  }
  const cachedInput = factRate(pricing.cachedInput, "The model cached input price");
  const cacheWriteInput = factRate(pricing.cacheWriteInput, "The model cache write price");
  return {
    ...(cacheWriteInput !== undefined ? { cacheWriteInput } : {}),
    ...(cachedInput !== undefined ? { cachedInput } : {}),
    currency: pricing.currency,
    input,
    output,
  };
}

/**
 * Validate the facts a user stated for a model. Absent keys mean "no override"
 * and let the listing and the catalog answer; an empty result is returned as
 * `undefined` so a profile never carries a hollow overrides object.
 */
const THINKING_EFFORTS: readonly ModelThinkingEffort[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * The effort stops the user says this endpoint accepts. Kept in the product's
 * own raw names because those are the values sent on the wire; the order is
 * normalized to weakest-first so every display shows one ascending scale
 * regardless of how the list was typed.
 */
function normalizeThinkingEfforts(value: unknown): ModelThinkingEffort[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error("The model thinking efforts must be a list");
  const seen = new Set<ModelThinkingEffort>();
  for (const entry of value) {
    if (typeof entry !== "string" || !THINKING_EFFORTS.includes(entry as ModelThinkingEffort)) {
      throw new Error(`The model thinking efforts must each be one of ${THINKING_EFFORTS.join(", ")}`);
    }
    seen.add(entry as ModelThinkingEffort);
  }
  if (!seen.size) return undefined;
  return THINKING_EFFORTS.filter((effort) => seen.has(effort));
}

export function normalizeModelFactOverrides(value: unknown): ModelFactOverrides | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("The model facts are invalid");
  const facts = value as Partial<ModelFactOverrides>;
  const contextWindow = factTokenCount(facts.contextWindow, "The model context window");
  const maxOutputTokens = factTokenCount(facts.maxOutputTokens, "The model maximum output");
  const pricing = normalizeUserPricing(facts.pricing);
  const thinkingEfforts = normalizeThinkingEfforts(facts.thinkingEfforts);
  if (facts.thinkingSupported !== undefined && typeof facts.thinkingSupported !== "boolean") {
    throw new Error("The model thinking support must be true or false");
  }
  const normalized: ModelFactOverrides = {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(pricing !== undefined ? { pricing } : {}),
    ...(thinkingEfforts !== undefined ? { thinkingEfforts } : {}),
    ...(facts.thinkingSupported !== undefined ? { thinkingSupported: facts.thinkingSupported } : {}),
  };
  return Object.keys(normalized).length ? normalized : undefined;
}

/**
 * Keep only the endpoint-listed limits a profile may persist. Loaded from disk
 * or handed over by discovery, a malformed entry is dropped field by field so
 * it can never make the whole model catalog unreadable.
 */
export function normalizeModelEndpointFacts(value: unknown): ModelEndpointFacts | undefined {
  if (value === undefined || value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const facts = value as Partial<ModelEndpointFacts>;
  const contextWindow = typeof facts.contextWindow === "number" && Number.isInteger(facts.contextWindow) && facts.contextWindow > 0
    ? facts.contextWindow
    : undefined;
  const maxOutputTokens = typeof facts.maxOutputTokens === "number" && Number.isInteger(facts.maxOutputTokens) && facts.maxOutputTokens > 0
    ? facts.maxOutputTokens
    : undefined;
  const normalized: ModelEndpointFacts = {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  };
  return Object.keys(normalized).length ? normalized : undefined;
}

/**
 * Clamp a stated probe limit into the product bounds. A non-number is treated
 * as "not stated" rather than as an error: the value may come from an older
 * catalog row, and a malformed diagnostic setting must not stop the catalog
 * from loading. Clients still refuse out-of-range input before sending it.
 */
export function normalizeModelConnectivityTimeoutMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(MIN_MODEL_CONNECTIVITY_TIMEOUT_MS, Math.min(MAX_MODEL_CONNECTIVITY_TIMEOUT_MS, Math.trunc(value)));
}

const MODEL_CONNECTIVITY_CATEGORIES = new Set<ModelConnectivityTestCategory>([
  "ok",
  "missing_token",
  "authorization",
  "not_found",
  "rate_limited",
  "timeout",
  "network",
  "provider_error",
  "invalid_response",
]);

/** One compatibility outcome, as the record keeps it: a closed category set,
 *  the boolean, and the fixed sentence beside it. */
function isModelCompatibilityOutcome(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const outcome = value as Record<string, unknown>;
  return typeof outcome.ok === "boolean"
    && typeof outcome.message === "string"
    && typeof outcome.category === "string"
    && MODEL_CONNECTIVITY_CATEGORIES.has(outcome.category as ModelConnectivityTestCategory)
    && (outcome.providerStatus === undefined || (typeof outcome.providerStatus === "number" && Number.isFinite(outcome.providerStatus)))
    && (outcome.inconclusiveReason === undefined || outcome.inconclusiveReason === "output_limit");
}

/** One protocol row of the compatibility matrix. The desktop renders these
 *  lines now, so a hand-edited entry must not reach it half-shaped. */
function isModelCompatibilityProtocol(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const protocol = value as Record<string, unknown>;
  return typeof protocol.apiProtocol === "string"
    && Object.hasOwn(MODEL_API_VARIANTS, protocol.apiProtocol)
    && (protocol.usage === "available" || protocol.usage === "unknown")
    && isModelCompatibilityOutcome(protocol.basic)
    && isModelCompatibilityOutcome(protocol.streaming)
    && isModelCompatibilityOutcome(protocol.tools);
}

/**
 * Validate a stored probe result when the catalog is read back.
 *
 * The record is written by this service, but a catalog is also what someone
 * restores from a backup or edits by hand: a malformed diagnostic entry is
 * dropped, never allowed to stop the profiles around it from loading. A
 * malformed compatibility matrix drops only the matrix; the rest of the
 * record still describes the probe.
 */
export function normalizeModelConnectivityTestRecord(value: unknown): ModelConnectivityTestRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Partial<ModelConnectivityTestRecord>;
  const destination = record.destination;
  if (!destination || typeof destination !== "object" || Array.isArray(destination)) return undefined;
  const { apiProtocol, apiVariant, baseUrl } = destination as Partial<ModelConnectivityTestRecord["destination"]>;
  if (typeof baseUrl !== "string" || typeof apiProtocol !== "string" || !Object.hasOwn(MODEL_API_VARIANTS, apiProtocol)) return undefined;
  if (apiVariant !== undefined && (typeof apiVariant !== "string" || !MODEL_API_VARIANTS[apiProtocol].includes(apiVariant as ModelApiVariant))) return undefined;
  if (typeof record.testedAt !== "string" || Number.isNaN(Date.parse(record.testedAt))) return undefined;
  if (typeof record.ok !== "boolean" || typeof record.message !== "string" || typeof record.category !== "string") return undefined;
  if (!MODEL_CONNECTIVITY_CATEGORIES.has(record.category as ModelConnectivityTestCategory)) return undefined;
  if (typeof record.latencyMs !== "number" || !Number.isFinite(record.latencyMs) || record.latencyMs < 0) return undefined;
  const timeoutMs = normalizeModelConnectivityTimeoutMs(record.timeoutMs);
  if (timeoutMs === undefined) return undefined;
  return {
    category: record.category as ModelConnectivityTestCategory,
    destination: {
      apiProtocol: apiProtocol as ModelApiProtocol,
      ...(apiVariant !== undefined ? { apiVariant: apiVariant as ModelApiVariant } : {}),
      baseUrl,
    },
    ...(record.inconclusiveReason === "output_limit" ? { inconclusiveReason: "output_limit" as const } : {}),
    latencyMs: record.latencyMs,
    message: record.message,
    ok: record.ok,
    ...(typeof record.providerStatus === "number" && Number.isFinite(record.providerStatus) ? { providerStatus: record.providerStatus } : {}),
    ...(Array.isArray(record.protocols) && record.protocols.every(isModelCompatibilityProtocol)
      ? { protocols: record.protocols as NonNullable<ModelConnectivityTestRecord["protocols"]> }
      : {}),
    testedAt: record.testedAt,
    timeoutMs,
  };
}

export function validateLiveModel(
  input: CreateModelProfileRequest | UpdateModelProfileRequest,
): Omit<ModelProfile, "createdAt" | "hasApiToken" | "id" | "proxyPolicy" | "updatedAt"> {
  const name = cleanLabel(input.name ?? "", "Untitled model");
  const model = cleanLabel(input.model ?? "", "");
  if (!model) throw new Error("Model ID is required");

  let endpoint: URL;
  try {
    endpoint = new URL(input.baseUrl?.trim() ?? "");
  } catch {
    throw new Error("The LLM base URL is invalid");
  }
  if (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") {
    throw new Error("The LLM base URL must use http or https");
  }
  const apiProtocol: ModelApiProtocol = input.apiProtocol ?? (
    endpoint.toString().includes("/api/plan") ? "anthropic-messages" : "openai-chat-completions"
  );
  if (!Object.hasOwn(MODEL_API_VARIANTS, apiProtocol)) throw new Error("The model API protocol is invalid");
  let apiVariant: ModelApiVariant = input.apiVariant ?? DEFAULT_MODEL_API_VARIANT[apiProtocol];
  if (!MODEL_API_VARIANTS[apiProtocol].includes(apiVariant)) {
    throw new Error(`Model API variant ${apiVariant} is not valid for ${apiProtocol}`);
  }
  const catalogVariant = lookupModelCatalog(model)?.apiVariant;
  if (catalogVariant && MODEL_API_VARIANTS[apiProtocol].includes(catalogVariant)) {
    apiVariant = catalogVariant;
  }
  const requestedMode: ModelThinkingMode = input.thinkingMode ?? "auto";
  if (!(["auto", "enabled", "disabled"] as const).includes(requestedMode)) {
    throw new Error("The model thinking mode is invalid");
  }
  const requestedEffort: ModelThinkingEffort = input.thinkingEffort ?? "high";
  if (!(["low", "medium", "high", "xhigh", "max"] as const).includes(requestedEffort)) {
    throw new Error("The model thinking effort is invalid");
  }
  const connectivityTimeoutMs = normalizeModelConnectivityTimeoutMs(input.connectivityTimeoutMs);
  const facts = normalizeModelFactOverrides(input.facts);
  const { effort: thinkingEffort, mode: thinkingMode } = constrainCatalogThinking(
    model,
    input.thinkingMode === undefined ? undefined : requestedMode,
    input.thinkingEffort === undefined ? undefined : requestedEffort,
    facts,
  );
  return {
    apiProtocol,
    apiVariant,
    baseUrl: endpoint.toString().replace(/\/$/, ""),
    ...(connectivityTimeoutMs !== undefined ? { connectivityTimeoutMs } : {}),
    ...(facts ? { facts } : {}),
    model,
    name,
    thinkingEffort,
    thinkingMode,
    vision: input.vision === true,
  };
}

export function normalizeApiToken(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  const token = value.trim();
  if (!token) throw new Error("The LLM API token cannot be empty");
  if (token.length > 16_384) throw new Error("The LLM API token is too long");
  return token;
}

/**
 * Load the model-secret master key, creating it on first start.
 *
 * At-rest format follows the platform's protector: POSIX keeps the raw 32
 * bytes behind 0600; Windows stores a DPAPI blob (CurrentUser scope). A
 * legacy raw-key file on a wrapping platform is upgraded in place — racing
 * writers wrap the same bytes, so last-write-wins is lossless. A blob that
 * fails to unwrap (copied from another account/machine) is an error, never a
 * silent regeneration: the old ciphertext would become undecryptable.
 */
export async function loadOrCreateModelSecretKey(
  path: string,
  protector: SecretProtector = secretProtector,
): Promise<Buffer> {
  const readKey = async (): Promise<{ key: Buffer; raw: boolean }> => {
    const bytes = await readFile(path);
    if (protector.isWrapped(bytes)) {
      let key: Buffer;
      try {
        key = await protector.unwrap(bytes);
      } catch (error) {
        throw new ModelSecretKeyError(
          "The stored model credential key cannot be decrypted; it may belong to a different Windows account or be corrupted",
          { cause: error },
        );
      }
      if (key.length !== MODEL_SECRET_KEY_BYTES) throw new Error("The model credential key has an invalid length");
      return { key, raw: false };
    }
    if (bytes.length !== MODEL_SECRET_KEY_BYTES) throw new Error("The model credential key has an invalid length");
    // Mode bits alone do not yield an owner-only ACL on Windows; the facade
    // applies an icacls owner-only grant there (0600 on posix).
    await restrictToOwner(path);
    return { key: bytes, raw: true };
  };

  let existing: { key: Buffer; raw: boolean };
  try {
    existing = await readKey();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // First start. `wx` keeps the create race-safe: the loser of two
    // services starting at once reads the winner's file back.
    const key = randomBytes(MODEL_SECRET_KEY_BYTES);
    const wrapped = protector.wrapsAtRest ? await protector.wrap(key) : key;
    try {
      await writeFile(path, wrapped, { flag: "wx", mode: 0o600 });
      // `wx` won the create race, but mode bits are not an owner-only ACL on
      // Windows — restrict before the key becomes usable.
      await restrictToOwner(path);
      return key;
    } catch (error2) {
      if ((error2 as NodeJS.ErrnoException).code !== "EEXIST") throw error2;
      existing = await readKey();
    }
  }

  if (existing.raw && protector.wrapsAtRest) {
    // Legacy raw key on a wrapping platform: upgrade in place, atomically.
    // The temp name is process- and run-unique: a fixed `${path}.tmp` made a
    // concurrent second starter abort on `wx` (EEXIST) and a crash between
    // write and rename wedge every later start until the leftover was
    // removed by hand.
    const wrapped = await protector.wrap(existing.key);
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      try {
        await writeFile(temp, wrapped, { flag: "wx", mode: 0o600 });
      } catch (error) {
        // Unreachable with a unique name barring a torn same-name leftover;
        // drop it and retry once so it can never wedge startup.
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        await rm(temp, { force: true });
        await writeFile(temp, wrapped, { flag: "wx", mode: 0o600 });
      }
      await renameReplace(temp, path);
      // The file the rename brought in carries the temp file's default ACL;
      // restore owner-only before returning.
      await restrictToOwner(path);
    } finally {
      await rm(temp, { force: true });
    }
  }
  return existing.key;
}

// [W31-①] Process-wide memo for the model-secret master key.
// On Windows the DPAPI unwrap runs through a spawned powershell.exe child
// (~0.4s bare, 2-5s under the startup CPU-contention window). The key file
// is one per data dir and every consumer (SessionStore.load, CustomMcpServers.load)
// resolves the SAME file, so two independent loads paid the child spawn
// twice inside the health gate. The memo makes the second and later
// `modelSecretKey` awaits resolve from memory. The promise is also the
// prefetch handle: `warmModelSecretKey()` lets the server entry start the
// unwrap before the platform component chain reaches it, overlapping the
// powershell child's lifetime with module loading instead of serializing it
// into the health-gate budget. A rejection is NOT cached — a failed unwrap
// (key from another account) stays a fail-fast error on the next call, same
// behavior as the pre-memo code.
const modelSecretKeyMemo = new Map<string, Promise<Buffer>>();

export function modelSecretKey(path: string, protector: SecretProtector = secretProtector): Promise<Buffer> {
  let entry = modelSecretKeyMemo.get(path);
  if (!entry) {
    entry = loadOrCreateModelSecretKey(path, protector).catch((error: unknown) => {
      modelSecretKeyMemo.delete(path);
      throw error;
    });
    modelSecretKeyMemo.set(path, entry);
  }
  return entry;
}

/** Kick off the key resolution early (server entry); callers still await
 * `modelSecretKey()` — this only warms the memo. Safe to call repeatedly. */
export function warmModelSecretKey(path: string, protector: SecretProtector = secretProtector): void {
  void modelSecretKey(path, protector).catch(() => undefined);
}

/**
 * Encrypt one stored credential. `context` names what the value belongs to and
 * is authenticated with it, so a row copied between tables or between ids fails
 * to decrypt rather than silently authenticating as something else.
 */
export function encryptSecretValue(secretKey: Buffer, context: string, value: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secretKey, nonce);
  cipher.setAAD(Buffer.from(context));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [MODEL_SECRET_VERSION, nonce.toString("base64"), tag.toString("base64"), ciphertext.toString("base64")].join(".");
}

export function decryptSecretValue(secretKey: Buffer, context: string, encrypted: string): string {
  const [version, nonce, tag, ciphertext] = encrypted.split(".");
  if (version !== MODEL_SECRET_VERSION || !nonce || !tag || ciphertext === undefined) {
    throw new Error("The saved credential has an unsupported format");
  }
  const decipher = createDecipheriv("aes-256-gcm", secretKey, Buffer.from(nonce, "base64"));
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64")), decipher.final()]).toString("utf8");
}

export function encryptModelApiToken(secretKey: Buffer, modelId: string, apiToken: string): string {
  return encryptSecretValue(secretKey, modelId, apiToken);
}

export function decryptModelApiToken(secretKey: Buffer, modelId: string, encrypted: string): string {
  return decryptSecretValue(secretKey, modelId, encrypted);
}
