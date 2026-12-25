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
import { constants } from "node:fs";
import { open, readFile, realpath, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";

import {
  ArtifactManager as ArtifactRegistry,
  type ArtifactVersionInput,
} from "@sciencediscovery/artifact-manager";
import { normalizeWorkspaceRelativePath, resolveWorkspaceFile } from "@sciencediscovery/workspace";
import { canonicalize, CasStore, VersionStore, workspaceSnapshotManifest, type AgentStateRef } from "@sciencediscovery/cas";
import type {
  ArtifactDerivation,
  ArtifactOrigin,
  ArtifactOriginMeta,
  CasObjectRef,
  ComposerReference,
  Environment,
  EnvironmentRevision,
  ExecutionRun,
  KernelMode,
  NpuJob,
  NpuJobState,
  PermissionEpoch,
  PythonExecutionResult,
  ResolvedProxy,
  ScientificLanguage,
  ScientificArtifact,
  ScientificArtifactKind,
  ScientificArtifactVersion,
  ShellExecutionResult,
  SandboxKind,
  WorkspaceFileRevision,
  WorkspaceFileRevisionInput,
} from "@sciencediscovery/schema";
import {
  classifyScientificArtifact,
  epochSandboxNetworkAccess,
} from "@sciencediscovery/schema";

import { RunnerClient } from "@sciencediscovery/executor";
import { redactSecretEnvironment, redactSecretValues } from "@sciencediscovery/operational-logging";
import type { MemoryGraphSink, ObserveExecutionPayload } from "@sciencediscovery/memory";
import { settledExecutionRun, type SettledExecutionStatus } from "./execution-outcome.js";
import {
  DEFAULT_ENVIRONMENT_PACKAGE_SPEC,
  DEFAULT_ENVIRONMENT_PACKAGE_SPEC_HASH,
  DEFAULT_ENVIRONMENT_REVISION_ID,
  DEFAULT_SHELL_ENVIRONMENT_PACKAGE_SPEC,
  DEFAULT_SHELL_ENVIRONMENT_PACKAGE_SPEC_HASH,
  hostSandboxKind,
  systemShellEnvironmentRevisionId,
} from "@sciencediscovery/executor";

/** Keep a tool revision's mtime aligned with the published file only when its
 * bytes still match the immutable execution snapshot. A concurrent writer may
 * have replaced the path after publication; in that case the completion time
 * remains the conservative fallback and the workspace scan can mark it unknown. */
export async function recordedWorkspaceModifiedAt(
  workspaceRoot: string,
  path: string,
  contentHash: string,
  size: number,
  fallback: string,
): Promise<string> {
  const target = resolveWorkspaceFile(workspaceRoot, path);
  try {
    const root = await realpath(workspaceRoot);
    const actual = await realpath(target);
    if (!actual.startsWith(`${root}${sep}`) || actual !== resolve(root, path)) return fallback;
    const file = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = await file.stat();
      if (!before.isFile() || before.size !== size) return fallback;
      const hash = createHash("sha256");
      for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
      const after = await file.stat();
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs
        || after.dev !== before.dev || after.ino !== before.ino) return fallback;
      return hash.digest("hex") === contentHash ? after.mtime.toISOString() : fallback;
    } finally { await file.close(); }
  } catch {
    return fallback;
  }
}

/** Persistence boundary consumed by provenance recording. */
export interface ProvenanceStore {
  appendArtifactDerivations(sessionId: string, additions: ArtifactDerivation[]): Promise<void>;
  appendExecutionRun(run: ExecutionRun): Promise<void>;
  createArtifactVersion(input: ArtifactVersionInput): Promise<{
    artifact: ScientificArtifact;
    version: ScientificArtifactVersion;
  }>;
  listArtifactDerivations(sessionId: string): Promise<ArtifactDerivation[]>;
  listArtifacts(sessionId: string): ScientificArtifact[];
  listArtifactVersions(sessionId: string, artifactId: string): ScientificArtifactVersion[];
  listEnvironmentRevisions(): EnvironmentRevision[];
  listExecutionRuns(sessionId: string): Promise<ExecutionRun[]>;
  replaceScientificEnvironmentCatalog(
    environments: Environment[],
    revisions: EnvironmentRevision[],
    runnerId?: string,
  ): Promise<void>;
  recordWorkspaceFileRevision(
    sessionId: string,
    input: WorkspaceFileRevisionInput,
  ): Promise<WorkspaceFileRevision>;
  recordWorkspaceFileRevisions(
    sessionId: string,
    inputs: WorkspaceFileRevisionInput[],
  ): Promise<WorkspaceFileRevision[]>;
  updateArtifactVersionReferences(
    sessionId: string,
    versionId: string,
    references: ComposerReference[],
  ): void;
}

/**
 * A dispatch that ended without a result proves nothing about the command:
 * the Runner may never have received it, or it may have run to completion
 * while the status read was lost. Only an abort of the surrounding agent run
 * is a known outcome — `cancelled`. Everything else stays `unconfirmed`:
 * neither a success nor a failure, so no reader can mistake a lost
 * observation for a broken command.
 */
function lostOutcomeStatus(signal: AbortSignal | undefined): "cancelled" | "unconfirmed" {
  return signal?.aborted ? "cancelled" : "unconfirmed";
}

/**
 * The outcome of an execution that produced a committed result. The exit code
 * settles it; the caller's report only overrides it with another settled
 * outcome (an abort reports `cancelled`). An `unconfirmed` report is ignored
 * here — a committed result is proof, not a lost observation.
 */
function settledOutcome(
  result: { exitCode: number },
  completionStatus?: () => ExecutionRun["status"],
): SettledExecutionStatus {
  const reported = completionStatus?.();
  if (reported && reported !== "unconfirmed") return reported;
  return result.exitCode === 0 ? "succeeded" : "failed";
}

/** A permanent provenance conflict: the existing immutable result cannot be
 * replaced. Carries a structured code so recovery layers can map it to a
 * non-retryable block instead of treating it as a transient storage failure. */
const executionResultConflict = (message: string) =>
  Object.assign(new Error(message), { code: "EXECUTION_RESULT_CONFLICT" as const });

async function runnerSandboxKind(runnerClient: RunnerClient): Promise<SandboxKind> {
  try {
    return (await runnerClient.health()).sandbox;
  } catch {
    return hostSandboxKind();
  }
}

export interface RecordExecutionOptions {
  /** Specialist outputs enter the platform only through declare_artifact. */
  explicitHandoff?: boolean;
  agentId: string;
  artifactPathPrefix?: string;
  code: string;
  environmentRevisionId?: string;
  executionTimeoutMs?: number;
  kernelIdleTimeoutMs?: number;
  kernelMode?: KernelMode;
  language?: ScientificLanguage;
  maxOutputBytes?: number;
  maxWorkspaceBytes?: number;
  maxCpuCores?: number;
  cpuCoreIds?: number[];
  permissionEpoch: PermissionEpoch;
  readOnlyWorkspaceRoot?: string;
  skillPackagesRoot?: string;
  /** Alias of the remote machine this execution runs on; absent means the local machine. */
  remoteHostAlias?: string;
  /**
   * NPU cards this Runner may hand to the sandbox, as ticked by an operator
   * against that Runner's probe. Absent or empty keeps the sandbox without
   * NPUs; the Runner re-validates the set before it launches, so a card that
   * has since been claimed elsewhere fails the execution by name.
   */
  npuDevices?: number[];
  runnerId?: string;
  /** Logical runner-local workspace. When set, generated files remain remote until explicit pull. */
  runnerWorkspaceKey?: string;
  /** External Project root the control API validated; see the request field. */
  workspaceExternalRoot?: string;
  runnerClient: RunnerClient;
  /** Outbound route for allowlisted sandbox traffic; see the request field. */
  sandboxEgressProxy?: ResolvedProxy;
  sessionId: string;
  signal?: AbortSignal;
  toolCallId?: string;
  turnId: string;
  workspaceRoot: string;
  /** When set, this execution runs inside a subagent: products hang off the
   * subagent's child SubTask instead of a per-execution SubTask. Absent
   * (undefined) in main-agent context — behavior unchanged. */
  parentSubagentId?: string;
}

export type RecordShellExecutionOptions = Omit<RecordExecutionOptions, "environmentRevisionId" | "language"> & import("@sciencediscovery/schema").ShellRecoveryOptions & {
  environmentId?: string;
  /**
   * Dispatch-time revision of `environmentId`, resolved by the coordinator and
   * forwarded so the Runner can reject a request whose environment moved while
   * it waited in queue (W18, D3 F-D). Absent keeps lease-only resolution.
   */
  environmentRevisionId?: string;
  cwd?: string;
  /** Trusted coordinator supplies a durable identity and joins the Runner result. */
  executionId?: string;
  dispatch?: RunnerClient["executeShell"];
  directAuthorization?: import("@sciencediscovery/schema").DirectExecutionAuthorization;
  /**
   * Read-only GitHub token forwarded to the Runner for THIS shell execution.
   * One-execution secret: stripped from the persisted ShellExecutionContext
   * below, so a recovered or restarted context never carries it.
   */
  githubReadToken?: string;
  /**
   * Ephemeral connection descriptor for the governed per-execution PTC bridge.
   * Stripped from the persisted ShellExecutionContext so recovered contexts
   * never carry the bearer token or stale socket/port.
   */
  ptcBridge?: import("@sciencediscovery/schema").SandboxPtcBridge;
  /**
   * The caller's authoritative outcome for this execution. `unconfirmed` means
   * the outcome was never observed — the command may have run, but no
   * committed result proves how it ended.
   */
  completionStatus?: () => ExecutionRun["status"];
};

/** GitHub credential variables an execution environment may carry, even under
 * a different name the runner did not know when it built the result. */
const GITHUB_CREDENTIAL_ENVIRONMENT_KEY = /^(?:GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN)$/u;

/** Mask known secret values and GitHub credential keys in an environment map. */
function redactShellEnvironmentVariables(
  environmentVariables: Record<string, string>,
  secrets: readonly string[] = [],
): Record<string, string> {
  const redacted = redactSecretEnvironment(environmentVariables, secrets);
  for (const name of Object.keys(redacted)) {
    if (GITHUB_CREDENTIAL_ENVIRONMENT_KEY.test(name) && redacted[name]) redacted[name] = "[REDACTED]";
  }
  return redacted;
}

/**
 * Defense in depth for recorded shell results: the Runner redacts its own
 * output, but provenance is where results are persisted and returned, so a
 * known GitHub token is masked again before anything is written.
 */
function redactShellResultSecrets(result: ShellExecutionResult, secrets: readonly string[]): ShellExecutionResult {
  return {
    ...result,
    environmentVariables: redactShellEnvironmentVariables(result.environmentVariables, secrets),
    stdout: redactSecretValues(result.stdout, secrets),
    stderr: redactSecretValues(result.stderr, secrets),
  };
}

/** Restart-safe audit context. Runtime transports, callbacks and one-execution
 * secrets (proxy credentials, GitHub token) are deliberately excluded;
 * recovering this context never grants a new launch. */
export type ShellExecutionContext = Omit<RecordShellExecutionOptions,
  "runnerClient" | "signal" | "dispatch" | "completionStatus" | "sandboxEgressProxy" | "executionId" | "githubReadToken" | "ptcBridge"
> & { executionId: string };

/** Only an authoritative terminal Runner receipt may authorize this audit.
 * These timestamps and details must be pinned by the coordinator before retry. */
export interface ShellExecutionFailure {
  state: "failed" | "cancelled";
  error?: string;
  startedAt?: string;
  finishedAt: string;
}

/** Freeze the authorized execution context before its first dispatch. */
export function prepareShellExecutionContext(
  options: RecordShellExecutionOptions & { executionId: string },
): ShellExecutionContext {
  const { runnerClient: _runnerClient, signal: _signal, dispatch: _dispatch,
    completionStatus: _completionStatus, sandboxEgressProxy: _sandboxEgressProxy,
    githubReadToken: _githubReadToken, ptcBridge: _ptcBridge, ...context } = options;
  return structuredClone(context);
}

export class ProvenanceRecorder {
  readonly cas: CasStore;
  private readonly versions: VersionStore;
  private readonly dataCas: CasStore;
  private readonly artifactRegistry: ArtifactRegistry;
  private artifactRegisteredHandler?: (registered: {
    mediaType: string;
    sessionId: string;
    version: ScientificArtifactVersion;
  }) => Promise<void>;
  private readonly memoryGraphSink: MemoryGraphSink | null;

  constructor(
    dataDir: string,
    private readonly store: ProvenanceStore,
    memoryGraphSink?: MemoryGraphSink,
  ) {
    this.cas = new CasStore(dataDir);
    this.versions = new VersionStore(dataDir);
    this.dataCas = new CasStore(dataDir, "data");
    this.memoryGraphSink = memoryGraphSink ?? null;
    this.artifactRegistry = new ArtifactRegistry(
      {
        putWorkspaceFile: async (workspaceRoot, path) =>
          await this.dataCas.putFile(resolveWorkspaceFile(workspaceRoot, path)),
      },
      { createVersion: async (input) => await this.store.createArtifactVersion(input) },
    );
  }

  /**
   * Optional post-registration observer. It runs only after the version and
   * workspace revision are durable; its failure is intentionally non-fatal so
   * an optional audit can never make an Artifact upload or delivery fail.
   */
  setArtifactRegisteredHandler(handler: (registered: {
    mediaType: string;
    sessionId: string;
    version: ScientificArtifactVersion;
  }) => Promise<void>): void {
    this.artifactRegisteredHandler = handler;
  }

  notifyArtifactRegistered(registered: {
    mediaType: string;
    sessionId: string;
    version: ScientificArtifactVersion;
  }): void {
    // The handler persists its own task, but its I/O must never sit on the
    // Artifact delivery path. A completed Artifact is useful even when the
    // optional Reviewer worker is restarting or its storage is unavailable.
    void this.artifactRegisteredHandler?.(registered).catch((error) => {
      console.warn("[reviewer-specialist] could not schedule automatic audit", error);
    });
  }

  /**
   * CAS-persist the effective env of an execution as canonical JSON (sorted
   * keys) so identical environments dedupe and different ones are hash-distinct.
   * GitHub credential variables are always masked here as a last line of defense:
   * a recovered result may arrive from a Runner that did not redact them yet.
   */
  private async putEnvSnapshot(environmentVariables: Record<string, string>): Promise<CasObjectRef> {
    const redacted = redactShellEnvironmentVariables(environmentVariables);
    const canonical = Object.fromEntries(
      Object.entries(redacted).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0),
    );
    return await this.cas.put(JSON.stringify(canonical));
  }

  async executePython(options: RecordExecutionOptions): Promise<PythonExecutionResult> {
    return await this.executeScientific({ ...options, language: "python" });
  }

  private artifactKind(path: string): ScientificArtifactKind {
    return classifyScientificArtifact(path) ?? "other";
  }

  async registerWorkspaceArtifact(options: {
    beforeCreateVersion?: (candidate: Readonly<ArtifactVersionInput>) => void | Promise<void>;
    artifactId?: string;
    baseVersionId?: string;
    publicationId?: string;
    /** Request a new version even when the bytes match the newest version. */
    forceNewVersion?: boolean;
    description?: string;
    executionRunIds?: string[];
    forceNewArtifact?: boolean;
    inputArtifactVersionIds?: string[];
    kind?: ScientificArtifactKind;
    logicalName?: string;
    origin?: ArtifactOrigin;
    originMeta?: ArtifactOriginMeta;
    parentSubagentId?: string;
    path: string;
    references?: ComposerReference[];
    sessionId: string;
    sourcePath?: string;
    title?: string;
    turnId?: string;
    workspaceRoot: string;
  }): Promise<{ artifact: ScientificArtifact; version: ScientificArtifactVersion }> {
    const registered = await this.artifactRegistry.registerWorkspaceArtifact({
      beforeCreateVersion: options.beforeCreateVersion,
      artifactId: options.artifactId, baseVersionId: options.baseVersionId, publicationId: options.publicationId,
      ...(options.forceNewVersion ? { forceNewVersion: true } : {}),
      ...(options.description ? { description: options.description } : {}),
      executionRunIds: options.executionRunIds,
      ...(options.forceNewArtifact ? { forceNewArtifact: true } : {}),
      inputArtifactVersionIds: options.inputArtifactVersionIds,
      kind: options.kind,
      logicalName: options.logicalName ?? options.path,
      origin: options.origin ?? "user_upload",
      ...(options.originMeta ? { originMeta: options.originMeta } : {}),
      path: options.path,
      ...(options.references !== undefined ? { references: options.references } : {}),
      sessionId: options.sessionId,
      sourcePath: options.sourcePath ?? options.path,
      ...(options.title ? { title: options.title } : {}),
      turnId: options.turnId,
      workspaceRoot: options.workspaceRoot,
    });
    const fileStat = await stat(resolveWorkspaceFile(options.workspaceRoot, options.path));
    const origin = options.origin ?? "user_upload";
    const remoteJobId = typeof options.originMeta?.remoteJobId === "string"
      ? options.originMeta.remoteJobId
      : undefined;
    const workspaceOrigin: WorkspaceFileRevisionInput["origin"] = origin === "user_upload"
      ? "upload"
      : origin === "mcp_download"
        ? "mcp-download"
        : remoteJobId
          ? "remote-compute"
          : origin === "llm_declared"
            ? "agent"
            : "unknown";
    await this.store.recordWorkspaceFileRevision(options.sessionId, {
      artifactVersionId: registered.version.id,
      contentHash: registered.version.content.hash,
      ...(options.executionRunIds?.at(-1) ? { executionRunId: options.executionRunIds.at(-1) } : {}),
      mode: workspaceOrigin === "agent" || workspaceOrigin === "unknown" ? "link" : "write",
      modifiedAt: fileStat.mtime.toISOString(),
      origin: workspaceOrigin,
      ...(options.originMeta ? { originMeta: structuredClone(options.originMeta) } : {}),
      path: options.sourcePath ?? normalizeWorkspaceRelativePath(options.workspaceRoot, options.path),
      ...(options.turnId ? { runId: options.turnId } : {}),
      size: fileStat.size,
      ...(options.parentSubagentId ? { subagentId: options.parentSubagentId } : {}),
    });
    this.notifyArtifactRegistered({
      mediaType: registered.version.mediaType,
      sessionId: options.sessionId,
      version: registered.version,
    });
    // The execution mirror only runs when this path found a derivation with
    // an execution run, so uploads, MCP downloads and other run-less versions
    // never wrote an Artifact node. Reconcile those from the catalog record so
    // the graph stays a complete index and a later citation can find them;
    // versions with a run keep the execution mirror (now retried) as their
    // writer, and a citation can still repair any residual miss inline.
    // Fire-and-forget with bounded retry.
    if (registered.version.executionRunIds.length === 0) {
      this.memoryGraphSink?.reconcileArtifactVersion({
        artifactId: registered.artifact.id,
        version: registered.version.version,
        sessionId: registered.version.sessionId,
        projectId: registered.version.projectId,
        path: registered.version.sourcePath ?? registered.artifact.name,
        logicalName: registered.artifact.logicalName ?? registered.artifact.name,
        mediaType: registered.version.mediaType,
        contentHash: registered.version.content.hash,
        ...(registered.version.turnId ? { turnId: registered.version.turnId } : {}),
      });
    }
    return registered;
  }

  async declareWorkspaceArtifact(options: {
    /** Non-destructive run-scoped snapshot; commit only after successful publication. */
    referenceSnapshot?: (turnId?: string, artifactId?: string, bodyAliases?: ReadonlySet<string>) => {
      references: ComposerReference[]; claimIds: string[]; commit(artifactId?: string): void;
    };
    /** Validate fixed CAS bytes and the exact references about to be persisted. */
    validateReport?: (report: { kind: ScientificArtifactKind; body: string; references: readonly ComposerReference[] }) => void | Promise<void>;
    artifactId?: string;
    baseVersionId?: string;
    publicationId?: string;
    /** Request a new version even when the bytes match the newest version. */
    forceNewVersion?: boolean;
    description?: string;
    /** Publish under a new Artifact even when a same-named one exists. */
    forceNewArtifact?: boolean;
    name: string;
    /** When set, this artifact was declared inside a subagent: its upsert
     * must carry parentSubagentId so products hang off the subagent's child
     * SubTask, not a per-execution SubTask. Mirrors the execute* path. */
    parentSubagentId?: string;
    path: string;
    /**
     * Chip-reference + claim-id accumulator from the calling run scope. Drains
     * the entries tagged with this version's ``turnId`` when a report Artifact
     * version is persisted, so chips survive reloads and claim ids link to the
     * report via ``stated_in`` edges. Passed per-call by the run (``runs/index.ts``)
     * rather than held as a singleton instance field so concurrent runs in one
     * process never overwrite each other's accumulator.
     */
    referencesProvider?: (turnId?: string) => { references: ComposerReference[]; claimIds: string[] };
    sessionId: string;
    sourcePath: string;
    turnId?: string;
    /**
     * Set only by a reader-initiated publish (the transcript's "publish as
     * artifact" on a stopped run's file), never by a model `declare_artifact`
     * call. It keeps `origin: "llm_declared"` — the reviewer-candidate audit
     * requires that origin — but records who acted in
     * `originMeta.publishedBy: "reader"` together with the run the reader
     * published from, so the version does not claim the model declared it.
     */
    publishedByRunId?: string;
    workspaceRoot: string;
  }): Promise<{
    artifact: ScientificArtifact;
    /** Set when this version continued a chain another Session created. The
     *  tool result carries it so the model can say where the chain came from
     *  instead of presenting a foreign v4 as its own first product. */
    continuedFrom?: { sessionId: string; sessionTitle: string; version: number };
    instruction?: string;
    version: ScientificArtifactVersion;
  }> {
    const derivations = await this.store.listArtifactDerivations(options.sessionId);
    // Defence-in-depth: the derivation `path` is stored normalised (the runner
    // writes `createdFiles` as clean relative paths). A caller that passes an
    // LLM-style `./`-prefixed `sourcePath` (e.g. `./report.md` vs stored
    // `report.md`) used to fail this string-equality match, leaving `run`
    // unset so the gated second observe never fired and the Artifact node was
    // never written to the memory graph (report.md in session 166856ed). The
    // primary fix is at runs/index.ts:createArtifactBindings (it normalises
    // `input.path` before building `sourcePath`); normalise both sides here
    // too so a divergence in any caller can't silently drop the Artifact node.
    const normalisedSourcePath = normalizeWorkspaceRelativePath(options.workspaceRoot, options.sourcePath);
    const derivation = derivations
      .filter((item) => item.path === normalisedSourcePath)
      .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
    const executionId = derivation?.executionRunIds.at(-1);
    const recordedRuns = executionId ? await this.store.listExecutionRuns(options.sessionId) : [];
    // Runs are append-only: a later reconciliation appends the real outcome
    // under the same Execution ID, so the settled row wins over an
    // unconfirmed observation of the same execution.
    const run = executionId
      ? settledExecutionRun(recordedRuns, executionId) ?? recordedRuns.find((item) => item.id === executionId)
      : undefined;
    const code = run ? (await this.cas.read(run.code.hash)).toString("utf8") : "";
    // Older remote runs may carry a Runner-owned digest in this field. Only
    // local snapshots can establish which catalog version the execution used.
    const remoteExecution = Boolean(run?.remoteHostAlias) || (run?.runnerId ?? "local") !== "local";
    const executionSnapshot = run?.workspaceSnapshot && !remoteExecution
      ? await workspaceSnapshotManifest(this.versions, run.workspaceSnapshot)
      : undefined;
    const inputHashes = executionSnapshot && new Map(executionSnapshot.files.map(file => [file.path, file.content.digest.slice(7)]));
    const inputs = remoteExecution
      ? { versionIds: [], compositeKeys: [] }
      : this.inferredArtifactInputs(options.sessionId, options.name, code, run?.id, inputHashes);
    const sourceFileInputs = this.inferredSourceFileInputs(options.sessionId, options.name, code);
    const kind = this.artifactKind(options.path);
    const isReportKind = kind === "markdown" || kind === "latex" || kind === "report";
    // A report writer may redeclare the same logical artifact without carrying
    // base_version_id.  Retain only the old chip mappings still named by the
    // revised text; otherwise unchanged [evidenceN] markers become dead links.
    // The same resolved artifact scopes replayable reference reservations: a
    // new artifact must not inherit an earlier report's sources, and a
    // revision's replay drops entries whose alias the revised body removed.
    const existingId = isReportKind && !options.forceNewArtifact
      ? options.artifactId
        ?? (await this.store.listArtifacts(options.sessionId)).find(item => item.name === options.name)?.id
      : undefined;
    let inheritedReferences: ComposerReference[] | undefined;
    let bodyAliases: Set<string> | undefined;
    if (existingId) {
      const versions = await this.store.listArtifactVersions(options.sessionId, existingId);
      const previous = options.baseVersionId
        ? versions.find((version) => version.id === options.baseVersionId)
        : versions.filter((version) => version.sessionId === options.sessionId).at(-1);
      const source = await readFile(resolveWorkspaceFile(options.workspaceRoot, options.path), "utf8");
      bodyAliases = new Set([...source.matchAll(/\[([a-z]+\d+)\]/gi)].map((match) => match[1]!.toLowerCase()));
      if (previous?.references?.length) {
        inheritedReferences = previous.references.filter((reference) => bodyAliases!.has(reference.label.toLowerCase()));
      }
    }
    // Register FIRST, drain AFTER. registerWorkspaceArtifact reads the file
    // (ENOENT if the LLM declared a path that doesn't exist yet) and throws
    // before any version lands. If we drained the chip/claim buffer before
    // register — as we used to — that throw swallows the buffer: the LLM
    // retries declare_artifact with the right path, the version lands, but
    // references=[] so every [alias] chip in the report degrades to plain
    // text with no error. Draining post-register keeps the buffer intact
    // across a failed declaration; only a successful report version pulls
    // chips onto itself. Drain is scoped by turnId so a report in one
    // execution context (leader run vs. report-writer subagent) drains only
    // the chip references that context's declare_claim calls pushed.
    const snapshot = isReportKind ? options.referenceSnapshot?.(options.turnId, existingId, bodyAliases) : undefined;
    const publicationReferences = snapshot
      ? [...new Map([...(inheritedReferences ?? []), ...snapshot.references].map(ref => [ref.label, ref])).values()]
      : inheritedReferences;
    const { artifact, version } = await this.registerWorkspaceArtifact({
      ...(isReportKind && options.validateReport ? { beforeCreateVersion: async (candidate: Readonly<ArtifactVersionInput>) => {
        const body = (await this.dataCas.read(candidate.content.hash)).toString("utf8");
        await options.validateReport?.({ kind, body, references: candidate.references ?? [] });
      } } : {}),
      artifactId: options.artifactId, baseVersionId: options.baseVersionId, publicationId: options.publicationId,
      ...(options.forceNewVersion ? { forceNewVersion: true } : {}),
      ...(options.description ? { description: options.description } : {}),
      ...(options.forceNewArtifact ? { forceNewArtifact: true } : {}),
      ...(run ? { executionRunIds: [run.id] } : {}),
      inputArtifactVersionIds: inputs.versionIds,
      kind,
      logicalName: options.name,
      origin: "llm_declared",
      originMeta: {
        declaredPath: options.sourcePath,
        ...(options.parentSubagentId ? { subagentId: options.parentSubagentId } : {}),
        ...(options.publishedByRunId
          ? { publishedBy: "reader", publishedByRunId: options.publishedByRunId }
          : {}),
      },
      parentSubagentId: options.parentSubagentId,
      path: options.path,
      ...(publicationReferences !== undefined ? { references: publicationReferences } : {}),
      sessionId: options.sessionId,
      sourcePath: options.sourcePath,
      turnId: options.turnId,
      workspaceRoot: options.workspaceRoot,
    });
    const drained = snapshot ?? (isReportKind && options.referencesProvider
      ? options.referencesProvider(options.turnId)
      : { references: [], claimIds: [] });
    if (drained.references.length) {
      // Write chips onto the persisted version (updateArtifactVersionReferences
      // finds the catalog record by id and persists immediately) AND mirror them
      // onto the cloned snapshot we return + emit via artifact.upserted, so live
      // consumers see the references without re-reading the store.
      const references = [...new Map([...(version.references ?? []), ...drained.references].map(ref => [ref.label, ref])).values()];
      this.store.updateArtifactVersionReferences(options.sessionId, version.id, references);
      version.references = structuredClone(references);
    }
    snapshot?.commit(artifact.id);
    if (drained.claimIds.length && this.memoryGraphSink) {
      this.memoryGraphSink.linkClaimsToReport(artifact.id, version.version, drained.claimIds, options.sessionId);
    }
    if (run && this.memoryGraphSink) {
      const environment = run.environmentRevisionId
        ? this.store.listEnvironmentRevisions().find((item) => item.id === run.environmentRevisionId)
        : undefined;
      this.memoryGraphSink.observeExecution({
        codeHash: run.code.hash,
        envHash: environment?.snapshot.hash ?? null,
        executionId: run.id,
        exitCode: run.exitCode,
        finishedAt: run.finishedAt,
        language: run.language,
        producedArtifacts: [{
          artifactId: artifact.id,
          contentHash: version.content.hash,
          inputArtifactVersions: inputs.compositeKeys,
          logicalName: artifact.name,
          mediaType: version.mediaType,
          path: version.sourcePath ?? artifact.name,
          projectId: artifact.projectId,
          turnId: version.turnId,
          version: version.version,
        }],
        sessionId: options.sessionId,
        startedAt: run.startedAt,
        status: run.status,
        stderrHash: run.stderr.hash,
        stdoutHash: run.stdout.hash,
        // The executeShell / executeScientific paths go through the wrapper
        // and inherit ``toolType: "execution"`` from there. This direct
        // sink call (artifact-manager style: declareWorkspaceArtifact) writes
        // a fresh ToolCall with the same classification; ``toolName`` is the
        // raw tool identifier (run_shell / run_python / run_r) so the canvas
        // can render it without joining the Code node.
        toolType: "execution",
        toolName: run.tool,
        tool: run.tool,
        turnId: run.turnId,
        parentSubagentId: options.parentSubagentId,
        inputSourceFiles: sourceFileInputs,
      });
    }
    const continuedFrom = artifact.createdInSessionId === options.sessionId ? undefined : (() => {
      const versions = this.store.listArtifactVersions(options.sessionId, artifact.id)
        .filter((candidate) => candidate.id !== version.id && candidate.version <= version.version);
      const base = options.baseVersionId
        ? versions.find((candidate) => candidate.id === options.baseVersionId)
        : undefined;
      return {
        sessionId: artifact.createdInSessionId,
        sessionTitle: artifact.createdInSessionTitle,
        version: base?.version ?? versions.at(-1)?.version ?? Math.max(1, version.version - 1),
      };
    })();
    return { artifact, ...(continuedFrom ? { continuedFrom } : {}), version };
  }

  /** Infer the artifact inputs a piece of code read by scanning the code text
   * for other artifacts' logical names. Returns BOTH the SessionStore UUIDs
   * (for ``inputArtifactVersionIds``, the persisted provenance contract) and
   * the graph composite-key pairs ``{artifactId, version}`` (for the ``input``
   * edge payload) in one pass. The execution tree pins the matching bytes;
   * historical runs with no tree retain the latest-version fallback. The
   * selected version supplies both identities without extra store reads. The
   * composite-key form never touches the ``inputArtifactVersionIds`` field,
   * keeping the UUID contract intact for the legacy endpoint fallback,
   * reviewer-specialist, and annotation paths. */
  private inferredArtifactInputs(
    sessionId: string,
    outputPath: string,
    code: string,
    producingExecutionId?: string,
    inputHashes?: ReadonlyMap<string, string>,
  ): { versionIds: string[]; compositeKeys: Array<{ artifactId: string; version: number }> } {
    const versionIds: string[] = [];
    const compositeKeys: Array<{ artifactId: string; version: number }> = [];
    for (const artifact of this.store.listArtifacts(sessionId)) {
      const mentionsName = code.includes(artifact.logicalName);
      if (artifact.logicalName === outputPath || (!inputHashes && !mentionsName)) continue;
      const versions = this.store.listArtifactVersions(sessionId, artifact.id);
      // A materialized old revision can be the file the execution actually
      // read even when the catalog already has a newer version. Match the
      // immutable execution tree instead of silently drifting to latest.
      const version = inputHashes
        ? versions.findLast(item => {
          const path = item.sourcePath ?? artifact.logicalName;
          return (mentionsName || code.includes(path)) && item.content.hash === inputHashes.get(path);
        })
        : versions.at(-1);
      if (!version) continue;
      // Multiple declared files can come from one execution. A sibling output
      // is not an input merely because the write path appears in the code.
      if (producingExecutionId && version.executionRunIds.includes(producingExecutionId)) continue;
      versionIds.push(version.id);
      compositeKeys.push({ artifactId: artifact.id, version: version.version });
    }
    return { versionIds, compositeKeys };
  }

  /** Infer the uploaded SourceFile inputs a piece of code read by scanning the
   * code text for uploaded files' names. Symmetric to ``inferredArtifactInputs``
   * but for SourceFile (uploaded files) instead of Artifact (produced files).
   * Returns the deterministic ``file_id`` keys
   * (``source_file:session:<sessionId>:<path>`` — the same key
   * ``upsert_source_file`` uses, so re-runs merge into the same edge) for the
   * ``input_source_files`` payload field. SourceFile has no version, so unlike
   * ``inferredArtifactInputs`` there is no version/composite-key form.
   *
   * Why this is a separate path and not folded into ``inferredArtifactInputs``:
   * uploaded files live in the catalog as ``ScientificArtifact`` with
   * ``origin === "user_upload"``, but in the graph they are ``SourceFile`` nodes
   * (block 1), NOT ``Artifact`` nodes — ``registerWorkspaceArtifact`` writes
   * only the catalog, not the graph; the graph's Artifact nodes come solely from
   * ``declareWorkspaceArtifact`` / ``observeExecution``. So
   * ``inferredArtifactInputs``'s ``MATCH (inA:Artifact {artifact_id, version})``
   * can never hit an uploaded file (no such Artifact node exists). This method
   * scans the same catalog but emits ``file_id`` keys for the distinct
   * ``SourceFile -[:input]-> Code`` edge path. Same grain as
   * ``inferredArtifactInputs`` (``code.includes(name)``, no AST parsing — the
   * "zero store reads" design, see the comment on
   * ``inferredArtifactInputs`` line 329), by intent: the upload path/basename
   * appearing in the code is the same heuristic artifact logical names use.
   *
   * The upload handler (``registerWorkspaceArtifact`` with ``origin:
   * "user_upload"``) sets ``logicalName = path`` (the workspace-relative
   * basename; uploads are sanitized to a single-segment basename, so
   * ``logicalName`` IS the basename and also the full path). Both the basename
   * and the full path are matched so ``pd.read_csv("data.csv")`` and
   * ``pd.read_csv("uploads/data.csv")`` both hit (the latter only if a future
   * caller relaxes the single-segment sanitizer; today the two are equal). */
  private inferredSourceFileInputs(
    sessionId: string,
    outputPath: string | undefined,
    code: string,
  ): Array<{ fileId: string }> {
    const out: Array<{ fileId: string }> = [];
    for (const artifact of this.store.listArtifacts(sessionId)) {
      if (artifact.origin !== "user_upload") continue;
      // logicalName == the uploaded basename (== the full workspace-relative
      // path today, since uploads are sanitized to a single segment). Match
      // both the basename and the full path so either form the code wrote hits.
      const path = artifact.logicalName;
      if (!path) continue;
      // Exclude self-output: if this uploaded file's name equals the artifact
      // currently being declared (outputPath), it is not an input. Mirrors
      // inferredArtifactInputs's ``artifact.logicalName === outputPath`` guard.
      if (outputPath && path === outputPath) continue;
      const base = path.includes("/") ? (path.split("/").pop() ?? path) : path;
      if (!code.includes(base) && !code.includes(path)) continue;
      out.push({ fileId: `source_file:session:${sessionId}:${path}` });
    }
    return out;
  }

  private async recordGeneratedFiles(options: {
    artifactPathPrefix?: string;
    code: string;
    executionId: string;
    finishedAt: string;
    paths: string[];
    parentSubagentId?: string;
    sessionId: string;
    toolCallId?: string;
    toolName: "run_python" | "run_r" | "run_shell" | "run_direct_shell";
    turnId: string;
    workspaceRoot: string;
    workspaceSnapshot?: AgentStateRef;
    workspaceVersion?: AgentStateRef;
  }): Promise<void> {
    const derivations: ArtifactDerivation[] = [];
    const workspaceRevisions: WorkspaceFileRevisionInput[] = [];
    if (!options.paths.length) return;
    if (!options.workspaceSnapshot) throw new Error("Runner did not return a committed Workspace snapshot; file provenance was not inferred from mutable files");
    const manifest = await workspaceSnapshotManifest(this.versions, options.workspaceSnapshot, options.paths);
    const files = new Map(manifest.files.map((file) => [file.path, file]));
    const links = new Set(manifest.links.map((link) => link.path));
    for (const path of options.paths) {
      // Runner's quota/change scan includes caches and installed dependencies.
      // They are not restorable artifacts when this immutable receipt excludes
      // their directory. Keep the receipt and Runner result unchanged for audit.
      if (manifest.excludedPaths.some((directory) => path.startsWith(`${directory}/`))) continue;
      const logicalPath = options.artifactPathPrefix ? `${options.artifactPathPrefix}/${path}` : path;
      const file = files.get(path);
      // A committed symlink carries no content hash, so it has no artifact
      // derivation or workspace-file revision. The Runner's createdFiles and
      // modifiedFiles keep listing it; only content-derived provenance skips it.
      if (!file && links.has(path)) continue;
      if (!file) throw new Error(`Execution output is absent from its committed snapshot: ${path}`);
      await this.versions.verifyRef(file.content);
      const content = { hash: file.content.digest.slice(7), size: file.content.size };
      derivations.push({
        content,
        createdAt: options.finishedAt,
        executionRunIds: [options.executionId],
        // One immutable derivation per execution/path, including retries after a
        // process restart or a write whose acknowledgement was lost.
        id: `execution-output:${createHash("sha256").update(JSON.stringify([
          options.sessionId, options.executionId, logicalPath,
        ])).digest("hex")}`,
        path: logicalPath,
        sessionId: options.sessionId,
        sourceType: "generated",
        turnId: options.turnId,
      });
      workspaceRevisions.push({
        ...(options.workspaceVersion ? { publicationVersion: options.workspaceVersion } : {}),
        contentHash: content.hash,
        executionRunId: options.executionId,
        mode: "write",
        modifiedAt: await recordedWorkspaceModifiedAt(options.workspaceRoot, path, content.hash, content.size, options.finishedAt),
        origin: options.parentSubagentId ? "subagent" : "tool",
        path: logicalPath,
        runId: options.turnId,
        size: file.content.size,
        ...(options.parentSubagentId ? { subagentId: options.parentSubagentId } : {}),
        ...(options.toolCallId ? { toolCallId: options.toolCallId } : {}),
        toolName: options.toolName,
      });
    }
    if (workspaceRevisions.length) {
      await this.store.recordWorkspaceFileRevisions(options.sessionId, workspaceRevisions);
      await this.store.appendArtifactDerivations(options.sessionId, derivations);
    }
  }

  /** Fire-and-forget mirror of one execution to the memory graph. Never throws. */
  private observeExecution(payload: Omit<ObserveExecutionPayload, "toolType"> & { toolType?: string }): void {
    // An unconfirmed observation is not a job outcome: the graph must not
    // report it as a success or as a failure. A later reconciliation mirrors
    // the real outcome for the same Execution ID.
    if (payload.status === "unconfirmed") return;
    this.memoryGraphSink?.observeExecution({
      toolType: "execution",
      ...payload,
    } as ObserveExecutionPayload);
  }

  /**
   * Hash a "job definition" (workload id + sorted JSON inputs) so the Code
   * node for an NPU job has a stable, content-derived ``code_hash`` that the
   * Neo4j MERGE can index. NPU jobs have no source code text (the workload
   * binary lives on the host runner), so the hash is over "what was asked
   * for" — same workload + same inputs ⇒ same hash ⇒ same Code node.
   * Deterministic JSON.stringify with sorted keys keeps the input order from
   * leaking into the digest.
   */
  private npuJobDefinitionHash(job: NpuJob): string {
    const canonical = JSON.stringify(job.inputs ?? {}, Object.keys(job.inputs ?? {}).sort());
    return createHash("sha256").update(`${job.workloadId}\n${canonical}`).digest("hex");
  }

  /** Map an NpuJobState onto the graph's status vocabulary. Non-terminal states
   *  are returned as undefined so the caller can short-circuit (the agent's
   *  result polling will eventually reach a terminal state and re-mirror). */
  private static npuStateToStatus(state: NpuJobState): "succeeded" | "failed" | "cancelled" | undefined {
    switch (state) {
      case "succeeded":
        return "succeeded";
      case "failed":
        return "failed";
      case "cancelled":
        return "cancelled";
      case "interrupted":
        return "failed";
      case "queued":
      case "running":
        return undefined;
    }
  }

  /**
   * Fire-and-forget mirror of one terminal NPU job's state to the memory
   * graph. Never throws. Called from the workspace layer after the job's
   * created files were declared as artifacts — only mirrors the ToolCall +
   * Code and links it to the already-mirrored Artifact versions. Jobs that
   * haven't reached a terminal state are skipped (no empty ToolCall stub).
   *
   * ``artifacts`` carries the subset of ``declareNpuJobArtifacts`` outputs
   * that landed successfully (``ok: true`` only — failed declarations have
   * no artifact_id to hang a ``produces`` edge off). The workspace layer
   * shapes them into the lightweight ``{artifactId, path, version}`` form;
   * the recorder enriches each entry with the catalog's logicalName /
   * mediaType / projectId / contentHash so the sink payload satisfies
   * ``MemoryGraphProducedArtifact``.
   */
  observeNpuJob(
    job: NpuJob,
    options: {
      artifacts: Array<{ artifact_id: string; path: string; version: number }>;
      parentSubagentId?: string;
      sessionId: string;
      turnId: string;
    },
  ): void {
    try {
      const status = ProvenanceRecorder.npuStateToStatus(job.state);
      if (!status) {
        // Non-terminal (queued/running). Result was polled before the job
        // finished; the agent will re-poll and we'll get another shot then.
        return;
      }
      const producedArtifacts = this.enrichNpuArtifacts(options.sessionId, options.artifacts);
      this.observeExecution({
        executionId: job.id,
        sessionId: options.sessionId,
        turnId: options.turnId,
        tool: "run_npu_job",
        toolName: "run_npu_job",
        language: null,
        codeHash: this.npuJobDefinitionHash(job),
        exitCode: job.exitCode ?? null,
        status,
        startedAt: job.startedAt ?? job.createdAt,
        finishedAt: job.finishedAt ?? job.updatedAt,
        producedArtifacts,
        stdoutHash: null,
        stderrHash: null,
        envHash: job.environmentRevisionId
          ? this.store.listEnvironmentRevisions().find((revision) => revision.id === job.environmentRevisionId)?.snapshot.hash ?? null
          : null,
        parentSubagentId: options.parentSubagentId,
      });
    } catch (error) {
      // Memory-graph mirror must never bubble up into the agent loop. Swallow
      // and log via the sink's own warn path (it catches its own errors
      // independently) — this guard only catches errors thrown before the
      // sink call (e.g. when listEnvironmentRevisions throws on a corrupt
      // catalog), which would otherwise tear down the result binding.
      void error;
    }
  }

  /** Look up each lightweight artifact in the catalog and return the full
   *  ``MemoryGraphProducedArtifact`` shape. Versions that have already been
   *  pruned (no match) are skipped with an empty entry so the produces edge
   *  doesn't dangle on a missing Artifact node — but the artifact_id / path /
   *  version still gets through so the sink can attach a partial edge. The
   *  sink call itself is no-op when its target Neo4j nodes are absent, so a
   *  missing version record is silent (matches ``recordGeneratedFiles``'s
   *  fire-and-forget contract). */
  private enrichNpuArtifacts(
    sessionId: string,
    artifacts: Array<{ artifact_id: string; path: string; version: number }>,
  ): Array<{ artifactId: string; path: string; version: number; logicalName: string; mediaType: string; projectId: string; contentHash?: string; turnId?: string }> {
    if (!artifacts.length) return [];
    const artifactsById = new Map(this.store.listArtifacts(sessionId).map((entry) => [entry.id, entry]));
    const out: Array<{ artifactId: string; path: string; version: number; logicalName: string; mediaType: string; projectId: string; contentHash?: string; turnId?: string }> = [];
    for (const item of artifacts) {
      const artifact = artifactsById.get(item.artifact_id);
      const versions = this.store.listArtifactVersions(sessionId, item.artifact_id);
      const version = versions.find((entry) => entry.version === item.version) ?? versions.at(-1);
      if (!version || !artifact) {
        // Catalog miss — still emit a minimal entry so the agent's view of
        // produced files keeps its row count, but skip the rich fields. The
        // sink tolerates missing nodes (MERGE skips absent targets).
        continue;
      }
      out.push({
        artifactId: item.artifact_id,
        contentHash: version.content.hash,
        logicalName: artifact.name,
        mediaType: version.mediaType,
        path: item.path,
        projectId: version.projectId,
        turnId: version.turnId,
        version: item.version,
      });
    }
    return out;
  }

  async executeShell(options: RecordShellExecutionOptions): Promise<ShellExecutionResult> {
    const executionId = options.executionId ?? randomUUID();
    const sandbox = await runnerSandboxKind(options.runnerClient);
    const shellSpec = await this.cas.put(DEFAULT_SHELL_ENVIRONMENT_PACKAGE_SPEC);
    if (shellSpec.hash !== DEFAULT_SHELL_ENVIRONMENT_PACKAGE_SPEC_HASH) {
      throw new Error("Shell environment package spec hash is inconsistent");
    }
    const code = await this.cas.put(options.code);
    let result: ShellExecutionResult;
    try {
      result = await (options.dispatch ?? options.runnerClient.executeShell.bind(options.runnerClient))({
        agentId: options.agentId,
        ...(options.directAuthorization ? { directAuthorization: options.directAuthorization } : {}),
        code: options.code,
        ...(options.recoveryMetadataPath ? { recoveryMetadataPath: options.recoveryMetadataPath } : {}),
        ...(options.recoveryContext ? { recoveryContext: options.recoveryContext } : {}),
        ...(options.environmentId ? { environmentId: options.environmentId } : {}),
        ...(options.environmentRevisionId ? { environmentRevisionId: options.environmentRevisionId } : {}),
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(options.executionTimeoutMs !== undefined ? { executionTimeoutMs: options.executionTimeoutMs } : {}),
        ...(options.kernelIdleTimeoutMs !== undefined ? { kernelIdleTimeoutMs: options.kernelIdleTimeoutMs } : {}),
        ...(options.kernelMode !== undefined ? { kernelMode: options.kernelMode } : {}),
        ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
        ...(options.maxWorkspaceBytes !== undefined ? { maxWorkspaceBytes: options.maxWorkspaceBytes } : {}),
        ...(options.maxCpuCores !== undefined ? { maxCpuCores: options.maxCpuCores } : {}),
        ...(options.cpuCoreIds !== undefined ? { cpuCoreIds: options.cpuCoreIds } : {}),
        executionId,
        permissionEpoch: options.permissionEpoch,
        ...(options.readOnlyWorkspaceRoot ? { readOnlyWorkspaceRoot: options.readOnlyWorkspaceRoot } : {}),
        ...(options.skillPackagesRoot ? { skillPackagesRoot: options.skillPackagesRoot } : {}),
        ...(options.sandboxEgressProxy ? { sandboxEgressProxy: options.sandboxEgressProxy } : {}),
        ...(options.githubReadToken ? { githubReadToken: options.githubReadToken } : {}),
        ...(options.ptcBridge ? { ptcBridge: options.ptcBridge } : {}),
        ...(options.runnerWorkspaceKey ? { runnerWorkspaceKey: options.runnerWorkspaceKey } : {}),
        ...(options.workspaceExternalRoot ? { workspaceExternalRoot: options.workspaceExternalRoot } : {}),
        ...(options.npuDevices?.length ? { npuDevices: options.npuDevices } : {}),
        workspaceRoot: options.workspaceRoot,
        ...(options.explicitHandoff ? { explicitHandoff: true } : {}),
      }, options.signal);
    } catch (error) {
      // A managed dispatch joins an independently running execution. Losing
      // that observation records uncertainty, never a terminal verdict. The
      // coordinator can later append its verified receipt under the same ID.
      const timestamp = new Date().toISOString();
      await this.store.appendExecutionRun({
        cgroupMode: "unavailable",
        code,
        createdFiles: [],
        environmentRevisionId: systemShellEnvironmentRevisionId(sandbox),
        envSnapshot: null,
        exitCode: null,
        finishedAt: timestamp,
        id: executionId,
        kernelId: `ephemeral:${executionId}`,
        kernelMode: options.kernelMode ?? "ephemeral",
        language: "shell",
        modifiedFiles: [],
        networkAccessRevision: epochSandboxNetworkAccess(options.permissionEpoch).revision,
        networkPolicy: options.directAuthorization ? "host" : options.permissionEpoch.networkPolicy,
        permissionEpochId: options.permissionEpoch.id,
        ...(options.remoteHostAlias ? { remoteHostAlias: options.remoteHostAlias } : {}),
        ...(options.runnerId ? { runnerId: options.runnerId } : {}),
        runnerVersion: "unavailable",
        sandbox: options.directAuthorization ? "none" : sandbox,
        ...(options.directAuthorization ? { directAuthorization: options.directAuthorization } : {}),
        sessionId: options.sessionId,
        startedAt: timestamp,
        // A dispatch that threw may still have run the command to completion;
        // only the caller's committed outcome (or an abort) is a verdict.
        status: options.dispatch && options.executionId ? "unconfirmed" : options.completionStatus?.() ?? lostOutcomeStatus(options.signal),
        stderr: await this.cas.put(error instanceof Error ? error.message : "Runner shell execution failed"),
        stdout: await this.cas.put(""),
        tool: options.directAuthorization ? "run_direct_shell" : "run_shell",
        ...(options.toolCallId ? { toolCallId: options.toolCallId } : {}),
        toolVersion: "1.1.0",
        turnId: options.turnId,
        workingDirectory: "unavailable",
      });
      throw error;
    }

    return await this.commitExistingShellExecutionResult(
      prepareShellExecutionContext({ ...options, executionId }),
      redactShellResultSecrets(result, [
        ...(options.githubReadToken ? [options.githubReadToken] : []),
        ...(options.ptcBridge?.token ? [options.ptcBridge.token] : []),
      ]),
      options.runnerClient, settledOutcome(result, options.completionStatus),
    );
  }

  /** Record a verified terminal failure with no execution result. This is not
   * an observation-error handler: the caller must first verify the original
   * Runner, owner and terminal evidence. No environment or execution is read. */
  async commitExistingShellExecutionFailure(
    options: ShellExecutionContext,
    failure: ShellExecutionFailure,
  ): Promise<void> {
    options = structuredClone(options);
    failure = structuredClone(failure);
    if ((failure.state !== "failed" && failure.state !== "cancelled")
      || !failure.finishedAt || Number.isNaN(Date.parse(failure.finishedAt))) {
      throw new Error("Authoritative shell failure requires a terminal state and stable completion time");
    }
    const resultDigest = createHash("sha256").update(canonicalize(JSON.parse(JSON.stringify({
      context: options, failure,
    })))).digest("hex");
    const existing = settledExecutionRun(await this.store.listExecutionRuns(options.sessionId), options.executionId);
    if (existing?.resultDigest && existing.resultDigest !== resultDigest) {
      throw executionResultConflict("EXECUTION_RESULT_CONFLICT: existing result digest differs");
    }
    // A missing result provides no measured exit code, runtime environment,
    // sandbox or kernel identity. Keep those unknown, not fabricated success.
    await this.store.appendExecutionRun({
      cgroupMode: "unavailable",
      code: await this.cas.put(options.code),
      createdFiles: [],
      environmentRevisionId: null,
      envSnapshot: null,
      exitCode: null,
      finishedAt: failure.finishedAt,
      id: options.executionId,
      kernelId: `unavailable:${options.executionId}`,
      kernelMode: null,
      language: "shell",
      modifiedFiles: [],
      networkAccessRevision: epochSandboxNetworkAccess(options.permissionEpoch).revision,
      networkPolicy: options.directAuthorization ? "host" : options.permissionEpoch.networkPolicy,
      permissionEpochId: options.permissionEpoch.id,
      ...(options.remoteHostAlias ? { remoteHostAlias: options.remoteHostAlias } : {}),
      ...(options.runnerId ? { runnerId: options.runnerId } : {}),
      resultDigest,
      runnerVersion: "unavailable",
      sandbox: "unavailable",
      ...(options.directAuthorization ? { directAuthorization: options.directAuthorization } : {}),
      sessionId: options.sessionId,
      // Before admission there is no start timestamp; a zero-duration audit is
      // anchored to the verified rejection/cancellation receipt instead.
      startedAt: failure.startedAt ?? failure.finishedAt,
      status: failure.state,
      stderr: await this.cas.put(failure.error ?? `Runner execution ${failure.state} without a result`),
      stdout: await this.cas.put(""),
      tool: options.directAuthorization ? "run_direct_shell" : "run_shell",
      ...(options.toolCallId ? { toolCallId: options.toolCallId } : {}),
      toolVersion: "1.1.0",
      turnId: options.turnId,
      workingDirectory: "unavailable",
    });
  }

  /** Archive an already completed execution without submit/start/execute access.
   * All writes are content-addressed or use stable execution/path keys. A failed
   * environment/artifact sync can be retried with the same immutable receipt. */
  async commitExistingShellExecutionResult(
    options: ShellExecutionContext,
    result: ShellExecutionResult,
    runnerClient: Pick<RunnerClient, "listEnvironments" | "listEnvironmentRevisions" | "environmentSnapshot">,
    status: ExecutionRun["status"] = result.exitCode === 0 ? "succeeded" : "failed",
  ): Promise<ShellExecutionResult> {
    options = structuredClone(options);
    result = redactShellResultSecrets(structuredClone(result), []);
    const executionId = options.executionId;
    if (result.executionId !== executionId) throw executionResultConflict("EXECUTION_RESULT_CONFLICT: execution identity mismatch");
    // JSON round-tripping matches the persisted context and strips optional
    // undefined properties; canonical ordering makes restarts/order irrelevant.
    const resultDigest = createHash("sha256").update(canonicalize(JSON.parse(JSON.stringify({
      context: options, result, status,
    })))).digest("hex");
    const existing = settledExecutionRun(await this.store.listExecutionRuns(options.sessionId), executionId);
    if (existing?.resultDigest && existing.resultDigest !== resultDigest) {
      throw executionResultConflict("EXECUTION_RESULT_CONFLICT: existing result digest differs");
    }
    // A retry of a finalization that already committed this immutable receipt
    // would append the identical run row, and the store rewrites
    // execution-runs/<sessionId>.json even for a no-op append (a temporary
    // file replaces the same bytes: new inode, new mtime/ctime). A session
    // whose content is static must not look like it keeps changing, so skip
    // only that duplicate append. The environment/artifact sync below and the
    // observation record still run: they are the tail a failed attempt left
    // unfinished, which is why the receipt is retried at all.
    const runAlreadyCommitted = Boolean(existing?.resultDigest);
    const shellSpec = await this.cas.put(DEFAULT_SHELL_ENVIRONMENT_PACKAGE_SPEC);
    if (shellSpec.hash !== DEFAULT_SHELL_ENVIRONMENT_PACKAGE_SPEC_HASH) {
      throw new Error("Shell environment package spec hash is inconsistent");
    }
    const code = await this.cas.put(options.code);
    const stdout = await this.cas.put(result.stdout);
    const stderr = await this.cas.put(result.stderr);
    // Resolve only the revision named by the immutable result. Never use the
    // environment's latest revision when recovering an older execution.
    if (options.environmentId) {
      const [environments, revisions] = await Promise.all([
        runnerClient.listEnvironments(), runnerClient.listEnvironmentRevisions(),
      ]);
      const revision = revisions.find((candidate) => candidate.id === result.environmentRevisionId);
      if (!revision || revision.environmentId !== options.environmentId) throw new Error("Runner environment identity mismatch");
      const reference = await this.cas.put(await runnerClient.environmentSnapshot(revision.id));
      if (reference.hash !== revision.snapshot.hash || reference.size !== revision.snapshot.size) {
        throw new Error("Environment revision snapshot mismatch");
      }
      await this.store.replaceScientificEnvironmentCatalog(environments, revisions, options.runnerId);
    }
    if (!runAlreadyCommitted) {
      await this.store.appendExecutionRun({
        cgroupMode: result.cgroupMode,
        ...(result.assignedCpuCores !== undefined ? { assignedCpuCores: result.assignedCpuCores } : {}),
        ...(result.cpuAffinity !== undefined ? { cpuAffinity: result.cpuAffinity } : {}),
        code,
        createdFiles: options.explicitHandoff ? [] : result.createdFiles,
        environmentRevisionId: result.environmentRevisionId,
        envSnapshot: await this.putEnvSnapshot(result.environmentVariables),
        exitCode: result.exitCode,
        finishedAt: result.finishedAt,
        id: executionId,
        kernelId: result.kernelId,
        kernelMode: result.kernelMode,
        language: "shell",
      modifiedFiles: options.explicitHandoff ? [] : result.modifiedFiles,
      ...(result.networkAccessRevision ? { networkAccessRevision: result.networkAccessRevision } : {}),
      networkPolicy: result.networkPolicy,
      // F31: the runner already tells the control plane when it had to
      // downgrade the epoch's network policy (the AppContainer has no egress
      // broker, so a non-none snapshot runs offline instead of failing
      // closed). Persisting the flag here is what makes the audit trail of a
      // run match the policy the model was told about.
      ...(result.networkPolicyDowngraded ? { networkPolicyDowngraded: true } : {}),
      permissionEpochId: options.permissionEpoch.id,
      ...(options.remoteHostAlias ? { remoteHostAlias: options.remoteHostAlias } : {}),
      ...(options.runnerId ? { runnerId: options.runnerId } : {}),
      resultDigest,
      ...(result.workspaceSnapshot && !options.runnerWorkspaceKey ? { workspaceSnapshot: result.workspaceSnapshot } : {}),
        runnerVersion: result.runnerVersion,
        sandbox: result.sandbox,
        ...(options.directAuthorization ? { directAuthorization: options.directAuthorization } : {}),
        sessionId: options.sessionId,
        startedAt: result.startedAt,
        status,
        stderr,
        stdout,
        tool: options.directAuthorization ? "run_direct_shell" : "run_shell",
        ...(options.toolCallId ? { toolCallId: options.toolCallId } : {}),
        toolVersion: "1.1.0",
        turnId: options.turnId,
        workingDirectory: result.workingDirectory,
      });
    }

    const paths = [...new Set([...result.createdFiles, ...result.modifiedFiles])];
    // 远端 runner 的产出留在远端 workspace，只有模型显式 pull 回来才登记。
    // External workspace folders are never snapshotted, so their mutable files
    // cannot be content-derived; the execution record still keeps the reported
    // createdFiles/modifiedFiles.
    if (!options.runnerWorkspaceKey && !options.explicitHandoff && !options.workspaceExternalRoot) {
      await this.recordGeneratedFiles({
        artifactPathPrefix: options.artifactPathPrefix,
        code: options.code,
        executionId,
        finishedAt: result.finishedAt,
        paths,
        parentSubagentId: options.parentSubagentId,
        sessionId: options.sessionId,
        toolCallId: options.toolCallId,
        toolName: options.directAuthorization ? "run_direct_shell" : "run_shell",
        turnId: options.turnId,
        workspaceRoot: options.workspaceRoot,
        workspaceSnapshot: result.workspaceSnapshot,
        workspaceVersion: result.workspaceVersion,
      });
    }
    const shellSourceFileInputs = this.inferredSourceFileInputs(options.sessionId, undefined, options.code);
    this.observeExecution({
      executionId,
      sessionId: options.sessionId,
      turnId: options.turnId,
      tool: options.directAuthorization ? "run_direct_shell" : "run_shell",
      toolName: options.directAuthorization ? "run_direct_shell" : "run_shell",
      language: null,
      codeHash: code.hash,
      exitCode: result.exitCode,
      status,
      startedAt: result.startedAt,
      finishedAt: result.finishedAt,
      producedArtifacts: [],
      stdoutHash: stdout.hash,
      stderrHash: stderr.hash,
      envHash: options.environmentId
        ? this.store.listEnvironmentRevisions().find((revision) => revision.id === result.environmentRevisionId)?.snapshot.hash ?? null
        : null,
      parentSubagentId: options.parentSubagentId,
      inputSourceFiles: shellSourceFileInputs,
    });
    return options.explicitHandoff ? { ...result, createdFiles: [], modifiedFiles: [] } : result;
  }

  /**
   * Adopt a Runner's committed result for an execution whose outcome was left
   * unconfirmed. The command is never replayed: the caller supplies the result
   * the Runner already committed for that Execution ID.
   *
   * Runs are append-only, so this appends a NEW ExecutionRun carrying the
   * real outcome. The original unconfirmed row stays as history; readers
   * resolve the latest settled row for the Execution ID.
   */
  async adoptShellOutcome(options: {
    agentId: string;
    executionId: string;
    permissionEpoch: PermissionEpoch;
    /** The Runner's committed result. Fields an older Runner omits are absent. */
    result: Partial<ShellExecutionResult>;
    sessionId: string;
    status: SettledExecutionStatus;
    turnId: string;
    runnerId?: string;
    remoteHostAlias?: string;
    toolCallId?: string;
  }): Promise<void> {
    const runs = await this.store.listExecutionRuns(options.sessionId);
    const settled = settledExecutionRun(runs, options.executionId);
    if (settled) {
      if (settled.status !== options.status
        || (options.result.exitCode !== undefined && settled.exitCode !== options.result.exitCode)
        || (options.result.stdout !== undefined && settled.stdout.hash !== (await this.cas.put(options.result.stdout)).hash)
        || (options.result.stderr !== undefined && settled.stderr.hash !== (await this.cas.put(options.result.stderr)).hash)) {
        throw executionResultConflict("EXECUTION_RESULT_CONFLICT: adopted outcome differs");
      }
      return;
    }
    const recorded = runs.findLast((run) => run.id === options.executionId);
    const result = options.result;
    const timestamp = new Date().toISOString();
    const stdout = await this.cas.put(result.stdout ?? "");
    const stderr = await this.cas.put(result.stderr ?? "");
    const adopted: ExecutionRun = {
      ...(recorded?.accelerator !== undefined ? { accelerator: recorded.accelerator } : {}),
      ...(result.assignedCpuCores ?? recorded?.assignedCpuCores) !== undefined
        ? { assignedCpuCores: result.assignedCpuCores ?? recorded?.assignedCpuCores } : {},
      ...(result.cpuAffinity ?? recorded?.cpuAffinity) !== undefined
        ? { cpuAffinity: result.cpuAffinity ?? recorded?.cpuAffinity } : {},
      cgroupMode: result.cgroupMode ?? recorded?.cgroupMode ?? "unavailable",
      code: recorded?.code ?? await this.cas.put(""),
      createdFiles: result.createdFiles ?? recorded?.createdFiles ?? [],
      environmentRevisionId: result.environmentRevisionId ?? recorded?.environmentRevisionId ?? null,
      envSnapshot: result.environmentVariables
        ? await this.putEnvSnapshot(result.environmentVariables)
        : recorded?.envSnapshot ?? null,
      exitCode: result.exitCode ?? recorded?.exitCode ?? null,
      finishedAt: result.finishedAt ?? recorded?.finishedAt ?? timestamp,
      id: options.executionId,
      kernelId: result.kernelId ?? recorded?.kernelId ?? `ephemeral:${options.executionId}`,
      kernelMode: result.kernelMode ?? recorded?.kernelMode ?? "ephemeral",
      language: "shell",
      modifiedFiles: result.modifiedFiles ?? recorded?.modifiedFiles ?? [],
      ...(result.networkAccessRevision ?? recorded?.networkAccessRevision
        ? { networkAccessRevision: result.networkAccessRevision ?? recorded?.networkAccessRevision } : {}),
      networkPolicy: result.networkPolicy ?? recorded?.networkPolicy ?? options.permissionEpoch.networkPolicy,
      // F31: mirror the runner's downgrade flag on the adopted row too — a
      // recovered execution keeps the same audit facts as a committed one.
      ...(result.networkPolicyDowngraded ?? recorded?.networkPolicyDowngraded
        ? { networkPolicyDowngraded: true } : {}),
      permissionEpochId: recorded?.permissionEpochId ?? options.permissionEpoch.id,
      ...(options.remoteHostAlias ?? recorded?.remoteHostAlias
        ? { remoteHostAlias: options.remoteHostAlias ?? recorded?.remoteHostAlias } : {}),
      ...(options.runnerId ?? recorded?.runnerId
        ? { runnerId: options.runnerId ?? recorded?.runnerId } : {}),
      runnerVersion: result.runnerVersion ?? recorded?.runnerVersion ?? "unavailable",
      sandbox: result.sandbox ?? recorded?.sandbox ?? "none",
      ...(recorded?.directAuthorization ? { directAuthorization: recorded.directAuthorization } : {}),
      sessionId: options.sessionId,
      startedAt: result.startedAt ?? recorded?.startedAt ?? timestamp,
      status: options.status,
      stderr,
      stdout,
      tool: recorded?.tool ?? "run_shell",
      ...(options.toolCallId ?? recorded?.toolCallId
        ? { toolCallId: options.toolCallId ?? recorded?.toolCallId } : {}),
      toolVersion: recorded?.toolVersion ?? "1.1.0",
      turnId: recorded?.turnId ?? options.turnId,
      workingDirectory: result.workingDirectory ?? recorded?.workingDirectory ?? "unavailable",
    };
    await this.store.appendExecutionRun(adopted);
    this.observeExecution({
      executionId: adopted.id,
      sessionId: adopted.sessionId,
      turnId: adopted.turnId,
      tool: adopted.tool,
      toolName: adopted.tool,
      language: null,
      codeHash: adopted.code.hash,
      exitCode: adopted.exitCode,
      status: adopted.status,
      startedAt: adopted.startedAt,
      finishedAt: adopted.finishedAt,
      producedArtifacts: [],
      stdoutHash: adopted.stdout.hash,
      stderrHash: adopted.stderr.hash,
      envHash: adopted.environmentRevisionId
        ? this.store.listEnvironmentRevisions().find((revision) => revision.id === adopted.environmentRevisionId)?.snapshot.hash ?? null
        : null,
    });
  }

  async executeScientific(options: RecordExecutionOptions): Promise<PythonExecutionResult> {
    const executionId = randomUUID();
    const sandbox = await runnerSandboxKind(options.runnerClient);
    const language = options.language ?? "python";
    const kernelMode = options.kernelMode ?? "ephemeral";
    if (!options.environmentRevisionId && language === "python") {
      const packageSpec = await this.cas.put(DEFAULT_ENVIRONMENT_PACKAGE_SPEC);
      if (packageSpec.hash !== DEFAULT_ENVIRONMENT_PACKAGE_SPEC_HASH) {
        throw new Error("Environment package spec hash is inconsistent");
      }
    }
    const code = await this.cas.put(options.code);
    let result: PythonExecutionResult;

    try {
      result = await options.runnerClient.execute({
        agentId: options.agentId,
        code: options.code,
        environmentRevisionId: options.environmentRevisionId,
        ...(options.executionTimeoutMs !== undefined ? { executionTimeoutMs: options.executionTimeoutMs } : {}),
        executionId,
        ...(options.kernelIdleTimeoutMs !== undefined ? { kernelIdleTimeoutMs: options.kernelIdleTimeoutMs } : {}),
        ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
        ...(options.maxWorkspaceBytes !== undefined ? { maxWorkspaceBytes: options.maxWorkspaceBytes } : {}),
        ...(options.maxCpuCores !== undefined ? { maxCpuCores: options.maxCpuCores } : {}),
        ...(options.cpuCoreIds !== undefined ? { cpuCoreIds: options.cpuCoreIds } : {}),
        kernelMode,
        language,
        permissionEpoch: options.permissionEpoch,
        ...(options.readOnlyWorkspaceRoot ? { readOnlyWorkspaceRoot: options.readOnlyWorkspaceRoot } : {}),
        ...(options.skillPackagesRoot ? { skillPackagesRoot: options.skillPackagesRoot } : {}),
        ...(options.sandboxEgressProxy ? { sandboxEgressProxy: options.sandboxEgressProxy } : {}),
        ...(options.runnerWorkspaceKey ? { runnerWorkspaceKey: options.runnerWorkspaceKey } : {}),
        ...(options.workspaceExternalRoot ? { workspaceExternalRoot: options.workspaceExternalRoot } : {}),
        ...(options.npuDevices?.length ? { npuDevices: options.npuDevices } : {}),
        workspaceRoot: options.workspaceRoot,
        ...(options.explicitHandoff ? { explicitHandoff: true } : {}),
      }, options.signal);
    } catch (error) {
      const timestamp = new Date().toISOString();
      const stdout = await this.cas.put("");
      const stderr = await this.cas.put(error instanceof Error ? error.message : "Runner execution failed");
      await this.store.appendExecutionRun({
        cgroupMode: "unavailable",
        code,
        createdFiles: [],
        environmentRevisionId: options.environmentRevisionId ?? options.permissionEpoch.environmentRevisionId,
        envSnapshot: null,
        exitCode: null,
        finishedAt: timestamp,
        id: executionId,
        kernelId: `ephemeral:${executionId}`,
        kernelMode,
        language,
        modifiedFiles: [],
        networkAccessRevision: epochSandboxNetworkAccess(options.permissionEpoch).revision,
        networkPolicy: options.permissionEpoch.networkPolicy,
        permissionEpochId: options.permissionEpoch.id,
        ...(options.remoteHostAlias ? { remoteHostAlias: options.remoteHostAlias } : {}),
        ...(options.runnerId ? { runnerId: options.runnerId } : {}),
        runnerVersion: "unavailable",
        sandbox,
        sessionId: options.sessionId,
        startedAt: timestamp,
        // The Runner call failed, so the outcome was never observed: the
        // command may have run. Only an abort is a known outcome.
        status: lostOutcomeStatus(options.signal),
        stderr,
        stdout,
        tool: language === "python" ? "run_python" : "run_r",
        ...(options.toolCallId ? { toolCallId: options.toolCallId } : {}),
        toolVersion: "2.1.0",
        turnId: options.turnId,
        workingDirectory: "unavailable",
      });
      throw error;
    }

    const stdout = await this.cas.put(result.stdout);
    const stderr = await this.cas.put(result.stderr);
    let environmentSyncError: Error | undefined;
    try {
      if (result.environmentRevisionId !== DEFAULT_ENVIRONMENT_REVISION_ID) {
        const [environments, revisions] = await Promise.all([
          options.runnerClient.listEnvironments(),
          options.runnerClient.listEnvironmentRevisions(),
        ]);
        const revision = revisions.find((candidate) => candidate.id === result.environmentRevisionId);
        if (!revision) throw new Error(`Runner omitted Environment Revision ${result.environmentRevisionId} from its catalog`);
        const snapshot = await options.runnerClient.environmentSnapshot(revision.id);
        const reference = await this.cas.put(snapshot);
        if (reference.hash !== revision.snapshot.hash || reference.size !== revision.snapshot.size) {
          throw new Error(`Environment Revision snapshot mismatch: ${revision.id}`);
        }
        await this.store.replaceScientificEnvironmentCatalog(environments, revisions, options.runnerId);
      }
    } catch (error) {
      environmentSyncError = error instanceof Error ? error : new Error("Environment Revision sync failed");
    }
    await this.store.appendExecutionRun({
      cgroupMode: result.cgroupMode,
      ...(result.assignedCpuCores !== undefined ? { assignedCpuCores: result.assignedCpuCores } : {}),
      ...(result.cpuAffinity !== undefined ? { cpuAffinity: result.cpuAffinity } : {}),
      ...(result.workspaceSnapshot && !options.runnerWorkspaceKey ? { workspaceSnapshot: result.workspaceSnapshot } : {}),
      code,
      createdFiles: options.explicitHandoff ? [] : result.createdFiles,
      environmentRevisionId: result.environmentRevisionId,
      envSnapshot: await this.putEnvSnapshot(result.environmentVariables),
      exitCode: result.exitCode,
      finishedAt: result.finishedAt,
      id: executionId,
      kernelId: result.kernelId,
      kernelMode: result.kernelMode,
      language: result.language,
      modifiedFiles: options.explicitHandoff ? [] : result.modifiedFiles,
      ...(result.networkAccessRevision ? { networkAccessRevision: result.networkAccessRevision } : {}),
      networkPolicy: result.networkPolicy,
      // F31: same downgrade flag as the shell path — run_python / run_r can
      // hit the same AppContainer egress limitation the shell does.
      ...(result.networkPolicyDowngraded ? { networkPolicyDowngraded: true } : {}),
      permissionEpochId: options.permissionEpoch.id,
      ...(options.remoteHostAlias ? { remoteHostAlias: options.remoteHostAlias } : {}),
      ...(options.runnerId ? { runnerId: options.runnerId } : {}),
      runnerVersion: result.runnerVersion,
      sandbox: result.sandbox,
      sessionId: options.sessionId,
      startedAt: result.startedAt,
      status: result.exitCode === 0 ? "succeeded" : "failed",
      stderr,
      stdout,
      tool: result.language === "python" ? "run_python" : "run_r",
      ...(options.toolCallId ? { toolCallId: options.toolCallId } : {}),
      toolVersion: "2.1.0",
      turnId: options.turnId,
      workingDirectory: result.workingDirectory,
    });

    const paths = [...new Set([...result.createdFiles, ...result.modifiedFiles])];
    // External workspace folders are never snapshotted, so their mutable files
    // cannot be content-derived; the execution record still keeps the reported
    // createdFiles/modifiedFiles.
    if (!options.runnerWorkspaceKey && !options.explicitHandoff && !options.workspaceExternalRoot) {
      await this.recordGeneratedFiles({
        artifactPathPrefix: options.artifactPathPrefix,
        code: options.code,
        executionId,
        finishedAt: result.finishedAt,
        paths,
        parentSubagentId: options.parentSubagentId,
        sessionId: options.sessionId,
        toolCallId: options.toolCallId,
        toolName: result.language === "python" ? "run_python" : "run_r",
        turnId: options.turnId,
        workspaceRoot: options.workspaceRoot,
        workspaceSnapshot: result.workspaceSnapshot,
      });
    }
    // env snapshot hash for the provenance mirror: the revision's snapshot.hash
    // (already CAS-verified equal during sync above). Read from the store's
    // environment catalog by revision id so a sync failure (environmentSyncError)
    // doesn't block the mirror — the catalog still holds the revision snapshot.
    const envRevision = result.environmentRevisionId
      ? this.store.listEnvironmentRevisions().find((candidate) => candidate.id === result.environmentRevisionId)
      : undefined;
    const sourceFileInputs = this.inferredSourceFileInputs(options.sessionId, undefined, options.code);
    this.observeExecution({
      executionId,
      sessionId: options.sessionId,
      turnId: options.turnId,
      tool: result.language === "python" ? "run_python" : "run_r",
      toolName: result.language === "python" ? "run_python" : "run_r",
      language: result.language,
      codeHash: code.hash,
      exitCode: result.exitCode,
      status: result.exitCode === 0 ? "succeeded" : "failed",
      startedAt: result.startedAt,
      finishedAt: result.finishedAt,
      producedArtifacts: [],
      stdoutHash: stdout.hash,
      stderrHash: stderr.hash,
      envHash: envRevision?.snapshot.hash ?? null,
      parentSubagentId: options.parentSubagentId,
      inputSourceFiles: sourceFileInputs,
    });
    if (environmentSyncError) throw environmentSyncError;
    return options.explicitHandoff ? { ...result, createdFiles: [], modifiedFiles: [] } : result;
  }
}
