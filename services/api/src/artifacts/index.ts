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

import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";

import {
  normalizeWorkspaceRelativePath,
  resolveWorkspaceFile,
  scanWorkspaceWithStatus,
} from "@sciencediscovery/workspace";
import { classifyScientificArtifact } from "@sciencediscovery/schema";
import type {
  ArtifactVersionDiff,
  ArtifactVersionProvenance,
  CasObjectRef,
  ConnectorManifest,
  ExecutionRun,
  ScientificArtifact,
  ScientificArtifactVersion,
  WorkspaceFile,
  WorkspaceFileOrigin,
  WorkspaceFileProvenance,
} from "@sciencediscovery/schema";

import { MemoryGraphClient, type ArtifactProvenanceGraphResult } from "@sciencediscovery/memory";
import { effectiveExecutionRuns, ProvenanceRecorder } from "@sciencediscovery/provenance";
import { SessionStore, SessionStoreHttpError } from "../store.js";

export function classifyWorkspaceFilePreview(path: string): WorkspaceFile["previewKind"] {
  return classifyScientificArtifact(path);
}

async function workspaceFileMetadata(workspaceRoot: string, path: string): Promise<Stats | undefined> {
  const root = resolve(workspaceRoot);
  const target = resolveWorkspaceFile(root, path);
  const segments = relative(root, target).split(sep).filter(Boolean);
  let current = root;
  let fileMetadata: Stats | undefined;
  for (let index = 0; index < segments.length; index += 1) {
    current = resolve(current, segments[index]!);
    let metadata: Stats;
    try {
      metadata = await lstat(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return undefined;
      throw error;
    }
    if (metadata.isSymbolicLink()) return undefined;
    if (index < segments.length - 1) {
      if (!metadata.isDirectory()) return undefined;
    } else {
      if (!metadata.isFile()) return undefined;
      fileMetadata = metadata;
    }
  }
  return fileMetadata;
}

/** Scans already running, so that calls arriving while one is in flight share
 *  it. The run stream asks for the file list on every event and the panel polls
 *  it on a timer; without this each caller walked the workspace and reconciled
 *  provenance on its own, then raced the others into the same catalog write.
 *
 *  A pair is only shared while it is young: a scan reads the workspace at the
 *  moment it starts, so a caller that arrives long after — the end of a run,
 *  whose whole point is the file it just wrote — would be handed a listing the
 *  write is not in. */
const inflightWorkspaceListings = new WeakMap<
  SessionStore,
  Map<string, { listing: Promise<WorkspaceFile[]>; startedAt: number }>
>();
const MAX_SHARED_LISTING_AGE_MS = 1_000;

export function listWorkspaceFiles(
  store: SessionStore,
  sessionId: string,
  complete = false,
  options: { fresh?: boolean; onMutation?: () => void } = {},
): Promise<WorkspaceFile[]> {
  // Complete export scans must never reuse a bounded UI listing.
  if (complete) return readWorkspaceFiles(store, sessionId, true, options);
  // A caller that has to see a write made this instant (the terminal listing of
  // a run that was just stopped) takes a bounded scan of its own rather than
  // joining one that may predate the write.
  if (options.fresh) return readWorkspaceFiles(store, sessionId, false, options);
  let bySession = inflightWorkspaceListings.get(store);
  if (!bySession) {
    bySession = new Map();
    inflightWorkspaceListings.set(store, bySession);
  }
  const now = Date.now();
  const inflight = bySession.get(sessionId);
  if (inflight && now - inflight.startedAt < MAX_SHARED_LISTING_AGE_MS) return inflight.listing;
  const entry = { listing: readWorkspaceFiles(store, sessionId, false, options), startedAt: now };
  bySession.set(sessionId, entry);
  void entry.listing.catch(() => {}).finally(() => {
    if (bySession.get(sessionId) === entry) bySession.delete(sessionId);
  });
  return entry.listing;
}

async function readWorkspaceFiles(
  store: SessionStore,
  sessionId: string,
  complete = false,
  options: { onMutation?: () => void } = {},
): Promise<WorkspaceFile[]> {
  const baseline = store.snapshotWorkspaceFileRevisions(sessionId);
  const scan = await scanWorkspaceWithStatus(store.workspacePath(sessionId), complete ? Number.POSITIVE_INFINITY : undefined);
  const provenance = await store.reconcileWorkspaceFiles(
    sessionId,
    scan.files,
    baseline,
    { scanComplete: !scan.truncated, onMutation: options.onMutation },
  );
  const files = scan.files;
  return files.map((file) => {
    const previewKind = classifyWorkspaceFilePreview(file.path);
    const summary = provenance.get(file.path);
    return {
      ...file,
      ...(previewKind ? { previewKind } : {}),
      ...(summary ? { provenance: summary } : {}),
    };
  });
}

/**
 * Workspace origins that are imports, not run output. A run can later modify an
 * imported file, but its newest revision then carries that run's id and the
 * file is run output again; as long as the import is the newest revision the
 * run did not write it.
 */
const IMPORTED_WORKSPACE_ORIGINS: ReadonlySet<WorkspaceFileOrigin> = new Set([
  "mcp-download",
  "remote-compute",
  "upload",
]);

/**
 * Turn one existing workspace file into a Project Artifact on the reader's
 * behalf.
 *
 * The model declares artifacts through `declare_artifact`; a run that is
 * stopped or fails before that call leaves its files in the workspace with no
 * Artifact version, and `artifact-outputs` only lists versions that carry a
 * `turnId`. Publishing therefore goes through `declareWorkspaceArtifact`,
 * which re-attaches the recorded derivation and makes the version visible in
 * 产物. The explicit user action is what keeps intermediate files the model
 * never meant to publish out of the artifact set.
 *
 * Attribution rule: `turnId` is the run recorded as the newest revision's
 * producer (`WorkspaceFileRevision.runId` / `executionRunId`) when that id is a
 * Session run, so a file written by an earlier run is not published under the
 * run whose cancellation notice happens to list it. When the newest revision
 * does not name a Session run — a file no execution recorded (an aborted
 * write), or a producer that is not a Session run such as a paper-analysis job
 * id or a `system` transfer — the caller's `runId` is the fallback, because the
 * reader is publishing from that turn's notice and the file needs a turn to be
 * listed. Imported files (uploads, MCP downloads, remote computes) are already
 * registered when they arrive and are never stamped with a run that did not
 * write them.
 *
 * The file's current stat is reconciled before the producer is chosen: bytes
 * that changed after the newest revision would otherwise be published under
 * the run that wrote the previous bytes.
 */
export async function publishWorkspaceArtifact(
  store: SessionStore,
  recorder: ProvenanceRecorder,
  input: { path: string; runId: string; sessionId: string },
): Promise<{ artifact: ScientificArtifact; version: ScientificArtifactVersion }> {
  const run = await store.getSessionRun(input.sessionId, input.runId);
  if (!run) throw new SessionStoreHttpError("Run not found in this Session", 404);
  const workspaceRoot = store.workspacePath(input.sessionId);
  let path: string;
  try {
    path = normalizeWorkspaceRelativePath(workspaceRoot, input.path);
  } catch {
    // `assertWorkspacePath` refuses escapes and empty paths; both are the
    // caller's own input, not a fault here, so the route answers 400.
    throw new SessionStoreHttpError("The path must name a file inside the Session workspace", 400);
  }
  if (!path) throw new SessionStoreHttpError("A workspace file path is required", 400);
  // Directories, symlinks (checked segment by segment) and missing files are
  // not publishable: the CAS needs real bytes behind the path.
  const metadata = await workspaceFileMetadata(workspaceRoot, path);
  if (!metadata) throw new SessionStoreHttpError("Workspace file not found", 404);
  // Reconcile the stat the route just read before choosing the producer, the
  // same way `workspaceFileProvenance` does. A file changed after its newest
  // revision becomes a new `unknown` revision, so the previous run is not
  // credited with bytes it never wrote.
  await store.reconcileWorkspaceFiles(input.sessionId, [{
    modifiedAt: metadata.mtime.toISOString(),
    path,
    size: metadata.size,
  }], store.snapshotWorkspaceFileRevisions(input.sessionId), { scanComplete: false });
  const revision = store.getWorkspaceFileProvenance(input.sessionId, path)?.currentRevision;
  const recordedRunId = revision?.runId ?? revision?.executionRunId;
  const recordedRun = recordedRunId === undefined
    ? undefined
    : await store.getSessionRun(input.sessionId, recordedRunId);
  if (!recordedRun && revision !== undefined && IMPORTED_WORKSPACE_ORIGINS.has(revision.origin)) {
    throw new SessionStoreHttpError(
      "This file was imported rather than written by a run; it is already registered as an imported Artifact",
      409,
      "WORKSPACE_FILE_NOT_RUN_OUTPUT",
    );
  }
  const turnId = recordedRun?.id ?? run.id;
  const { artifact, version } = await recorder.declareWorkspaceArtifact({
    name: path,
    path,
    // The reader pressed "publish as artifact" on this run's notice. The
    // version stays `llm_declared` (the reviewer-candidate audit reads that
    // origin), but its originMeta records the reader and the run they acted
    // from, so it is not mistaken for a model declaration.
    publishedByRunId: run.id,
    sessionId: input.sessionId,
    sourcePath: path,
    turnId,
    workspaceRoot,
  });
  return { artifact, version };
}

export async function workspaceFileProvenance(
  store: SessionStore,
  sessionId: string,
  pathInput: string,
): Promise<WorkspaceFileProvenance> {
  const workspaceRoot = store.workspacePath(sessionId);
  let path: string;
  try {
    path = normalizeWorkspaceRelativePath(workspaceRoot, pathInput);
  } catch {
    // `assertWorkspacePath` refuses escapes and empty paths; both are the
    // caller's own input, not a fault here, so the route answers 400.
    throw new SessionStoreHttpError("The path must name a file inside the Session workspace", 400);
  }
  const baseline = store.snapshotWorkspaceFileRevisions(sessionId);
  const metadata = await workspaceFileMetadata(workspaceRoot, path);
  if (!metadata) throw new SessionStoreHttpError("Workspace file not found", 404);
  await store.reconcileWorkspaceFiles(sessionId, [{
    modifiedAt: metadata.mtime.toISOString(),
    path,
    size: metadata.size,
  }], baseline, { scanComplete: false });
  const provenance = store.getWorkspaceFileProvenance(sessionId, path);
  if (!provenance) throw new SessionStoreHttpError("Workspace file provenance not found", 404);
  return provenance;
}

/** Stored CAS bytes, not caller input: the explicit code keeps the HTTP
 *  catch-all from reading the validation sentence as a client-input error. */
class CorruptEnvSnapshotError extends Error {
  readonly code = "CORRUPT_ENV_SNAPSHOT";

  constructor(options?: ErrorOptions) {
    super("Execution environment snapshot must be a JSON object with string values", options);
    this.name = "CorruptEnvSnapshotError";
  }
}

async function readProcessEnvironment(
  recorder: ProvenanceRecorder,
  envSnapshot: CasObjectRef | null | undefined,
): Promise<Record<string, string> | null> {
  if (!envSnapshot) return null;
  const snapshot = (await recorder.cas.read(envSnapshot.hash)).toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(snapshot);
  } catch (error) {
    throw new CorruptEnvSnapshotError({ cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
    || Object.values(parsed).some((value) => typeof value !== "string")) {
    throw new CorruptEnvSnapshotError();
  }
  return Object.fromEntries(
    Object.entries(parsed as Record<string, string>)
      .toSorted(([left], [right]) => left < right ? -1 : left > right ? 1 : 0),
  );
}

export async function artifactVersionProvenance(
  store: SessionStore,
  recorder: ProvenanceRecorder,
  memoryGraphClient: MemoryGraphClient | null,
  sessionId: string,
  versionId: string,
): Promise<ArtifactVersionProvenance> {
  const version = store.getArtifactVersion(sessionId, versionId);
  if (!version) throw new Error("Artifact version not found");
  const sourceSessionId = store.getSession(version.sessionId) ? version.sessionId : undefined;
  // Try the memory graph first: it holds the addressing info (hashes / routing
  // keys) for the five fields. The graph is a directory — it returns no
  // content blobs, only what the handler needs to fetch bodies from CAS/store.
  // Any miss (graph disabled, unreachable, version not mirrored) falls back to
  // the existing store/CAS path so Provenance keeps working.
  const graph = memoryGraphClient
    ? await memoryGraphClient.getArtifactProvenance(version.artifactId, version.version, version.sessionId).catch(() => null)
    : null;
  // The graph is a derived index. Ignore a result that identifies different
  // content before reading any of its execution or dependency references.
  if (graph && !graph.reason
    && (graph.artifactId == null || graph.artifactId === version.artifactId)
    && (graph.version == null || graph.version === version.version)
    && (graph.contentHash == null || graph.contentHash === version.content.hash)) {
    return artifactVersionProvenanceFromGraph(store, recorder, graph, sessionId, sourceSessionId, version);
  }
  return artifactVersionProvenanceFromStore(store, recorder, sessionId, sourceSessionId, version);
}

type GraphProvenanceDependency = NonNullable<ArtifactProvenanceGraphResult["dependencies"]>[number];
type GraphSourceFileDependency = Extract<GraphProvenanceDependency, { kind: "source_file" }>;

const SOURCE_FILE_ID_PATTERN = /^source_file:session:([^:]+):(.+)$/u;
const SOURCE_FILE_UNAVAILABLE_REASON = "source_file_not_in_catalog";

function normalizedDependencyPath(value: string | null | undefined): string {
  if (!value) return "";
  return value.trim()
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

function dependencyBasename(value: string): string {
  const normalized = value.replaceAll("\\", "/");
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

/** Resolve a graph `source_file` dependency to the uploaded catalog Artifact
 * version it names. Uploads register `origin: "user_upload"` artifacts whose
 * logical/display name (and version sourcePath) is the uploaded path, so the
 * graph's path/name/fileId key is matched against those catalog entries. */
function resolveGraphSourceFile(
  store: SessionStore,
  scopeSessionId: string,
  version: ScientificArtifactVersion,
  dependency: GraphSourceFileDependency,
): { artifact: ScientificArtifact; version: ScientificArtifactVersion } | undefined {
  const fileMatch = SOURCE_FILE_ID_PATTERN.exec(dependency.fileId);
  const fileSessionId = fileMatch?.[1];
  const filePath = fileMatch?.[2];
  const rawPaths = [dependency.path, filePath, dependency.name]
    .filter((value): value is string => typeof value === "string" && value.trim() !== "");
  const fullPaths = new Set(rawPaths.map(normalizedDependencyPath).filter(Boolean));
  const basenames = new Set([...fullPaths].map(dependencyBasename).filter(Boolean));
  if (fullPaths.size === 0) return undefined;
  const sessionIds = [...new Set([fileSessionId, version.sessionId, scopeSessionId]
    .filter((value): value is string => typeof value === "string" && value !== ""))];
  let match: { artifact: ScientificArtifact; exact: boolean; versions: ScientificArtifactVersion[] } | undefined;
  for (const sessionId of sessionIds) {
    if (!store.getSession(sessionId)) continue;
    const artifacts = store.listArtifacts(sessionId)
      .filter((artifact) => artifact.origin === "user_upload");
    for (const artifact of artifacts) {
      const versions = store.listArtifactVersions(sessionId, artifact.id);
      const artifactPaths = [artifact.logicalName, artifact.name, ...versions.map((candidate) => candidate.sourcePath)]
        .filter((value): value is string => typeof value === "string" && value.trim() !== "")
        .map(normalizedDependencyPath);
      if (artifactPaths.some((path) => fullPaths.has(path))) {
        match = { artifact, exact: true, versions };
        break;
      }
      if (match === undefined
        && artifactPaths.map(dependencyBasename).some((name) => basenames.has(name))) {
        match = { artifact, exact: false, versions };
      }
    }
    if (match !== undefined) break;
  }
  if (match === undefined) return undefined;
  // Prefer the version whose immutable sourcePath is the graph's file path;
  // otherwise use the newest version, matching the memory card preview.
  const exactVersion = match.exact
    ? match.versions.findLast((candidate) => {
      const path = normalizedDependencyPath(candidate.sourcePath);
      return path !== "" && fullPaths.has(path);
    })
    : undefined;
  const chosen = exactVersion ?? match.versions.at(-1);
  return chosen ? { artifact: match.artifact, version: chosen } : undefined;
}

const GRAPH_EXECUTION_STATUS: Record<string, ExecutionRun["status"]> = {
  cancelled: "cancelled",
  // The memory-graph sidecar unifies its display vocabulary on `completed`
  // (`_normalise_subtask_status` maps a run's `succeeded` to `completed`).
  completed: "succeeded",
  failed: "failed",
  succeeded: "succeeded",
  unconfirmed: "unconfirmed",
};

/** Map the graph mirror's status vocabulary onto the schema's ExecutionRun status.
 * Unknown or absent graph values fall back to the canonical stored run status so
 * the response never leaks a non-contract value. */
function executionStatusFromGraph(
  graphStatus: string | null | undefined,
  runStatus: ExecutionRun["status"],
): ExecutionRun["status"] {
  if (!graphStatus) return runStatus;
  return GRAPH_EXECUTION_STATUS[graphStatus] ?? runStatus;
}

/** Provenance assembled from the graph's addressing info (graph = directory).
 * Each field's hash/routing key comes from the graph; the bodies are fetched
 * from CAS/store the same way as the store path, so the bytes match. */
async function artifactVersionProvenanceFromGraph(
  store: SessionStore,
  recorder: ProvenanceRecorder,
  graph: ArtifactProvenanceGraphResult,
  scopeSessionId: string,
  sourceSessionId: string | undefined,
  version: ScientificArtifactVersion,
): Promise<ArtifactVersionProvenance> {
  // code + executionLog: one Code node per execution. The graph gives the
  // hashes; language/tool/runId come from the ExecutionRun (fetched once) so
  // the response shape matches the store path exactly.
  // Runs are append-only: one row per execution, carrying the outcome readers
  // must use — a settled outcome supersedes an unconfirmed observation.
  const runs = effectiveExecutionRuns(sourceSessionId
    ? (await store.listExecutionRuns(sourceSessionId)).filter((run) => version.executionRunIds.includes(run.id))
    : []);
  const codeHash = graph.codeHash ?? null;
  const stdoutHash = graph.stdoutHash ?? null;
  const stderrHash = graph.stderrHash ?? null;
  // Prefer the run whose id matches the graph's code_id (= executionId); fall
  // back to the single run when the graph did not pin one.
  const run = graph.codeId ? runs.find((candidate) => candidate.id === graph.codeId) ?? runs[0] : runs[0];
  const codeEntry = run ? {
    code: codeHash ? (await recorder.cas.read(codeHash)).toString("utf8") : "",
    language: run.language,
    runId: run.id,
    tool: run.tool,
  } : undefined;
  const logEntry = run ? {
    envSnapshot: run.envSnapshot ?? null,
    exitCode: graph.exitCode ?? run.exitCode,
    finishedAt: graph.finishedAt ?? run.finishedAt,
    processEnvironment: await readProcessEnvironment(recorder, run.envSnapshot),
    runId: run.id,
    status: executionStatusFromGraph(graph.status, run.status),
    stderr: stderrHash ? (await recorder.cas.read(stderrHash)).toString("utf8") : "",
    stdout: stdoutHash ? (await recorder.cas.read(stdoutHash)).toString("utf8") : "",
    workingDirectory: run.workingDirectory ?? "unavailable",
  } : undefined;
  // environments: graph gives the env snapshot hash; resolve to the matching
  // EnvironmentRevision(s) by hash so the response carries the full revision
  // (packages/channels/etc.) the UI renders. Fall back to run's revision id.
  const environmentIds = new Set(runs.flatMap((run) => run.environmentRevisionId ? [run.environmentRevisionId] : []));
  const environments = graph.envHash
    ? store.listEnvironmentRevisions().filter((revision) => revision.snapshot.hash === graph.envHash)
    : store.listEnvironmentRevisions().filter((revision) => environmentIds.has(revision.id));
  // messages: turnId routing key → manifests → messageIds → messages. The
  // SubTask node stores turn_id (not manifest_ids) because manifest_ids would
  // race manifest persistence at mirror time (the manifest lands after the
  // execution mirror fires). Prefer the SubTask's turn_id, then the version
  // node's turn_id, then the store's version.turnId — all the same turn.
  const reviewTurnId = graph.messagesTurnId ?? graph.turnId ?? version.turnId ?? null;
  const manifests = reviewTurnId
    ? sourceSessionId ? (await store.listPromptManifests(sourceSessionId)).filter((manifest) => manifest.turnId === reviewTurnId) : []
    : [];
  const messageIds = new Set(manifests.flatMap((manifest) => manifest.inputs.flatMap((input) => input.messageId ? [input.messageId] : [])));
  const messages = sourceSessionId
    ? (await store.readMessages(sourceSessionId)).filter((message) => messageIds.has(message.id))
    : [];
  // dependencies: input-edge endpoints from the graph; fall back to the
  // store's inputArtifactVersionIds when derived-from has not landed input
  // edges yet (dependencies empty). A ``source_file`` dependency (an uploaded
  // file the run read) is resolved to its uploaded catalog Artifact/version
  // when one matches; otherwise the row is preserved with the graph's file
  // metadata and an explicit unavailable reason so the dialog can still show
  // and explain it instead of silently dropping the upstream input.
  const dependencies: ArtifactVersionProvenance["dependencies"] = (graph.dependencies && graph.dependencies.length)
    ? graph.dependencies.flatMap<ArtifactVersionProvenance["dependencies"][number]>((dep) => {
      if (dep.kind === "source_file") {
        const resolved = resolveGraphSourceFile(store, scopeSessionId, version, dep);
        if (resolved) {
          return [{ artifact: resolved.artifact, kind: "source_file" as const, version: resolved.version }];
        }
        const fileMatch = SOURCE_FILE_ID_PATTERN.exec(dep.fileId);
        const filePath = fileMatch?.[2];
        const name = dep.name
          ?? (filePath ? dependencyBasename(filePath) : undefined)
          ?? (dep.path ? dependencyBasename(dep.path) : undefined);
        const path = dep.path ?? filePath;
        return [{
          kind: "source_file" as const,
          ...(dep.fileId ? { fileId: dep.fileId } : {}),
          ...(name ? { name } : {}),
          ...(path ? { path } : {}),
          ...(dep.mediaType ? { mediaType: dep.mediaType } : {}),
          unavailableReason: SOURCE_FILE_UNAVAILABLE_REASON,
        }];
      }
      if (dep.kind !== "artifact") return [];
      const dependencyVersion = store.listArtifactVersions(scopeSessionId, dep.artifactId).find((candidate) => candidate.version === dep.version);
      if (!dependencyVersion) return [];
      const artifact = store.getArtifact(scopeSessionId, dependencyVersion.artifactId);
      return artifact ? [{ artifact, version: dependencyVersion }] : [];
    })
    : version.inputArtifactVersionIds.flatMap<ArtifactVersionProvenance["dependencies"][number]>((dependencyId) => {
      const dependencyVersion = store.getArtifactVersion(scopeSessionId, dependencyId);
      if (!dependencyVersion) return [];
      const artifact = store.getArtifact(scopeSessionId, dependencyVersion.artifactId);
      return artifact ? [{ artifact, version: dependencyVersion }] : [];
    });
  // review: turnId routing key → listReviews filtered by turnId.
  const review = reviewTurnId && sourceSessionId
    ? (await store.listReviews(sourceSessionId)).filter((review) => review.turnId === reviewTurnId)
    : [];
  return {
    code: codeEntry ? [codeEntry] : [],
    dependencies,
    environments,
    executionLog: logEntry ? [logEntry] : [],
    messages,
    review,
    ...(!sourceSessionId ? { sourceSessionDeleted: true } : {}),
    version,
  };
}

/** Legacy store/CAS assembly path — the fallback when the graph is disabled,
 * unreachable, or has not mirrored the version yet. Kept verbatim so the
 * response is byte-identical to the pre-graph path. */
async function artifactVersionProvenanceFromStore(
  store: SessionStore,
  recorder: ProvenanceRecorder,
  scopeSessionId: string,
  sourceSessionId: string | undefined,
  version: ScientificArtifactVersion,
): Promise<ArtifactVersionProvenance> {
  const runs = effectiveExecutionRuns(sourceSessionId
    ? (await store.listExecutionRuns(sourceSessionId)).filter((run) => version.executionRunIds.includes(run.id))
    : []);
  const manifests = version.turnId && sourceSessionId
    ? (await store.listPromptManifests(sourceSessionId)).filter((manifest) => manifest.turnId === version.turnId)
    : [];
  const messageIds = new Set(manifests.flatMap((manifest) => manifest.inputs.flatMap((input) => input.messageId ? [input.messageId] : [])));
  const messages = sourceSessionId
    ? (await store.readMessages(sourceSessionId)).filter((message) => messageIds.has(message.id))
    : [];
  const environmentIds = new Set(runs.flatMap((run) => run.environmentRevisionId ? [run.environmentRevisionId] : []));
  const dependencies = version.inputArtifactVersionIds.flatMap((dependencyId) => {
    const dependencyVersion = store.getArtifactVersion(scopeSessionId, dependencyId);
    if (!dependencyVersion) return [];
    const artifact = store.getArtifact(scopeSessionId, dependencyVersion.artifactId);
    return artifact ? [{ artifact, version: dependencyVersion }] : [];
  });
  return {
    code: await Promise.all(runs.map(async (run) => ({
      code: (await recorder.cas.read(run.code.hash)).toString("utf8"),
      language: run.language,
      runId: run.id,
      tool: run.tool,
    }))),
    dependencies,
    environments: store.listEnvironmentRevisions().filter((revision) => environmentIds.has(revision.id)),
    executionLog: await Promise.all(runs.map(async (run) => ({
      envSnapshot: run.envSnapshot ?? null,
      exitCode: run.exitCode,
      finishedAt: run.finishedAt,
      processEnvironment: await readProcessEnvironment(recorder, run.envSnapshot),
      runId: run.id,
      status: run.status,
      stderr: (await recorder.cas.read(run.stderr.hash)).toString("utf8"),
      stdout: (await recorder.cas.read(run.stdout.hash)).toString("utf8"),
      workingDirectory: run.workingDirectory ?? "unavailable",
    }))),
    messages,
    review: version.turnId && sourceSessionId
      ? (await store.listReviews(sourceSessionId)).filter((review) => review.turnId === version.turnId)
      : [],
    ...(!sourceSessionId ? { sourceSessionDeleted: true } : {}),
    version,
  };
}

export async function artifactVersionDiff(
  store: SessionStore,
  recorder: ProvenanceRecorder,
  sessionId: string,
  toVersionId: string,
  fromVersionId?: string,
): Promise<ArtifactVersionDiff> {
  const to = store.getArtifactVersion(sessionId, toVersionId);
  if (!to) throw new Error("Artifact version not found");
  const versions = store.listArtifactVersions(sessionId, to.artifactId);
  const from = fromVersionId
    ? versions.find((version) => version.id === fromVersionId)
    : versions.find((version) => version.version === to.version - 1);
  if (!from) throw new Error("A previous artifact version is unavailable for comparison");
  const isText = (mediaType: string) => mediaType.startsWith("text/")
    || /\b(?:json|javascript|xml|yaml)\b/i.test(mediaType);
  if (!isText(from.mediaType) || !isText(to.mediaType)) throw new Error("Diff is available only for textual or comparable artifact versions");
  const [before, after] = await Promise.all([
    recorder.cas.read(from.content.hash),
    recorder.cas.read(to.content.hash),
  ]);
  const beforeLines = before.toString("utf8").split(/\r?\n/).slice(0, 5_000);
  const afterLines = after.toString("utf8").split(/\r?\n/).slice(0, 5_000);
  let prefix = 0;
  while (prefix < beforeLines.length && prefix < afterLines.length && beforeLines[prefix] === afterLines[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < beforeLines.length - prefix && suffix < afterLines.length - prefix
    && beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]) suffix += 1;
  return {
    fromVersionId: from.id,
    lines: [
      ...beforeLines.slice(0, prefix).map((text) => ({ kind: "context" as const, text })),
      ...beforeLines.slice(prefix, beforeLines.length - suffix).map((text) => ({ kind: "removed" as const, text })),
      ...afterLines.slice(prefix, afterLines.length - suffix).map((text) => ({ kind: "added" as const, text })),
      ...afterLines.slice(afterLines.length - suffix).map((text) => ({ kind: "context" as const, text })),
    ],
    mediaType: to.mediaType,
    toVersionId: to.id,
  };
}

export function aggregateToolText(result: unknown): string | undefined {
  if (!result || typeof result !== "object" || !("content" in result)) return undefined;
  const content = (result as { content?: Array<{ text?: string }> }).content;
  if (!Array.isArray(content)) return undefined;
  const text = content
    .map((item) => typeof item.text === "string" ? item.text : "")
    .filter(Boolean)
    .join("\n");
  return text || undefined;
}

export function mcpConnectorManifest(manifest: import("@sciencediscovery/schema").McpSourceManifest): ConnectorManifest {
  return {
    displayName: manifest.displayName,
    attributionTemplate: manifest.governance.attribution,
    cacheTtlSeconds: manifest.cache.ttlSeconds,
    citationTemplate: manifest.prompt.citationPolicy,
    codeHash: createHash("sha256").update(JSON.stringify(manifest)).digest("hex"),
    commercialUseConstraints: manifest.governance.commercialUseConstraints ?? "",
    dataClassification: manifest.governance.dataClassification,
    enabledByDefault: manifest.enabledByDefault,
    id: manifest.id,
    inputSchemaVersion: manifest.schemaVersion,
    license: manifest.governance.license,
    maxResponseBytes: manifest.governance.maxResponseBytes,
    networkHosts: manifest.governance.networkHosts,
    publisher: manifest.publisher,
    rateLimitPerSecond: manifest.governance.rateLimitPerSecond,
    redirectPolicy: "deny",
    requestedCapabilities: ["mcp"],
    requestedSecrets: [],
    schemaVersion: manifest.schemaVersion,
    signature: null,
    termsUrl: manifest.governance.termsUrl,
    trustLevel: manifest.id.startsWith("custom-") ? "extension" : "bundled",
    version: manifest.version,
  };
}

export function toolSummary(result: unknown): string | undefined {
  return aggregateToolText(result)?.slice(0, 400);
}
