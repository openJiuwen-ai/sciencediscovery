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


import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { constants as fsConstants } from "node:fs";
import { mkdir, readFile, writeFile, stat, lstat, readdir, utimes, copyFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { RefStore, VersionStore, withWorkspaceMutation, type ObjectRef } from "@sciencediscovery/cas";
import { researchPackagePlugin } from "@sciencediscovery/research-package/plugin";
import { exportEvolveRuns, restoreEvolveRuns, MAX_RUNS } from "./evolution/package.js";
import { RESEARCH_PACKAGE_MAX_BYTES, RESEARCH_PACKAGE_MAX_MAX_BYTES, appendJsonTextSample, estimateResearchPackageBytes, estimateResearchPackageDownloadBytes, jsonBytes, jsonByteLength, jsonDigest, researchPackageArchiveBytes, researchPackageArchiveParts, sha256, writeResearchPackage, type ExportInput, type ImportedResearchPackage, type ResearchPackageCounts, type ResearchPackageExportProfile, type ResearchPackagePayloadBytes } from "@sciencediscovery/research-package";
import { contextBlocks, type TrajectoryDetail, type TrajectoryEntry } from "@sciencediscovery/trajectory";
import type { MemoryGraphSnapshot } from "@sciencediscovery/memory";
import type { ArtifactAnnotation, ArtifactOriginMeta, ArtifactReviewRun, ChatMessage, EnvironmentRevision, IdeaResearchView, ResearchSnapshot, ReviewRun, ReviewerAuditTask, ReviewFeedback, ScientificArtifact, ScientificArtifactVersion, ScientificMemorySummary, Session, SessionRun, SessionRunEvent, WorkspaceFileProvenance } from "@sciencediscovery/schema";
import { createLocalSessionTitle } from "@sciencediscovery/schema";
import { resolveWorkspaceFile } from "@sciencediscovery/workspace";
import { listWorkspaceFiles } from "./artifacts/index.js";

/** What a complete workspace listing returns, derived rather than re-imported. */
type WorkspaceListing = Awaited<ReturnType<typeof listWorkspaceFiles>>;

/** True for the per-session shell-execution ledger under `execution-runs/`.
 *  Its content still counts; only its mtime is excluded (see `inspect`). */
function isExecutionLedgerPath(path: string): boolean {
  return /[\\/]execution-runs[\\/][^\\/]+\.json$/u.test(path);
}
import { SessionStoreHttpError, artifactNameKey, isDeliveredRun } from "./store.js";
import { RESEARCH_CASE_FORMAT, rebuildResearchCaseIndex, researchScopeId } from "./research-cases.js";
import type { LocalEvidence, PersistentHistoryMappingStore } from "./research-history-mapping.js";
import type { HistoryMapping } from "./research-history-query.js";
import { apiLog } from "./logging.js";
import type { createPlatformServices } from "./bootstrap/platform.js";
import { createContinuationOperations } from "./research-continuations.js";
import { buildConversationBranch } from "./conversation-branches.js";
import { verifyResearchCopy } from "./research-snapshot-integrity.js";
import { filterTrajectoryIndex, readTrajectoryDetail } from "./research-trajectory-detail.js";
import { PREVIEW_EVIDENCE_MUTATED, PREVIEW_RESEARCH_UNREADABLE, ResearchExportPreviews } from "./research-export-previews.js";
import { ResearchPackageExports, type ResearchPackageExportOptions } from "./research-package-exports.js";
import { sessionTrajectory } from "./trajectory.js";
import { emptyPackageTrajectory, importedTrajectoryAccess, remapPackageTrajectory, validatePackageTrajectory, writePackageTrajectory, type PackageTrajectory } from "./research-package-trajectory.js";
import { inlineTrajectoryRecords, rejoinTrajectoryMembers, splitTrajectoryMembers, trajectoryMemberPath, TRAJECTORY_MEMBER_PLACEHOLDER, trajectoryMemberSizes } from "./research-package-members.js";
import { casHashes, versionRefs, remapRunEvent, remapRunStreamId, remapReferences, remapMessages, exportHistory, ResearchPackageIds, restoreHistory, restoreEvidenceItems, remapMemorySnapshot, remapWorkspaceProvenance, type PackageHistory } from "./research-package-history.js";

type ResearchEngine = ReturnType<typeof createPlatformServices>["ideaResearch"];
type Ports = Pick<ReturnType<typeof createPlatformServices>, "store" | "memoryGraphClient" | "memoryGraphEnabled" | "provenanceRecorder" | "evolutionStore" | "evolveCandidates"> & {
  caseIndex?: ReturnType<typeof createPlatformServices>["caseIndex"];
  semanticRecall?: ReturnType<typeof createPlatformServices>["semanticRecall"];
  /**
   * The engine owns research. Production always supplies it; a caller that omits
   * it is a test double that does not exercise research, and every research
   * operation then fails closed into an omission instead of pretending the
   * engine answered with no research.
   */
  ideaResearch?: ResearchEngine;
  historyMappings?: PersistentHistoryMappingStore;
};

function localHistoryEvidence(store: Ports["store"], sessionId: string): LocalEvidence {
  const versionIds = new Set<string>();
  const hashes = new Map<string, string>();
  for (const artifact of store.listArtifacts(sessionId)) {
    if (artifact.deletedAt) continue;
    for (const version of store.listArtifactVersions(sessionId, artifact.id)) {
      versionIds.add(version.id);
      hashes.set(version.id, version.content.hash);
    }
  }
  return { versionIds, hashes };
}

function localHistoryEvidenceForSessions(store: Ports["store"], sessionIds: readonly string[]): LocalEvidence {
  const versionIds = new Set<string>();
  const hashes = new Map<string, string>();
  for (const sessionId of sessionIds) {
    const local = localHistoryEvidence(store, sessionId);
    for (const versionId of local.versionIds) versionIds.add(versionId);
    for (const [versionId, hash] of local.hashes) hashes.set(versionId, hash);
  }
  return { versionIds, hashes };
}

function packagedHistoryMappingsForExport(
  rows: HistoryMapping[],
  artifacts: Array<{ versions: Array<{ id: string; content: { hash: string } }> }>,
): HistoryMapping[] {
  const hashes = new Map<string, string>();
  for (const artifact of artifacts) {
    for (const version of artifact.versions) hashes.set(version.id, version.content.hash);
  }
  return rows.filter((row) =>
    hashes.has(row.versionId)
    && hashes.get(row.evidenceVersionId) === row.sha256);
}

function remapHistoryMappings(
  rows: HistoryMapping[],
  versionIdMap: Map<string, string>,
  scopeId: string,
): { mappings: HistoryMapping[]; omissions: string[] } {
  const mappings: HistoryMapping[] = [];
  const omissions: string[] = [];
  for (const row of rows) {
    const versionId = versionIdMap.get(row.versionId);
    const evidenceVersionId = versionIdMap.get(row.evidenceVersionId);
    if (!versionId || !evidenceVersionId) {
      omissions.push(`history:${row.externalId}:local evidence is missing`);
      continue;
    }
    mappings.push({ ...row, scopeId, versionId, evidenceVersionId });
  }
  return { mappings, omissions };
}
const unavailableIdeaResearch = {
  command: async (): Promise<never> => { throw new Error("Idea Tree research engine is not available"); },
  restore: async (): Promise<never> => { throw new Error("Idea Tree research engine is not available"); },
  cleanup: async (): Promise<void> => undefined,
} as unknown as ResearchEngine;
type PreviewSizing = {
  objectSizes: Map<string, number>;
  /**
   * Payload of each `trajectory/…` member the same selection would write, in order.
   *
   * The preview measures every detail and drops it, so it cannot hand the members to
   * the size estimators as bytes. Their sizes describe the same shards the writer
   * produces, which is what keeps `archiveBytes` and `recordsBytes` equal to the
   * package the download endpoint then builds.
   */
  trajectoryMemberBytes: number[];
  /**
   * Sizes of objects the writer will add but whose address the preview cannot know
   * without reading the payload — a workspace file the exporter copies and hashes
   * while it writes. They are counted as objects, not as record bytes, so the
   * estimate keeps matching the archive the same selection produces (#1216 review 4).
   */
  unpinnedObjectBytes: number[];
  hashes: Set<string>; refs: Map<string, ObjectRef>;
  jsonSizes: WeakMap<object, number>; casVisited: WeakSet<object>; refsVisited: WeakSet<object>;
  /**
   * Per-session trail of what the trajectory walk produced, so the two profiles
   * that both ask for `includeFullTrajectory` walk the closure once instead of
   * twice (#1140 §7.4).
   *
   * Only the measured quantities are kept — one byte count, the CAS hashes and
   * the version refs per entry — never the details themselves, because #1085 was
   * lost to keeping entries alive.
   */
  trajectorySizing?: Map<string, TrajectorySizingEntry[]>;
  /**
   * Bounded JSON text sampled from the record bytes counted only in
   * `additionalRecordBytes` — the trajectory details the preview measures but
   * deliberately does not keep. The download estimate compresses it to learn how well
   * the largest part of a trajectory export shrinks (#1347). It holds strings, never
   * the details themselves, and never exceeds `RECORD_SAMPLE_BYTES`.
   *
   * It belongs to one preview build and must not be shared between profiles or
   * selections: a raw-trajectory profile appends highly compressible JSON, and a later
   * custom selection reusing that sample applied a ~0.13 metadata ratio to a package
   * whose real gzip ratio was ~0.18, reporting 1.8-2.1 KiB for a 4.9 KiB download
   * (#1629). A fresh sample measures exactly the bytes the package will carry.
   */
  recordSamples: RecordSample;
  /**
   * The name or media type seen for each object address. Classification happens once
   * the selection is final: counting while the walk runs also counted objects a custom
   * selection later dropped (and counted the same content twice), which made the
   * displayed download larger than the archive itself (#1347 review).
   */
  payloadHints: Map<string, string>;
  /**
   * Object payload bytes split by how gzip treats them, filled from the objects the
   * package really carries once the selection is final.
   */
  payloadBytes: ResearchPackagePayloadBytes;
  /**
   * The complete workspace listing of each session, shared by the profiles of one
   * dialog request for as long as it is young (#1140 §7.8).
   *
   * Each profile used to scan the directory and reconcile the catalog on its own —
   * five writes to produce one read-only estimate — plus a second scan of the same
   * session to build its file list. Sharing is bounded in time rather than scoped to
   * the request, like the bounded UI listing already is, so a file written after the
   * first profile is still seen by a later request instead of being hidden until the
   * evidence revision moves.
   */
  workspaceListings?: PreviewWorkspaceListings;
  /** Set when this preview's workspace reconcile actually wrote provenance. */
  workspaceMutated?: boolean;
  /** Set when an Idea Tree research read failed, so the preview is partial. */
  researchUnreadable?: boolean;
};

/**
 * The complete listing of one session, cached for the lifetime of a single dialog
 * request.
 *
 * It is deliberately not time-bounded. The five profiles are serialised on the
 * per-session queue, so on a large workspace the last one starts more than a second
 * after the first; an age bound would re-scan there and hand the last profiles a
 * different workspace than the ones before them. Request scope is the right bound:
 * a new request asks again, and the workspace only has to be consistent within the
 * one answer the user is waiting for.
 */
type PreviewWorkspaceListings = Map<string, Promise<WorkspaceListing>>;

function previewWorkspaceListing(
  listings: PreviewWorkspaceListings,
  store: Ports["store"],
  sessionId: string,
  onMutation?: () => void,
): Promise<WorkspaceListing> {
  const shared = listings.get(sessionId);
  if (shared) return shared;
  const listing = listWorkspaceFiles(store, sessionId, true, { onMutation });
  listings.set(sessionId, listing);
  void listing.catch(() => { if (listings.get(sessionId) === listing) listings.delete(sessionId); });
  return listing;
}

type RecordSample = { bytes: number; text: string[] };
/** Upper bound on the record JSON the download estimate may compress. */
const RECORD_SAMPLE_BYTES = 256 * 1024;

/** Add recorded sample chunks to a fresh sample under the same byte budget. */
function appendSampleChunks(sample: RecordSample, chunks: readonly string[]): void {
  for (const chunk of chunks) {
    const size = Buffer.byteLength(chunk);
    if (sample.bytes + size > RECORD_SAMPLE_BYTES) break;
    sample.text.push(chunk);
    sample.bytes += size;
  }
}

type TrajectorySizingEntry =
  | { unreadable: string }
  | { bytes: number; hashes: string[]; id: string; refs: Array<[string, ObjectRef]>;
      /** Bounded JSON text this entry contributed to the download ratio sample. A
       *  replayed walk adds none of its own, so it must carry the sample too or the
       *  second full-trajectory profile falls back to the pessimistic default ratio. */
      sample?: string[] };

/** Extensions whose bytes gzip compresses like text. */
const TEXT_PAYLOAD_PATH = /\.(?:md|markdown|txt|text|csv|tsv|json|jsonl|ndjson|ipynb|py|pyi|ts|tsx|js|jsx|mjs|cjs|html?|css|scss|sass|less|xml|ya?ml|toml|ini|cfg|conf|log|diff|patch|tex|bib|r|jl|m|mm|sh|bash|zsh|sql|svg)$/i;

/**
 * Whether a payload is expected to gzip well.
 *
 * The hint is a workspace path or an artifact media type. An empty hint counts as
 * text: objects referenced from the JSON records are evidence such as code, stdout or
 * a prompt far more often than an already-compressed blob, and treating them as opaque
 * would inflate every such export.
 */
function payloadCompressesAsText(hint: string): boolean {
  if (!hint) return true;
  if (/^text\//i.test(hint)) return true;
  if (/(?:json|xml|csv|tsv|yaml|yml|javascript|ecmascript|markdown)/i.test(hint)) return true;
  return TEXT_PAYLOAD_PATH.test(hint);
}

export type ExportSessionRecord = PackageHistory & {
  session: Omit<Session, "settingsOverrides"> & { settingsOverrides?: undefined };
  messages: ChatMessage[];
  runs: SessionRun[];
  artifactAnnotations: ArtifactAnnotation[];
  runEvents?: Array<{ runId: string; streams: Array<{ streamId: string; events: SessionRunEvent[] }> }>;
  /** Run-stream event count for profiles that do not materialise `runEvents`. */
  runEventCount?: number;
  trajectory: PackageTrajectory;
  workspace: Array<{ path: string; objectPath: string; size?: number; modifiedAt?: string }>;
  workspaceProvenance: WorkspaceFileProvenance[];
  validations: { artifactReviews: ArtifactReviewRun[]; reviews: ReviewRun[]; reviewerAuditTasks: ReviewerAuditTask[]; reviewFeedback: ReviewFeedback[] };
};

export type ExportArtifact = ScientificArtifact & { currentVersion: number; versions: Array<ScientificArtifactVersion & { objectPath?: string }> };

/**
 * A Session's Idea Tree research as a complete package carries it.
 *
 * Each item is the research engine's `get` answer: the research's own state and
 * the whole tree (nodes with stages/insights, candidates, scores), plus the
 * supplied `materials` the ordinary view hides. The engine's store stays the
 * owner of the records; the package is a copy, and the import writes it back
 * through the engine's import operation. An entry with no items is a positive
 * statement that the exporter read the engine and this Session has no research,
 * which the import needs to keep apart from a pre-fix package that never had a
 * section at all.
 */
export type PackageIdeaResearchItem = {
  research: IdeaResearchView["research"] & { materials?: string };
  graph: IdeaResearchView["graph"];
};
export type PackageIdeaResearch = {
  sessions: Array<{ sessionId: string; items: PackageIdeaResearchItem[] }>;
};

/**
 * Per-phase export timing. A regression in the export path used to be visible
 * only as a slow dialog (#1365), so each stage reports its own milliseconds.
 * Logging is best-effort: `apiLog` is a no-op facade until the service configures
 * a logger.
 */
function packageStageLogger(base: Record<string, unknown>): (phase: string, started: number, fields?: Record<string, unknown>) => void {
  return (phase, started, fields = {}) => apiLog.info("research-package.stage", {
    ...base, phase, ms: Math.round((performance.now() - started) * 10) / 10, ...fields,
  });
}

function idSet(values: Iterable<string>): Set<string> { return new Set(values); }

function latestArtifactClosure(artifacts: ExportArtifact[], roots = artifacts, additional: Iterable<string> = []): Set<string> {
  const byVersion = new Map(artifacts.flatMap((artifact) => artifact.versions.map((version) => [version.id, version] as const)));
  const keep = new Set<string>();
  const pending = [...additional, ...roots.map((artifact) => artifact.versions.toSorted((left, right) => right.version - left.version)[0]?.id).filter((id): id is string => Boolean(id))];
  while (pending.length) {
    const id = pending.shift()!;
    if (keep.has(id)) continue;
    const version = byVersion.get(id);
    if (!version) continue;
    keep.add(id);
    pending.push(...version.inputArtifactVersionIds);
  }
  return keep;
}

/** Every timed and untimed entry an export walk must visit.
 *
 * `untimedEntries` is the current field and `historicalEntries` its deprecated
 * alias; the importer and `filterTrajectoryIndex` accept either. Both profiles
 * walk the same set, so an index that carries only the alias cannot silently make
 * the complete package a subset of the necessary one (#1629 review F2). */
export function exportedTrajectoryEntries(index: Pick<PackageTrajectory["index"], "entries" | "untimedEntries" | "historicalEntries">): TrajectoryEntry[] {
  return [...index.entries, ...(index.untimedEntries ?? index.historicalEntries ?? [])];
}

function necessaryTrajectoryEntries(trajectory: Pick<PackageTrajectory, "index">, runs: Set<string>): TrajectoryEntry[] {
  const entries = [...trajectory.index.entries, ...(trajectory.index.untimedEntries ?? trajectory.index.historicalEntries ?? [])].filter((entry) => !entry.runId || runs.has(entry.runId));
  // Index order already represents recorded chronology; untimed entries keep their source order.
  const latestInput = entries.filter((entry) => entry.kind === "input").at(-1);
  const latestOutput = entries.filter((entry) => entry.kind === "output").at(-1);
  return entries.filter((entry) => entry === latestInput || entry === latestOutput || entry.kind === "tool" || entry.kind === "mcp");
}

/**
 * The summarized shape of a trajectory detail when the package does not carry
 * the raw record.
 *
 * Both profiles summarize, but they summarize different entry sets and say so:
 * `necessary` keeps the latest evidence and names the complete export as the
 * way to see more, while `complete` summarizes every entry and names its own
 * full-trajectory switch. Sharing one note made a complete package read as if
 * it were necessary (#1629).
 */
function summarizedTrajectoryDetail(detail: TrajectoryDetail, profile: "necessary" | "complete"): TrajectoryDetail {
  const entry = detail.entry;
  if (entry.kind === "input" && detail.context) {
    const input = detail.context.input;
    return { entry, value: { exportSummary: true,
      summary: profile === "necessary" ? "必要导出：最近一次模型输入。" : "完整导出：模型输入摘要。" },
      context: { input, blocks: contextBlocks(input, {}), assembly: {}, state: {} } };
  }
  const serialized = typeof detail.value === "string" ? detail.value : JSON.stringify(detail.value, null, 2) ?? "";
  const limit = entry.kind === "output" ? serialized.length : 2000;
  return { entry, value: { exportSummary: true, summary: serialized.slice(0, limit), truncated: serialized.length > limit,
    note: profile === "necessary"
      ? "必要导出轨迹摘要；完整事件、思考分片及工具原始输出请使用完整导出。"
      : "完整导出轨迹摘要；完整事件、思考分片及工具原始输出请勾选“包含完整轨迹”。" } };
}

function trimTrajectory(trajectory: PackageTrajectory, runs: Set<string>): PackageTrajectory {
  const selected = necessaryTrajectoryEntries(trajectory, runs);
  const detailsById = new Map(trajectory.details.map((detail) => [detail.entry.id, detail]));
  const details = selected.flatMap<TrajectoryDetail>((entry) => {
    const detail = detailsById.get(entry.id);
    if (!detail) return [];
    return [summarizedTrajectoryDetail(detail, "necessary")];
  });
  const selectedIds = new Set(selected.map((entry) => entry.id));
  const untimed = (trajectory.index.untimedEntries ?? trajectory.index.historicalEntries ?? []).filter((entry) => selectedIds.has(entry.id));
  return { index: { ...trajectory.index, entries: trajectory.index.entries.filter((entry) => selectedIds.has(entry.id)), untimedEntries: untimed, historicalEntries: untimed,
    warnings: [...trajectory.index.warnings, "必要导出仅包含最近模型输入、最终输出和相关工具摘要；不包含完整思考及事件流。"] }, details, runIds: [...runs],
    // A preview describes the members the writer would produce as pointers in place of
    // the details it never held; trimming must keep them, or its estimate loses them.
    ...(trajectory.detailsPaths?.length ? { detailsPaths: trajectory.detailsPaths } : {}) };
}

/** How many per-entry trajectory omissions a receipt may carry before it is summarised. */
const TRAJECTORY_OMISSION_LIMIT = 5;

function necessaryHistory(history: PackageHistory, turnIds: Set<string>, executionIds: Set<string>, reviewIds: Set<string>): PackageHistory {
  const claims = (history.claims ?? []).filter((row) => reviewIds.has(row.reviewRunId));
  const claimIds = new Set(claims.map((row) => row.id));
  const evidenceLinks = (history.evidenceLinks ?? []).filter((row) => claimIds.has(row.claimId));
  const itemIds = new Set(evidenceLinks.flatMap((row) => row.evidenceItemId ? [row.evidenceItemId] : []));
  return {
    executionRuns: history.executionRuns?.filter((row) => executionIds.has(row.id)),
    promptManifests: history.promptManifests?.filter((row) => turnIds.has(row.turnId)),
    artifactDerivations: history.artifactDerivations?.filter((row) => row.executionRunIds.some((id) => executionIds.has(id))),
    subagents: history.subagents?.filter((row) => turnIds.has(row.parentTurnId)),
    shellExecutions: history.shellExecutions?.filter((row) => executionIds.has(row.result?.executionId ?? "") || row.state === "completed" && turnIds.has(row.turnId)),
    claims, evidenceLinks, evidenceItems: history.evidenceItems?.filter((row) => itemIds.has(row.id)),
  };
}

export function countExport(sessions: ExportSessionRecord[], artifacts: ExportArtifact[], graph?: MemoryGraphSnapshot): ResearchPackageCounts {
  const sum = (get: (record: ExportSessionRecord) => number) => sessions.reduce((total, record) => total + get(record), 0);
  return { sessions: sessions.length, messages: sum((row) => row.messages.length), artifacts: artifacts.length,
    artifactVersions: artifacts.reduce((total, row) => total + row.versions.length, 0), workspaceFiles: sum((row) => row.workspace.length),
    executionRuns: sum((row) => new Set([...(row.executionRuns ?? []).map((run) => run.id), ...(row.shellExecutions ?? []).map((run) => run.result?.executionId ?? run.id)]).size), runs: sum((row) => row.runs.length),
    runEvents: sum((row) => row.runEvents
      ? row.runEvents.reduce((total, run) => total + run.streams.reduce((count, stream) => count + stream.events.length, 0), 0)
      : row.runEventCount ?? 0),
    trajectoryEvents: sum((row) => row.trajectory.index.entries.length + (row.trajectory.index.untimedEntries?.length ?? 0)),
    fileRevisions: sum((row) => row.workspaceProvenance.reduce((total, file) => total + file.revisions.length, 0)), memoryNodes: graph?.nodes.length ?? 0, memoryEdges: graph?.edges.length ?? 0 };
}

function filterMemoryGraph(graph: MemoryGraphSnapshot | undefined, artifacts: ExportArtifact[], executionIds: Set<string>): MemoryGraphSnapshot | undefined {
  if (!graph) return undefined;
  const versions = new Map(artifacts.map((artifact) => [artifact.id, new Set(artifact.versions.map((version) => version.version))]));
  const nodes = graph.nodes.filter((node) => {
    const properties = node.properties as Record<string, unknown>;
    if (typeof properties.artifact_id === "string") return versions.get(properties.artifact_id)?.has(Number(properties.version)) ?? false;
    if (node.labels.includes("Code") && typeof properties.code_id === "string") return executionIds.has(properties.code_id);
    return true;
  });
  const candidates = new Map(nodes.map((node) => [node.id, node]));
  const keep = new Set(nodes.filter((node) => node.labels.includes("ResearchGoal") || typeof node.properties.artifact_id === "string" || executionIds.has(String(node.properties.code_id ?? ""))).map((node) => node.id));
  // Include the provenance ancestors, without walking forward into unrelated historical branches.
  const parents = new Map<string, string[]>();
  for (const edge of graph.edges) if (candidates.has(edge.source) && candidates.has(edge.target)) parents.set(edge.target, [...(parents.get(edge.target) ?? []), edge.source]);
  const pending = [...keep];
  while (pending.length) for (const parent of parents.get(pending.shift()!) ?? []) if (!keep.has(parent)) { keep.add(parent); pending.push(parent); }
  return { nodes: nodes.filter((node) => keep.has(node.id)), edges: graph.edges.filter((edge) => keep.has(edge.source) && keep.has(edge.target)) };
}


/**
 * True when the package proves its source session ran an evolution search.
 *
 * `evolveArtifactName` publishes a run's result as `evolve/<run>/<entrypoint>`,
 * so the presence of such an artifact is the only evidence the package carries;
 * the run records themselves are not in the format. Used to decide whether the
 * import receipt should report the missing searches, rather than reporting it
 * for every package (#1019 review F1).
 */
/** The run entries a package carries for one source session. A malformed
 *  package degrades to "nothing to restore" rather than to a failed import. */
export function packageEvolveRunsFor(payload: unknown, sourceSessionId: string | undefined): unknown[] {
  const container = typeof payload === "object" && payload !== null ? payload as { runs?: unknown } : {};
  const runs = Array.isArray(container.runs) ? container.runs : [];
  return runs.filter((entry) => {
    const run = typeof entry === "object" && entry !== null ? (entry as { run?: unknown }).run : undefined;
    const owner = typeof run === "object" && run !== null ? (run as { sessionId?: unknown }).sessionId : undefined;
    return typeof owner !== "string" || owner === sourceSessionId;
  });
}

/** Whether the package actually carries evolve runs.
 *
 *  Counts the run list itself, not the runs that would restore for one source
 *  session: a package written by this exporter stamps every run with a string
 *  `sessionId`, so the owner-scoped filter in `packageEvolveRunsFor` would
 *  report "carries nothing" for the very package it just produced (#1019). */
export function packagedEvolveRuns(payload: unknown): boolean {
  const container = typeof payload === "object" && payload !== null ? payload as { runs?: unknown } : {};
  return Array.isArray(container.runs) && container.runs.length > 0;
}

/** Whether any carried run has candidates whose source files do not travel.
 *
 *  A candidate's source lives outside the package (`evolve-candidates/<runId>/
 *  <sha256>.py`), so the exporter carries the run record and its event log but
 *  never the source scripts. A run with candidates therefore comes back with
 *  references that cannot be inspected or re-run, and the receipt must say so. */
export function packageCarriesEvolveCandidates(payload: unknown): boolean {
  const container = typeof payload === "object" && payload !== null ? payload as { runs?: unknown } : {};
  const runs = Array.isArray(container.runs) ? container.runs : [];
  return runs.some((entry) => {
    const run = typeof entry === "object" && entry !== null ? (entry as { run?: unknown }).run : undefined;
    const candidates = typeof run === "object" && run !== null ? (run as { candidates?: unknown }).candidates : undefined;
    return typeof candidates === "number" && Number.isInteger(candidates) && candidates > 0;
  });
}

/**
 * Whether the package carries sources for the runs that claim candidates.
 *
 * An array being present is not enough: the exporter always emits
 * `evolve.candidates`, empty included, so a run whose files were pruned or never
 * written shipped "no sources" as if it had shipped them, and the receipt stayed
 * silent about a loss (#1136 review 2). A run that claims candidates needs at
 * least one carried source for the package to count as carrying them.
 */
function packageCarriesEvolveCandidateSources(payload: unknown): boolean {
  const container = typeof payload === "object" && payload !== null ? payload as { candidates?: unknown; runs?: unknown } : {};
  if (!Array.isArray(container.candidates)) return false;
  const carried = new Map<string, number>();
  for (const entry of container.candidates) {
    const source = typeof entry === "object" && entry !== null ? entry as { runId?: unknown } : undefined;
    if (!source || typeof source.runId !== "string") continue;
    carried.set(source.runId, (carried.get(source.runId) ?? 0) + 1);
  }
  const runs = Array.isArray(container.runs) ? container.runs : [];
  return runs.every((entry) => {
    const run = typeof entry === "object" && entry !== null ? (entry as { run?: unknown }).run : undefined;
    const candidates = typeof run === "object" && run !== null ? (run as { candidates?: unknown }).candidates : undefined;
    if (typeof candidates !== "number" || !Number.isInteger(candidates) || candidates <= 0) return true;
    const id = (run as { id?: unknown }).id;
    return typeof id === "string" && (carried.get(id) ?? 0) > 0;
  });
}

function packageEvolveCandidateSourcesFor(payload: unknown, runIds: Set<string>): Array<{ hash: string; objectPath: string; runId: string }> {
  const container = typeof payload === "object" && payload !== null ? payload as { candidates?: unknown } : {};
  if (!Array.isArray(container.candidates)) return [];
  return container.candidates.flatMap((entry) => {
    const source = typeof entry === "object" && entry !== null ? entry as { hash?: unknown; objectPath?: unknown; runId?: unknown } : undefined;
    if (!source || typeof source.runId !== "string" || !runIds.has(source.runId)
      || typeof source.hash !== "string" || typeof source.objectPath !== "string") return [];
    return [{ hash: source.hash, objectPath: source.objectPath, runId: source.runId }];
  });
}

export function packageRanEvolve(artifacts: Array<{ name?: unknown }> | undefined): boolean {
  return (artifacts ?? []).some((artifact) =>
    typeof artifact.name === "string" && artifact.name.startsWith("evolve/"));
}

/** The Idea Tree research a package carries for one source Session. */
export function packagedIdeaResearchFor(payload: unknown, sourceSessionId: string | undefined): unknown[] {
  const container = typeof payload === "object" && payload !== null ? payload as { sessions?: unknown } : {};
  const sessions = Array.isArray(container.sessions) ? container.sessions : [];
  const entry = sessions.find((item) => {
    const session = typeof item === "object" && item !== null ? (item as { sessionId?: unknown }).sessionId : undefined;
    return session === sourceSessionId;
  });
  const items = typeof entry === "object" && entry !== null ? (entry as { items?: unknown }).items : undefined;
  return Array.isArray(items) ? items : [];
}

/**
 * Whether the package itself says its exporter read the engine for this Session.
 *
 * A current package writes an entry even when the Session has no research, so an
 * empty entry and an absent one mean different things. Only the absent case can
 * be a pre-fix package or an unreadable engine, where a frozen `ideaTreeEnabled`
 * run is the only remaining evidence that research may have been lost.
 */
export function packageReadIdeaResearchFor(payload: unknown, sourceSessionId: string | undefined): boolean {
  const container = typeof payload === "object" && payload !== null ? payload as { sessions?: unknown } : {};
  const sessions = Array.isArray(container.sessions) ? container.sessions : [];
  return sessions.some((item) => typeof item === "object" && item !== null
    && (item as { sessionId?: unknown }).sessionId === sourceSessionId);
}

/**
 * Whether the package's own run records prove the source Session ran Idea Tree.
 *
 * A pre-fix package carries no research section at all. `ideaTreeEnabled` is the
 * marker a Run freezes when the agent launched the tree; a research created
 * directly through the API has no such marker, so its loss stays undetectable
 * and is not invented. The marker is used only to decide whether the import
 * receipt should declare the absence.
 */
export function packageRanIdeaResearch(runs: Array<{ settingsSnapshot?: { ideaTreeEnabled?: unknown } }> | undefined): boolean {
  return (runs ?? []).some((run) => run?.settingsSnapshot?.ideaTreeEnabled === true);
}

/** Stable wording so both the export preview and the import receipt agree. */
export const IDEA_RESEARCH_EXPORT_OMISSION = "Idea Tree research could not be read while exporting; the package does not carry it. If this Session has research, it remains at the source.";
export const IDEA_RESEARCH_ACTIVE_OMISSION = "Idea Tree research is still running or pausing; pause it and export again to include its tree. The source Session still has the research.";
export const IDEA_RESEARCH_IMPORT_OMISSION = "This package does not carry Idea Tree research: its tree nodes, candidates, assessments and scores are not restored. Re-run the research at the source, or export again from a version that includes it.";

/**
 * What a restore receives: a parsed package, the file it arrived as, or its bytes.
 *
 * The file form is what a streamed upload produces (#1152 stage 2): the restore reads
 * the objects from the unpacked directory and copies the archive instead of buffering it.
 */
export type ImportedPackageSource = { imported?: ImportedResearchPackage; packageFile?: string; bytes?: Buffer };

export function createResearchSnapshots({ store, evolutionStore, evolveCandidates, memoryGraphClient, memoryGraphEnabled, provenanceRecorder, caseIndex, semanticRecall, ideaResearch, historyMappings }: Ports, sessionHasResearchHistory: (sessionId: string) => Promise<boolean>) {
  const engine = ideaResearch ?? unavailableIdeaResearch;
  const researchPackageProvider = researchPackagePlugin.create().contribution.provider;
  const previewDependencies = new Map<string, Set<string>>();
  const previewRevision = async (projectId: string, sessionId?: string): Promise<string> => {
    if (!store.getProject(projectId)) throw new SessionStoreHttpError("Project not found", 404);
    if (sessionId && store.getSession(sessionId)?.projectId !== projectId) throw new SessionStoreHttpError("Session not found", 404);
    // Track the dependency closure discovered by the necessary preview. Changes
    // to project artifact metadata also invalidate it, so new dependencies are
    // discovered without recursively scanning every unrelated workspace.
    const dependencies = sessionId ? previewDependencies.get(sessionId) : undefined;
    const sessions = store.researchSessions(projectId).filter((session) =>
      (!session.researchSnapshot || session.researchSnapshot.state === "ready") &&
      (!sessionId || session.id === sessionId || dependencies?.has(session.id)));
    const files: Array<[string, string]> = [];
    const inspect = async (path: string): Promise<void> => {
      let info;
      try { info = await lstat(path); }
      catch (error) { if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return; throw error; }
      if (info.isSymbolicLink()) return;
      if (info.isDirectory()) { for (const child of await readdir(path)) await inspect(resolve(path, child)); }
      else if (info.isFile() && isExecutionLedgerPath(path)) {
        // The execution ledger is package content, so it must still be able to
        // invalidate a revision — but its mtime moves when the same bytes are
        // rewritten, which is how a session got stuck at EXPORT_PREVIEW_PENDING
        // (#1018). Hash its content instead: an identical rewrite changes
        // nothing, a real execution change still does.
        files.push([path, `sha256:${sha256(await readFile(path))}`]);
      }
      else if (info.isFile()) files.push([path, `${info.size}:${info.mtimeMs}:${info.ctimeMs}`]);
    };
    for (const session of sessions) {
      for (const path of store.sessionDataPaths(session.id)) await inspect(path);
      for (const agent of [`main:${session.id}`, ...store.listSubagents(session.id).map((child) => `subagent:${child.id}`)])
        await inspect(resolve(store.dataDir, "trajectories", Buffer.from(agent).toString("base64url")));
    }
    // Evolve can progress after the chat completed, with Science Memory off and
    // no new model usage or Artifact. Its own run/event/candidate files are
    // evidence in the exported package and must invalidate cached previews too.
    try {
      const wanted = new Set(sessions.map(session => session.id));
      const runs = (await evolutionStore.listRuns()).filter(run => wanted.has(run.sessionId))
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt)).slice(-MAX_RUNS);
      for (const run of runs) {
        await inspect(evolutionStore.runDirectory(run.id));
        const candidates = evolveCandidates.directory(run.id);
        if (candidates) await inspect(candidates);
      }
    } catch {
      // The exporter already reports unavailable Evolve evidence as an omission.
      // Preserve that degradation and invalidate again when the store recovers.
      files.push(["evolution", "unavailable"]);
    }
    files.sort((a, b) => a[0].localeCompare(b[0]));
    const refs = await RefStore.open(new VersionStore(store.dataDir));
    let heads;
    try { heads = sessions.flatMap((session) => [`main:${session.id}`, ...store.listSubagents(session.id).map((child) => `subagent:${child.id}`)])
      .flatMap((agent) => refs.list(`agents/${encodeURIComponent(agent)}/`)); }
    finally { refs.close(); }
    // Research is package content, so it has to move the revision the preview
    // cache, both export preflight size gates and the export task's stale-revision
    // guard key on. The engine's stat-only `revisions` answer avoids building any
    // tree here. Reachability is part of the digest: an unreachable engine and a
    // readable engine with no research must not collapse to the same marker, or
    // recovery under an unchanged Session would keep serving an unreadable-engine
    // preview (and its false omission). The preview itself never throws for it.
    const research = await Promise.all(sessions.map(async (session) => {
      try {
        const result = await engine.command(session.id, "revisions");
        const items = (Array.isArray(result?.items) ? result.items : []).flatMap((item: {
          active?: unknown; ctimeNs?: unknown; id?: unknown; mtimeNs?: unknown; size?: unknown;
        }) => {
          if (typeof item?.id !== "string" || !item.id) return [];
          // A running research saves its checkpoint every stage. Its stats must
          // not move the revision (that would fail every export started while it
          // runs), but id+active does move when the run settles.
          if (item.active === true) return [{ id: item.id, active: true as const }];
          return [{
            id: item.id, active: false as const,
            size: typeof item.size === "number" && Number.isSafeInteger(item.size) ? item.size : 0,
            mtimeNs: typeof item.mtimeNs === "string" ? item.mtimeNs : String(item.mtimeNs ?? ""),
            ctimeNs: typeof item.ctimeNs === "string" ? item.ctimeNs : String(item.ctimeNs ?? ""),
          }];
        }).sort((left: { id: string }, right: { id: string }) => left.id.localeCompare(right.id));
        return [session.id, { reachable: true as const, items }] as const;
      } catch {
        return [session.id, { reachable: false as const }] as const;
      }
    }));
    return jsonDigest({ project: store.getProject(projectId), sessions, files, heads,
      artifacts: store.listProjectArtifacts(projectId), revisions: sessions.map((session) => [...store.snapshotWorkspaceFileRevisions(session.id)]),
      subagents: sessions.map((session) => store.listSubagents(session.id)),
      shells: sessions.map((session) => store.shellExecutions.revisionSnapshot(session.id)), environments: store.listEnvironmentRevisions(),
      memory: [memoryGraphEnabled(), memoryGraphClient.snapshotRevision(sessions.map((session) => session.id))],
      research });
  };
  // A corrupt copy is not a missing one. The export reports absent objects as
  // omissions so a package is still produced, but an object that is present and does
  // not hash to its address means this installation's evidence is damaged — silently
  // dropping it would hand back a package that looks complete (#1216 review 4).
  const isIntegrityFailure = (error: unknown) => error instanceof Error && error.message === "CAS integrity failure";
  // Reported as a conflict, not a server fault: the request is well formed, the stored
  // evidence under it is not, and the client should say so instead of retrying blindly.
  const integrityRefusal = () => new SessionStoreHttpError(
    "证据包中有对象与其地址不符（CAS integrity failure），导出已中止；请修复存储后重试。", 409);

  const buildResearchPackageInput = async (projectId: string, sessionId?: string, level: "necessary" | "complete" = "necessary", selectedFiles?: Set<string>, cohort?: Set<string>, preview?: PreviewSizing, includeFullTrajectory = true, includeFullMemoryGraph = true, signal: AbortSignal = new AbortController().signal, options: { streamObjects?: boolean } = {}): Promise<ExportInput> => {
    signal.throwIfAborted();
    const previewObjectSizes = preview?.objectSizes;
    const stage = packageStageLogger({ projectId, sessionId, level, mode: previewObjectSizes ? "preview" : "export" });
    const preflightStarted = performance.now();
    const project = store.getProject(projectId);
    if (!project) throw new SessionStoreHttpError("Project not found", 404);
    const availableSessions = store.researchSessions(projectId);
    const sessions = availableSessions.filter((item) => cohort ? cohort.has(item.id) : (!item.researchSnapshot || item.researchSnapshot.state === "ready") && (!sessionId || item.id === sessionId));
    if (sessionId && !sessions.length) throw new SessionStoreHttpError("Session not found", 404);
    const objects = new Map<string, import("@sciencediscovery/research-package").PackageObject | import("@sciencediscovery/research-package").PackageObjectStream>();
    const omissions: string[] = [];
    // A background export streams from the source instead of holding every object:
    // the CAS and the workspace file are read once to name the object and again while
    // the archive is written, so the payload never accumulates in memory.
    const streamObjects = options.streamObjects === true;
    const addObject = async (bytes: Uint8Array, kind: "artifact" | "evidence" | "log" | "other") => {
      const path = sha256(bytes);
      if (!objects.has(path)) objects.set(path, { path, bytes, kind });
      return path;
    };
    const addObjectSource = async (hash: string, kind: "artifact" | "evidence" | "log" | "other") => {
      // Dedupe before anything else: a reference already in the inventory must not be
      // probed again (#1216 F1).
      if (objects.has(hash)) return hash;
      // A lazy source has no read to fail in: check the address now, or the miss would
      // surface inside the writer and fail the whole export instead of becoming an
      // omission like the resident path (#1211 F7). The probe is presence only — the
      // writer streams these bytes anyway, so reading them here would put the largest
      // object of the export in memory for an answer nothing uses (#1216 F1).
      try {
        if (!(await provenanceRecorder.cas.exists(hash))) throw Object.assign(new Error("CAS object not found"), { code: "ENOENT" });
      } catch {
        signal.throwIfAborted();
        omissions.push(`cas:${hash}:unavailable source object`);
        return undefined;
      }
      objects.set(hash, { path: hash, open: () => provenanceRecorder.cas.stream(hash), kind });
      return hash;
    };
    const addFileSource = async (absolutePath: string, kind: "artifact" | "evidence" | "log" | "other") => {
      const digest = createHash("sha256");
      for await (const chunk of createReadStream(absolutePath)) digest.update(chunk as Buffer);
      const path = digest.digest("hex");
      if (!objects.has(path)) objects.set(path, { path, open: () => createReadStream(absolutePath) as AsyncIterable<Uint8Array>, kind });
      return path;
    };
    const addPreviewObject = (path: string, size: number, kind: "artifact" | "evidence" | "log", hint = "") => {
      previewObjectSizes!.set(path, size);
      objects.set(path, { path, bytes: new Uint8Array(), kind });
      // Keep the most telling name/media type seen for this address; the selection is
      // not final yet, so the classification itself waits for the retained set.
      if (hint) {
        const previous = preview!.payloadHints.get(path);
        if (!previous || (!payloadCompressesAsText(hint) && payloadCompressesAsText(previous))) preview!.payloadHints.set(path, hint);
      }
      return path;
    };
    // Only the complete profile carries Idea Tree research. The engine owns the
    // records: the stat-only `revisions` answer names each research and says
    // whether a run is still driving it, and only settled research costs a `get`
    // for its tree. `list` is deliberately not used here — it builds and
    // serialises every tree, which would duplicate the whole export payload for
    // research that is skipped anyway. A service that cannot be read costs the
    // research, not the export — and says so, unlike the silent loss #1542
    // reported. A Session with no research adds no line.
    const packagedIdeaResearch: PackageIdeaResearch["sessions"] = [];
    if (level === "complete") {
      for (const session of sessions) {
        signal.throwIfAborted();
        try {
          const revisions = await engine.command(session.id, "revisions");
          const seen = new Set<string>();
          const identifiers = (Array.isArray(revisions?.items) ? revisions.items : [])
            .flatMap((item: { active?: unknown; id?: unknown }) => typeof item?.id === "string" && item.id
              ? [{ id: item.id, active: item.active === true }] : [])
            .filter((item: { id: string }) => {
              if (seen.has(item.id)) return false;
              seen.add(item.id);
              return true;
            });
          const items: PackageIdeaResearchItem[] = [];
          for (const { id: researchId, active } of identifiers) {
            // An active research is still writing. The preview revision below
            // fingerprints it by id+active only, so its saves do not move the
            // revision; the export must exclude the changing tree for the same
            // reason, and declare it instead of shipping a half-written snapshot.
            if (active) {
              if (!omissions.includes(IDEA_RESEARCH_ACTIVE_OMISSION)) omissions.push(IDEA_RESEARCH_ACTIVE_OMISSION);
              continue;
            }
            // `includeMaterials` is the only opt-in: the package needs the supplied
            // source text, while list/frames/live clients keep the small answer.
            const view = await engine.command(session.id, "get", { researchId, includeMaterials: true }) as PackageIdeaResearchItem;
            if (!view?.research || !Array.isArray(view.graph?.nodes)) {
              throw new Error(`research ${researchId} returned no tree`);
            }
            // A persisted `running`/`pausing` record that is no longer in the
            // live registry (an orphan before reconciliation) is not shipped
            // either; the active marker is the primary, this is the guard.
            if (view.research.status === "running" || view.research.status === "pausing") {
              if (!omissions.includes(IDEA_RESEARCH_ACTIVE_OMISSION)) omissions.push(IDEA_RESEARCH_ACTIVE_OMISSION);
              continue;
            }
            items.push(view);
          }
          // Present even when empty: the import must be able to tell "this
          // exporter read the engine and found nothing" from a pre-fix package
          // that has no section at all (the false-positive omission the tester
          // found on an `ideaTreeEnabled` run with no research).
          packagedIdeaResearch.push({ sessionId: session.id, items });
        } catch {
          if (!omissions.includes(IDEA_RESEARCH_EXPORT_OMISSION)) omissions.push(IDEA_RESEARCH_EXPORT_OMISSION);
          // The revision read is the reachability probe: when it succeeded but
          // revisions/get failed, the revision is stable and unchanged, so
          // caching this partial read would keep the false omission after a
          // transient recovers. When the engine itself is unreadable, the
          // revision already carries the empty marker (recovery moves it), so
          // the omission is safe to cache and repeated polls do not re-export.
          if (preview) {
            try { await engine.command(session.id, "revisions"); preview.researchUnreadable = true; }
            catch { /* an unavailable engine is already represented by the revision marker */ }
          }
        }
      }
    }
    const scopedSessionIds = new Set(sessions.map((session) => session.id));
    const availableArtifacts = store.listProjectArtifacts(projectId).map((artifact) => ({ ...artifact, versions: store.listProjectArtifactVersions(projectId, artifact.id) }));
    const scopedArtifacts = availableArtifacts.flatMap((artifact) => {
      const versions = artifact.versions.filter((version) => scopedSessionIds.has(version.sessionId));
      return versions.length ? [{ ...artifact, currentVersion: Math.max(...versions.map((version) => version.version)), versions }] : [];
    });
    let necessaryVersionIds = latestArtifactClosure(availableArtifacts, scopedArtifacts);
    {
      // A validation may cite an older artifact that is not declared as an input version.
      // Follow those evidence links as well, so retained conclusions never lose their sources.
      // Both levels follow them: complete must carry every version the necessary closure
      // reaches, or the two cards could be ordered the wrong way (#1629).
      const histories = new Map<string, Promise<PackageHistory>>();
      const reviews = new Map<string, ReturnType<typeof store.listArtifactReviews>>();
      const pending = [...necessaryVersionIds], visited = new Set<string>();
      const versions = new Map(availableArtifacts.flatMap((artifact) => artifact.versions.map((version) => [version.id, version] as const)));
      while (pending.length) {
        const versionId = pending.shift()!;
        if (visited.has(versionId)) continue;
        visited.add(versionId);
        const version = versions.get(versionId);
        if (!version) continue;
        if (!histories.has(version.sessionId)) histories.set(version.sessionId, exportHistory(store, version.sessionId));
        if (!reviews.has(version.sessionId)) reviews.set(version.sessionId, store.listArtifactReviews(version.sessionId));
        const [history, assessments] = await Promise.all([histories.get(version.sessionId)!, reviews.get(version.sessionId)!]);
        const review = assessments.filter((item) => item.artifactVersionId === version.id && item.status === "completed").toSorted((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1);
        if (!review) continue;
        const claims = new Set((history.claims ?? []).filter((claim) => claim.reviewRunId === review.id).map((claim) => claim.id));
        const evidence = new Set((history.evidenceLinks ?? []).filter((link) => claims.has(link.claimId)).map((link) => link.evidenceItemId));
        const sources = (history.evidenceItems ?? []).flatMap((item) => {
          if (!evidence.has(item.id) || item.origin.kind !== "artifact") return [];
          const origin = item.origin;
          const dependency = availableArtifacts.find((artifact) => artifact.id === origin.artifactId)?.versions.find((candidate) => candidate.version === origin.artifactVersion);
          if (!dependency) { omissions.push(`artifact:${origin.artifactId}:validation evidence version ${origin.artifactVersion} is unavailable`); return []; }
          return [dependency.id];
        });
        const expanded = latestArtifactClosure(availableArtifacts, scopedArtifacts, [...necessaryVersionIds, ...sources]);
        for (const id of expanded) if (!necessaryVersionIds.has(id)) pending.push(id);
        necessaryVersionIds = expanded;
      }
    }
    // A complete package carries every in-scope version, while necessary keeps only the
    // traceable closure. The union matters when a dependent version lives in another
    // session: the necessary export pulls that source session in, so a complete export
    // that skipped the version could be smaller than necessary — which is the ordering
    // the dialog's two cards promise (#1629).
    const selectedVersionIds = level === "complete"
      ? new Set([...scopedArtifacts.flatMap((artifact) => artifact.versions.map((version) => version.id)), ...necessaryVersionIds])
      : necessaryVersionIds;
    const artifacts = availableArtifacts.flatMap((artifact) => {
      const versions = artifact.versions.filter((version) => selectedVersionIds.has(version.id));
      if (!versions.length) return [];
      for (const version of versions) {
        if (!sessions.some((session) => session.id === version.sessionId)) {
          const owner = availableSessions.find((session) => session.id === version.sessionId && (!session.researchSnapshot || session.researchSnapshot.state === "ready"));
          if (owner) sessions.push(owner);
          else omissions.push(`artifact:${version.id}:source session is unavailable`);
        }
        for (const input of version.inputArtifactVersionIds) if (!selectedVersionIds.has(input)) omissions.push(`artifact:${version.id}:input version ${input} is unavailable`);
      }
      return [{ ...artifact, currentVersion: Math.max(...versions.map((version) => version.version)), versions }];
    });
    stage("enumerate", preflightStarted, { sessions: sessions.length, artifacts: artifacts.length });
    const sessionRecords: ExportSessionRecord[] = [];
    const trajectoryViews = new Map<string, Awaited<ReturnType<typeof sessionTrajectory>>>();
    const hydrateTrajectory = async (record: ExportSessionRecord, entries: TrajectoryEntry[], summarize: false | "necessary" | "complete" = false) => {
      const view = trajectoryViews.get(record.session.id)!;
      const details: TrajectoryDetail[] = [];
      // The exported index and the details must stay 1:1: the importer rejects a
      // package otherwise (`validatePackageTrajectory` requires
      // `details.length === entries.length`), so an entry whose record cannot be
      // read is dropped from the index as well as from the details (#1083).
      const retained = new Set<string>();
      const unreadable: string[] = [];
      let counted = 0;
      // The measured length of every kept detail, in order. The preview turns these
      // into the member layout the writer would produce, so its numbers describe the
      // same package without ever holding the details.
      const detailSizes: number[] = [];
      // Keyed by walk shape as well as session: the summarized walk and the full
      // one measure different byte counts, so replaying across them would
      // under-count `estimatedBytes`. Only the two `complete` full-trajectory
      // profiles share a key, which is exactly the pair this cache exists for.
      const sizingKey = `${summarize === "complete" ? "complete-summary" : summarize ? "summary" : "full"}:${record.session.id}`;
      const replayed = preview ? preview.trajectorySizing?.get(sizingKey) : undefined;
      if (replayed) {
        // This revision's closure was already walked for another profile with the
        // same shape. Replaying the recorded numbers reproduces `estimatedBytes`
        // exactly, including the comma accounting that depends on entry order.
        for (const item of replayed) {
          if ("unreadable" in item) { unreadable.push(item.unreadable); continue; }
          retained.add(item.id);
          if (!preview) continue;
          detailSizes.push(item.bytes);
          counted += 1;
          for (const hash of item.hashes) preview.hashes.add(hash);
          for (const [key, ref] of item.refs) preview.refs.set(key, ref);
          if (item.sample) appendSampleChunks(preview.recordSamples, item.sample);
        }
      } else {
        const measured: TrajectorySizingEntry[] = [];
        for (const entry of entries) {
          signal.throwIfAborted();
          let message: string | undefined;
          const detail = await readTrajectoryDetail(view, entry, record.session.id, (text) => {
            // Every walk reports what it could not read, preview or export, replayed
            // or not: an entry silently dropped from the index with no omission is
            // the loss #1083 fixed.
            message = text;
            unreadable.push(text);
          }, signal);
          if (!detail) {
            if (message) measured.push({ unreadable: message });
            continue;
          }
          retained.add(entry.id);
          if (preview) {
            const kept = summarize ? summarizedTrajectoryDetail(detail, summarize) : detail;
            // The records skeleton keeps the pointers only; the detail itself becomes
            // a member. Retain compact refs and weak size memo entries, never details.
            const bytes = jsonByteLength(kept, preview.jsonSizes);
            const hashes = [...casHashes(kept, preview.casVisited)];
            const refs: Array<[string, ObjectRef]> = [...versionRefs(kept, preview.refsVisited)]
              .map((ref): [string, ObjectRef] => [`${ref.pool}:${ref.digest}`, ref]);
            detailSizes.push(bytes);
            counted += 1;
            for (const hash of hashes) preview.hashes.add(hash);
            for (const [key, ref] of refs) preview.refs.set(key, ref);
            // Bounded JSON text of what these bytes look like, so the download estimate
            // can measure their gzip ratio instead of assuming it (#1347). Only the
            // text is kept — never the detail object — so the sample cannot retain a
            // trajectory in memory and cannot grow past the budget.
            const sampleStart = preview.recordSamples.text.length;
            appendJsonTextSample(preview.recordSamples, kept, RECORD_SAMPLE_BYTES);
            const sample = preview.recordSamples.text.slice(sampleStart);
            measured.push({ bytes, hashes, id: entry.id, refs, sample });
            if (counted % 32 === 0) await setImmediate();
          } else details.push(detail);
        }
        if (preview) preview.trajectorySizing?.set(sizingKey, measured);
      }
      // Bound the receipt: a session whose trajectory store is unavailable would
      // otherwise add one line per entry to both the package and the preview.
      for (const message of unreadable.slice(0, TRAJECTORY_OMISSION_LIMIT)) omissions.push(message);
      if (unreadable.length > TRAJECTORY_OMISSION_LIMIT) {
        omissions.push(`trajectory:${record.session.id}:${unreadable.length - TRAJECTORY_OMISSION_LIMIT} more entries could not be read; the entries listed above are only the first few.`);
      }
      // A preview keeps no details but still has to describe the package the same
      // selection would write: the record carries one pointer per member the writer
      // would emit, and the member payloads are booked by size for the estimators.
      const memberSizes = preview ? trajectoryMemberSizes(detailSizes) : [];
      if (preview && memberSizes.length) preview.trajectoryMemberBytes.push(...memberSizes);
      return { ...record.trajectory, index: filterTrajectoryIndex(record.trajectory.index, retained), details,
        ...(preview && memberSizes.length ? { detailsPaths: memberSizes.map(() => TRAJECTORY_MEMBER_PLACEHOLDER) } : {}) };
    };
    const recordsStarted = performance.now();
    let trajectoryMs = 0;
    for (const session of sessions) {
      signal.throwIfAborted();
      const messages = await store.readMessages(session.id);
      const runs = await store.listSessionRuns(session.id);
      const workspaceFiles = await (preview?.workspaceListings
        ? previewWorkspaceListing(preview.workspaceListings, store, session.id, () => { if (preview) preview.workspaceMutated = true; })
        : listWorkspaceFiles(store, session.id, true));
      const workspace = [];
      const workspaceProvenance = [];
      for (const file of workspaceFiles) {
        const provenance = store.getWorkspaceFileProvenance(session.id, file.path);
        if (provenance) workspaceProvenance.push(provenance);
        // A size preview needs metadata, not every workspace payload or its checksum.
        // When the file has a provenance revision the address is already known, so the
        // preview can name the object the writer will emit. A file with no revision has
        // no address yet — the exporter hashes it as it copies — so it contributes its
        // size without inventing an identity: a preview that names an address no export
        // can write counts an entry the archive never carries (#1216 review 4).
        const revision = provenance?.currentRevision;
        const known = revision?.contentHash;
        let objectPath = "";
        if (previewObjectSizes) {
          if (known) {
            addPreviewObject(known, file.size, "evidence", file.path);
            objectPath = known;
          } else preview!.unpinnedObjectBytes.push(file.size);
        }
        workspace.push({ ...file, objectPath });
      }
      const validations = {
        artifactReviews: await store.listArtifactReviews(session.id),
        reviews: await store.listReviews(session.id),
        reviewerAuditTasks: await store.listReviewerAuditTasks(session.id),
        reviewFeedback: await store.listReviewFeedback(session.id),
      };
      const history = await exportHistory(store, session.id);
      // `necessary` discards the streams at selection time and only needs their
      // count for the receipt. Materialising every event first made a 189 KB
      // package pay for the full run history twice (#1365); complete keeps them.
      const runEvents = level === "complete"
        ? await Promise.all(runs.map(async (run) => ({ runId: run.id, streams: await store.exportRunStreams(session.id, run.id) })))
        : undefined;
      const trajectoryStarted = performance.now();
      const view = await sessionTrajectory(store, session.id, signal);
      trajectoryMs += performance.now() - trajectoryStarted;
      // The necessary receipt needs the count the discarded streams would have
      // had. The trajectory walk already read every stream, so reuse its counts;
      // only streams it did not open — an archived Run, or an orphaned tool
      // stream — need the lightweight counter. This keeps the count identical to
      // what `complete` materialises without parsing those events.
      const runEventCount = level === "complete" ? undefined : (await Promise.all(runs.map(async (run) => {
        const seen = view.visitedStreams.get(run.id);
        return (view.eventCounts.get(run.id) ?? 0) + await store.countRunStreamEvents(session.id, run.id, seen);
      }))).reduce((total, count) => total + count, 0);
      stage("trajectory", trajectoryStarted, { sessionId: session.id, runs: runs.length,
        events: runEvents ? runEvents.reduce((total, run) => total + run.streams.reduce((count, stream) => count + stream.events.length, 0), 0) : runEventCount });
      trajectoryViews.set(session.id, view);
      const trajectory: PackageTrajectory = { index: view.index, details: [], runIds: runs.map((run) => run.id) };
      sessionRecords.push({
        ...history, session: { ...session, settingsOverrides: undefined }, messages, runs,
        artifactAnnotations: store.listArtifactAnnotations(session.id),
        ...(runEvents ? { runEvents } : {}), ...(runEventCount !== undefined ? { runEventCount } : {}), trajectory, workspace, workspaceProvenance, validations,
      });
    }
    stage("records", recordsStarted, { sessions: sessions.length, trajectoryMs: Math.round(trajectoryMs * 10) / 10 });
    const artifactObjectPaths = new Map<string, string>();
    for (const artifact of artifacts) {
      for (const version of artifact.versions) {
        try {
          const artifactPath = previewObjectSizes
            ? addPreviewObject(version.content.hash, version.content.size, "artifact", version.mediaType)
            : streamObjects ? await addObjectSource(version.content.hash, "artifact")
              : await addObject(await provenanceRecorder.cas.read(version.content.hash), "artifact");
          // A missing lazy source already recorded its omission; the version then keeps
          // no objectPath rather than pointing at an address the package will not carry.
          if (artifactPath) artifactObjectPaths.set(version.id, artifactPath);
        } catch (error) {
          if (isIntegrityFailure(error)) throw integrityRefusal();
          omissions.push(`artifact:${version.id}:${error instanceof Error ? error.message : "unreadable"}`);
        }
      }
    }
    const packagedArtifacts = artifacts.map((artifact) => ({
      ...artifact,
      versions: artifact.versions.map((version) => ({ ...version, objectPath: artifactObjectPaths.get(version.id) })),
    }));
    let memoryGraph: MemoryGraphSnapshot | undefined;
    if (memoryGraphEnabled()) {
      try { memoryGraph = await memoryGraphClient.exportSnapshot(sessions.map((session) => session.id)); }
      catch { omissions.push("Scientific memory could not be exported because the memory graph service is unavailable."); }
    }
    // Evolve runs are part of the session's content, not derived data: without
    // them an imported session shows the candidate files with no search behind
    // them (#1019). A broken run store must not abort an export, so it costs the
    // runs only — the same way an unavailable memory graph costs the graph.
    let evolveRuns: Awaited<ReturnType<typeof exportEvolveRuns>> = { runs: [], truncated: 0, omissions: [] };
    try {
      evolveRuns = await exportEvolveRuns(evolutionStore, sessions.map((session) => session.id));
    } catch {
      omissions.push("Evolution (evolve) search runs could not be read while exporting; the package does not carry them.");
    }
    if (evolveRuns.truncated > 0) {
      omissions.push(`Evolution (evolve) search runs were capped at ${MAX_RUNS}: ${evolveRuns.truncated} older runs are not carried.`);
    }
    omissions.push(...evolveRuns.omissions);
    let packagedHistoryMappings: HistoryMapping[] = [];
    if (historyMappings) {
      try {
        await historyMappings.load();
        const seen = new Set<string>();
        for (const session of sessions) {
          const scopeId = researchScopeId(store, session.id);
          if (!scopeId || seen.has(scopeId)) continue;
          seen.add(scopeId);
          packagedHistoryMappings.push(...historyMappings.snapshot(scopeId));
        }
      } catch {
        omissions.push("History mappings could not be read while exporting; imported sessions will not restore sequence or structure citations.");
      }
    }
    const evolveCandidateSources: Array<{ hash: string; objectPath: string; runId: string }> = [];
    for (const { run } of evolveRuns.runs) {
      try {
        const listed = await evolveCandidates.list(run.id);
        // The run says it produced candidates, so an empty list means the files
        // are gone (pruned, unreadable, or a digest that no longer matches its
        // name) rather than that there is nothing to carry. Say so here, where
        // the reason is still known, instead of leaving the receipt to guess
        // from an empty array (#1136 review 2).
        if (!listed.length && run.candidates > 0) {
          omissions.push(`evolve:${run.id}:candidate source files are no longer on disk; this run's ${run.candidates} candidate(s) are carried as references without their source.`);
        }
        for (const candidate of listed) {
          const bytes = Buffer.from(candidate.source, "utf8");
          const objectPath = previewObjectSizes
            ? addPreviewObject(sha256(bytes), bytes.byteLength, "log", "text/plain")
            : await addObject(bytes, "log");
          evolveCandidateSources.push({ hash: candidate.hash, objectPath, runId: run.id });
        }
      } catch {
        omissions.push(`evolve:${run.id}:candidate source files could not be read while exporting.`);
      }
    }
    const inheritedMemorySummary = sessions.map((session) => session.researchSnapshot?.scientificMemorySummary).find((summary): summary is ScientificMemorySummary => Boolean(summary));
    const availableMemoryGraph = memoryGraph?.nodes.length === 0 && inheritedMemorySummary ? undefined : memoryGraph;

    const artifactVersionIds = idSet(packagedArtifacts.flatMap((artifact) => artifact.versions.map((version) => version.id)));
    // Complete session exports can omit another session's evidence. Preserve the
    // chosen boundary and make this loss visible before the user downloads it.
    for (const artifact of packagedArtifacts) {
      if (artifact.originMeta?.kind !== RESEARCH_CASE_FORMAT) continue;
      for (const version of artifact.versions) {
        if (version.inputArtifactVersionIds.some((id) => !artifactVersionIds.has(id))) {
          omissions.push(`research-case:${version.id}:缺少引用的产物版本，导入后此案例无法参与检索。请一并导出来源会话。`);
        }
      }
    }
    const selectedArtifacts = packagedArtifacts.map((artifact) => ({ ...artifact, versions: artifact.versions.map((version) => ({ ...version,
      ...(level === "necessary" && version.baseVersionId && !artifactVersionIds.has(version.baseVersionId) ? { baseVersionId: undefined } : {}),
    })) }));
    packagedHistoryMappings = packagedHistoryMappingsForExport(packagedHistoryMappings, selectedArtifacts);
    const selectedSessionRecords: ExportSessionRecord[] = [];
    for (const record of sessionRecords) {
      const filterFiles = (paths: Set<string>) => ({ workspace: record.workspace.filter((file) => paths.has(file.path)), workspaceProvenance: record.workspaceProvenance.filter((file) => paths.has(file.file.path)) });
      if (level === "complete") {
        const allEntries = exportedTrajectoryEntries(record.trajectory.index);
        // The complete default is a real superset of necessary: it summarizes every
        // entry instead of emptying the index, so a package exported as complete from
        // an imported necessary session still carries the evidence it was given
        // (#1629). Only the full-trajectory switch adds the raw details and streams.
        const hydrated = await hydrateTrajectory(record, allEntries, includeFullTrajectory ? false : "complete");
        // The full switch keeps the raw records; the default summarized export writes
        // one summary object per entry, the same bytes the preview measured.
        const completeTrajectory = includeFullTrajectory ? hydrated
          : { ...hydrated, details: hydrated.details.map((detail) => summarizedTrajectoryDetail(detail, "complete")) };
        selectedSessionRecords.push({ ...record, ...filterFiles(selectedFiles ?? new Set(record.workspace.map((file) => file.path))),
          trajectory: completeTrajectory });
        continue;
      }
      const localVersions = selectedArtifacts.flatMap((artifact) => artifact.versions.filter((version) => version.sessionId === record.session.id));
      const executionIds = new Set(localVersions.flatMap((version) => version.executionRunIds));
      const turnIds = new Set(localVersions.flatMap((version) => version.turnId ? [version.turnId] : []));
      const latestRun = record.runs.filter((run) => run.status === "completed").toSorted((a, b) => a.createdAt.localeCompare(b.createdAt) || a.queueOrder - b.queueOrder).at(-1);
      if (latestRun) turnIds.add(latestRun.id);
      const latestExecution = (record.executionRuns ?? []).filter((run) => run.status === "succeeded").toSorted((a, b) => a.finishedAt.localeCompare(b.finishedAt)).at(-1);
      if (latestExecution) { executionIds.add(latestExecution.id); turnIds.add(latestExecution.turnId); }
      const relevantPaths = new Set(localVersions.flatMap((version) => version.sourcePath ? [version.sourcePath] : []));
      for (const file of record.workspaceProvenance) {
        const revision = file.currentRevision;
        if (revision.origin === "upload" || revision.artifactVersionIds.some((id) => artifactVersionIds.has(id)) || revision.runId && turnIds.has(revision.runId) || revision.executionRunId && executionIds.has(revision.executionRunId)) relevantPaths.add(file.file.path);
      }
      for (const run of record.executionRuns ?? []) if (executionIds.has(run.id)) for (const path of [...run.createdFiles, ...run.modifiedFiles]) relevantPaths.add(path);
      // Ordinary scripts/JSON are selected by provenance, never excluded simply by extension.
      const workspacePaths = selectedFiles ?? relevantPaths;
      const selectedWorkspace = filterFiles(workspacePaths);
      const workspaceProvenance = selectedWorkspace.workspaceProvenance.map((file) => {
        const currentRevision = { ...file.currentRevision, parentRevisionId: undefined, artifactVersionIds: file.currentRevision.artifactVersionIds.filter((id) => artifactVersionIds.has(id)) };
        if (currentRevision.executionRunId) executionIds.add(currentRevision.executionRunId);
        if (currentRevision.runId) turnIds.add(currentRevision.runId);
        return { ...file, currentRevision, revisions: [currentRevision], artifacts: file.artifacts.filter((link) => artifactVersionIds.has(link.versionId)), lineage: [] };
      });
      const lastReviews = new Map<string, ArtifactReviewRun>();
      for (const review of record.validations.artifactReviews.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))) {
        if (review.artifactVersionId && artifactVersionIds.has(review.artifactVersionId) && review.status === "completed") lastReviews.set(review.artifactVersionId, review);
      }
      const reviews = record.validations.reviews.filter((review) => turnIds.has(review.turnId));
      const validations = { artifactReviews: [...lastReviews.values()], reviews, reviewerAuditTasks: [], reviewFeedback: [] };
      const reviewIds = new Set([...reviews, ...validations.artifactReviews].map((review) => review.id));
      for (const claim of record.claims ?? []) if (reviewIds.has(claim.reviewRunId)) turnIds.add(claim.turnId);
      const evidenceIds = new Set((record.evidenceLinks ?? []).filter((link) => (record.claims ?? []).some((claim) => claim.id === link.claimId && reviewIds.has(claim.reviewRunId))).map((link) => link.evidenceItemId));
      for (const item of record.evidenceItems ?? []) if (evidenceIds.has(item.id)) {
        turnIds.add(item.turnId);
        if (item.origin.kind === "execution") executionIds.add(item.origin.executionRunId);
      }
      for (const run of record.executionRuns ?? []) if (executionIds.has(run.id)) turnIds.add(run.turnId);
      const runs = record.runs.filter((run) => turnIds.has(run.id));
      const runIds = new Set(runs.map((run) => run.id));
      const history = necessaryHistory(record, turnIds, executionIds, reviewIds);
      const agentIds = new Set([`main:${record.session.id}`, ...(history.subagents ?? []).map((child) => `subagent:${child.id}`)]);
      const selectedEntries = necessaryTrajectoryEntries(record.trajectory, runIds).filter(entry => agentIds.has(entry.agentId));
      const trajectory = trimTrajectory(await hydrateTrajectory(record, selectedEntries, "necessary"), runIds);
      trajectory.index.agents = trajectory.index.agents.filter((agent) => agentIds.has(agent.id));
      trajectory.index.entries = trajectory.index.entries.filter((entry) => agentIds.has(entry.agentId));
      trajectory.index.untimedEntries = trajectory.index.untimedEntries?.filter((entry) => agentIds.has(entry.agentId));
      trajectory.index.historicalEntries = trajectory.index.untimedEntries;
      trajectory.details = trajectory.details.filter((detail) => agentIds.has(detail.entry.agentId));
      // The count is a builder-side measurement, not package content: never let it
      // change records.json or the package checksum.
      const { runEventCount: _runEventCount, ...exportedRecord } = record;
      selectedSessionRecords.push({ ...exportedRecord, ...history, runs, workspace: selectedWorkspace.workspace, workspaceProvenance, validations, runEvents: [], trajectory });
    }
    // Read retained workspace payload bytes only after selection: a deselected
    // file is never read or hashed, and each retained file is read exactly once.
    if (!previewObjectSizes) {
      for (const record of selectedSessionRecords) {
        const retained: typeof record.workspace = [];
        for (const file of record.workspace) {
          try {
            const absolute = resolveWorkspaceFile(store.workspacePath(record.session.id), file.path);
            file.objectPath = streamObjects ? await addFileSource(absolute, "evidence")
              : await addObject(await readFile(absolute), "evidence");
            retained.push(file);
          } catch (error) {
            if (isIntegrityFailure(error)) throw integrityRefusal();
            omissions.push(`workspace:${record.session.id}:${file.path}:${error instanceof Error ? error.message : "unreadable"}`);
          }
        }
        record.workspace = retained;
      }
    }
    const summarizeStarted = performance.now();
    // The traceable graph is the default for both profiles: complete keeps the graph
    // necessary carries and only the explicit full-memory switch replaces it with the
    // raw snapshot (#1629). Filtering over the selected artifacts and executions means
    // complete's graph is a superset of necessary's, never a pair of counts.
    const graphExecutionIds = new Set(selectedSessionRecords.flatMap((record) => (record.executionRuns ?? []).map((run) => run.id)));
    const filteredMemoryGraph = level === "complete" && includeFullMemoryGraph
      ? availableMemoryGraph
      : filterMemoryGraph(availableMemoryGraph, selectedArtifacts, graphExecutionIds);
    const packageMemoryGraph = filteredMemoryGraph;
    // Without any graph the inherited summary is still the only memory the source can
    // describe; it is a fallback, not the default complete contents.
    const memoryGraphSummary = packageMemoryGraph ? undefined : inheritedMemorySummary;
    if (level === "complete" && !includeFullMemoryGraph) {
      if (packageMemoryGraph) omissions.push("科学记忆保留可溯源节点与关系；未关联的历史节点和关系未包含在本包中。");
      else if (memoryGraphSummary) omissions.push("科学记忆以摘要形式保留；完整科学记忆节点和关系未包含在本包中。");
    }
    if (level === "complete" && includeFullMemoryGraph && !filteredMemoryGraph && inheritedMemorySummary) omissions.push("来源只有科学记忆摘要，无法从摘要恢复完整节点和关系。");
    const included = countExport(selectedSessionRecords, selectedArtifacts, packageMemoryGraph);
    const totalArtifacts = level === "complete" ? packagedArtifacts : scopedArtifacts;
    const total = countExport(sessionRecords, totalArtifacts, availableMemoryGraph);
    if (memoryGraphSummary) { total.memoryNodes = memoryGraphSummary.nodeCount; total.memoryEdges = memoryGraphSummary.relationshipCount; }
    const omitted = Object.fromEntries(Object.entries(total).map(([key, value]) => [key, Math.max(0, value - included[key as keyof ResearchPackageCounts])])) as unknown as ResearchPackageCounts;
    const inheritedLimitations = sessions.some((session) => session.researchSnapshot?.exportLevel === "necessary" || session.researchSnapshot?.historyLimited);
    const fullHistory = level === "complete" && !inheritedLimitations;
    const exportProfile: ResearchPackageExportProfile = { level, included, omitted, capabilities: {
      historicalVersions: fullHistory, fullTrajectory: fullHistory && includeFullTrajectory, fullExecutionHistory: fullHistory, fullMemoryGraph: fullHistory && includeFullMemoryGraph && Boolean(packageMemoryGraph), continuation: true,
    } };
    const countLabels: Record<keyof ResearchPackageCounts, string> = { sessions: "会话", messages: "消息", artifacts: "产物", artifactVersions: "产物版本", workspaceFiles: "工作区文件", executionRuns: "执行记录", runs: "任务", runEvents: "原始运行事件", trajectoryEvents: "轨迹事件", fileRevisions: "文件修订", memoryNodes: "科学记忆节点", memoryEdges: "科学记忆关系" };
    for (const [kind, count] of Object.entries(omitted)) if (count) omissions.push(`导出范围省略${countLabels[kind as keyof ResearchPackageCounts]}：${count}。`);
    if (inheritedLimitations) omissions.push("来源包含必要导入的研究记录；完整导出仅包含当前已有内容，无法补回原包省略的历史。");
    if (level === "necessary") omissions.push("必要导出保留当前结果及依赖证据；不包含完整历史版本、思考分片和原始事件流。直接溯源引用的执行代码和日志保留原文，其余历史执行默认不带。继续研究仅复制本包已有内容。");
    const usedEnvironments = new Set(selectedSessionRecords.flatMap((record) => [...(record.executionRuns ?? []), ...(record.shellExecutions ?? []).flatMap((row) => row.result ? [row.result] : [])].flatMap((run) => run.environmentRevisionId ? [run.environmentRevisionId] : [])));
    const environmentRevisions = store.listEnvironmentRevisions().filter((revision) => usedEnvironments.has(revision.id));
    stage("summarize", summarizeStarted, { includedEvents: included.runEvents, omittedEvents: omitted.runEvents, environmentRevisions: environmentRevisions.length });
    const sizingStarted = performance.now();
    // A workspace file whose current revision has no `contentHash` has no address in a
    // preview: its bytes are already booked in `unpinnedObjectBytes`, and the export
    // hashes it while it copies, so the package does carry it. An empty address must
    // never reach the CAS work set — looking `""` up throws and would report
    // `cas::unavailable source object`, a loss the package does not have (#1543).
    const needed = new Set([
      ...selectedSessionRecords.flatMap((record) => record.workspace.flatMap((file) => file.objectPath ? [file.objectPath] : [])),
      ...selectedArtifacts.flatMap((artifact) => artifact.versions.flatMap((version) => version.objectPath ? [version.objectPath] : [])),
      ...evolveCandidateSources.flatMap((source) => source.objectPath ? [source.objectPath] : []),
      ...casHashes({ sessionRecords: selectedSessionRecords, environmentRevisions, memoryGraph: packageMemoryGraph }),
      ...(preview?.hashes ?? []),
    ]);
    for (const hash of objects.keys()) if (!needed.has(hash)) objects.delete(hash);
    for (const hash of needed) {
      signal.throwIfAborted();
      if (objects.has(hash)) continue;
      try {
        if (previewObjectSizes) {
          // A preview needs the length, not the payload: `stream()` hashes the
          // whole object before its first byte and hashes it again while copying
          // (#1365). The writer still verifies every object it copies.
          // `undefined` means missing or layouts disagree; a verified read answers
          // the latter with the same intact copy the writer would choose.
          const storedSize = await provenanceRecorder.cas.storedSize(hash);
          const size = storedSize ?? (await provenanceRecorder.cas.read(hash)).byteLength;
          addPreviewObject(hash, size, "log");
        } else if (streamObjects) await addObjectSource(hash, "log");
        else await addObject(await provenanceRecorder.cas.read(hash), "log");
      }
      catch (error) {
        if (isIntegrityFailure(error)) throw integrityRefusal();
        signal.throwIfAborted();
        omissions.push(`cas:${hash}:unavailable source object`);
      }
    }
    const versions = new VersionStore(store.dataDir);
    const versionObjects = new Map<string, ReturnType<typeof versionRefs>[number]>();
    const pending = [...versionRefs(selectedSessionRecords), ...(preview?.refs.values() ?? [])];
    while (pending.length) {
      signal.throwIfAborted();
      const ref = pending.shift()!;
      const key = `${ref.pool}:${ref.digest}`;
      if (versionObjects.has(key)) continue;
      versionObjects.set(key, ref);
      try {
        // A JSON object is read anyway: its nested refs are discovered by parsing it. Anything
        // else only contributes a byte count, which its reference already carries — so the preview
        // asks for the stored size instead of reading and verifying the whole object (#1140 §7.6).
        if (previewObjectSizes && !ref.mediaType.includes("json")) {
          const size = await versions.storedSize(ref);
          if (size === undefined) throw new Error("version object is not stored");
          addPreviewObject(ref.digest.slice(7), size, "log", ref.mediaType);
          continue;
        }
        // Version objects are still read whole here: making them lazy changes which
        // objects a package carries, and the preview/actual parity case rejects the
        // naive version (#1216 F2, tracked separately).
        const bytes = await versions.read(ref);
        if (previewObjectSizes) addPreviewObject(ref.digest.slice(7), bytes.byteLength, "log", ref.mediaType);
        else await addObject(bytes, "log");
        if (ref.mediaType.includes("json")) {
          try { pending.push(...versionRefs(JSON.parse(bytes.toString("utf8")))); } catch { /* Opaque evidence remains byte-exact. */ }
        }
      } catch (error) {
        if (isIntegrityFailure(error)) throw integrityRefusal();
        signal.throwIfAborted();
        omissions.push(`version:${key}:unavailable source object`);
      }
    }
    stage("cas-sizing", sizingStarted, { objects: objects.size,
      ...(previewObjectSizes ? { bytes: [...previewObjectSizes.values()].reduce((total, size) => total + size, 0) } : {}) });
    // Classify object payload only now that the selection is final: `objects` holds the
    // addresses the package really carries (a custom selection dropped the rest, and
    // duplicate addresses collapse to one entry), and the retained workspace entries
    // hold the files that had no address yet. Counting while the walk ran described
    // payload the tar did not contain and turned the displayed download larger than the
    // archive itself (#1347 review). This runs after main's new `cas-sizing` stage so
    // that stage keeps measuring the object walk alone.
    if (preview) {
      const payload: ResearchPackagePayloadBytes = { text: 0, opaque: 0 };
      const classify = (size: number, hint: string) => {
        if (payloadCompressesAsText(hint)) payload.text += size;
        else payload.opaque += size;
      };
      for (const [path, size] of preview.objectSizes) {
        if (!objects.has(path)) continue;
        classify(size, preview.payloadHints.get(path) ?? "");
      }
      for (const record of selectedSessionRecords) for (const file of record.workspace) {
        // An address-less workspace file is a payload entry of its own; the addressed
        // ones were counted above from `objects`.
        if (file.objectPath) continue;
        classify(file.size ?? 0, file.path);
      }
      preview.payloadBytes = payload;
    }
    // The details leave `records.json` here, after every count and measurement that
    // describes the package has been taken from the records themselves.
    const split = splitTrajectoryMembers(selectedSessionRecords);
    return {
      source: { projectId, title: project.name, sessionIds: sessions.map((item) => item.id) },
      packageKind: "evidence",
      exportProfile,
      records: {
        exportLevel: level, exportProfile,
        project: { ...project, settingsOverrides: undefined }, sessions: split.records, artifacts: selectedArtifacts,
        environmentRevisions, versionObjects: [...versionObjects.values()],
        ...(packagedIdeaResearch.length ? { ideaResearch: { sessions: packagedIdeaResearch } } : {}),
        ...(evolveRuns.runs.length ? { evolve: { runs: evolveRuns.runs, candidates: evolveCandidateSources } } : {}),
        ...(packageMemoryGraph ? { memoryGraph: packageMemoryGraph } : {}),
        ...(memoryGraphSummary ? { memoryGraphSummary } : {}),
        ...(packagedHistoryMappings.length ? { historyMappings: packagedHistoryMappings } : {}),
      },
      trajectoryMembers: split.members,
      objects: [...objects.values()],
      omissions: [
        ...omissions,
        "Workspace file revision payloads are not retained separately; revision metadata and the current file payload are included.",
        "Notebook execution history is not separately persisted by this ScienceDiscovery version; available .ipynb files are included as workspace objects.",
      ],
      readme: `# ScienceDiscovery Research Package\n\nExport level: ${level}. Package contents are data and are never executed during import.\n`,
    };
  };

  // One trajectory walk per (revision, session), shared by the two profiles that
  // ask for the full trajectory. Entries are measurements, not the details
  // themselves, and the whole map is dropped as soon as evidence moves on.
  const trajectorySizing = new Map<string, { revision: string; bySession: Map<string, TrajectorySizingEntry[]> }>();
  const trajectorySizingFor = (revision: string): Map<string, TrajectorySizingEntry[]> => {
    const current = trajectorySizing.get("current");
    if (current && current.revision === revision) return current.bySession;
    const bySession = new Map<string, TrajectorySizingEntry[]>();
    trajectorySizing.clear();
    trajectorySizing.set("current", { revision, bySession });
    return bySession;
  };
  const exportPreviews = new ResearchExportPreviews(previewRevision, async ({ projectId, sessionId, level, selectedFiles, includeFullTrajectory, includeFullMemoryGraph }, revision, signal, scope) => {
      // `defaults()` owns this map for its five profiles (#1140 §7.8). Keying it on the
      // revision was wrong: the first profile's reconcile writes the very provenance
      // rows the revision digests, so the request's own work moved the revision and
      // dropped the listing for every profile after it. A standalone preview gets a
      // throwaway map, which is the same behaviour as before the sharing existed.
      const workspaceListings = (scope ?? new Map()) as PreviewWorkspaceListings;
      const preview: PreviewSizing = { objectSizes: new Map(), trajectoryMemberBytes: [], unpinnedObjectBytes: [], hashes: new Set(), refs: new Map(),
        jsonSizes: new WeakMap(), casVisited: new WeakSet(), refsVisited: new WeakSet(), recordSamples: { bytes: 0, text: [] },
        payloadHints: new Map(), payloadBytes: { text: 0, opaque: 0 },
        trajectorySizing: includeFullTrajectory ? trajectorySizingFor(revision) : undefined,
        workspaceListings };
      const input = await buildResearchPackageInput(projectId, sessionId, level, selectedFiles, undefined, preview, includeFullTrajectory, includeFullMemoryGraph, signal);
      // Tell the preview cache whether this build moved the evidence it keyed on.
      // Without this the request would walk the tree again on every profile just
      // to discover its own reconcile write (#1365).
      if (preview.workspaceMutated) scope?.set(PREVIEW_EVIDENCE_MUTATED, true);
      // A partial research read must not be published under a revision that the
      // next request will reuse: the list may recover without any file changing.
      if (preview.researchUnreadable) scope?.set(PREVIEW_RESEARCH_UNREADABLE, true);
      const records = input.records as { sessions?: Array<{ session: { id: string }; workspace?: Array<{ path: string }> }> };
      if (sessionId && level === "necessary" && !selectedFiles) {
        previewDependencies.set(sessionId, new Set(records.sessions?.map((record) => record.session.id)));
        if (previewDependencies.size > 192) previewDependencies.delete(previewDependencies.keys().next().value!);
      }
      const selectedPaths = new Set(records.sessions?.find((record) => record.session.id === sessionId)?.workspace?.map((file) => file.path));
      const archive = researchPackageArchiveParts(input, preview.objectSizes, 0, preview.unpinnedObjectBytes, preview.trajectoryMemberBytes);
      return {
        revision, estimatedBytes: estimateResearchPackageBytes(input, preview.objectSizes, 0, preview.unpinnedObjectBytes, preview.trajectoryMemberBytes), estimateKind: "uncompressed" as const,
        // The cap and the exact tar size the export would be refused on. Both are
        // additive: a client that ignores them keeps the old behaviour, and a client
        // that uses them gates on the quantity the exporter itself checks rather than
        // on the approximation above (they differ by a few percent either way).
        maxBytes: RESEARCH_PACKAGE_MAX_BYTES,
        archiveBytes: archive.archiveBytes,
        // What the dialog presents as the download: the `.sdresearch` the user saves
        // is this tar through gzip (#1347). It costs one bounded 256 KiB gzip of the
        // records sample plus arithmetic, so previewing a multi-GB Session never builds
        // or compresses its archive. `maxBytes` above keeps describing the tar.
        downloadBytes: estimateResearchPackageDownloadBytes(archive, input.records, preview.recordSamples.text, preview.payloadBytes),
        // The metadata half of the same selection (#1539). `records.json` is read
        // whole by the importer, so it is bounded separately from the archive: an
        // export over that bound would be a package this build cannot reopen.
        // What the writer will actually serialise: the skeleton with its pointers,
        // because the details themselves leave as members (#1539).
        recordsBytes: jsonByteLength(input.records),
        files: sessionId ? (await (preview.workspaceListings
          ? previewWorkspaceListing(preview.workspaceListings, store, sessionId)
          : listWorkspaceFiles(store, sessionId, true))).map((file) => ({ ...file, selected: selectedPaths.has(file.path) })) : [],
        exportProfile: input.exportProfile, omissions: [...(input.omissions ?? [])],
      };
  }, async (_projectId, sessionId) => !(await store.listSessionRuns(sessionId))
    .some((run) => (run.status === "queued" || run.status === "running" || run.status === "blocked")
      && !isDeliveredRun(run)));
  const previewResearchPackage = (projectId: string, sessionId: string | undefined, level: "necessary" | "complete", selectedFiles?: Set<string>, includeFullTrajectory = true, includeFullMemoryGraph = true) =>
    exportPreviews.get({ projectId, sessionId, level, selectedFiles, includeFullTrajectory, includeFullMemoryGraph });
  const packageExports = new ResearchPackageExports(resolve(store.dataDir, "research-package-exports"), previewRevision, async (options: ResearchPackageExportOptions, destination) => {
    const input = await buildResearchPackageInput(options.projectId, options.sessionId, options.level,
      options.selectedFiles ? new Set(options.selectedFiles) : undefined, undefined, undefined,
      options.includeFullTrajectory, options.includeFullMemoryGraph, undefined, { streamObjects: true });
    // An acknowledged over-cap export may use the safe ceiling; nothing beyond it.
    // Streaming writes tar → gzip → the task's file, so neither whole archive buffer
    // is ever resident (#1152 stage 2).
    await writeResearchPackage(input, destination,
      options.allowOverCap ? RESEARCH_PACKAGE_MAX_MAX_BYTES : RESEARCH_PACKAGE_MAX_BYTES);
  });

  /**
   * The active, ready import of exactly this package in the project, if any.
   *
   * The package fingerprint is the checksum of the archive bytes, and every
   * restored imported snapshot keeps it (`researchSnapshot.packageChecksum`), so
   * the same download imported twice into one project can be recognised without
   * hashing the records again (#1626). Only imports count: a research copy or a
   * conversation branch is a new, intentionally distinct record.
   *
   * Readiness is not completeness: a restore whose memory graph failed still
   * publishes `state: "ready"` with `continuationAvailable: false` so the user
   * can repair the missing service and import again. `completeOnly` is therefore
   * part of the selection, not a check after it: an incomplete copy can be newer
   * than the complete one it shadows, and `find` must skip it rather than stop
   * on it. The broad form still lets an explicit-session copy report the
   * duplicate.
   */
  const importedCopyInProject = (projectId: string, packageChecksum: string,
    options: { excludeSessionIds?: ReadonlySet<string>; completeOnly?: boolean } = {}) =>
    store.listSessions(projectId, "active").find((session) => {
      const snapshot = session.researchSnapshot;
      return !options.excludeSessionIds?.has(session.id) && snapshot?.role === "imported_snapshot"
        && snapshot.state === "ready" && snapshot.packageChecksum === packageChecksum
        && (!options.completeOnly || snapshot.continuationAvailable !== false);
    });

  const restorePackage = async (projectId: string, sessionId: string | undefined, source: Buffer | ImportedPackageSource, options: { operationId: string; sourceSessionId?: string; sourceMessageId?: string }) => {
    const pkg: ImportedPackageSource = Buffer.isBuffer(source) ? { bytes: source } : source;
    const operationId = options.operationId;
    const role = options.sourceSessionId ? "research_copy" as const : "imported_snapshot" as const;
    const restoredSessionIds: string[] = [];
    const createdAt = new Date().toISOString();
    let snapshot: ResearchSnapshot | undefined;
    const isFatalRestoreOmission = (item: string) => /^(workspace:.*:missing object|artifact:.*:(missing object|no target session)|cas:.*:unavailable|version:.*:unavailable|Scientific memory restore failed|无法保存完整研究快照|无法核对已恢复的科学记忆)/.test(item);
    return store.withResearchRestoration(operationId, async () => {
      try {
        const project = store.getProject(projectId);
        if (!project) throw new SessionStoreHttpError("Project not found", 404);
        if (sessionId && (!store.getSession(sessionId) || store.getSession(sessionId)?.projectId !== projectId)) {
          throw new SessionStoreHttpError("Session not found", 404);
        }
        if (sessionId) store.assertSessionWritable(sessionId);
        const imported = pkg.imported ?? researchPackageProvider.importReadOnly(pkg.bytes ?? await readFile(pkg.packageFile!));
        // A package from a case-insensitive source can legitimately carry two
        // Artifacts whose names differ only by case. Restoring both would alias
        // one physical workspace path, and discovering that in the middle of the
        // artifact pass would leave a partial catalog. Refuse the package before
        // any Session or Artifact is written.
        const packageArtifacts = (imported.records as { artifacts?: Array<{ id?: string; name?: string; logicalName?: string }> }).artifacts ?? [];
        const packageNames = new Map<string, { id?: string; name: string }>();
        for (const artifact of packageArtifacts) {
          const name = (artifact.logicalName || artifact.name || "").trim();
          if (!name) continue;
          const key = artifactNameKey(name);
          const prior = packageNames.get(key);
          if (prior && prior.name !== name) {
            throw new SessionStoreHttpError(
              `ARTIFACT_NAME_COLLISION: the package carries two Artifact names, ${JSON.stringify(prior.name)} (${prior.id ?? "unknown id"}) and ${JSON.stringify(name)} (${artifact.id ?? "unknown id"}), that differ only by case. They would resolve to one workspace path, so the package cannot be restored as-is.`,
              409,
              "ARTIFACT_NAME_COLLISION",
            );
          }
          if (!prior) packageNames.set(key, { id: artifact.id, name });
        }
        // Schema 2 keeps a Session's details in `trajectory/…` members; put them back
        // before anything validates, writes or remaps them, so the whole restore path
        // keeps seeing one self-contained trajectory (schema 1 is returned untouched).
        const importedRecords = rejoinTrajectoryMembers(imported.records, imported.trajectoryMembers);
        snapshot = { operationId, role, state: "importing", createdAt, sessionIds: restoredSessionIds,
          packageChecksum: imported.receipt.packageChecksum, sourceSnapshotSessionId: options.sourceSessionId,
          exportLevel: imported.manifest.exportProfile?.level,
          historyLimited: imported.manifest.exportProfile ? !imported.manifest.exportProfile.capabilities.fullTrajectory : undefined,
          scientificMemorySummary: (importedRecords as { memoryGraphSummary?: ScientificMemorySummary }).memoryGraphSummary };
        if (sessionId) await store.setResearchSnapshots([{ sessionId, snapshot }]);
        if (sessionId && await sessionHasResearchHistory(sessionId)) {
          // No imported records have been written yet; preserve a used session as-is.
          await store.clearResearchSnapshot(sessionId, operationId);
          throw new SessionStoreHttpError("Research package import is only available for a new empty session", 409);
        }
        const packageRecords = importedRecords as {
          sessions?: Array<{ session?: { id?: string }; runs?: SessionRun[]; subagents?: PackageHistory["subagents"]; trajectory?: PackageTrajectory; workspace?: Array<{ path: string; objectPath?: string }> }>;
          memoryGraph?: MemoryGraphSnapshot;
          memoryGraphSummary?: ScientificMemorySummary;
        };
        // Validate the graph after it has been remapped to the newly restored
        // session ids. Validating against the package's original ids here is
        // incorrect for a normal import: those ids do not exist in the target
        // project and used to make an otherwise valid import fail before any
        // session data was written.
        for (const source of packageRecords.sessions ?? []) {
          if (source.trajectory) {
            try { validatePackageTrajectory(source.trajectory, source.session?.id ?? "", new Set((source.runs ?? []).map((run) => run.id)),
              new Set([`main:${source.session?.id}`, ...(source.subagents ?? []).map((child) => `subagent:${child.id}`)])); }
            catch { throw new SessionStoreHttpError("Invalid research package trajectory", 400); }
          }
          for (const file of source.workspace ?? []) {
            try {
              resolveWorkspaceFile(resolve(store.dataDir, "package-preflight"), file.path);
            } catch {
              throw new SessionStoreHttpError(`Invalid workspace path: ${file.path}`, 400);
            }
            if (file.objectPath && !imported.objects.has(file.objectPath.replace(/^objects\//, ""))) {
              throw new SessionStoreHttpError(`Missing workspace object: ${file.path}`, 400);
            }
          }
        }
        const root = resolve(store.dataDir, "projects", project.id, "research-packages", imported.receipt.packageChecksum, operationId);
        await mkdir(resolve(root, "objects"), { recursive: true });
        // This directory holds the joined inline copy, not the package as shipped: its
        // records carry the details and no pointers. Its manifest says schema 1 and lists
        // no members, so the two files agree with each other and with validateFiles —
        // which also means the `records.json` entry has to be recomputed over the bytes
        // written here, not the shipped entry measured over the split pointers (#1539 F3).
        const copyRecords = jsonBytes(inlineTrajectoryRecords(importedRecords));
        const copyManifest = { ...imported.manifest, schemaVersion: 1 as const,
          inventory: [...imported.manifest.inventory.filter((entry) => entry.kind !== "trajectory" && entry.kind !== "records"),
            { path: "records.json", sizeBytes: copyRecords.byteLength, checksum: sha256(copyRecords), kind: "records" as const }] };
        await writeFile(resolve(root, "manifest.json"), `${JSON.stringify(copyManifest, null, 2)}\n`, { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
        await writeFile(resolve(root, "records.json"), copyRecords, { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
        await writeFile(resolve(root, "README.md"), imported.readme, { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
        // One object at a time: the map can be directory-backed, where a spread would
        // read every object into memory before the first write (#1200 review 1).
        for (const hash of imported.objects.keys()) {
          const object = imported.objects.get(hash);
          if (!object) continue;
          await writeFile(resolve(root, "objects", hash), object, { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "EEXIST") throw error;
          });
        }
        const receipt = {
          ...imported.receipt,
          projectId: project.id,
          ...(sessionId ? { sessionId } : {}),
          storagePath: `projects/${project.id}/research-packages/${imported.receipt.packageChecksum}/${operationId}`,
        };
        await writeFile(resolve(root, "receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });

        type PackageSessionRecord = PackageHistory & {
          session?: Partial<Session> & { id?: string; title?: string };
          messages?: ChatMessage[];
          artifactAnnotations?: ArtifactAnnotation[];
          runs?: SessionRun[];
          trajectory?: PackageTrajectory;
          runEvents?: Array<{ runId: string; events?: SessionRunEvent[]; streams?: Array<{ streamId: string; events: SessionRunEvent[] }> }>;
          workspace?: Array<{ path: string; objectPath?: string; size?: number; modifiedAt?: string }>;
          workspaceProvenance?: WorkspaceFileProvenance[];
          validations?: { artifactReviews?: ArtifactReviewRun[]; reviews?: ReviewRun[]; reviewerAuditTasks?: ReviewerAuditTask[]; reviewFeedback?: ReviewFeedback[] };
        };
        type PackageArtifactVersion = ScientificArtifactVersion & { objectPath?: string };
        type PackageArtifact = ScientificArtifact & { versions?: PackageArtifactVersion[] };
        const records = importedRecords as {
          sessions?: PackageSessionRecord[];
          artifacts?: PackageArtifact[];
          environmentRevisions?: EnvironmentRevision[];
          evolve?: unknown;
          ideaResearch?: unknown;
          memoryGraph?: MemoryGraphSnapshot;
          memoryGraphSummary?: ScientificMemorySummary;
          versionObjects?: ReturnType<typeof versionRefs>;
          historyMappings?: HistoryMapping[];
        };
        /** Source run id -> restored run id; filled by the evolve restore and
         *  read by the artifact pass, which runs after the session loop. */
        const evolveRunIdMap = new Map<string, string>();
        const sourceSessions = Array.isArray(records.sessions) ? records.sessions : [];
        const targetBySource = new Map<string, string>();
        const omissions = [...imported.receipt.omissions];
        // A run's result is published as `evolve/<run>/<entrypoint>` (see
        // `evolveArtifactName`), so an evolve artifact in the package is the
        // evidence that the source session ran a search. Only then is it honest
        // to report the searches themselves as not carried: a package from a
        // session that never ran one has no such loss, and saying so for every
        // import would make the omission list untrustworthy (#1019 review F1).
        const carriedEvolveRuns = packagedEvolveRuns(records.evolve);
        const ranEvolve = packageRanEvolve(records.artifacts);
        if (ranEvolve && !carriedEvolveRuns && !omissions.some((item) => item.includes("does not carry evolution (evolve) search runs"))) {
          omissions.push("This package does not carry evolution (evolve) search runs: their candidate trees, scores and budgets are not restored. Re-run the search at the source, or export again from a version that includes them.");
        } else if (carriedEvolveRuns && packageCarriesEvolveCandidates(records.evolve) && !packageCarriesEvolveCandidateSources(records.evolve) && !omissions.some((item) => item.includes("candidate source"))) {
          omissions.push("Evolution (evolve) candidate source files are not carried in this package: their candidates are restored as references without the source code.");
        }
        if (!records.memoryGraph && !records.memoryGraphSummary) omissions.push("This package contains no scientific memory snapshot; export it again from the source with the updated version to restore scientific memory.");
        else if (!records.memoryGraph && records.memoryGraphSummary) omissions.push("This package contains a scientific memory summary, not the full graph; its nodes and relationships cannot be restored.");
        const ids = new ResearchPackageIds();
        ids.values.set(imported.manifest.source.projectId, projectId);
        for (let index = 0; index < Math.max(sourceSessions.length, 1); index++) {
          const sourceId = sourceSessions[index]?.session?.id ?? `package-session-${index}`;
          if (ids.values.has(sourceId)) throw new SessionStoreHttpError("Duplicate package session id", 400);
          ids.values.set(sourceId, index === 0 && sessionId ? sessionId : randomUUID());
        }
        for (const artifact of records.artifacts ?? []) {
          ids.id(artifact.id);
          for (const version of artifact.versions ?? []) ids.id(version.id);
        }
        // #1300: numbers are restored verbatim, so a package that gives one
        // Artifact the same number twice would put two versions of it under one
        // label and the by-number lookup would serve the wrong one. An unusable
        // number is refused too: the restore skips it and the version keeps its
        // provisional one, which then collides with a package number just as
        // badly. Reject both before anything is created, so a refused import
        // leaves no partial catalog behind.
        for (const artifact of records.artifacts ?? []) {
          const numbers = (artifact.versions ?? []).map((version) => version.version);
          if (numbers.some((number) => !Number.isSafeInteger(number) || number <= 0))
            throw new SessionStoreHttpError("ARTIFACT_VERSION_INVALID: the package carries a version number that is not a positive integer", 400);
          if (new Set(numbers).size !== numbers.length)
            throw new SessionStoreHttpError("ARTIFACT_VERSION_DUPLICATE: the package repeats a version number for one Artifact", 400);
        }
        // CAS addresses are content identities and remain stable across imports. Put one
        // object at a time: a directory-backed map would materialise the whole package.
        for (const hash of imported.objects.keys()) {
          const object = imported.objects.get(hash);
          // Hand the buffer over as it is: a directory-backed object is already a Buffer,
          // and copying it would double the peak for this object (#1200 review 2, optional).
          if (object) await provenanceRecorder.cas.put(Buffer.isBuffer(object) ? object : Buffer.from(object));
        }
        const versions = new VersionStore(store.dataDir);
        // `records.versionObjects` still names every version the session's records
        // refer to, including the ones the exporter could not read: one real package
        // carries 271 of those in `manifest.omissions` and the same 271 refs here, and
        // none of their objects is in the archive (#1520). Skipping them is what the
        // omission already promised; the line below is only for a package that is
        // silent about a missing object, so the receipt never reports the same version
        // twice.
        const declaredOmissions = new Set(omissions);
        for (const ref of records.versionObjects ?? []) {
          const object = imported.objects.get(ref.digest.slice(7));
          if (!object) {
            const key = `version:${ref.pool}:${ref.digest}`;
            if (!declaredOmissions.has(`${key}:unavailable source object`)) {
              omissions.push(`${key}:missing object`);
              declaredOmissions.add(`${key}:missing object`);
            }
            continue;
          }
          await versions.put(ref.pool, Buffer.isBuffer(object) ? object : Buffer.from(object), ref.mediaType);
        }
        const environmentRevisions = (records.environmentRevisions ?? []).map((revision) => ({
          ...revision, id: ids.id(revision.id), environmentId: ids.id(revision.environmentId),
        }));
        if (environmentRevisions.length) await store.replaceScientificEnvironmentCatalog([], environmentRevisions, "research-package");

        for (let index = 0; index < Math.max(sourceSessions.length, 1); index += 1) {
          const source = sourceSessions[index];
          const sourceId = source?.session?.id ?? `package-session-${index}`;
          let target = index === 0 && sessionId ? store.getSession(sessionId) : undefined;
          if (target && target.projectId !== projectId) throw new SessionStoreHttpError("Session not found", 404);
          if (!target) {
            const sourceTitle = source?.session?.title?.trim() || imported.manifest.source.title || "导入研究";
            const title = options.sourceSessionId ? createLocalSessionTitle(`${Array.from(sourceTitle).slice(0, 15).join("")} · ${options.sourceMessageId ? "分支" : "继续研究"}`) : sourceTitle;
            target = await store.createSession(projectId, title, {}, {}, { allowUnconfiguredModel: true,
              researchSnapshot: snapshot, restorationSessionId: ids.id(sourceId) });
          }
          // An import into a newly-created empty session reuses that session as
          // the first package session. Keep its title in sync with the package so
          // the imported conversation is identifiable in the session list.
          const importedTitle = source?.session?.title?.trim() || imported.manifest.source.title?.trim();
          if (index === 0 && sessionId && importedTitle) {
            target = await store.updateSession(target.id, { title: importedTitle });
          }
          targetBySource.set(sourceId, target.id);
          ids.values.set(sourceId, target.id);
          restoredSessionIds.push(target.id);
          if (source?.messages?.length) await store.restoreMessages(target.id, remapMessages(source.messages, ids, projectId));
          for (const run of source?.runs ?? []) {
            if (!run.settingsSnapshot || !run.prompt) {
              omissions.push(`run:${run.id}:missing settings snapshot`);
              continue;
            }
            try {
              const terminalStatus = ["queued", "running", "blocked"].includes(run.status) ? "cancelled" : run.status;
              await store.restoreSessionRun(target.id, {
                ...remapRunEvent(run, ids),
                references: remapReferences(run.references, ids, projectId) ?? [],
                id: ids.id(run.id),
                ...(terminalStatus === "cancelled" ? { blockedReason: undefined, error: run.error ?? "Run was not resumed when importing a research package.", finishedAt: run.finishedAt ?? new Date().toISOString() } : {}),
                sessionId: target.id,
                status: terminalStatus,
                notificationDelivery: undefined,
              });
            } catch (error) {
              omissions.push(`run:${run.id}:${error instanceof Error ? error.message : "restore failed"}`);
            }
          }
          // Names only: the earlier version read every workspace object here, so a whole
          // session's workspace was resident before the first file was written (#1211 F1).
          // A legacy package leaves `objectPath` off the records row and only names it in
          // the manifest, so both are consulted; without that the file was neither
          // restored nor reported.
          const manifestWorkspaceObjects = new Map<string, string>();
          for (const file of (imported.manifest.source as { workspace?: Array<{ path?: string; objectPath?: string }> }).workspace ?? []) {
            const objectPath = file.objectPath?.replace(/^objects\//, "");
            if (file.path && objectPath) manifestWorkspaceObjects.set(file.path, objectPath);
          }
          const workspaceEntries = (source?.workspace ?? []).flatMap((file) => {
            const objectPath = file.objectPath?.replace(/^objects\//, "") ?? manifestWorkspaceObjects.get(file.path);
            return objectPath ? [{ file, objectPath }] : [];
          });
          // Every unresolved entry is an omission, even when none resolves: a package whose
          // workspace digests the archive does not carry must be refused by the fatal
          // omission rule, not silently import an empty workspace. Gating the omission
          // push on "some object is present" lost that case (#1216 review 2).
          const presentObjects = new Set(workspaceEntries
            .filter((entry) => imported.objects.has(entry.objectPath))
            .map((entry) => entry.objectPath));
          for (const { file, objectPath } of workspaceEntries) {
            if (!presentObjects.has(objectPath)) omissions.push(`workspace:${target.id}:${file.path}:missing object`);
          }
          if (presentObjects.size) {
            const workspaceRoot = store.workspacePath(target.id);
            // Acquire the workspace mutation lease once per restored session.
            // Large evidence packages often contain many files; taking the
            // lease and publishing the workspace head for every file made
            // import time grow linearly with avoidable transaction overhead.
            await withWorkspaceMutation(new VersionStore(store.dataDir), workspaceRoot, async () => {
              const revisions: Array<Parameters<typeof store.recordWorkspaceFileRevisions>[1][number]> = [];
              for (const { file, objectPath } of workspaceEntries) {
                const object = imported.objects.get(objectPath);
                // The pre-pass above already recorded this entry's omission; reading can
                // still fail if the unpacked file vanished, which throws instead.
                if (!object) continue;
                const targetPath = resolveWorkspaceFile(workspaceRoot, file.path);
                await mkdir(dirname(targetPath), { recursive: true });
                await writeFile(targetPath, object);
                if (file.modifiedAt && Number.isFinite(Date.parse(file.modifiedAt))) {
                  const time = new Date(file.modifiedAt);
                  await utimes(targetPath, time, time);
                }
                const provenance = source?.workspaceProvenance?.find((item) => item.file?.path === file.path);
                revisions.push({
                  contentHash: sha256(object),
                  mode: "write",
                  modifiedAt: (await stat(targetPath)).mtime.toISOString(),
                  origin: provenance?.currentRevision?.origin ?? "system",
                  originMeta: { kind: "research-package-import", sourcePackageChecksum: imported.receipt.packageChecksum },
                  path: file.path,
                  size: object.byteLength,
                });
              }
              await store.recordWorkspaceFileRevisions(target.id, revisions);
            }, { kind: "research-package-import" });
          }
          if (source) await restoreHistory(store, target.id, source, ids);
          const packedEvolve = packageEvolveRunsFor(records.evolve, source?.session?.id);
          if (packedEvolve.length) {
            const restoredEvolve = await restoreEvolveRuns(
              evolutionStore,
              {
                projectId,
                sessionId: target.id,
                writableCopy: role === "research_copy",
                researchScopeId: `snapshot:${operationId}`,
              },
              { runs: packedEvolve },
            );
            // A colliding run gets a fresh id; its result artifact has to carry
            // that id, because `get_evolve_run` recomputes the artifact name from
            // the restored run (#1176 review F3).
            for (const [sourceRunId, restoredRunId] of restoredEvolve.runIds) {
              evolveRunIdMap.set(sourceRunId, restoredRunId);
            }
            omissions.push(...restoredEvolve.omissions);
            const restoredRunIds = new Set(restoredEvolve.runIds.keys());
            for (const candidate of packageEvolveCandidateSourcesFor(records.evolve, restoredRunIds)) {
              const object = imported.objects.get(candidate.objectPath.replace(/^objects\//, ""));
              if (!object) {
                omissions.push(`evolve:${candidate.runId}:${candidate.hash}:missing candidate source object`);
                continue;
              }
              if (!await evolveCandidates.write(restoredEvolve.runIds.get(candidate.runId)!, candidate.hash, Buffer.from(object).toString("utf8"))) {
                omissions.push(`evolve:${candidate.runId}:${candidate.hash}:invalid candidate source record`);
              }
            }
          }
        }

        /** Rewrites the `evolve/<run>/` prefix of an artifact name when that run
         *  was restored under a fresh id. */
        const remapEvolveName = (value: string): string => {
          if (!value) return value;
          const match = /^evolve\/([^/]+)\//.exec(value);
          if (!match) return value;
          // The published prefix is the run id's first 8 characters.
          const sourcePrefix = match[1]!;
          let mapped: string | undefined;
          for (const [sourceRunId, restoredRunId] of evolveRunIdMap) {
            if (sourceRunId.slice(0, 8) === sourcePrefix) { mapped = restoredRunId; break; }
          }
          if (!mapped || mapped.slice(0, 8) === sourcePrefix) return value;
          return value.replace(`evolve/${sourcePrefix}/`, `evolve/${mapped.slice(0, 8)}/`);
        };
        const remapEvolveMeta = (meta: ArtifactOriginMeta | undefined): ArtifactOriginMeta | undefined => {
          if (!meta) return meta;
          const id = meta.evolveRunId;
          const mapped = typeof id === "string" ? evolveRunIdMap.get(id) : undefined;
          return mapped && mapped !== id ? { ...meta, evolveRunId: mapped } : meta;
        };
        const artifactIdMap = new Map<string, string>();
        const versionIdMap = new Map<string, string>();
        for (const artifact of Array.isArray(records.artifacts) ? records.artifacts : []) {
          const targetSessionId = targetBySource.get(artifact.createdInSessionId) ?? restoredSessionIds[0];
          if (!targetSessionId) {
            omissions.push(`artifact:${artifact.id}:no target session`);
            continue;
          }
          let targetArtifactId = artifactIdMap.get(artifact.id);
          let baseVersionId: string | undefined;
          for (const version of [...(artifact.versions ?? [])].sort((left, right) => left.version - right.version)) {
            // v1 exports used the CAS hash without an explicit objectPath.
            const objectPath = (version.objectPath ?? version.content.hash).replace(/^objects\//, "");
            const object = objectPath ? imported.objects.get(objectPath) : undefined;
            if (!object) {
              omissions.push(`artifact:${version.id}:missing object`);
              continue;
            }
            const content = await provenanceRecorder.cas.put(Buffer.from(object));
            const dependencies = version.inputArtifactVersionIds.map((id) => versionIdMap.get(id)).filter((id): id is string => Boolean(id));
            const restored = await store.createArtifactVersion({
              ...(targetArtifactId && baseVersionId ? { artifactId: targetArtifactId, baseVersionId } : {}),
              // An import reconstructs the exported history exactly; two recorded
              // versions may carry identical bytes (#1317).
              ...(targetArtifactId && baseVersionId ? { forceNewVersion: true } : {}),
              content,
              description: artifact.description,
              executionRunIds: version.executionRunIds.map((id) => ids.id(id)),
              inputArtifactVersionIds: dependencies,
              kind: artifact.kind,
              logicalName: remapEvolveName(artifact.logicalName || artifact.name),
              mediaType: version.mediaType,
              origin: artifact.origin,
              originMeta: remapEvolveMeta(artifact.originMeta),
              references: remapReferences(version.references, ids, projectId) ?? [],
              restorationIds: { artifactId: ids.id(artifact.id), versionId: ids.id(version.id) },
              sessionId: targetBySource.get(version.sessionId) ?? targetSessionId,
              sourcePath: version.sourcePath === undefined ? undefined : remapEvolveName(version.sourcePath),
              title: artifact.title,
              turnId: ids.optional(version.turnId),
              forceNewArtifact: true,
            });
            targetArtifactId = restored.artifact.id;
            baseVersionId = restored.version.id;
            artifactIdMap.set(artifact.id, targetArtifactId);
            versionIdMap.set(version.id, restored.version.id);
            ids.values.set(artifact.id, targetArtifactId);
            ids.values.set(version.id, restored.version.id);
          }
        }

        for (const artifact of records.artifacts ?? []) {
          for (const version of artifact.versions ?? []) {
            const restoredId = versionIdMap.get(version.id);
            const targetId = targetBySource.get(version.sessionId) ?? restoredSessionIds[0];
            if (!restoredId || !targetId) continue;
            const dependencies = (version.inputArtifactVersionIds ?? []).flatMap((id) => versionIdMap.has(id) ? [versionIdMap.get(id)!] : []);
            await store.restoreArtifactVersionLineage(targetId, restoredId, dependencies, version.createdAt, version.version, version.baseVersionId ? versionIdMap.get(version.baseVersionId) : undefined);
          }
          const restoredArtifactId = artifactIdMap.get(artifact.id);
          const owner = targetBySource.get(artifact.createdInSessionId) ?? restoredSessionIds[0];
          if (restoredArtifactId && owner) await store.restoreArtifactMetadata(owner, restoredArtifactId, artifact);
        }

        if (historyMappings && Array.isArray(records.historyMappings) && records.historyMappings.length) {
          await historyMappings.load();
          const restoredScopes = new Set<string>();
          for (const sessionId of restoredSessionIds) {
            const scopeId = researchScopeId(store, sessionId);
            if (!scopeId) {
              omissions.push(`history:${sessionId}:session has no research scope`);
              continue;
            }
            if (restoredScopes.has(scopeId)) continue;
            restoredScopes.add(scopeId);
            const remapped = remapHistoryMappings(records.historyMappings, versionIdMap, scopeId);
            omissions.push(...remapped.omissions);
            const generation = historyMappings.generation(scopeId);
            const scopeSessions = restoredSessionIds.filter((id) => researchScopeId(store, id) === scopeId);
            const importedMappings = await historyMappings.importLocal(
              scopeId,
              remapped.mappings.map((row) => ({
                ...row,
                generation,
                sourceEpoch: historyMappings.sourceEpoch(scopeId, row.sourceId),
              })),
              localHistoryEvidenceForSessions(store, scopeSessions),
            );
            omissions.push(...importedMappings.omitted);
          }
        }

        for (const [index, source] of sourceSessions.entries()) {
          const sourceId = source?.session?.id ?? `package-session-${index}`;
          const targetId = targetBySource.get(sourceId);
          if (targetId) {
            await store.restoreArtifactAnnotations(targetId, (source.artifactAnnotations ?? []).map((annotation) => ({
              ...remapRunEvent(annotation, ids), id: ids.id(annotation.id), sessionId: targetId,
            })));
            await restoreEvidenceItems(store, targetId, source, ids);
            const trajectory = source.trajectory ? remapPackageTrajectory(source.trajectory, targetId, ids) : emptyPackageTrajectory(targetId);
            trajectory.access = importedTrajectoryAccess(source, (streamId) => streamId === "main" ? `main:${targetId}`
              : streamId.startsWith("subagent-") ? `subagent:${ids.id(streamId.slice("subagent-".length))}` : undefined, imported.objects);
            await writePackageTrajectory(store.dataDir, targetId, trajectory);
            for (const entry of source.runEvents ?? []) {
              const runId = ids.id(entry.runId);
              if (!await store.getSessionRun(targetId, runId)) continue;
              for (const stream of entry.streams ?? [{ streamId: "main", events: entry.events ?? [] }]) {
                const streamId = remapRunStreamId(stream.streamId, ids);
                await store.restoreRunStream(targetId, runId, streamId, stream.events.map((event) => ({ ...event, event: remapRunEvent(event.event, ids) })));
              }
            }
            // The engine owns research state; the import asks it to save the carried
            // tree under the remapped project/Session/research ids. A research that
            // cannot be restored costs that record, not the import: the receipt says
            // so and the package stays usable. A pre-fix package has no research
            // section at all, so only its own run marker can prove the loss.
            const carriedResearch = packagedIdeaResearchFor(records.ideaResearch, sourceId);
            for (const [researchIndex, item] of carriedResearch.entries()) {
              try {
                const view = item as Partial<PackageIdeaResearchItem>;
                const researchId = view?.research?.id;
                if (typeof researchId !== "string" || !researchId || !Array.isArray(view.graph?.nodes)) {
                  throw new Error("invalid research record");
                }
                const restoredId = ids.id(researchId);
                // `materials` travels inside `research` and the engine's import
                // operation restores it, so a continued research keeps its source.
                await engine.restore(targetId, {
                  research: { ...view.research, id: restoredId, projectId, sessionId: targetId },
                  graph: { ...view.graph, treeId: restoredId },
                });
              } catch (error) {
                omissions.push(`Idea Tree research ${researchIndex + 1} of this Session: ${error instanceof Error ? error.message : "unreadable"}; it was not restored.`);
              }
            }
            // Only a package with no section can be pre-fix or engine-unreadable.
            // A present-but-empty entry means the exporter read the engine and
            // found no research, so a frozen ideaTreeEnabled run alone must not
            // invent a loss on import.
            if (!carriedResearch.length && !packageReadIdeaResearchFor(records.ideaResearch, sourceId)
              && packageRanIdeaResearch(source.runs)) omissions.push(IDEA_RESEARCH_IMPORT_OMISSION);
            const snapshots = [];
            for (const provenance of source.workspaceProvenance ?? []) {
              if (!source.workspace?.some((file) => file.path === provenance.file.path)) continue;
              const restored = remapWorkspaceProvenance(provenance, targetId, projectId, ids, versionIdMap);
              restored.currentRevision.modifiedAt = (await stat(resolveWorkspaceFile(store.workspacePath(targetId), restored.file.path))).mtime.toISOString();
              snapshots.push(restored);
            }
            if (snapshots.length) await store.restoreWorkspaceFileProvenance(targetId, snapshots);
          }
          const validations = source.validations;
          if (!targetId || !validations) continue;
          const importedIds = new Set<string>();
          for (const review of validations.artifactReviews ?? []) {
            const artifactId = review.artifactId ? artifactIdMap.get(review.artifactId) : undefined;
            const artifactVersionId = review.artifactVersionId ? versionIdMap.get(review.artifactVersionId) : undefined;
            if ((review.artifactId && !artifactId) || (review.artifactVersionId && !artifactVersionId)) continue;
            try {
              await store.appendArtifactReview({ ...remapRunEvent(review, ids), id: ids.id(review.id), sessionId: targetId, ...(artifactId ? { artifactId } : {}), ...(artifactVersionId ? { artifactVersionId } : {}) });
              importedIds.add(review.id);
            } catch (error) { omissions.push(`artifact-review:${review.id}:${error instanceof Error ? error.message : "restore failed"}`); }
          }
          for (const review of validations.reviews ?? []) {
            try { await store.appendReview({ ...remapRunEvent(review, ids), id: ids.id(review.id), promptManifestId: ids.optional(review.promptManifestId), turnId: ids.id(review.turnId), sessionId: targetId }); }
            catch (error) { omissions.push(`review:${review.id ?? "unknown"}:${error instanceof Error ? error.message : "restore failed"}`); }
          }
          for (const task of validations.reviewerAuditTasks ?? []) {
            try {
              await store.createReviewerAuditTask({ ...remapRunEvent(task, ids), id: ids.id(task.id), sessionId: targetId, status: ["queued", "running"].includes(task.status) ? "cancelled" : task.status, artifactVersionIds: task.artifactVersionIds.map((id) => versionIdMap.get(id)).filter((id): id is string => Boolean(id)), ...(task.reviewIds ? { reviewIds: task.reviewIds.filter((id) => importedIds.has(id)).map((id) => ids.id(id)) } : {}) });
            } catch (error) { omissions.push(`review-task:${task.id}:${error instanceof Error ? error.message : "restore failed"}`); }
          }
          for (const feedback of validations.reviewFeedback ?? []) {
            try {
              await store.appendReviewFeedback({ ...remapRunEvent(feedback, ids), id: ids.id(feedback.id), sessionId: targetId, status: feedback.status === "ready" ? "dismissed" : feedback.status, artifactVersionIds: feedback.artifactVersionIds.map((id) => versionIdMap.get(id)).filter((id): id is string => Boolean(id)), reviewIds: feedback.reviewIds.filter((id) => importedIds.has(id)).map((id) => ids.id(id)) });
            } catch (error) { omissions.push(`review-feedback:${feedback.id}:${error instanceof Error ? error.message : "restore failed"}`); }
          }
        }

        if (records.memoryGraph?.nodes.length) {
          try {
            const remappedMemory = remapMemorySnapshot(records.memoryGraph, targetBySource, projectId, ids, artifactIdMap);
            await memoryGraphClient.importSnapshot(restoredSessionIds, remappedMemory);
            if (!options.sourceSessionId) await memoryGraphClient.validateSnapshot(restoredSessionIds, remappedMemory);
          } catch (error) {
            omissions.push(`Scientific memory restore failed: ${error instanceof Error ? error.message : "unavailable"}. The original snapshot is retained in the imported package.`);
          }
        }

        // Necessary packages intentionally omit historical runs, versions and
        // event streams. Those omissions are part of the package contract and
        // must not make an otherwise usable writable copy fail. Only missing
        // immutable payloads or a failed memory restore are fatal.
        const restoreFailures = omissions.filter((item) => !imported.receipt.omissions.includes(item)
          && !item.startsWith("This package contains no scientific memory snapshot")
          && isFatalRestoreOmission(item));
        if (options.sourceSessionId && restoreFailures.length) throw new Error(`研究记录复制未完整恢复：${restoreFailures.join("; ")}`);
        // A loss the package itself declared is filtered out of `restoreFailures`
        // above: it is not a failure of this import, so it must not block the copy.
        // It does mean the copy is not whole, which is the one thing the filter
        // used to lose — the receipt and the Session said "complete" instead (#1532).
        // The copy stays continuable, and every consumer is told it is degraded.
        // Which spellings count as lost immutable evidence here: the two the
        // exporter writes (`cas:…:unavailable source object`,
        // `version:…:unavailable source object`) and the one this importer writes
        // when the package was silent about the object (`version:…:missing
        // object`, pushed above). `isFatalRestoreOmission` stays deliberately
        // narrower — a declared loss must not fail the copy — so this set does not
        // reuse it, and both spellings are named the same way (#1532 review).
        const isImmutableEvidenceLoss = (item: string) =>
          /^(cas|version):.*:(unavailable source object|missing object)$/.test(item);
        const missingImmutableEvidence = omissions.filter(isImmutableEvidenceLoss);
        const continuationDowngraded = missingImmutableEvidence.length > 0;
        let frozenBytes: Uint8Array | undefined = pkg.bytes;
        let frozenFile: string | undefined = pkg.packageFile;
        let frozenChecksum = imported.receipt.packageChecksum;
        if (options.sourceSessionId) {
          const captured = await buildResearchPackageInput(projectId, undefined, "complete", undefined, new Set(restoredSessionIds));
          const captureFailures = (captured.omissions ?? []).filter((item) => !imported.receipt.omissions.includes(item) && isFatalRestoreOmission(item));
          if (captureFailures.length) throw new Error(`无法保存完整研究快照：${captureFailures.join("; ")}`);
          if (records.memoryGraph && !(captured.records as { memoryGraph?: MemoryGraphSnapshot }).memoryGraph) {
            throw new Error("无法核对已恢复的科学记忆，请检查图谱服务后重新导入。");
          }
          // `captured` is a build input, so its trajectory is already split; the copy it
          // freezes is written from the rejoined records. Compare like with like, or a
          // schema-1 snapshot fails and a schema-2 one compares two empty arrays.
          const capturedInline = rejoinTrajectoryMembers(captured.records,
            new Map((captured.trajectoryMembers ?? []).map((member) => [trajectoryMemberPath(member), member])));
          verifyResearchCopy(importedRecords, capturedInline, ids, targetBySource, projectId, evolveRunIdMap);
          // Internal capture preserves every restored record; it must not relabel a necessary package as complete.
          const sourceProfile = imported.manifest.exportProfile;
          // The internal frozen snapshot is not a download: it is what a continuation
          // and a branch copy resume from, and an over-bound one cannot come back in
          // through the upload routes anyway (413, #1545). Lift the metadata bound so a
          // session that is already over it can still be continued (#1539).
          const frozen = researchPackageProvider.export({ ...captured, omissions, exportProfile: sourceProfile,
            records: { ...captured.records as Record<string, unknown>, exportLevel: sourceProfile?.level, exportProfile: sourceProfile } },
          undefined, { allowOverMetadataBound: true });
          frozenBytes = frozen.bytes;
          frozenFile = undefined;
          frozenChecksum = frozen.receipt.packageChecksum;
        }
        // A read-only import already has an immutable, checksummed package on disk:
        // copying it keeps the snapshot byte-identical without holding it in memory.
        if (frozenFile) await copyFile(frozenFile, resolve(root, "snapshot.sdresearch"), fsConstants.COPYFILE_EXCL);
        else if (frozenBytes) await writeFile(resolve(root, "snapshot.sdresearch"), frozenBytes, { flag: "wx" });
        else {
          // The caller handed over the parsed package alone - neither the bytes nor the
          // upload they came from - so the frozen copy is written from what was parsed.
          // The records and the members go back exactly as they arrived: keeping the
          // split layout keeps a schema-2 copy inside the importer's metadata bound.
          const rebuilt = await writeResearchPackage({
            source: imported.manifest.source, records: imported.records,
            objects: [...imported.objects].map(([path, bytes]) => ({ path, bytes })),
            trajectoryMembers: [...imported.trajectoryMembers.values()],
            omissions: imported.manifest.omissions, readme: Buffer.from(imported.readme).toString("utf8"),
            packageKind: imported.manifest.packageKind, producerVersion: imported.manifest.producer.version,
            createdAt: imported.manifest.createdAt,
            ...(imported.manifest.exportProfile ? { exportProfile: imported.manifest.exportProfile } : {}),
          }, createWriteStream(resolve(root, "snapshot.sdresearch"), { flags: "wx" }), RESEARCH_PACKAGE_MAX_MAX_BYTES);
          frozenChecksum = rebuilt.packageChecksum;
        }
        const continuationAvailable = restoreFailures.length === 0;
        // An explicit session target always restores a copy (existing API
        // contracts rely on it), but the client has to be able to tell the user
        // that this package is already in the project (#1626).
        const duplicateInProject = Boolean(sessionId && !options.sourceSessionId
          && importedCopyInProject(project.id, imported.receipt.packageChecksum, { excludeSessionIds: new Set(restoredSessionIds) }));
        const result = {
          ...imported.receipt,
          artifactCount: artifactIdMap.size,
          continuationAvailable,
          continuationDowngraded,
          missingImmutableEvidence,
          sessionMapping: Object.fromEntries(targetBySource),
          importedSessionIds: restoredSessionIds,
          omissions,
          projectId: project.id,
          ...(sessionId ? { sessionId } : {}),
          ...(duplicateInProject ? { duplicateInProject: true } : {}),
          storagePath: receipt.storagePath,
        };
        await writeFile(resolve(root, "receipt.json"), `${JSON.stringify(result, null, 2)}\n`);
        // Publish only after all fallible snapshot/receipt writes complete.
        await store.setResearchSnapshots(restoredSessionIds.map((id) => ({ sessionId: id,
          ...(options.sourceMessageId && options.sourceSessionId ? { conversationBranch: {
            sourceSessionId: options.sourceSessionId, sourceMessageId: options.sourceMessageId,
            inheritedMessageId: ids.id(options.sourceMessageId), createdAt, omissions,
          } } : {}), snapshot: { ...snapshot!,
          state: "ready", sessionIds: [...restoredSessionIds], storagePath: `${receipt.storagePath}/snapshot.sdresearch`,
          sourceSnapshotSessionId: options.sourceSessionId ? [...targetBySource].find(([, target]) => target === id)?.[0] : undefined,
          snapshotChecksum: frozenChecksum, continuationAvailable, continuationDowngraded,
          missingImmutableEvidence, omissions } })));
        // The snapshot is ready and readable; its indexes are derived and rebuilt
        // now, after the case records exist. A rebuild failure leaves a keyword-only
        // snapshot, which is still usable and still retryable from the status view.
        for (const id of restoredSessionIds) {
          void rebuildResearchCaseIndex(store, provenanceRecorder.cas, id, caseIndex, semanticRecall)
            .catch((error: unknown) => apiLog.warn("research_import_index_rebuild_failed",
              { sessionId: id, error: error instanceof Error ? error.message : String(error) }));
        }
        return result;
      } catch (error) {
        const affected = store.researchOperationSessions(operationId);
        if (affected.length) await store.setResearchSnapshots(affected.map((session) => ({ sessionId: session.id,
          snapshot: { ...session.researchSnapshot!, state: "failed", continuationAvailable: false } })));
        // A failed import or continuation copy must not leave a restored research
        // behind: the Session is failed/not published, and an engine record nobody
        // can reach would make the next import of the same package collide. The
        // original failure is the one to report, so a cleanup failure is swallowed.
        for (const affectedSessionId of new Set([...restoredSessionIds, ...affected.map((session) => session.id)])) {
          try { await engine.cleanup(projectId, affectedSessionId); } catch { /* the engine may also be the failure */ }
        }
        if (historyMappings) {
          try { await historyMappings.retire([`snapshot:${operationId}`]); } catch { /* keep the original import failure */ }
        }
        throw error;
      }
    });
  };

  const activeImports = new Set<string>();
  const persistImportedResearchPackage = async (projectId: string, sessionId: string | undefined, source: Buffer | ImportedPackageSource) => {
    const key = sessionId ?? projectId;
    if (activeImports.has(key)) throw new SessionStoreHttpError("Research package import is already in progress", 409);
    activeImports.add(key);
    try {
      // Parse once: the fingerprint decides whether anything has to be written,
      // and the restore below must not read the same archive a second time.
      const pkg: ImportedPackageSource = Buffer.isBuffer(source)
        ? { bytes: source, imported: researchPackageProvider.importReadOnly(source) } : source;
      // A project-level import (no explicit Session) means "bring this package
      // into the project". When that exact package is already there, creating
      // another copy is never what the user asked for: open the original and
      // report it as already imported (#1626). Continuations never reach here.
      // An incomplete restore is deliberately not deduped: its documented
      // recovery is to fix the missing service and import the same package
      // again, which must be allowed to produce a complete copy. The check
      // belongs to the selection so a newer incomplete copy cannot shadow an
      // older complete one.
      if (!sessionId && pkg.imported) {
        const existing = importedCopyInProject(projectId, pkg.imported.receipt.packageChecksum, { completeOnly: true });
        if (existing) {
          const snapshot = existing.researchSnapshot!;
          const importedSessionIds = snapshot.sessionIds.filter((id) => {
            const session = store.getSession(id);
            return session !== undefined && session.archivedAt === undefined;
          });
          // This answer describes the import that is already in the project, not
          // a restore that just ran, so it deliberately carries no snapshot path.
          return { ...pkg.imported.receipt, projectId, importedSessionIds: importedSessionIds.length ? importedSessionIds : [existing.id],
            alreadyImported: true, continuationAvailable: snapshot.continuationAvailable };
        }
      }
      return await restorePackage(projectId, sessionId, pkg, { operationId: randomUUID() });
    } finally { activeImports.delete(key); }
  };
  const continuations = createContinuationOperations({
    store,
    memoryGraphClient,
    // A restored Session arrives with cases but no indexes; rebuilding them here is
    // what makes a restored project searchable the way its source was.
    onRestored: async (sessionId) => {
      await rebuildResearchCaseIndex(store, provenanceRecorder.cas, sessionId, caseIndex, semanticRecall);
    },
  }, restorePackage,
    async (sourceSessionId, messageId) => {
      const source = store.getSession(sourceSessionId);
      if (!source) throw new SessionStoreHttpError("Session not found", 404);
      const input = await buildResearchPackageInput(source.projectId, sourceSessionId, "complete");
      // Same internal capture as the continuation snapshot above: a branch of a session
      // over the metadata bound still has to be created (#1539).
      return researchPackageProvider.export(await buildConversationBranch(input, sourceSessionId, messageId,
        (hash) => provenanceRecorder.cas.read(hash), countExport), undefined, { allowOverMetadataBound: true }).bytes;
    });
  return { buildResearchPackageInput, exportPreviews, packageExports, previewResearchPackage, persistImportedResearchPackage, ...continuations };
}
