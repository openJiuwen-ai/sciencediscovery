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
 * E03: continue from one specified committed round.
 *
 * The caller names the parent run, the committed round and a request id.
 * SD re-checks scope, write permission, engine capability, fixed versions
 * and item dependencies, then creates one child run. Reused items are handed
 * to the executor as existing outputs and are not executed again. Current
 * puct, openevolve and cdr engines still cannot inherit; that path is refused
 * as history-view-only and never falls back to a silent full rerun.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { EvolveAlgorithm, EvolveGoal, EvolveRun } from "@sciencediscovery/schema";

import { replaceFile } from "../atomic-file.js";
import { engineRoundCapability, RoundCommitLog, type RoundManifestItem } from "./round-commit.js";
import {
  publishRoundManifest,
  readCommittedRoundManifest,
  type PublishedRoundManifest,
  type ResolveRoundVersion,
  type ResolvedRoundVersion,
} from "./round-manifest.js";
import {
  hashRoundArtifact,
  lineageArtifactResolver,
  readLineageArtifactContent,
  readRoundArtifactBytes,
  readRoundArtifactContent,
  writeRoundArtifact,
} from "./round-artifact.js";
import { EvolutionStore, isValidRunId, withEvolutionRunLock } from "./store.js";

export const CONTINUE_RECEIPT_FORMAT = "sd-evolve-continue-v1";
export const ROUND_VERSION_CATALOG_FORMAT = "sd-evolve-round-versions-v1";

const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export type ContinueDecision = "reuse" | "recompute" | "unreadable";

export type ContinueItemSpec = {
  itemId: string;
  inputDigest: string;
  programVersion: string;
  modelVersion: string;
  configDigest: string;
  randomness: string;
  dependsOn: string[];
  caseId?: string;
  versionId?: string;
  sha256?: string;
};

export type ContinuePlanItem = {
  itemId: string;
  decision: ContinueDecision;
  reason: string;
  versionId?: string;
  sha256?: string;
};

export type ContinueRoundRequest = {
  requestId: string;
  sessionId: string;
  engineRound: number;
  commitId: string;
  items: ContinueItemSpec[];
  /** Retrieval never decides inheritance. When on, the continue entry queries history. */
  retrievalEnabled?: boolean;
  /** Authorised object version used only when retrieval is on. */
  retrievalObject?: { versionId: string; locator?: string };
};

export type ContinueHistoryRetrieval = {
  enabled: boolean;
  called: boolean;
  elapsedMs: number;
  nativeVerified: boolean;
  source: "none" | "synthetic-adapter" | "native-adapter" | "mixed-adapter";
  reason?: string;
  channels: Array<{
    channel: "sequence" | "structure";
    called: boolean;
    callCount?: number;
    status: string;
    reason?: string;
    hits: number;
  }>;
  hits: Array<{
    caseId: string;
    citations: Array<{ name: string; version: number; sha256: string; versionId: string }>;
    channels: Array<{
      channel: "sequence" | "structure";
      basis: { metric: string; value: number; unit: string };
    }>;
  }>;
};

export type ContinueHistoryLookup = (input: {
  sessionId: string;
  object: { versionId: string; locator?: string };
}) => Promise<Omit<ContinueHistoryRetrieval, "enabled">>;

export type ContinueSessionGuard = {
  assertSessionWritable(sessionId: string): {
    id?: string;
    projectId: string;
    researchSnapshot?: { operationId: string };
  };
  getSession?(sessionId: string): {
    id?: string;
    projectId: string;
    researchSnapshot?: { operationId: string };
  } | undefined;
};

export type ContinueAuthorizeItem = (item: ContinueItemSpec, run: EvolveRun) => Promise<boolean> | boolean;

export type RoundItemInput = {
  itemId: string;
  versionId: string;
  sha256: string;
  content?: string;
};

export type RoundItemExecutionContext = {
  inputs: RoundItemInput[];
};

export type RoundItemExecutionResult = {
  content: string;
  sha256?: string;
  versionId?: string;
};

export type RoundItemExecutor = {
  execute(item: ContinueItemSpec, context?: RoundItemExecutionContext): Promise<RoundItemExecutionResult>;
};

export type ContinueRoundResult = {
  parentRunId: string;
  parentEngineRound: number;
  parentCommitId: string;
  childRun: EvolveRun;
  plan: ContinuePlanItem[];
  executionCounts: Record<string, number>;
  reused: string[];
  recomputed: string[];
  retrievalEnabled: boolean;
  /** Original authorised query object. Citations are verified evidence, not a query. */
  retrievalObject?: { versionId: string; locator?: string };
  retrieval?: ContinueHistoryRetrieval;
  requestId: string;
};

/** Output the diagnostic subprocess returned cannot be stored. The same request may be tried again. */
export const DIAGNOSTIC_OUTPUT_REJECTION = "diagnostic item output is not ordinary text";

export class ContinueRoundError extends Error {
  constructor(message: string, readonly statusCode: 400 | 403 | 404 | 409, readonly code?: string) {
    super(message);
    this.name = "ContinueRoundError";
  }
}

type ContinueReceipt = {
  format: typeof CONTINUE_RECEIPT_FORMAT;
  requestId: string;
  identity: string;
  result: ContinueRoundResult;
};

type ContinueExecutorKind = "python-diagnostic" | "in-process" | "custom";

type ContinueCompletedItem = {
  itemId: string;
  identity: string;
  versionId: string;
  sha256: string;
  dependsOn: Array<{ itemId: string; versionId: string; sha256: string }>;
};

type ContinueIntent = {
  format: typeof CONTINUE_RECEIPT_FORMAT;
  requestId: string;
  identity: string;
  status: "started" | "done" | "failed";
  childRunId?: string;
  reason?: string;
  /** How this request started executing. A retry keeps this choice. */
  executor?: ContinueExecutorKind;
  /** Items whose bytes were verified. The round stays unpublished until every item is present. */
  completed?: ContinueCompletedItem[];
  /** Recoverable success payload. Kept off the receipt `result` field until commit finishes. */
  commit?: ContinueRoundResult;
};

type ContinueChildLink = {
  format: typeof CONTINUE_RECEIPT_FORMAT;
  requestId: string;
  childRunId: string;
};

type ReceiptInspection =
  | { status: "missing" }
  | { status: "ok"; receipt: ContinueReceipt }
  | { status: "corrupt" };

type VersionCatalog = {
  format: typeof ROUND_VERSION_CATALOG_FORMAT;
  versions: Record<string, string>;
};

class ContinueLocks {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.tails.set(key, next.catch(() => undefined));
    return next;
  }
}

const CONTINUE_LOCKS = new ContinueLocks();
const CATALOG_LOCKS = new ContinueLocks();

/** Current production engines cannot inherit. The stub engine is the synthetic path. */
export function canInheritCompletedRounds(goal: Pick<EvolveGoal, "algorithm" | "engine">): boolean {
  if (goal.engine === "stub") return true;
  return engineRoundCapability(goal.algorithm as EvolveAlgorithm).inheritCompletedRounds;
}

export function historyViewOnlyReason(goal: Pick<EvolveGoal, "algorithm" | "engine">): string {
  const capability = engineRoundCapability(goal.algorithm as EvolveAlgorithm);
  return `engine ${goal.engine ?? goal.algorithm} can only view history: ${capability.reason}`;
}

function receiptKey(requestId: string): string {
  return createHash("sha256").update(requestId, "utf8").digest("hex");
}

function previousHexReceiptKey(requestId: string): string {
  return Buffer.from(requestId, "utf8").toString("hex");
}

function receiptPath(dataDir: string, requestId: string): string {
  return resolve(dataDir, "evolution", "continue-requests", "receipts", `${receiptKey(requestId)}.json`);
}

function previousHexReceiptPath(dataDir: string, requestId: string): string {
  return resolve(dataDir, "evolution", "continue-requests", "receipts", `${previousHexReceiptKey(requestId)}.json`);
}

function suffixedReceiptPath(dataDir: string, requestId: string): string {
  return resolve(dataDir, "evolution", "continue-requests", `${requestId}.receipt.json`);
}

function legacyReceiptPath(dataDir: string, requestId: string): string {
  return resolve(dataDir, "evolution", "continue-requests", `${requestId}.json`);
}

function intentPath(dataDir: string, requestId: string): string {
  return resolve(dataDir, "evolution", "continue-requests", `${requestId}.intent.json`);
}

function childLinkPath(dataDir: string, requestId: string): string {
  return resolve(dataDir, "evolution", "continue-requests", `${requestId}.child.json`);
}

function catalogPath(dataDir: string): string {
  return resolve(dataDir, "evolution", "round-versions.json");
}

export function scopeCatalogFileKey(scopeId: string): string {
  return encodeURIComponent(scopeId);
}

function scopedCatalogPath(dataDir: string, scopeId: string): string {
  return resolve(dataDir, "evolution", "round-versions", `${scopeCatalogFileKey(scopeId)}.json`);
}

function scopedIsolationPath(dataDir: string, scopeId: string): string {
  return resolve(dataDir, "evolution", "round-versions", `${scopeCatalogFileKey(scopeId)}.isolated`);
}

function durableIsolationPath(dataDir: string, scopeId: string): string {
  return resolve(dataDir, "evolution", "isolated-scopes", scopeCatalogFileKey(scopeId));
}

export function isIsolatedVersionScope(scopeId: string | undefined): boolean {
  return Boolean(scopeId?.startsWith("snapshot:"));
}

export function versionScopeForRun(
  run: Pick<EvolveRun, "researchScopeId" | "projectId" | "sessionId" | "sourceRunId" | "origin">,
  session?: { projectId: string; researchSnapshot?: { operationId: string } },
): string | undefined {
  if (run.researchScopeId) return run.researchScopeId;
  if (session?.researchSnapshot?.operationId) return `snapshot:${session.researchSnapshot.operationId}`;
  if (run.sourceRunId && run.origin !== "snapshot") return `snapshot:${run.sessionId}`;
  if (session) return `project:${session.projectId}`;
  if (run.projectId) return `project:${run.projectId}`;
  return undefined;
}

async function writeAtomic(target: string, body: unknown): Promise<void> {
  const directory = resolve(target, "..");
  await mkdir(directory, { recursive: true });
  const temporary = resolve(directory, `.continue-${process.pid}-${randomUUID()}.tmp`);
  await writeFile(temporary, `${JSON.stringify(body, null, 2)}\n`, "utf8");
  try {
    await replaceFile(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function readCatalogFile(path: string, missingOk: boolean): Promise<Map<string, string>> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && missingOk) return new Map();
    throw error;
  }
  let parsed: VersionCatalog;
  try {
    parsed = JSON.parse(raw) as VersionCatalog;
  } catch {
    throw new ContinueRoundError("round version catalog is damaged", 409);
  }
  if (parsed.format !== ROUND_VERSION_CATALOG_FORMAT || !parsed.versions || typeof parsed.versions !== "object") {
    throw new ContinueRoundError("round version catalog is damaged", 409);
  }
  return new Map(Object.entries(parsed.versions).filter((entry) => typeof entry[1] === "string"));
}

export async function readRoundVersionCatalog(dataDir: string): Promise<Map<string, string>> {
  try {
    return await readCatalogFile(catalogPath(dataDir), true);
  } catch (error) {
    if (error instanceof ContinueRoundError) return new Map();
    return new Map();
  }
}

export async function writeRoundVersion(dataDir: string, version: ResolvedRoundVersion): Promise<void> {
  const path = catalogPath(dataDir);
  await CATALOG_LOCKS.run(path, async () => {
    const versions = await readCatalogFile(path, true);
    versions.set(version.versionId, version.sha256);
    await writeAtomic(path, {
      format: ROUND_VERSION_CATALOG_FORMAT,
      versions: Object.fromEntries(versions),
    } satisfies VersionCatalog);
  });
}

export function catalogResolver(dataDir: string, fallback?: ResolveRoundVersion): ResolveRoundVersion {
  return async (versionId) => {
    const versions = await readRoundVersionCatalog(dataDir);
    const sha256 = versions.get(versionId);
    if (sha256) return { versionId, sha256 };
    return fallback?.(versionId);
  };
}

export async function scopedCatalogExists(dataDir: string, scopeId: string): Promise<boolean> {
  try {
    await readFile(scopedCatalogPath(dataDir, scopeId), "utf8");
    return true;
  } catch {
    return false;
  }
}

export async function scopeCatalogIsolated(dataDir: string, scopeId: string): Promise<boolean> {
  if (isIsolatedVersionScope(scopeId)) return true;
  try {
    await readFile(durableIsolationPath(dataDir, scopeId), "utf8");
    return true;
  } catch {
    // The derived round-versions directory can disappear as a whole. The
    // durable marker above is the isolation source of truth; the older
    // colocated marker remains readable for copies created before it existed.
  }
  try {
    await readFile(scopedIsolationPath(dataDir, scopeId), "utf8");
    return true;
  } catch {
    return scopedCatalogExists(dataDir, scopeId);
  }
}

/** Old project-level isolation no longer decides ordinary-run reuse. */
export async function projectCatalogIsolated(dataDir: string, projectId: string): Promise<boolean> {
  return scopeCatalogIsolated(dataDir, `project:${projectId}`);
}

export async function ensureScopedRoundVersionCatalog(dataDir: string, scopeId: string): Promise<void> {
  const path = scopedCatalogPath(dataDir, scopeId);
  await CATALOG_LOCKS.run(path, async () => {
    await writeAtomic(durableIsolationPath(dataDir, scopeId), { researchScopeId: scopeId, isolated: true });
    await writeAtomic(scopedIsolationPath(dataDir, scopeId), { researchScopeId: scopeId, isolated: true });
    if (await scopedCatalogExists(dataDir, scopeId)) return;
    await writeAtomic(path, {
      format: ROUND_VERSION_CATALOG_FORMAT,
      versions: {},
    } satisfies VersionCatalog);
  });
}

export async function writeScopedRoundVersion(
  dataDir: string,
  scopeId: string,
  version: ResolvedRoundVersion,
): Promise<void> {
  const path = scopedCatalogPath(dataDir, scopeId);
  await CATALOG_LOCKS.run(path, async () => {
    const versions = await readCatalogFile(path, true);
    versions.set(version.versionId, version.sha256);
    await writeAtomic(path, {
      format: ROUND_VERSION_CATALOG_FORMAT,
      versions: Object.fromEntries(versions),
    } satisfies VersionCatalog);
  });
}

export function scopedCatalogResolver(dataDir: string, scopeId: string, fallback?: ResolveRoundVersion): ResolveRoundVersion {
  return async (versionId) => {
    const versions = await readCatalogFile(scopedCatalogPath(dataDir, scopeId), true);
    const sha256 = versions.get(versionId);
    if (sha256) return { versionId, sha256 };
    return fallback?.(versionId);
  };
}

export async function resolverForScope(
  dataDir: string,
  scopeId: string | undefined,
  fallback?: ResolveRoundVersion,
): Promise<ResolveRoundVersion> {
  if (scopeId && await scopeCatalogIsolated(dataDir, scopeId)) {
    await ensureScopedRoundVersionCatalog(dataDir, scopeId);
    return scopedCatalogResolver(dataDir, scopeId, fallback);
  }
  return catalogResolver(dataDir, fallback);
}

export async function resolverForProject(
  dataDir: string,
  projectId: string | undefined,
  fallback?: ResolveRoundVersion,
): Promise<ResolveRoundVersion> {
  return resolverForScope(dataDir, projectId ? `project:${projectId}` : undefined, fallback);
}

/**
 * Explicit diagnostic continue uses the Python sidecar module.
 * A missing interpreter is a failure, not a reason to count the item here.
 */
function implicitExecutorKind(run: EvolveRun): ContinueExecutorKind {
  return process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC === "1" && run.goal.engine === "stub"
    ? "python-diagnostic"
    : "in-process";
}

function pythonDiagnosticReady(run: EvolveRun): boolean {
  return process.env.SCIENCEDISCOVERY_STUB_DIAGNOSTIC === "1" && run.goal.engine === "stub";
}

/** A diagnostic rejection with no recorded executor stays on that subprocess.
 *  An unrecognized value is not evidence for the in-process counter. */
function executorKindForDiagnosticRetry(recorded: unknown): ContinueExecutorKind {
  if (recorded === undefined) return "python-diagnostic";
  if (recorded === "python-diagnostic" || recorded === "in-process" || recorded === "custom") return recorded;
  throw new ContinueRoundError("continue executor is not recognized", 409);
}

async function executorForKind(
  kind: ContinueExecutorKind,
  run: EvolveRun,
  dataDir: string | undefined,
  explicit?: RoundItemExecutor,
): Promise<RoundItemExecutor> {
  if (kind === "custom") {
    if (!explicit) throw new ContinueRoundError("continue executor is unavailable", 409);
    return explicit;
  }
  if (kind === "python-diagnostic") {
    if (!pythonDiagnosticReady(run)) {
      throw new ContinueRoundError("diagnostic item subprocess is unavailable", 409);
    }
    const { PythonDiagnosticRoundExecutor } = await import("./diagnostic-continue.js");
    return new PythonDiagnosticRoundExecutor();
  }
  return new CountingRoundExecutor(dataDir);
}

async function defaultContinueExecutor(run: EvolveRun, dataDir: string | undefined): Promise<RoundItemExecutor> {
  return executorForKind(implicitExecutorKind(run), run, dataDir);
}

/** Counting executor used to prove reuse skipped a real call. */
export class CountingRoundExecutor implements RoundItemExecutor {
  readonly counts = new Map<string, number>();

  constructor(private readonly dataDir?: string) {}

  count(itemId: string): number {
    return this.counts.get(itemId) ?? 0;
  }

  snapshot(): Record<string, number> {
    return Object.fromEntries(this.counts);
  }

  async execute(item: ContinueItemSpec, context?: RoundItemExecutionContext): Promise<RoundItemExecutionResult> {
    this.counts.set(item.itemId, this.count(item.itemId) + 1);
    const payload = (context?.inputs ?? []).map((input) => input.content ?? `${input.itemId}:${input.sha256}`).join("|");
    const content = payload ? `${item.itemId}:${item.inputDigest}:${payload}` : `${item.itemId}:${item.inputDigest}`;
    return { content, sha256: hashRoundArtifact(content) };
  }
}

/** Bounded continue artifact id. Structured fields avoid concatenation collisions
 *  and keep 64-character item names and digests inside the 128-character limit. */
export function continueRoundVersionId(
  childRunId: string,
  item: Pick<ContinueItemSpec, "itemId" | "inputDigest">,
): string {
  return `ver-${createHash("sha256").update(JSON.stringify({
    childRunId,
    itemId: item.itemId,
    inputDigest: item.inputDigest,
  })).digest("hex")}`;
}

async function verifiedArtifactContent(
  store: EvolutionStore,
  runId: string,
  versionId: string,
  sha256: string,
  required: boolean,
): Promise<string | undefined> {
  const content = await readLineageArtifactContent(store, runId, versionId);
  if (content === undefined) {
    if (required) throw new ContinueRoundError(`continue artifact ${versionId} is missing`, 409);
    return undefined;
  }
  if (hashRoundArtifact(content) !== sha256) {
    throw new ContinueRoundError(`continue artifact ${versionId} does not match its digest`, 409);
  }
  return content;
}

async function collectVerifiedInputs(
  store: EvolutionStore,
  childRunId: string,
  item: ContinueItemSpec,
  childItems: RoundManifestItem[],
): Promise<RoundItemInput[]> {
  const inputs: RoundItemInput[] = [];
  for (const dependency of item.dependsOn) {
    const upstream = childItems.find((entry) => entry.itemId === dependency);
    if (!upstream?.versionId || !upstream.sha256) {
      throw new ContinueRoundError(`dependency ${dependency} is unreadable`, 409);
    }
    const content = await verifiedArtifactContent(
      store,
      childRunId,
      upstream.versionId,
      upstream.sha256,
      upstream.artifactSource === "file",
    );
    inputs.push({
      itemId: upstream.itemId,
      versionId: upstream.versionId,
      sha256: upstream.sha256,
      ...(content !== undefined ? { content } : {}),
    });
  }
  return inputs;
}

async function persistExecutorOutput(
  dataDir: string,
  childRunId: string,
  item: ContinueItemSpec,
  executed: RoundItemExecutionResult | undefined,
): Promise<ResolvedRoundVersion> {
  if (!executed || typeof executed.content !== "string") {
    throw new ContinueRoundError(`continue item ${item.itemId} did not return artifact content`, 409);
  }
  const digest = hashRoundArtifact(executed.content);
  if (executed.sha256 !== undefined && executed.sha256 !== digest) {
    throw new ContinueRoundError(`continue item ${item.itemId} digest does not match its output`, 409);
  }
  const version = await writeRoundArtifact(
    dataDir,
    childRunId,
    continueRoundVersionId(childRunId, item),
    executed.content,
  );
  const stored = await readRoundArtifactContent(dataDir, childRunId, version.versionId);
  if (stored !== executed.content || version.sha256 !== digest || hashRoundArtifact(stored ?? "") !== digest) {
    throw new ContinueRoundError(`continue item ${item.itemId} stored output failed verification`, 409);
  }
  return version;
}

async function verifiedPublishedVersion(
  store: EvolutionStore,
  childRunId: string,
  item: RoundManifestItem,
): Promise<ResolvedRoundVersion | undefined> {
  if (!item.versionId || !item.sha256) return undefined;
  const content = await verifiedArtifactContent(store, childRunId, item.versionId, item.sha256, true);
  return content === undefined ? undefined : { versionId: item.versionId, sha256: item.sha256 };
}

async function verifyChildFileArtifacts(
  store: EvolutionStore,
  childRunId: string,
  items: RoundManifestItem[],
): Promise<void> {
  for (const item of items) {
    if (item.artifactSource !== "file") continue;
    if (!item.versionId || !item.sha256) {
      throw new ContinueRoundError(`continue item ${item.itemId} is missing a stored file`, 409);
    }
    await verifiedArtifactContent(store, childRunId, item.versionId, item.sha256, true);
  }
}

function sessionScope(session: { projectId: string; researchSnapshot?: { operationId: string } }): string {
  return session.researchSnapshot ? `snapshot:${session.researchSnapshot.operationId}` : `project:${session.projectId}`;
}

function validRequestId(value: unknown): value is string {
  return typeof value === "string" && REQUEST_ID_PATTERN.test(value);
}

const COMMIT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Child commit ids stay bounded. Short request ids keep the readable
 *  `c-<requestId>` form used by existing receipts. Longer ids hash so a
 *  chained continue cannot inherit a truncated or growing commit id. */
export function childCommitId(requestId: string): string {
  const candidate = `c-${requestId}`;
  if (candidate.length <= 128 && COMMIT_ID_PATTERN.test(candidate)) return candidate;
  return `c-${createHash("sha256").update(requestId).digest("hex")}`;
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function inputsComplete(item: ContinueItemSpec): boolean {
  return text(item.itemId) && text(item.inputDigest) && text(item.programVersion)
    && text(item.modelVersion) && text(item.configDigest) && text(item.randomness);
}

function identityOf(item: Pick<RoundManifestItem, "inputDigest" | "programVersion" | "modelVersion" | "configDigest" | "randomness" | "dependsOn">): string {
  return JSON.stringify({
    inputDigest: item.inputDigest,
    programVersion: item.programVersion,
    modelVersion: item.modelVersion,
    configDigest: item.configDigest,
    randomness: item.randomness,
    dependsOn: [...item.dependsOn].slice().sort(),
  });
}

function dependencyOrder(items: ContinueItemSpec[]): ContinueItemSpec[] {
  const byId = new Map(items.map((item) => [item.itemId, item]));
  const incoming = new Map(items.map((item) => [item.itemId, 0]));
  const outgoing = new Map(items.map((item) => [item.itemId, [] as string[]]));
  for (const item of items) {
    for (const dependency of item.dependsOn) {
      if (!byId.has(dependency)) {
        throw new ContinueRoundError(`continue item ${item.itemId} depends on missing ${dependency}`, 409);
      }
      incoming.set(item.itemId, (incoming.get(item.itemId) ?? 0) + 1);
      outgoing.get(dependency)!.push(item.itemId);
    }
  }
  const ready = items.filter((item) => (incoming.get(item.itemId) ?? 0) === 0).map((item) => item.itemId);
  const ordered: ContinueItemSpec[] = [];
  while (ready.length) {
    const itemId = ready.shift()!;
    ordered.push(byId.get(itemId)!);
    for (const next of outgoing.get(itemId) ?? []) {
      const remaining = (incoming.get(next) ?? 0) - 1;
      incoming.set(next, remaining);
      if (remaining === 0) ready.push(next);
    }
  }
  if (ordered.length !== items.length) {
    throw new ContinueRoundError("continue items contain a dependency cycle", 409);
  }
  return ordered;
}

function normalizeItems(value: unknown): ContinueItemSpec[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ContinueRoundError("continue request needs at least one item", 400);
  }
  const seen = new Set<string>();
  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object") {
      throw new ContinueRoundError(`continue item ${index} is invalid`, 400);
    }
    const item = entry as Partial<ContinueItemSpec>;
    if (!text(item.itemId) || seen.has(item.itemId)) {
      throw new ContinueRoundError(`continue item ${index} has an invalid or duplicate itemId`, 400);
    }
    seen.add(item.itemId);
    return {
      itemId: item.itemId,
      inputDigest: typeof item.inputDigest === "string" ? item.inputDigest : "",
      programVersion: typeof item.programVersion === "string" ? item.programVersion : "",
      modelVersion: typeof item.modelVersion === "string" ? item.modelVersion : "",
      configDigest: typeof item.configDigest === "string" ? item.configDigest : "",
      randomness: typeof item.randomness === "string" ? item.randomness : "",
      dependsOn: Array.isArray(item.dependsOn) ? item.dependsOn.filter((dep): dep is string => typeof dep === "string") : [],
      ...(text(item.caseId) ? { caseId: item.caseId } : {}),
      ...(text(item.versionId) ? { versionId: item.versionId } : {}),
      ...(text(item.sha256) ? { sha256: item.sha256 } : {}),
    };
  });
}

export function parseContinueRequest(body: unknown): ContinueRoundRequest {
  if (!body || typeof body !== "object") throw new ContinueRoundError("continue request is missing", 400);
  const value = body as Partial<ContinueRoundRequest>;
  if (!validRequestId(value.requestId)) throw new ContinueRoundError("continue requestId is invalid", 400);
  if (!text(value.sessionId)) throw new ContinueRoundError("continue sessionId is required", 400);
  if (!Number.isInteger(value.engineRound) || Number(value.engineRound) < 1) {
    throw new ContinueRoundError("continue engineRound must be an integer of at least 1", 400);
  }
  if (!validRequestId(value.commitId)) throw new ContinueRoundError("continue commitId is invalid", 400);
  return {
    requestId: value.requestId,
    sessionId: value.sessionId,
    engineRound: Number(value.engineRound),
    commitId: value.commitId,
    items: normalizeItems(value.items),
    retrievalEnabled: value.retrievalEnabled !== false,
    ...(value.retrievalObject && typeof value.retrievalObject === "object"
      && typeof (value.retrievalObject as { versionId?: unknown }).versionId === "string"
      && (value.retrievalObject as { versionId: string }).versionId
      ? {
        retrievalObject: {
          versionId: (value.retrievalObject as { versionId: string }).versionId,
          ...(typeof (value.retrievalObject as { locator?: unknown }).locator === "string"
            && (value.retrievalObject as { locator: string }).locator
            ? { locator: (value.retrievalObject as { locator: string }).locator }
            : {}),
        },
      }
      : {}),
  };
}

function skippedRetrieval(enabled: boolean, reason: string): ContinueHistoryRetrieval {
  return {
    enabled,
    called: false,
    elapsedMs: 0,
    nativeVerified: false,
    source: "none",
    reason,
    channels: [
      { channel: "sequence", called: false, callCount: 0, status: enabled ? "unavailable" : "closed", reason, hits: 0 },
      { channel: "structure", called: false, callCount: 0, status: enabled ? "unavailable" : "closed", reason, hits: 0 },
    ],
    hits: [],
  };
}

/** History lookup never changes which items execute. A failed lookup degrades. */
async function resolveContinueRetrieval(
  request: ContinueRoundRequest,
  lookup: ContinueHistoryLookup | undefined,
): Promise<ContinueHistoryRetrieval> {
  if (request.retrievalEnabled === false) return skippedRetrieval(false, "retrieval closed");
  if (!request.retrievalObject) return skippedRetrieval(true, "no authorised query object");
  if (!lookup) return skippedRetrieval(true, "history query is not configured");
  const started = Date.now();
  try {
    const found = await lookup({ sessionId: request.sessionId, object: request.retrievalObject });
    return { ...found, enabled: true, elapsedMs: found.elapsedMs ?? Date.now() - started };
  } catch (error) {
    const failed = skippedRetrieval(true, error instanceof Error ? error.message : "history query unavailable");
    return {
      ...failed,
      called: true,
      elapsedMs: Date.now() - started,
      channels: failed.channels.map(({ callCount: _unknown, ...channel }) => channel),
    };
  }
}

function knownCallCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function consistentCallCount(
  channel: { called?: boolean; callCount?: number } | undefined,
): number | undefined {
  if (!channel) return undefined;
  const count = knownCallCount(channel.callCount);
  if (count === undefined) return undefined;
  if (channel.called !== (count > 0)) return undefined;
  return count;
}

function sumKnownCallCount(
  earlier: { called?: boolean; callCount?: number } | undefined,
  latest: { called?: boolean; callCount?: number } | undefined,
): number | undefined {
  const left = consistentCallCount(earlier);
  const right = consistentCallCount(latest);
  if (left === undefined || right === undefined) return undefined;
  return knownCallCount(left + right);
}

function mergeRequestRetrieval(
  earlier: ContinueHistoryRetrieval,
  latest: ContinueHistoryRetrieval,
): ContinueHistoryRetrieval {
  const earlierChannels = new Map(earlier.channels.map((channel) => [channel.channel, channel]));
  return {
    ...latest,
    called: earlier.called || latest.called,
    elapsedMs: earlier.elapsedMs + latest.elapsedMs,
    nativeVerified: earlier.nativeVerified || latest.nativeVerified,
    source: earlier.source === "mixed-adapter" || latest.source === "mixed-adapter"
      || ((earlier.source === "native-adapter" || latest.source === "native-adapter")
        && (earlier.source === "synthetic-adapter" || latest.source === "synthetic-adapter"))
      ? "mixed-adapter"
      : earlier.source === "native-adapter" || latest.source === "native-adapter"
        ? "native-adapter"
        : earlier.source === "synthetic-adapter" || latest.source === "synthetic-adapter"
          ? "synthetic-adapter"
          : "none",
    channels: latest.channels.map((channel) => {
      const earlierChannel = earlierChannels.get(channel.channel);
      const callCount = sumKnownCallCount(earlierChannel, channel);
      const { callCount: _latestCount, ...rest } = channel;
      return {
        ...rest,
        called: channel.called || Boolean(earlierChannel?.called),
        ...(callCount !== undefined ? { callCount } : {}),
      };
    }),
  };
}

function degradeRetrieval(
  retrieval: ContinueHistoryRetrieval,
  reason: string,
  called: boolean,
  elapsedMs: number,
): ContinueHistoryRetrieval {
  return {
    enabled: retrieval.enabled,
    called,
    elapsedMs,
    nativeVerified: false,
    source: "none",
    reason,
    hits: [],
    channels: retrieval.channels.map((channel) => ({
      channel: channel.channel,
      called: false,
      ...(called ? {} : { callCount: 0 }),
      status: channel.status === "closed" ? "closed" : "unavailable",
      reason,
      hits: 0,
    })),
  };
}

function hitIdentity(hit: ContinueHistoryRetrieval["hits"][number]): string {
  return JSON.stringify({
    caseId: hit.caseId,
    citations: hit.citations.map((citation) => [citation.versionId, citation.sha256, citation.name, citation.version]),
  });
}

function retainOriginalHits(
  original: ContinueHistoryRetrieval,
  found: Omit<ContinueHistoryRetrieval, "enabled">,
): ContinueHistoryRetrieval {
  const allowed = new Set(original.hits.map(hitIdentity));
  const hits = found.hits.filter((hit) => allowed.has(hitIdentity(hit)));
  return {
    ...found,
    enabled: true,
    nativeVerified: found.nativeVerified,
    hits,
    channels: found.channels.map((channel) => {
      const retained = hits.filter((hit) => hit.channels.some((entry) => entry.channel === channel.channel)).length;
      const status = channel.status === "closed" || channel.status === "unavailable"
        ? channel.status
        : retained > 0 ? "hits" : "empty";
      return { ...channel, hits: retained, status };
    }),
  };
}

/** Recheck stored citations with the original query object. Never treat a citation as the query. */
async function recheckStoredRetrieval(
  sessionId: string,
  stored: Pick<ContinueRoundResult, "retrieval" | "retrievalObject">,
  lookup: ContinueHistoryLookup | undefined,
  fallbackObject?: { versionId: string; locator?: string },
): Promise<ContinueHistoryRetrieval | undefined> {
  const retrieval = stored.retrieval;
  if (!retrieval) return undefined;
  if (!retrieval.enabled) return retrieval;
  const object = stored.retrievalObject ?? fallbackObject;
  if (!object?.versionId) {
    return degradeRetrieval(retrieval, "receipt is missing the original query object", false, 0);
  }
  if (!lookup) {
    return degradeRetrieval(retrieval, "history query is not configured", false, 0);
  }
  const started = Date.now();
  try {
    const found = await lookup({ sessionId, object });
    return retainOriginalHits(retrieval, { ...found, elapsedMs: found.elapsedMs ?? Date.now() - started });
  } catch (error) {
    return degradeRetrieval(
      retrieval,
      error instanceof Error ? error.message : "history query unavailable",
      true,
      Date.now() - started,
    );
  }
}

async function liveChildForReceipt(
  store: EvolutionStore,
  childRunId: string,
  parentRunId: string,
  sessions?: ContinueSessionGuard,
): Promise<EvolveRun | undefined> {
  const child = await store.readRun(childRunId);
  if (!child || child.resumedFromRunId !== parentRunId) return undefined;
  const parent = await store.readRun(parentRunId);
  if (!parent || parent.sessionId !== child.sessionId) return undefined;
  if (parent.projectId && child.projectId && parent.projectId !== child.projectId) return undefined;
  if (sessions?.getSession) {
    const session = sessions.getSession(child.sessionId);
    if (!session) return undefined;
    if (child.researchScopeId && sessionScope(session) !== child.researchScopeId) return undefined;
    if (parent.researchScopeId && sessionScope(session) !== parent.researchScopeId) return undefined;
  }
  return child;
}

function requestIdentity(parentRunId: string, request: ContinueRoundRequest): string {
  return JSON.stringify({
    parentRunId,
    sessionId: request.sessionId,
    engineRound: request.engineRound,
    commitId: request.commitId,
    items: request.items,
  });
}

function isChildLinkRecord(value: unknown): value is ContinueChildLink {
  if (!value || typeof value !== "object") return false;
  const parsed = value as Partial<ContinueChildLink> & { result?: unknown };
  return parsed.format === CONTINUE_RECEIPT_FORMAT
    && typeof parsed.requestId === "string"
    && typeof parsed.childRunId === "string"
    && parsed.childRunId.length > 0
    && parsed.result === undefined;
}

function parseReceipt(raw: string, requestId: string): ReceiptInspection {
  try {
    const parsed = JSON.parse(raw) as ContinueReceipt & { status?: string; childRunId?: string };
    if (parsed.status === "started" || parsed.status === "done") return { status: "missing" };
    // A leftover child-link file can occupy another request's legacy receipt path.
    if (isChildLinkRecord(parsed)) return { status: "missing" };
    if (parsed.format !== CONTINUE_RECEIPT_FORMAT || parsed.requestId !== requestId || !parsed.result) {
      return { status: "corrupt" };
    }
    return { status: "ok", receipt: parsed };
  } catch {
    return { status: "corrupt" };
  }
}

async function readReceiptFile(path: string, requestId: string): Promise<ReceiptInspection> {
  try {
    return parseReceipt(await readFile(path, "utf8"), requestId);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENAMETOOLONG") return { status: "missing" };
    return { status: "corrupt" };
  }
}

async function inspectReceipt(dataDir: string, requestId: string): Promise<ReceiptInspection> {
  const paths = [receiptPath(dataDir, requestId), previousHexReceiptPath(dataDir, requestId)];
  if (requestId.endsWith(".intent")) paths.push(suffixedReceiptPath(dataDir, requestId));
  paths.push(legacyReceiptPath(dataDir, requestId));
  let found: ContinueReceipt | undefined;
  for (const path of paths) {
    const inspected = await readReceiptFile(path, requestId);
    if (inspected.status === "corrupt") return inspected;
    if (inspected.status !== "ok") continue;
    if (found && JSON.stringify(found.result) !== JSON.stringify(inspected.receipt.result)) {
      return { status: "corrupt" };
    }
    found = inspected.receipt;
  }
  return found ? { status: "ok", receipt: found } : { status: "missing" };
}

async function writeReceipt(dataDir: string, requestId: string, receipt: ContinueReceipt): Promise<void> {
  await writeAtomic(receiptPath(dataDir, requestId), receipt);
  // Keep the previous filenames readable for in-flight data, but never let
  // `once.intent` occupy `once.intent.json` or `once.intent.receipt.json`.
  if (!requestId.endsWith(".intent") && !requestId.endsWith(".receipt")) {
    await writeAtomic(legacyReceiptPath(dataDir, requestId), receipt);
  }
}

async function readIntent(dataDir: string, requestId: string): Promise<ContinueIntent | undefined> {
  try {
    const parsed = JSON.parse(await readFile(intentPath(dataDir, requestId), "utf8")) as ContinueIntent;
    if (parsed.format !== CONTINUE_RECEIPT_FORMAT || parsed.requestId !== requestId) return undefined;
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new ContinueRoundError("continue intent is damaged", 409);
  }
}

async function readChildLink(dataDir: string, requestId: string): Promise<string | undefined> {
  try {
    const parsed = JSON.parse(await readFile(childLinkPath(dataDir, requestId), "utf8")) as unknown;
    if (!isChildLinkRecord(parsed) || parsed.requestId !== requestId) return undefined;
    return parsed.childRunId;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new ContinueRoundError("continue child link is damaged", 409);
  }
}

function childBelongsToContinue(
  child: EvolveRun,
  parent: EvolveRun,
  request: ContinueRoundRequest,
  parentRunId: string,
  result?: ContinueRoundResult,
): boolean {
  return child.sessionId === request.sessionId
    && child.sessionId === parent.sessionId
    && child.resumedFromRunId === parent.id
    && (!parent.projectId || !child.projectId || child.projectId === parent.projectId)
    && (!result || (
      result.parentRunId === parentRunId
      && result.requestId === request.requestId
      && result.parentCommitId === request.commitId
      && result.parentEngineRound === request.engineRound
      && result.childRun.id === child.id
    ));
}

async function markContinueDone(
  dataDir: string,
  request: ContinueRoundRequest,
  identity: string,
  childRunId: string,
): Promise<void> {
  await writeAtomic(intentPath(dataDir, request.requestId), {
    format: CONTINUE_RECEIPT_FORMAT,
    requestId: request.requestId,
    identity,
    status: "done",
    childRunId,
  } satisfies ContinueIntent);
  await writeAtomic(childLinkPath(dataDir, request.requestId), {
    format: CONTINUE_RECEIPT_FORMAT,
    requestId: request.requestId,
    childRunId,
  } satisfies ContinueChildLink);
}

async function settleFailedContinue(
  store: EvolutionStore,
  request: ContinueRoundRequest,
  identity: string,
  childRunId: string | undefined,
  reason: string,
): Promise<void> {
  if (childRunId) {
    const current = await store.readRun(childRunId);
    if (current && (current.status === "pending" || current.status === "running")) {
      await store.finishRun(childRunId, "failed", reason).catch(() => undefined);
    }
  }
  const previous = await readIntent(store.dataDir, request.requestId).catch(() => undefined);
  await writeAtomic(intentPath(store.dataDir, request.requestId), {
    format: CONTINUE_RECEIPT_FORMAT,
    requestId: request.requestId,
    identity,
    status: "failed",
    ...(childRunId ? { childRunId } : {}),
    ...(previous?.executor ? { executor: previous.executor } : {}),
    ...(previous?.completed?.length ? { completed: previous.completed } : {}),
    reason,
  } satisfies ContinueIntent).catch(() => undefined);
}

async function verifiedCompletedChildBytes(
  dataDir: string,
  childRunId: string,
  item: ContinueItemSpec,
  saved: ContinueCompletedItem,
): Promise<void> {
  const expected = continueRoundVersionId(childRunId, item);
  if (saved.versionId !== expected) {
    throw new ContinueRoundError(`continue item ${item.itemId} completed version does not match this child`, 409);
  }
  const bytes = await readRoundArtifactBytes(dataDir, childRunId, expected);
  if (!bytes || hashRoundArtifact(bytes) !== saved.sha256) {
    throw new ContinueRoundError(`continue item ${item.itemId} completed bytes do not match this child`, 409);
  }
}

function savedItemMatches(
  saved: ContinueCompletedItem,
  item: ContinueItemSpec,
  childItems: RoundManifestItem[],
): boolean {
  if (saved.itemId !== item.itemId || saved.identity !== identityOf(item)) return false;
  if (saved.dependsOn.length !== item.dependsOn.length) return false;
  return item.dependsOn.every((dependency) => {
    const recorded = saved.dependsOn.find((entry) => entry.itemId === dependency);
    const current = childItems.find((entry) => entry.itemId === dependency);
    return Boolean(
      recorded
      && current?.versionId
      && current.sha256
      && recorded.versionId === current.versionId
      && recorded.sha256 === current.sha256,
    );
  });
}

async function rememberCompletedItem(
  dataDir: string,
  request: ContinueRoundRequest,
  identity: string,
  childRunId: string,
  executor: ContinueExecutorKind,
  item: ContinueCompletedItem,
): Promise<void> {
  const current = await readIntent(dataDir, request.requestId);
  const completed = [...(current?.completed ?? []).filter((entry) => entry.itemId !== item.itemId), item];
  await writeAtomic(intentPath(dataDir, request.requestId), {
    format: CONTINUE_RECEIPT_FORMAT,
    requestId: request.requestId,
    identity,
    status: current?.status ?? "started",
    childRunId,
    executor: current?.executor ?? executor,
    ...(current?.reason ? { reason: current.reason } : {}),
    completed,
  } satisfies ContinueIntent);
}

async function replayAuthorizedReceipt(
  store: EvolutionStore,
  parentRunId: string,
  request: ContinueRoundRequest,
  options: {
    sessions?: ContinueSessionGuard;
    authorizeItem?: ContinueAuthorizeItem;
    retrieveHistory?: ContinueHistoryLookup;
  },
): Promise<ContinueRoundResult | undefined> {
  const inspected = await inspectReceipt(store.dataDir, request.requestId);
  if (inspected.status === "corrupt") {
    throw new ContinueRoundError("continue receipt is damaged", 409);
  }
  if (inspected.status === "missing") return undefined;
  if (inspected.receipt.identity !== requestIdentity(parentRunId, request)) {
    throw new ContinueRoundError("continue requestId already belongs to a different request", 409);
  }
  const parent = await assertContinueAccess(store, parentRunId, request, options.sessions);
  if (options.authorizeItem) {
    for (const item of request.items) {
      if (!(await options.authorizeItem(item, parent))) {
        throw new ContinueRoundError(`continue item ${item.itemId} is not authorized`, 403);
      }
    }
  }
  const child = await store.readRun(inspected.receipt.result.childRun.id);
  if (!child) throw new ContinueRoundError("continue receipt points at a missing child run", 409);
  const intent = await readIntent(store.dataDir, request.requestId);
  if (inspected.receipt.result.parentRunId !== parentRunId
    || inspected.receipt.result.requestId !== request.requestId
    || inspected.receipt.result.parentCommitId !== request.commitId
    || inspected.receipt.result.parentEngineRound !== request.engineRound
    || child.sessionId !== request.sessionId
    || child.sessionId !== parent.sessionId
    || child.resumedFromRunId !== parent.id
    || (parent.projectId && child.projectId && child.projectId !== parent.projectId)
    || (intent?.childRunId && intent.childRunId !== child.id)) {
    throw new ContinueRoundError("continue receipt does not match the child run", 409);
  }
  // Authorization may wait. Recheck the live session before returning a receipt.
  await assertContinueAccess(store, parentRunId, request, options.sessions);
  if (intent?.status !== "done") {
    await markContinueDone(store.dataDir, request, inspected.receipt.identity, child.id).catch(() => undefined);
  }
  // Replay returns the same child, but history hits are checked again
  // with the original query object, not a citation version.
  const retrieval = inspected.receipt.result.retrieval
    ? await recheckStoredRetrieval(
      child.sessionId,
      inspected.receipt.result,
      options.retrieveHistory,
      request.retrievalObject,
    )
    : await resolveContinueRetrieval(request, options.retrieveHistory);
  await assertContinueAccess(store, parentRunId, request, options.sessions);
  const live = await liveChildForReceipt(store, child.id, parentRunId, options.sessions);
  if (!live) throw new ContinueRoundError("continue receipt points at a missing child run", 409);
  return {
    ...inspected.receipt.result,
    childRun: live,
    retrievalEnabled: request.retrievalEnabled !== false,
    ...(inspected.receipt.result.retrievalObject ?? request.retrievalObject
      ? { retrievalObject: inspected.receipt.result.retrievalObject ?? request.retrievalObject }
      : {}),
    retrieval,
  };
}

async function recoverStartedContinue(
  store: EvolutionStore,
  parentRunId: string,
  request: ContinueRoundRequest,
  intent: ContinueIntent,
  options: {
    sessions?: ContinueSessionGuard;
    authorizeItem?: ContinueAuthorizeItem;
    retrieveHistory?: ContinueHistoryLookup;
  },
  priorRetrieval?: ContinueHistoryRetrieval,
): Promise<ContinueRoundResult> {
  const parent = await assertContinueAccess(store, parentRunId, request, options.sessions);
  if (options.authorizeItem) {
    for (const item of request.items) {
      if (!(await options.authorizeItem(item, parent))) {
        throw new ContinueRoundError(`continue item ${item.itemId} is not authorized`, 403);
      }
    }
  }
  const childRunId = intent.childRunId ?? await readChildLink(store.dataDir, request.requestId);
  const child = childRunId ? await store.readRun(childRunId) : undefined;
  if (child && !childBelongsToContinue(child, parent, request, parentRunId, intent.commit)) {
    throw new ContinueRoundError("continue receipt does not match the child run", 409);
  }
  if (child?.status === "succeeded") {
    if (!intent.commit) {
      throw new ContinueRoundError("continue request already started and cannot be executed again", 409);
    }
    const inspected = await inspectReceipt(store.dataDir, request.requestId);
    if (inspected.status === "corrupt") {
      throw new ContinueRoundError("continue receipt is damaged", 409);
    }
    const stored = inspected.status === "ok" ? inspected.receipt.result : intent.commit;
    const currentRetrieval = stored?.retrieval
      ? await recheckStoredRetrieval(child.sessionId, stored, options.retrieveHistory, request.retrievalObject)
      : await resolveContinueRetrieval(request, options.retrieveHistory);
    // Same-request recovery sums this POST's lookups. Later retries report only the current lookup.
    const retrieval = priorRetrieval && currentRetrieval
      ? mergeRequestRetrieval(priorRetrieval, currentRetrieval)
      : currentRetrieval;
    await assertContinueAccess(store, parentRunId, request, options.sessions);
    const live = await liveChildForReceipt(store, child.id, parentRunId, options.sessions);
    if (!live) throw new ContinueRoundError("continue receipt points at a missing child run", 409);
    const recovered = {
      ...intent.commit,
      childRun: live,
      retrievalEnabled: request.retrievalEnabled !== false,
      ...(stored?.retrievalObject ?? request.retrievalObject
        ? { retrievalObject: stored?.retrievalObject ?? request.retrievalObject }
        : {}),
      retrieval,
    };
    if (inspected.status === "missing") {
      await writeReceipt(store.dataDir, request.requestId, {
        format: CONTINUE_RECEIPT_FORMAT,
        requestId: request.requestId,
        identity: intent.identity,
        result: recovered,
      });
    }
    await markContinueDone(store.dataDir, request, intent.identity, live.id);
    return recovered;
  }
  const reason = intent.reason ?? "continue request failed";
  await settleFailedContinue(store, request, intent.identity, child?.id ?? childRunId, reason);
  throw new ContinueRoundError(reason, 409);
}

async function assertContinueAccess(
  store: EvolutionStore,
  parentRunId: string,
  request: ContinueRoundRequest,
  sessions?: ContinueSessionGuard,
): Promise<EvolveRun> {
  if (!isValidRunId(parentRunId)) throw new ContinueRoundError("Evolve run not found", 404);
  const parent = await store.readRun(parentRunId);
  if (!parent) throw new ContinueRoundError("Evolve run not found", 404);
  if (request.sessionId !== parent.sessionId) {
    throw new ContinueRoundError("continue request is outside the parent run session", 403);
  }
  if (parent.origin === "snapshot") {
    throw new ContinueRoundError("a read-only snapshot run cannot start a continuation", 409);
  }
  if (sessions) {
    try {
      const session = sessions.assertSessionWritable(parent.sessionId);
      const parentSession = sessions.getSession?.(parent.sessionId) ?? session;
      if (sessionScope(session) !== sessionScope(parentSession)) {
        throw new ContinueRoundError("continue request is outside the parent research scope", 403);
      }
      const trustedLookup = typeof sessions.getSession === "function";
      const confirmed = trustedLookup ? sessions.getSession!(parent.sessionId) : undefined;
      if (trustedLookup && !confirmed) {
        throw new ContinueRoundError("continue request is outside the parent research scope", 403);
      }
      if (parent.projectId && parent.projectId !== session.projectId && !session.researchSnapshot) {
        throw new ContinueRoundError("continue request is outside the parent research scope", 403);
      }
      // A trusted getSession is the live attribution. If it disagrees with the
      // persisted run scope, replay and a new continue both refuse. Simplified
      // test guards without getSession keep the older writable-session path.
      if (confirmed) {
        if (parent.researchScopeId) {
          if (sessionScope(confirmed) !== parent.researchScopeId) {
            throw new ContinueRoundError("continue request is outside the parent research scope", 403);
          }
        } else if (parent.sourceRunId && parent.origin !== "snapshot") {
          // Older writable copies without a persisted scope stay legal only
          // while the live session still carries a snapshot attribution.
          if (!confirmed.researchSnapshot) {
            throw new ContinueRoundError("continue request is outside the parent research scope", 403);
          }
        } else if (parent.projectId && sessionScope(confirmed) !== `project:${parent.projectId}`) {
          throw new ContinueRoundError("continue request is outside the parent research scope", 403);
        }
      } else if (parent.researchScopeId && session.researchSnapshot
        && sessionScope(session) !== parent.researchScopeId) {
        throw new ContinueRoundError("continue request is outside the parent research scope", 403);
      }
    } catch (error) {
      if (error instanceof ContinueRoundError) throw error;
      if (error instanceof Error && "statusCode" in error && typeof (error as { statusCode: unknown }).statusCode === "number") {
        throw new ContinueRoundError(error.message, ((error as { statusCode: number }).statusCode === 404 ? 404 : 409));
      }
      if (error instanceof Error && error.message === "Session not found") {
        throw new ContinueRoundError(error.message, 404);
      }
      if (error instanceof Error && (error.message.includes("read-only") || error.message.includes("只读"))) {
        throw new ContinueRoundError(error.message, 409);
      }
      throw error;
    }
  }
  if (!canInheritCompletedRounds(parent.goal)) {
    throw new ContinueRoundError(historyViewOnlyReason(parent.goal), 409, "HISTORY_VIEW_ONLY");
  }
  return parent;
}

export async function planRoundContinue(
  dataDir: string,
  parent: EvolveRun,
  manifest: PublishedRoundManifest,
  items: ContinueItemSpec[],
  resolveVersion: ResolveRoundVersion,
  authorizeItem?: ContinueAuthorizeItem,
): Promise<ContinuePlanItem[]> {
  dependencyOrder(items);
  const parentItems = new Map(manifest.items.map((item) => [item.itemId, item]));
  const planned = new Map<string, ContinuePlanItem>();

  for (const item of items) {
    if (authorizeItem && !(await authorizeItem(item, parent))) {
      throw new ContinueRoundError(`continue item ${item.itemId} is not authorized`, 403);
    }
    if (!inputsComplete(item)) {
      planned.set(item.itemId, { itemId: item.itemId, decision: "unreadable", reason: "legal inputs are incomplete" });
      continue;
    }
    const previous = parentItems.get(item.itemId);
    if (!previous) {
      planned.set(item.itemId, { itemId: item.itemId, decision: "recompute", reason: "item is new in this round" });
      continue;
    }
    if (identityOf({ ...previous, dependsOn: previous.dependsOn ?? [] }) !== identityOf(item)) {
      planned.set(item.itemId, { itemId: item.itemId, decision: "recompute", reason: "compute identity changed" });
      continue;
    }
    if ((item.versionId && previous.versionId && item.versionId !== previous.versionId)
      || (item.sha256 && previous.sha256 && item.sha256 !== previous.sha256)) {
      planned.set(item.itemId, { itemId: item.itemId, decision: "recompute", reason: "fixed version changed" });
      continue;
    }
    if (!previous.reusable || !previous.versionId || !previous.sha256) {
      planned.set(item.itemId, {
        itemId: item.itemId,
        decision: "recompute",
        reason: previous.reason ?? "parent item is not reusable",
      });
      continue;
    }
    const resolved = await resolveVersion(previous.versionId);
    if (!resolved || resolved.versionId !== previous.versionId || resolved.sha256 !== previous.sha256) {
      planned.set(item.itemId, {
        itemId: item.itemId,
        decision: "recompute",
        reason: "fixed version no longer resolves",
      });
      continue;
    }
    planned.set(item.itemId, {
      itemId: item.itemId,
      decision: "reuse",
      reason: "identity, version and hash still match",
      versionId: previous.versionId,
      sha256: previous.sha256,
    });
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const item of items) {
      const current = planned.get(item.itemId);
      if (!current || current.decision === "unreadable") continue;
      for (const dependency of item.dependsOn) {
        const upstream = planned.get(dependency);
        if (!upstream) {
          planned.set(item.itemId, { itemId: item.itemId, decision: "unreadable", reason: `dependency ${dependency} is missing` });
          changed = true;
          break;
        }
        if (upstream.decision === "unreadable") {
          planned.set(item.itemId, { itemId: item.itemId, decision: "unreadable", reason: `dependency ${dependency} is unreadable` });
          changed = true;
          break;
        }
        if (current.decision === "reuse" && upstream.decision !== "reuse") {
          planned.set(item.itemId, {
            itemId: item.itemId,
            decision: "recompute",
            reason: `dependency ${dependency} must be recomputed`,
          });
          changed = true;
          break;
        }
      }
    }
  }

  return items.map((item) => planned.get(item.itemId)!);
}

async function linkedChildRunId(dataDir: string, requestId: string): Promise<string | undefined> {
  try {
    const linked = await readChildLink(dataDir, requestId);
    if (linked) return linked;
  } catch {
    // A damaged unrelated link must not hide a healthy receipt.
  }
  try {
    return (await readIntent(dataDir, requestId))?.childRunId;
  } catch {
    return undefined;
  }
}

export async function readContinueReceiptForChild(
  store: EvolutionStore,
  childRunId: string,
  retrieveHistory?: ContinueHistoryLookup,
  sessions?: ContinueSessionGuard,
): Promise<ContinueRoundResult | undefined> {
  const child = await store.readRun(childRunId);
  if (!child?.resumedFromRunId) return undefined;
  const directory = resolve(store.dataDir, "evolution", "continue-requests");
  let names: string[] = [];
  try {
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const requestIds = new Set<string>();
  for (const name of names) {
    if (name.endsWith(".child.json")) requestIds.add(name.slice(0, -".child.json".length));
    if (name.endsWith(".intent.json")) requestIds.add(name.slice(0, -".intent.json".length));
  }
  for (const requestId of requestIds) {
    const linked = await linkedChildRunId(store.dataDir, requestId);
    if (linked !== childRunId) continue;
    const inspected = await inspectReceipt(store.dataDir, requestId);
    if (inspected.status === "corrupt") {
      throw new ContinueRoundError("continue receipt is damaged", 409);
    }
    if (inspected.status !== "ok") continue;
    if (inspected.receipt.result.childRun.id !== childRunId
      || inspected.receipt.result.parentRunId !== child.resumedFromRunId) {
      throw new ContinueRoundError("continue receipt does not match the child run", 409);
    }
    const retrieval = await recheckStoredRetrieval(
      child.sessionId,
      inspected.receipt.result,
      retrieveHistory,
    );
    const live = await liveChildForReceipt(store, childRunId, child.resumedFromRunId, sessions);
    if (!live) return undefined;
    return { ...inspected.receipt.result, childRun: live, retrieval };
  }
  return undefined;
}

export async function continueFromCommittedRound(
  store: EvolutionStore,
  parentRunId: string,
  rawRequest: unknown,
  options: {
    sessions?: ContinueSessionGuard;
    resolveVersion?: ResolveRoundVersion;
    executor?: RoundItemExecutor;
    authorizeItem?: ContinueAuthorizeItem;
    retrieveHistory?: ContinueHistoryLookup;
  } = {},
): Promise<ContinueRoundResult> {
  const request = parseContinueRequest(rawRequest);
  const dataDir = store.dataDir;
  return CONTINUE_LOCKS.run(`request:${request.requestId}`, async () => {
    const replayed = await replayAuthorizedReceipt(store, parentRunId, request, options);
    if (replayed) return replayed;

    const parent = await assertContinueAccess(store, parentRunId, request, options.sessions);
    return withEvolutionRunLock(dataDir, parent.id, async () => {
      const lockedReplay = await replayAuthorizedReceipt(store, parentRunId, request, options);
      if (lockedReplay) return lockedReplay;

      const intent = await readIntent(dataDir, request.requestId);
      const identity = requestIdentity(parentRunId, request);
      // Identity is checked before the intent file changes. A diagnostic
      // rejection keeps this request bound to the child it already reserved.
      if (intent && intent.identity !== identity) {
        throw new ContinueRoundError("continue requestId already belongs to a different request", 409);
      }
      const boundChildId = intent?.childRunId ?? await readChildLink(dataDir, request.requestId);
      const diagnosticRetry = intent?.status === "failed"
        && intent.reason === DIAGNOSTIC_OUTPUT_REJECTION
        && Boolean(boundChildId);
      if (intent && !diagnosticRetry) {
        if (intent.status === "failed") {
          throw new ContinueRoundError(intent.reason ?? "continue request failed", 409);
        }
        if (intent.status === "started") {
          return await recoverStartedContinue(store, parentRunId, request, intent, options);
        }
        throw new ContinueRoundError("continue request already started and cannot be executed again", 409);
      }
      if (diagnosticRetry) {
        if (!boundChildId) throw new ContinueRoundError("continue child run is missing", 409);
        const bound = await store.readRun(boundChildId);
        if (!bound || !childBelongsToContinue(bound, parent, request, parentRunId)) {
          throw new ContinueRoundError(
            bound ? "continue receipt does not match the child run" : "continue child run is missing",
            409,
          );
        }
      }

      const manifest = await readCommittedRoundManifest(dataDir, parent.id, request.engineRound, request.commitId);
      if (!manifest) {
        throw new ContinueRoundError("specified round is not a committed readable manifest", 409);
      }

      const session = options.sessions?.getSession?.(parent.sessionId);
      const versionScope = versionScopeForRun(parent, session);
      const catalogResolve = await resolverForScope(dataDir, versionScope);
      const resolveVersion = options.resolveVersion
        ?? lineageArtifactResolver(store, parent.id, catalogResolve);
      const plan = await planRoundContinue(dataDir, parent, manifest, request.items, resolveVersion, options.authorizeItem);
      const blocked = plan.filter((item) => item.decision === "unreadable");
      if (blocked.length) {
        throw new ContinueRoundError(
          `cannot continue: ${blocked.map((item) => `${item.itemId} (${item.reason})`).join("; ")}`,
          409,
        );
      }
      // Version lookup and item authorization are asynchronous. Recheck
      // writability and scope before any intent, child run or execution.
      await assertContinueAccess(store, parentRunId, request, options.sessions);
      // History is display evidence. Re-verify it before any item executes.
      // A failed lookup degrades and does not decide inheritance.
      const preflightRetrieval = await resolveContinueRetrieval(request, options.retrieveHistory);
      await assertContinueAccess(store, parentRunId, request, options.sessions);

      const isolated = Boolean(versionScope && await scopeCatalogIsolated(dataDir, versionScope));
      const executorKind: ContinueExecutorKind = diagnosticRetry
        ? executorKindForDiagnosticRetry((intent as { executor?: unknown } | undefined)?.executor)
        : (options.executor ? "custom" : implicitExecutorKind(parent));
      if (executorKind === "python-diagnostic" && !pythonDiagnosticReady(parent)) {
        throw new ContinueRoundError("diagnostic item subprocess is unavailable", 409);
      }
      const executor = await executorForKind(
        executorKind,
        parent,
        isolated ? undefined : dataDir,
        options.executor,
      );
      let child: EvolveRun | undefined;
      let childRunId: string | undefined;
      let requestRetrieval: ContinueHistoryRetrieval | undefined = preflightRetrieval;
      try {
        childRunId = diagnosticRetry ? boundChildId : randomUUID();
        if (!childRunId) {
          throw new ContinueRoundError(intent?.reason ?? "continue request failed", 409);
        }
        const existing = diagnosticRetry ? await store.readRun(childRunId) : undefined;
        if (diagnosticRetry && !existing) {
          throw new ContinueRoundError("continue child run is missing", 409);
        }
        if (!diagnosticRetry) {
          await writeAtomic(intentPath(dataDir, request.requestId), {
            format: CONTINUE_RECEIPT_FORMAT,
            requestId: request.requestId,
            identity,
            status: "started",
            childRunId,
            executor: executorKind,
            completed: [],
          } satisfies ContinueIntent);
        }
        if (existing) {
          if (!childBelongsToContinue(existing, parent, request, parentRunId)) {
            throw new ContinueRoundError("continue receipt does not match the child run", 409);
          }
          if (existing.status === "succeeded") {
            throw new ContinueRoundError("continue request already started and cannot be executed again", 409);
          }
          child = await store.patchRun(existing.id, { status: "running", error: undefined, failure: undefined });
        } else {
          child = await store.createRun({
            id: childRunId,
            goal: parent.goal,
            ...(parent.projectId ? { projectId: parent.projectId } : {}),
            ...(versionScope ? { researchScopeId: versionScope } : {}),
            resumedFromRunId: parent.id,
            sessionId: parent.sessionId,
          });
        }

        const produced = new Map<string, ResolvedRoundVersion>();
        const childItems: RoundManifestItem[] = [];
        const executionCounts: Record<string, number> = {};
        const savedItems = new Map((intent?.completed ?? []).map((entry) => [entry.itemId, entry]));
        for (const item of dependencyOrder(request.items)) {
          const decision = plan.find((entry) => entry.itemId === item.itemId)!;
          if (decision.decision === "reuse") {
            executionCounts[item.itemId] = 0;
            const previous = manifest.items.find((entry) => entry.itemId === item.itemId);
            if (!decision.versionId || !decision.sha256) {
              throw new ContinueRoundError(`continue item ${item.itemId} is missing a reusable version`, 409);
            }
            await verifiedArtifactContent(
              store,
              child.id,
              decision.versionId,
              decision.sha256,
              previous?.artifactSource === "file",
            );
            childItems.push({
              itemId: item.itemId,
              inputDigest: item.inputDigest,
              programVersion: item.programVersion,
              modelVersion: item.modelVersion,
              configDigest: item.configDigest,
              randomness: item.randomness,
              status: "completed",
              versionId: decision.versionId,
              sha256: decision.sha256,
              dependsOn: item.dependsOn,
              ...(item.caseId ? { caseId: item.caseId } : {}),
              ...(previous?.artifactSource === "file" ? { artifactSource: "file" as const } : {}),
            });
            continue;
          }
          const saved = savedItems.get(item.itemId);
          if (saved && savedItemMatches(saved, item, childItems)) {
            await verifiedCompletedChildBytes(dataDir, child.id, item, saved);
            if (options.authorizeItem && !(await options.authorizeItem(item, parent))) {
              throw new ContinueRoundError(`continue item ${item.itemId} is not authorized`, 403);
            }
            executionCounts[item.itemId] = 0;
            decision.decision = "reuse";
            decision.reason = "completed item already verified";
            decision.versionId = saved.versionId;
            decision.sha256 = saved.sha256;
            produced.set(saved.versionId, { versionId: saved.versionId, sha256: saved.sha256 });
            childItems.push({
              itemId: item.itemId,
              inputDigest: item.inputDigest,
              programVersion: item.programVersion,
              modelVersion: item.modelVersion,
              configDigest: item.configDigest,
              randomness: item.randomness,
              status: "completed",
              versionId: saved.versionId,
              sha256: saved.sha256,
              dependsOn: item.dependsOn,
              ...(item.caseId ? { caseId: item.caseId } : {}),
              artifactSource: "file",
            });
            continue;
          }
          // Recheck before each new execution. An item already started may
          // finish; a later dependent item must not start after revocation.
          await assertContinueAccess(store, parentRunId, request, options.sessions);
          const inputs = await collectVerifiedInputs(store, child.id, item, childItems);
          // Collection can wait on disk. Recheck immediately before the executor
          // starts so a revoke during that read cannot launch this item.
          await assertContinueAccess(store, parentRunId, request, options.sessions);
          const executed = await executor.execute(item, { inputs });
          const version = await persistExecutorOutput(dataDir, child.id, item, executed);
          produced.set(version.versionId, version);
          executionCounts[item.itemId] = executor instanceof CountingRoundExecutor
            ? executor.count(item.itemId)
            : (executionCounts[item.itemId] ?? 0) + 1;
          childItems.push({
            itemId: item.itemId,
            inputDigest: item.inputDigest,
            programVersion: item.programVersion,
            modelVersion: item.modelVersion,
            configDigest: item.configDigest,
            randomness: item.randomness,
            status: "completed",
            versionId: version.versionId,
            sha256: version.sha256,
            dependsOn: item.dependsOn,
            ...(item.caseId ? { caseId: item.caseId } : {}),
            artifactSource: "file",
          });
          await rememberCompletedItem(dataDir, request, identity, child.id, executorKind, {
            itemId: item.itemId,
            identity: identityOf(item),
            versionId: version.versionId,
            sha256: version.sha256,
            dependsOn: item.dependsOn.map((dependency) => {
              const upstream = childItems.find((entry) => entry.itemId === dependency);
              if (!upstream?.versionId || !upstream.sha256) {
                throw new ContinueRoundError(`dependency ${dependency} is unreadable`, 409);
              }
              return { itemId: dependency, versionId: upstream.versionId, sha256: upstream.sha256 };
            }),
          });
        }
        // Catalog entries and the round manifest wait until every item is verified.
        for (const version of produced.values()) {
          if (isolated && versionScope) await writeScopedRoundVersion(dataDir, versionScope, version);
          else await writeRoundVersion(dataDir, version);
        }

        const commitId = childCommitId(request.requestId);
        const appended = await store.appendEvents(child.id, [{
          createdAt: new Date().toISOString(),
          event: { type: "round_completed", engineRound: 1, commitId },
          sequence: 1,
        }]);
        const accepted = await new RoundCommitLog(dataDir).accept(child.id, {
          type: "round_completed", engineRound: 1, commitId,
        }, appended.lastSeq);
        if (!accepted.accepted) {
          throw new ContinueRoundError(accepted.reason, 409);
        }
        const publishingChildId = child.id;
        await verifyChildFileArtifacts(store, publishingChildId, childItems);
        const published = await publishRoundManifest(dataDir, accepted.commit, childItems, async (versionId) => {
          const item = childItems.find((entry) => entry.versionId === versionId);
          if (item?.artifactSource === "file") {
            return verifiedPublishedVersion(store, publishingChildId, item);
          }
          const local = produced.get(versionId);
          if (local) return local;
          return resolveVersion(versionId);
        });
        if (!published.published) {
          throw new ContinueRoundError(published.reason ?? "child round manifest was not published", 409);
        }
        await verifyChildFileArtifacts(store, publishingChildId, childItems);

        const provisional: ContinueRoundResult = {
          parentRunId: parent.id,
          parentEngineRound: request.engineRound,
          parentCommitId: request.commitId,
          childRun: child,
          plan,
          executionCounts,
          reused: plan.filter((item) => item.decision === "reuse").map((item) => item.itemId),
          recomputed: plan.filter((item) => item.decision === "recompute").map((item) => item.itemId),
          retrievalEnabled: request.retrievalEnabled !== false,
          requestId: request.requestId,
        };
        await writeAtomic(intentPath(dataDir, request.requestId), {
          format: CONTINUE_RECEIPT_FORMAT,
          requestId: request.requestId,
          identity,
          status: "started",
          childRunId: child.id,
          commit: provisional,
        } satisfies ContinueIntent);
        const finished = await store.finishRun(child.id, "succeeded");
        // A finished child stays recorded. If the session lost write permission
        // while the round ran, do not return that result and do not rerun.
        const retrieval = mergeRequestRetrieval(
          preflightRetrieval,
          await resolveContinueRetrieval(request, options.retrieveHistory),
        );
        requestRetrieval = retrieval;
        await assertContinueAccess(store, parentRunId, request, options.sessions);
        const result: ContinueRoundResult = {
          ...provisional,
          childRun: finished,
          ...(request.retrievalObject ? { retrievalObject: request.retrievalObject } : {}),
          retrieval,
        };
        await writeReceipt(dataDir, request.requestId, {
          format: CONTINUE_RECEIPT_FORMAT,
          requestId: request.requestId,
          identity,
          result,
        });
        await markContinueDone(dataDir, request, identity, finished.id);
        return result;
      } catch (error) {
        const reason = error instanceof Error ? error.message : "continue request failed";
        const current = child ? await store.readRun(child.id) : undefined;
        if (current?.status === "succeeded") {
          const started = await readIntent(dataDir, request.requestId);
          if (started?.commit) {
            try {
              return await recoverStartedContinue(store, parentRunId, request, started, options, requestRetrieval);
            } catch {
              // Keep the successful child. Retry can finish the receipt later.
            }
          }
        } else {
          const started = await readIntent(dataDir, request.requestId).catch(() => undefined);
          const persistedChild = child ?? (childRunId ? await store.readRun(childRunId) : undefined);
          // ENOENT before the interpreter starts did not produce a result.
          // Keep the diagnostic rejection that already made this request retryable.
          const notStarted = error instanceof ContinueRoundError && error.code === "not-started";
          const reasonToStore = notStarted && started?.reason === DIAGNOSTIC_OUTPUT_REJECTION
            ? started.reason
            : reason;
          // A failed first intent write never started the request. Retry may create
          // the child later. Once the intent or child exists, settle instead of rerunning.
          if (started || persistedChild) {
            await settleFailedContinue(
              store,
              request,
              identity,
              persistedChild?.id ?? started?.childRunId ?? childRunId,
              reasonToStore,
            );
          }
        }
        if (error instanceof ContinueRoundError) throw error;
        throw new ContinueRoundError(reason, 409);
      }
    });
  });
}
