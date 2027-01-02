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
 * Memory-graph client + sink for the API process.
 *
 * The Node control API is the only client of the Python memory-graph service
 * (loopback :17674, Bearer ``SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN``).
 * ``MemoryGraphSink.observeExecution`` never throws into the agent loop — a
 * disabled or unreachable graph must never block chat or execution. When the
 * System Settings toggle is off (``MemoryGraphSettings.enabled === false``)
 * or the sidecar is unreachable, every call is a no-op and reads return an
 * empty subgraph.
 */

import { Buffer } from "node:buffer";

import type {
  ArtifactVersionMirror,
  ComposerReferenceKind,
  DeclareChipEntry,
  DeclareClaimInput,
  DeclareClaimResult,
  DeclareError,
  DeclareEvidenceInput,
  DeclareResult,
  MemoryGraphByEdgeResult,
  MemoryGraphChainResult,
  MemoryGraphDeleteResult,
  MemoryGraphEdge,
  MemoryGraphEdgeType,
  MemoryGraphHit,
  MemoryGraphMatchResponse,
  MemoryGraphNode,
  MemoryGraphNodeLabel,
  MemoryGraphTraceNode,
  MemoryGraphTraceResult,
  MemorySubgraph,
} from "@sciencediscovery/schema";

export type {
  ArtifactVersionMirror,
  DeclareChipEntry,
  DeclareClaimInput,
  DeclareClaimOk,
  DeclareClaimResult,
  DeclareError,
  DeclareEvidenceInput,
  DeclareResult,
} from "@sciencediscovery/schema";

import { mgLog } from "./log.js";

// Keep a wedged sidecar connection from outliving the API health probe's
// degraded fallback (1.5 s in services/api/src/http/index.ts).
const HEALTH_REQUEST_TIMEOUT_MS = 1_500;

/** `/health` is deliberately unauthenticated, so on its own it says nothing
 *  about whether this process can read the graph: /query/* needs the Bearer
 *  token, and a mismatched internal token answers 401 to every query while
 *  /health keeps saying healthy. The probe therefore asks the sidecar's O(1)
 *  authenticated ping, which touches no graph data. A graph query (the first
 *  attempt was by-node-type) would make the status depend on graph size and
 *  on the query work budget: a large local graph exceeds the interpreter's
 *  budget and answers 503 memory_graph_query_limit, which would report a
 *  healthy, authenticated service as unreachable. */
const HEALTH_AUTH_PROBE_PATH = "/internal/ping";

/** A sidecar older than the O(1) ping has no such route (404/405). In that
 *  mixed-version case the only way to test the credential is the read the
 *  citation card uses; without this fallback a 404 would be read as "token
 *  accepted" and #1352 would come back. */
const LEGACY_HEALTH_PROBE_PATH = "/query/by-node-type";
const LEGACY_HEALTH_PROBE_SESSION_ID = "__sciencediscovery_health_probe__";
const LEGACY_HEALTH_PROBE_NODE_TYPE: MemoryGraphNodeLabel = "Evidence";
const QUERY_BUDGET_REASON = "memory_graph_query_limit";

/** The reason a read carries when the sidecar answered but refused this
 *  client's credentials. Distinct from `memory_graph_unreachable` because the
 *  user cannot fix it by waiting or restarting: the internal token is wrong. */
export const MEMORY_GRAPH_UNAUTHORIZED = "memory_graph_unauthorized";

function isAuthRejection(status: number): boolean {
  return status === 401 || status === 403;
}

/** The sidecar's budget refusal, which proves the token was accepted even when
 *  the status is 503. Only this known shape may keep a healthy reading. */
async function isQueryBudgetRefusal(response: Response): Promise<boolean> {
  if (response.status !== 503) return false;
  const body = (await response.json().catch(() => null)) as { detail?: unknown } | null;
  const detail = body?.detail;
  const code = detail !== null && typeof detail === "object"
    ? (detail as Record<string, unknown>).code
    : undefined;
  return code === QUERY_BUDGET_REASON;
}

/** Aggregated provenance addressing info for one Artifact version, returned
 * by the sidecar's ``GET /query/artifact-provenance``. Every field is a hash or
 * a routing key — never a content blob (graph = directory, CAS/store =
 * warehouse). The handler uses these to fetch the bodies from CAS/store.
 *
 * ``reason`` is set (and every other field absent) when the sidecar degraded
 * (``memory_graph_unreachable``) or the version node is not in the graph
 * (``node_not_found``); the handler falls back to the store path in both cases. */
export interface ArtifactProvenanceGraphResult {
  reason?: string;
  artifactId?: string;
  version?: number;
  logicalName?: string | null;
  mediaType?: string | null;
  /** CAS hash of the produced artifact body (diff/download addressing). */
  contentHash?: string | null;
  /** Review routing key — version.turnId. */
  turnId?: string | null;
  /** Code node hashes for the code/executionLog/environments blocks. */
  codeHash?: string | null;
  stdoutHash?: string | null;
  stderrHash?: string | null;
  envHash?: string | null;
  exitCode?: number | null;
  status?: string | null;
  finishedAt?: string | null;
  startedAt?: string | null;
  /** executionId (= Code.code_id); the handler fetches the full ExecutionRun
   * from the store for language/tool if needed. */
  codeId?: string | null;
  language?: string | null;
  tool?: string | null;
  /** Messages routing key — the producing SubTask's turn_id (store filters
   * manifests by turnId, the same key review uses). */
  messagesTurnId?: string | null;
  /** Derived-from inputs (input-edge endpoints); empty when the run read no
   * inputs or the input edges are absent — the handler falls back to the
   * store's inputArtifactVersionIds in that case. Each dependency carries a
   * ``kind`` so the two endpoint shapes (Artifact version vs uploaded
   * SourceFile, which has no version) are distinguishable: a ``source_file``
   * dependency has ``fileId``/``name`` and links to a SourceFile node, while
   * an ``artifact`` dependency has ``artifactId``/``version`` and links to an
   * Artifact version. */
  dependencies?: Array<
    | { kind: "artifact"; artifactId: string; version: number; logicalName: string | null; mediaType: string | null; path: string | null }
    | { kind: "source_file"; fileId: string; name: string | null; mediaType: string | null; path: string | null }
  >;
}

export interface MemoryGraphProducedArtifact {
  artifactId: string;
  path: string;
  version: number;
  mediaType: string;
  /** Mirrors SessionStore's ScientificArtifact.logicalName onto the graph node
   * (UI renders "squares.csv" from this). Carries the same value as ``path``
   * today (Node-side logicalName == logicalPath). */
  logicalName: string;
  projectId: string;
  /** The Artifact versions this Code run read as inputs — composite-key
   * pairs ``{artifactId, version}``, NOT SessionStore UUIDs. Drives the
   * ``input`` edge (Artifact → Code) in ``upsert_execution``. Absent when the
   * run read no other artifacts. The field name intentionally differs from
   * the schema's UUID-semantic ``inputArtifactVersionIds`` to avoid one name
   * carrying two meanings. See docs/memory-graph-derived-from-impl.md §3.3. */
  inputArtifactVersions?: Array<{ artifactId: string; version: number }>;
  /** The turn this version was produced in — review routing key mirrored onto
   * the version node. */
  turnId?: string;
  /** The produced artifact's CAS content hash, mirrored onto the version node
   * (graph = directory, CAS = warehouse). */
  contentHash?: string;
}

export interface ObserveExecutionPayload {
  executionId: string;
  sessionId: string;
  turnId: string;
  tool: string;
  language: string | null;
  codeHash: string;
  exitCode: number | null;
  status: string;
  startedAt: string;
  finishedAt: string;
  /** Coarse classification of the tool (``execution`` / ``search``). Mirrored
   * onto the ToolCall node's ``tool_type`` property. The execution path sends
   * ``execution``; search/fetch callers take theirs from the tool registry.
   * The sink does not validate this — an unknown value lands verbatim (and old
   * nodes keep the pre-collapse values they were born with, which the web app
   * folds for display). */
  toolType: string;
  /** Full tool identifier (e.g. ``run_shell``). Mirrored onto the ToolCall
   * node's ``tool_name`` property so the UI can show "this was a run_shell
   * call" at a glance, and the graph can distinguish run_npu_job from
   * run_shell without joining Code. Optional — legacy nodes from before
   * the rename will not have a value (no migration backfills them). */
  toolName?: string;
  producedArtifacts: MemoryGraphProducedArtifact[];
  /** Provenance addressing info mirrored onto the Code node: CAS hashes for the
   * stdout/stderr/env blocks. null when the Node side has none (shell runs have
   * no env snapshot). Graph stores only hashes, never the blobs. */
  stdoutHash?: string | null;
  stderrHash?: string | null;
  envHash?: string | null;
  /** When set, this execution ran inside a subagent: products hang off the
   * subagent's child SubTask instead of a per-execution SubTask. Absent
   * (undefined) in main-agent context — behavior unchanged. */
  parentSubagentId?: string;
  /** Uploaded SourceFile nodes this Code run read — a distinct top-level
   * input channel from ``producedArtifacts[].inputArtifactVersions`` (SourceFile
   * has no version; endpoint key is ``fileId``). The recorder infers these by
   * scanning the code text for uploaded-file paths (same grain as
   * ``inferredArtifactInputs``). Drives the ``SourceFile -[:input]-> Code``
   * edge in ``upsert_execution``. Absent when the run read no uploaded files. */
  inputSourceFiles?: Array<{ fileId: string }>;
}

// MemorySubgraph / MemoryGraphNode / MemoryGraphEdge live in @sciencediscovery/schema
// (packages/schema/src/index.ts) and are shared with the frontend so the two
// sides cannot silently drift when new node types or fields are added.

/** Unified tool-call product. ``productType`` decides which write path
 *  the sidecar dispatches to (Paper / WebPage / DbRecord). The unused field
 *  groups are simply undefined; the request payload uses snake_case so the
 *  client→server mapping is one mechanical rename (camelCase→snake_case). */
export interface MemoryGraphToolCallProduct {
  productType: "paper" | "web_page" | "db_record";
  // paper fields
  link?: string;
  title?: string;
  identifier?: string;
  identifierType?: string;
  year?: string;
  authors?: string[];
  abstract?: string;
  source?: string;
  // web_page fields
  url?: string;
  snippet?: string;
  sourceRefs?: string[];
  /** Per-product body hash, written onto the WebPage node's
   *  ``content_hash`` property. The text itself lives in the CAS data pool,
   *  never on the node — mirroring SourceFile.content_hash /
   *  Artifact.content_hash (graph = directory, CAS = warehouse). web_page
   *  only: absent for paper / db_record products, and absent for a
   *  snippet-only search hit (nothing was fetched → nothing to hash). */
  contentHash?: string;
}

/** Unified tool-call payload. The client converts camelCase → snake_case
 *  on the way to /observe/tool-call (see MemoryGraphClient.observeToolCall). */
export interface ObserveToolCallPayload {
  taskId: string;
  sessionId: string;
  turnId: string;
  /** Full tool identifier (e.g. ``mcp__pdb__search_structures``, ``web_search``). */
  toolName: string;
  /** Coarse classification (``execution`` / ``search``; the sink stores any
   *  string verbatim, including the pre-collapse values on old nodes). */
  toolType: string;
  /** MCP source id; workspace tools (web_search / run_python) leave it undefined. */
  source?: string;
  status?: string;
  resultCount?: number;
  products: MemoryGraphToolCallProduct[];
  /** When set, this tool call ran inside a subagent: products hang off the
   *  subagent's child ToolCall instead of a per-call ToolCall. Absent in
   *  main-agent context — behavior unchanged. */
  parentSubagentId?: string;
}

// subagent = one scope SubTask node, mirrored twice: at start
// (status="running", finishedAt/summary absent) and at terminal landing
// (ON MATCH only fills gaps). Each internal toolcall is a separate child
// SubTask (built by upsert_execution / upsert_tool_call, which take
// parent_subagent_id), so the scope itself never carries products.
export interface ObserveSubagentPayload {
  subagentId: string;
  sessionId: string;
  turnId: string;
  objective: string;
  taskType: string;
  subagentType?: string;
  createdAt: string;
  /** Terminal-phase fields; absent on the start-phase call. */
  status: string;
  finishedAt?: string;
  summary?: string;
}

// Passive ResearchGoal fallback.
// Domain is inferred from message keywords, not read from any
// project, so it travels with the payload instead of being looked up.

export interface ObserveSessionFirstMessagePayload {
  sessionId: string;
  /** Deterministic ``goal:session:<sessionId>`` → re-sends stay one goal. */
  goalId: string;
  coreObjective: string;
  /** inferDomain(message); empty string when no keyword hits. */
  domain?: string;
  topicScope: string[];
  createdAt: string;
}

// Uploaded file → SourceFile node + feeds edge to ResearchGoal. The file_id is
// a deterministic ``source_file:session:<sid>:<path>`` so re-uploads merge into
// the same node. media_type/size/content_hash may be absent on partial uploads.
export interface ObserveUploadFilePayload {
  sessionId: string;
  /** Deterministic ``source_file:session:<sessionId>:<path>`` → re-uploads merge. */
  fileId: string;
  name: string;
  path: string;
  mediaType?: string;
  size?: number;
  contentHash?: string;
  createdAt: string;
}

/**
 * Lightweight keyword heuristic for a ResearchGoal's domain.
 *
 * Pure passive fallback — precision is not the goal; "the graph has a goal
 * with a plausible domain" is. Biology keywords take priority over
 * DataAnalysis so a
 * data-analysis task that happens to mention a gene lands in Biology.
 *
 * Bilingual: ScienceDiscovery users write in Chinese, so each domain pairs English
 * keywords with their Chinese equivalents. Common protein/gene symbols
 * (TP53/KRAS/EGFR/BRCA…) are treated as Biology even mid-Chinese-sentence,
 * where the English ``\b`` word boundary does not fire (CJK has no
 * whitespace) — so symbol patterns drop the boundary for that case.
 * Returns "" when no keyword hits (the goal still gets created, domain-less).
 */
const DOMAIN_KEYWORDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(mutation|gene|protein|pdb|structure|sequence|align|tp\d+|kras|egfr|brca\d?|alk|myc|ras|onco|allele|变异|突变|基因|蛋白|序列|表达)/i, "Biology"],
  [/(cell|tissue|culture|stain|flow\s*citometry|细胞|组织|培养|染色|流式)/i, "CellBiology"],
  [/(clinical|patient|cohort|survival|diagnosis|prognos|临床|患者|队列|生存率|诊断|预后)/i, "Clinical"],
  [/(mol\b|smiles|docking|binding|ligand|分子|对接|配体|结合)/i, "Chemistry"],
  [/(csv|histogram|regression|correlation|sales|直方图|回归|相关)/i, "DataAnalysis"], // last
];

export function inferDomain(text: string): string {
  for (const [pattern, domain] of DOMAIN_KEYWORDS) {
    if (pattern.test(text)) return domain;
  }
  return "";
}

/** Lossless archive of stored graph rows, independent of the bounded UI view. */
export interface MemoryGraphSnapshot {
  nodes: Array<{ id: string; labels: string[]; properties: Record<string, unknown> }>;
  edges: Array<{ source: string; target: string; type: string; properties: Record<string, unknown> }>;
}

export class MemoryGraphClient {
  private readonly shutdown = new AbortController();
  /** Stop mirror HTTP requests when the owning API is shutting down. */
  close(): void { this.shutdown.abort(); }
  private readonly snapshotRevisions = new Map<string, number>();
  /** Successful graph writes invalidate export metadata without exporting the graph to poll it. */
  snapshotRevision(sessionIds: string[]): number[] { return sessionIds.map((id) => this.snapshotRevisions.get(id) ?? 0); }
  private recordSnapshotChange(body: unknown): void {
    if (!body || typeof body !== "object") return;
    const value = body as { session_id?: unknown; session_ids?: unknown };
    const sessions = Array.isArray(value.session_ids) ? value.session_ids : [value.session_id];
    for (const id of sessions) if (typeof id === "string") this.snapshotRevisions.set(id, (this.snapshotRevisions.get(id) ?? 0) + 1);
  }
  private readonly baseUrl: string;
  private readonly token: string | undefined;

  constructor(options: { url: string; token?: string }) {
    this.baseUrl = options.url.replace(/\/$/, "");
    this.token = options.token;
  }

  /** Choose the store behind the graph. Sent at startup and on every change of
   *  System configuration → Memory → Backend; the sidecar defaults to `local`. */
  async pushBackend(backend: "local" | "neo4j"): Promise<void> {
    mgLog.info("pushing backend selection to memory-graph: %s", backend);
    await this.post("/internal/backend", { backend });
  }

  async exportSnapshot(sessionIds: string[]): Promise<MemoryGraphSnapshot> {
    const response = await fetch(`${this.baseUrl}/internal/research-package/export`, {
      method: "POST", headers: this.initHeaders(true), body: JSON.stringify({ session_ids: sessionIds }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`Memory graph snapshot export failed: ${response.status}`);
    return await response.json() as MemoryGraphSnapshot;
  }

  async importSnapshot(sessionIds: string[], snapshot: MemoryGraphSnapshot): Promise<void> {
    await this.packageSnapshotRequest("import", sessionIds, snapshot);
  }

  async validateSnapshot(sessionIds: string[], snapshot: MemoryGraphSnapshot): Promise<void> {
    await this.packageSnapshotRequest("validate", sessionIds, snapshot);
  }

  async discardSnapshot(sessionIds: string[]): Promise<void> {
    const response = await fetch(`${this.baseUrl}/internal/research-package/discard`, {
      method: "POST", headers: this.initHeaders(true), body: JSON.stringify({ session_ids: sessionIds }), signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`Memory graph snapshot discard failed: ${response.status}`);
    this.recordSnapshotChange({ session_ids: sessionIds });
  }

  private async packageSnapshotRequest(operation: "import" | "validate", sessionIds: string[], snapshot: MemoryGraphSnapshot): Promise<void> {
    const response = await fetch(`${this.baseUrl}/internal/research-package/${operation}`, {
      method: "POST", headers: this.initHeaders(true), body: JSON.stringify({ session_ids: sessionIds, ...snapshot }), signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`Memory graph snapshot ${operation} failed: ${response.status}`);
    if (operation === "import") this.recordSnapshotChange({ session_ids: sessionIds });
  }

  /** `/health` with the backend the sidecar is actually running, so the API can
   *  notice a sidecar that restarted and fell back to its `local` default. */
  async healthInfo(): Promise<{ status: string; backend?: string }> {
    try {
      const response = await fetch(`${this.baseUrl}/health`, {
        signal: AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) return { status: "degraded" };
      const body = (await response.json()) as { status?: string; backend?: string };
      return { status: body.status ?? "degraded", backend: body.backend };
    } catch {
      return { status: "degraded" };
    }
  }

  /** The sidecar's health, plus whether this client is allowed to query it.
   *
   *  `/health` is unauthenticated and only reports the store, so a healthy
   *  answer followed by the O(1) authenticated ping is the smallest pair that
   *  answers the question the settings line is actually asked: "can this
   *  installation read scientific memory?". The ping deliberately touches no
   *  graph data, so the answer does not depend on graph size or on the query
   *  work budget. A reachable sidecar that refuses the ping's Bearer token
   *  returns `unauthorized` — never `healthy`, which is what let a token
   *  mismatch look like a working installation. An older sidecar without the
   *  ping (404/405) falls back to the authenticated read, so a mixed-version
   *  deployment keeps that verdict; only that path's known budget refusal may
   *  keep the `/health` reading. Any other probe failure is `degraded`. A
   *  transport failure or an unusable store stays `degraded`, and `disabled` /
   *  `needs-password` keep their meaning. */
  async health(): Promise<string> {
    const deadline = Date.now() + HEALTH_REQUEST_TIMEOUT_MS;
    let status: string;
    try {
      const response = await fetch(`${this.baseUrl}/health`, {
        signal: AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        mgLog.warn("health check failed: memory-graph returned HTTP %s", response.status);
        return "degraded";
      }
      const body = (await response.json()) as { status?: string };
      status = body.status ?? "degraded";
    } catch (error) {
      mgLog.warn("health check error: %s", error instanceof Error ? error.message : String(error));
      return "degraded";
    }
    if (status !== "healthy") {
      mgLog.info("health check: memory-graph status is %s", status);
      return status;
    }
    // `/health` answered healthy. Only now is the authenticated read worth a
    // request: a down or unconfigured store already has its own status. The
    // probe must fit what is left of the budget the API route already gives
    // the whole reading (1.5 s), so a slow `/health` cannot push it past.
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      mgLog.warn("health check: no time left for the authenticated probe");
      return "degraded";
    }
    try {
      const response = await fetch(`${this.baseUrl}${HEALTH_AUTH_PROBE_PATH}`, {
        headers: this.initHeaders(),
        signal: AbortSignal.timeout(remaining),
      });
      if (isAuthRejection(response.status)) {
        mgLog.warn("health check: memory-graph refused this client's credentials (HTTP %s)", response.status);
        return "unauthorized";
      }
      if (response.ok) {
        mgLog.info("health check: memory-graph status is %s", status);
        return status;
      }
      if (response.status === 404 || response.status === 405) {
        // An older sidecar has no ping route. Fall back to the authenticated
        // read the card uses, so a token mismatch still reads as
        // unauthorized instead of "healthy" on a mixed-version deployment.
        mgLog.warn("health check: O(1) probe unavailable (HTTP %s); falling back to the authenticated read probe",
          response.status);
        return this.legacyAuthProbe(deadline, status);
      }
      if (await isQueryBudgetRefusal(response)) {
        // A budget refusal proves the token was accepted; it says nothing
        // about the store, so keep the `/health` reading instead of reporting
        // "Cannot connect".
        mgLog.warn("health check: authenticated probe budget refusal; keeping /health status %s", status);
        return status;
      }
      // Any other non-2xx (a 500, for instance) is a failure of the probe
      // itself, not proof that the token was accepted.
      mgLog.warn("health check: authenticated probe failed with HTTP %s", response.status);
      return "degraded";
    } catch (error) {
      mgLog.warn("health check: authenticated probe failed: %s",
        error instanceof Error ? error.message : String(error));
      return "degraded";
    }
  }

  /** The pre-ping authenticated probe, used only when the sidecar lacks the
   *  O(1) route. Its budget refusal keeps the `/health` reading; a 401/403 is
   *  still a credential rejection. */
  private async legacyAuthProbe(deadline: number, healthStatus: string): Promise<string> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      mgLog.warn("health check: no time left for the fallback probe");
      return "degraded";
    }
    try {
      const response = await fetch(`${this.baseUrl}${LEGACY_HEALTH_PROBE_PATH}`, {
        method: "POST",
        headers: this.initHeaders(true),
        body: JSON.stringify({
          node_types: [LEGACY_HEALTH_PROBE_NODE_TYPE],
          session_id: LEGACY_HEALTH_PROBE_SESSION_ID,
        }),
        signal: AbortSignal.timeout(remaining),
      });
      if (isAuthRejection(response.status)) {
        mgLog.warn("health check: fallback probe refused this client's credentials (HTTP %s)", response.status);
        return "unauthorized";
      }
      if (response.ok) return healthStatus;
      if (await isQueryBudgetRefusal(response)) {
        mgLog.warn("health check: fallback probe budget refusal; keeping /health status %s", healthStatus);
        return healthStatus;
      }
      mgLog.warn("health check: fallback probe failed with HTTP %s", response.status);
      return "degraded";
    } catch (error) {
      mgLog.warn("health check: fallback probe failed: %s",
        error instanceof Error ? error.message : String(error));
      return "degraded";
    }
  }

  async observeToolCall(payload: ObserveToolCallPayload, confirmation?: { signal: AbortSignal }): Promise<void> {
    mgLog.info("observeToolCall in: task_id=%s session=%s tool=%s source=%s products=%d",
      payload.taskId, payload.sessionId, payload.toolName, payload.source ?? "<none>", payload.products.length);
    try {
      const response = await this.post("/observe/tool-call", {
        task_id: payload.taskId,
        session_id: payload.sessionId,
        turn_id: payload.turnId,
        tool_name: payload.toolName,
        tool_type: payload.toolType,
        source: payload.source ?? null,
        status: payload.status ?? "completed",
        result_count: payload.resultCount ?? 0,
        products: payload.products.map((p) => ({
          product_type: p.productType,
          // paper fields
          link: p.link ?? null,
          title: p.title ?? null,
          identifier: p.identifier ?? null,
          identifier_type: p.identifierType ?? null,
          year: p.year ?? null,
          authors: p.authors ?? null,
          abstract: p.abstract ?? null,
          source: p.source ?? null,
          // web_page fields
          url: p.url ?? null,
          snippet: p.snippet ?? null,
          source_refs: p.sourceRefs ?? null,
          content_hash: p.contentHash ?? null,
        })),
        parent_subagent_id: payload.parentSubagentId ?? null,
      }, confirmation?.signal);
      // A sidecar without a reachable backend returns HTTP 200 with zero writes.
      if (confirmation) {
        const ack: unknown = await response.json();
        if (!ack || typeof ack !== "object" || !("status" in ack) || ack.status !== "healthy"
          || !("written" in ack) || ack.written !== 1 + payload.products.length) {
          throw new Error("Memory graph did not confirm the tool call and its products");
        }
      }

      mgLog.info("observeToolCall done: task_id=%s delivered (%d products)",
        payload.taskId, payload.products.length);
    } catch (error) {
      mgLog.warn("observeToolCall failed: task_id=%s, error %s",
        payload.taskId, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /** Push the Neo4j credential (and optional HTTP/user override) to the sidecar.
   *  ``password`` null clears the stored credential; a string sets/replaces it.
   *  HTTP/user are sent only when provided so the sidecar keeps its current
   *  values otherwise (the store may push just a password update). */
  async pushNeo4jPassword(password: string | null, options?: { httpUri?: string; user?: string }): Promise<void> {
    mgLog.info("pushing Neo4j credential to memory-graph (http=%s, user=%s, password=%s)",
      options?.httpUri ? "changed" : "same", options?.user ? "changed" : "same",
      password === null ? "cleared" : password ? "set" : "unchanged");
    try {
      const body: Record<string, unknown> = { password };
      if (options?.httpUri !== undefined) body.http_uri = options.httpUri;
      if (options?.user !== undefined) body.user = options.user;
      await this.post("/internal/neo4j-password", body);
      mgLog.info("password push complete");
    } catch (error) {
      mgLog.warn("password push failed: %s", error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  async observeExecution(payload: ObserveExecutionPayload): Promise<void> {
    mgLog.info("observeExecution in: execution=%s session=%s tool=%s produced=%d file(s)",
      payload.executionId, payload.sessionId, payload.tool, payload.producedArtifacts.length);
    try {
      await this.post("/observe/execution", {
        execution_id: payload.executionId,
        session_id: payload.sessionId,
        turn_id: payload.turnId,
        tool: payload.tool,
        language: payload.language,
        code_hash: payload.codeHash,
        exit_code: payload.exitCode,
        status: payload.status,
        started_at: payload.startedAt,
        finished_at: payload.finishedAt,
        tool_type: payload.toolType,
        tool_name: payload.toolName ?? null,
        produced_artifacts: payload.producedArtifacts.map((artifact) => ({
          artifact_id: artifact.artifactId,
          path: artifact.path,
          version: artifact.version,
          media_type: artifact.mediaType,
          logical_name: artifact.logicalName,
          project_id: artifact.projectId,
          input_artifact_versions: (artifact.inputArtifactVersions ?? []).map((ref) => ({
            artifact_id: ref.artifactId,
            version: ref.version,
          })),
          turn_id: artifact.turnId,
          content_hash: artifact.contentHash,
        })),
        stdout_hash: payload.stdoutHash ?? null,
        stderr_hash: payload.stderrHash ?? null,
        env_hash: payload.envHash ?? null,
        parent_subagent_id: payload.parentSubagentId ?? null,
        input_source_files: (payload.inputSourceFiles ?? []).map((f) => ({ file_id: f.fileId })),
      });
      mgLog.info("observeExecution done: execution=%s delivered", payload.executionId);
    } catch (error) {
      mgLog.warn("observeExecution failed: execution=%s, error %s",
        payload.executionId, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  async observeSubagent(payload: ObserveSubagentPayload): Promise<void> {
    mgLog.info("observeSubagent in: subagent=%s session=%s status=%s",
      payload.subagentId, payload.sessionId, payload.status);
    try {
      await this.post("/observe/subagent", {
        subagent_id: payload.subagentId,
        session_id: payload.sessionId,
        turn_id: payload.turnId,
        objective: payload.objective,
        task_type: payload.taskType,
        subagent_type: payload.subagentType ?? null,
        created_at: payload.createdAt,
        status: payload.status,
        finished_at: payload.finishedAt ?? null,
        summary: payload.summary ?? null,
      });
      mgLog.info("observeSubagent done: subagent=%s status=%s delivered", payload.subagentId, payload.status);
    } catch (error) {
      mgLog.warn("observeSubagent failed: subagent=%s, error %s",
        payload.subagentId, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  async observeSessionFirstMessage(payload: ObserveSessionFirstMessagePayload): Promise<void> {
    mgLog.info("observeSessionFirstMessage in: session=%s goal=%s domain=%s",
      payload.sessionId, payload.goalId, payload.domain || "<empty>");
    try {
      await this.post("/observe/session-first-message", {
        session_id: payload.sessionId,
        goal_id: payload.goalId,
        core_objective: payload.coreObjective,
        domain: payload.domain ?? null,
        topic_scope: payload.topicScope,
        created_at: payload.createdAt,
      });
      mgLog.info("observeSessionFirstMessage done: session=%s goal=%s",
        payload.sessionId, payload.goalId);
    } catch (error) {
      mgLog.warn("observeSessionFirstMessage failed: session=%s goal=%s, error %s",
        payload.sessionId, payload.goalId, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  async observeUploadFile(payload: ObserveUploadFilePayload): Promise<void> {
    mgLog.info("observeUploadFile in: session=%s file=%s name=%s",
      payload.sessionId, payload.fileId, payload.name);
    try {
      await this.post("/observe/upload-file", {
        session_id: payload.sessionId,
        file_id: payload.fileId,
        name: payload.name,
        path: payload.path,
        media_type: payload.mediaType ?? null,
        size: payload.size ?? null,
        content_hash: payload.contentHash ?? null,
        created_at: payload.createdAt,
      });
      mgLog.info("observeUploadFile done: session=%s file=%s", payload.sessionId, payload.fileId);
    } catch (error) {
      mgLog.warn("observeUploadFile failed: session=%s file=%s, error %s",
        payload.sessionId, payload.fileId, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /** Physically delete one explicitly named, whitelisted node and its edges.
   *  Unlike the cleanup mirrors this is a user action, so it reports what
   *  happened instead of swallowing the failure: `not_found`/`rejected` are
   *  the sidecar's refusals, `degraded` means the graph never answered, and a
   *  refused internal token is `memory_graph_unauthorized` — the same split
   *  `getSubgraph` makes, so the card cannot blame a timeout for a credential
   *  the reader has to fix. Nothing else in the Session/project graph moves. */
  async deleteNode(
    nodeId: string,
    nodeType: MemoryGraphNodeLabel,
    sessionId?: string,
  ): Promise<MemoryGraphDeleteResult> {
    mgLog.info("deleteNode in: type=%s id=%s session=%s", nodeType, nodeId, sessionId ?? "-");
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/delete/node`, {
        method: "POST",
        headers: this.initHeaders(true),
        body: JSON.stringify({
          node_id: nodeId,
          node_type: nodeType,
          session_id: sessionId ?? null,
        }),
      });
    } catch (error) {
      mgLog.warn("deleteNode error: cannot reach memory-graph service (type=%s id=%s): %s",
        nodeType, nodeId, error instanceof Error ? error.message : String(error));
      return { status: "degraded", reason: "memory_graph_unreachable", deleted: 0 };
    }
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (response.ok) {
      const status = body.status === "degraded" ? "degraded" : "healthy";
      const deleted = typeof body.deleted === "number" ? body.deleted : 0;
      const reason = typeof body.reason === "string" ? body.reason : undefined;
      if (status === "healthy") this.recordSnapshotChange({ session_id: sessionId });
      mgLog.info("deleteNode done: type=%s id=%s status=%s deleted=%d", nodeType, nodeId, status, deleted);
      return { status, deleted, ...(reason === undefined ? {} : { reason }) };
    }
    const detail = body.detail;
    const code = detail !== null && typeof detail === "object"
      ? (detail as Record<string, unknown>).code
      : undefined;
    const reason = typeof code === "string" ? code : undefined;
    if (response.status === 404) {
      return { status: "not_found", reason: reason ?? "node_not_found", deleted: 0 };
    }
    if (response.status === 400 || response.status === 422) {
      return { status: "rejected", reason: reason ?? "bad_request", deleted: 0 };
    }
    mgLog.warn("deleteNode not ok: memory-graph returned HTTP %s code=%s (type=%s id=%s)",
      response.status, reason ?? "unknown", nodeType, nodeId);
    // A 401/403 is the sidecar refusing this API's internal token, not a
    // service that never answered: report it as such, still without claiming
    // the record was deleted.
    if (isAuthRejection(response.status)) {
      return { status: "degraded", reason: MEMORY_GRAPH_UNAUTHORIZED, deleted: 0 };
    }
    return { status: "degraded", reason: reason ?? "memory_graph_unreachable", deleted: 0 };
  }

  /** Repoint the moved Session's Artifact nodes at the target Project. */
  async reprojectArtifacts(projectId: string, artifactIds: string[]): Promise<void> {
    if (artifactIds.length === 0) return;
    mgLog.info("reprojectArtifacts in: project=%s artifacts=%d", projectId, artifactIds.length);
    try {
      await this.post("/move/artifacts", { project_id: projectId, artifact_ids: artifactIds });
      mgLog.info("reprojectArtifacts done: project=%s artifacts=%d", projectId, artifactIds.length);
    } catch (error) {
      mgLog.warn("reprojectArtifacts failed: project=%s, error %s",
        projectId, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /** Delete a session's graph footprint: soft-mark its Artifact versions +
   *  physically delete its private nodes. Called by the sink after
   *  deleteSession commits on the store. Mirrors observe*'s contract — a
   *  degraded/unreachable graph returns without erroring. */
  async cleanupSession(sessionId: string): Promise<void> {
    mgLog.info("cleanupSession in: session=%s", sessionId);
    try {
      await this.post("/cleanup/session", { session_id: sessionId });
      mgLog.info("cleanupSession done: session=%s", sessionId);
    } catch (error) {
      mgLog.warn("cleanupSession failed: session=%s, error %s",
        sessionId, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /** Physically delete every node of a project (by its session-id snapshot).
   *  Called by the sink after deleteProject commits on the store. */
  async cleanupProject(projectId: string, sessionIds: string[]): Promise<void> {
    mgLog.info("cleanupProject in: project=%s sessions=%d", projectId, sessionIds.length);
    try {
      await this.post("/cleanup/project", { project_id: projectId, session_ids: sessionIds });
      mgLog.info("cleanupProject done: project=%s", projectId);
    } catch (error) {
      mgLog.warn("cleanupProject failed: project=%s, error %s",
        projectId, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  async getSubgraph(sessionId: string): Promise<MemorySubgraph> {
    const url = `${this.baseUrl}/subgraph?session_id=${encodeURIComponent(sessionId)}`;
    let response: Response;
    try {
      response = await fetch(url, { headers: this.initHeaders() });
    } catch (error) {
      mgLog.warn("getSubgraph error: cannot reach memory-graph service (session=%s): %s",
        sessionId, error instanceof Error ? error.message : String(error));
      return { nodes: [], edges: [], total: 0, truncated: false, reason: "memory_graph_unreachable" };
    }
    if (!response.ok) {
      const reason = isAuthRejection(response.status)
        ? MEMORY_GRAPH_UNAUTHORIZED
        : "memory_graph_unreachable";
      mgLog.warn("getSubgraph not ok: memory-graph returned HTTP %s (session=%s, reason=%s)",
        response.status, sessionId, reason);
      return { nodes: [], edges: [], total: 0, truncated: false, reason };
    }
    const body = (await response.json()) as Record<string, unknown>;
    const result: MemorySubgraph = {
      nodes: (body.nodes as MemoryGraphNode[]) ?? [],
      edges: (body.edges as MemoryGraphEdge[]) ?? [],
      total: (body.total as number) ?? 0,
      truncated: Boolean(body.truncated),
      reason: body.reason as string | undefined,
    };
    if (result.reason) {
      mgLog.info("getSubgraph out: empty for session=%s (reason=%s)", sessionId, result.reason);
    } else {
      mgLog.info("getSubgraph out: session=%s returned %d node(s) and %d edge(s)",
        sessionId, result.nodes.length, result.edges.length);
    }
    return result;
  }

  /**
   * Look up one WebPage's CAS content_hash by node id (O(1) sidecar index
   * hit) instead of pulling the whole subgraph. Mirrors ``getSubgraph``'s
   * defensive contract: ``found`` distinguishes an absent node from one
   * without a body, and ``reason`` identifies sidecar failures. The id
   * encoding follows the sidecar's ``_node_identity``: ``"url:<...>"`` for
   * url-only web_search results, the bare identifier otherwise.
   */
  async getWebPageContentHash(
    sessionId: string,
    webPageId: string,
  ): Promise<{ contentHash: string | null; found?: boolean; reason?: string }> {
    const url = `${this.baseUrl}/web-pages/content-hash?session_id=${encodeURIComponent(sessionId)}&web_page_id=${encodeURIComponent(webPageId)}`;
    let response: Response;
    try {
      response = await fetch(url, { headers: this.initHeaders() });
    } catch (error) {
      mgLog.warn("getWebPageContentHash error: cannot reach memory-graph service (session=%s): %s",
        sessionId, error instanceof Error ? error.message : String(error));
      return { contentHash: null, reason: "memory_graph_unreachable" };
    }
    if (!response.ok) {
      const reason = isAuthRejection(response.status)
        ? MEMORY_GRAPH_UNAUTHORIZED
        : "memory_graph_unreachable";
      mgLog.warn("getWebPageContentHash not ok: memory-graph returned HTTP %s (session=%s, reason=%s)",
        response.status, sessionId, reason);
      return { contentHash: null, reason };
    }
    const body = (await response.json()) as { content_hash?: string | null; found?: boolean | null; reason?: string };
    return { contentHash: body.content_hash ?? null, found: body.found ?? undefined, reason: body.reason };
  }

  /**
   * Expand a subagent scope into its child ToolCalls + real produces/
   * contains/next edges (the "click to expand a scope" payload). Mirrors
   * ``getChain``'s defensive POST contract: an unreachable sidecar or an
   * absent/non-subagent scope resolves to an empty subgraph with a ``reason``
   * (``node_not_found`` / ``memory_graph_unreachable`` / the sidecar's
   * ``memory_graph_query_limit`` budget refusal) rather than throwing,
   * so the frontend's expand toggle can surface a "scope gone" notice instead
   * of crashing.
   */
  async getScopeExpansion(scopeTaskId: string, sessionId: string): Promise<MemorySubgraph> {
    const body = await this.postJson("/query/scope-expansion", {
      scope_task_id: scopeTaskId,
      session_id: sessionId,
    });
    const result = body as Record<string, unknown>;
    const rawNodes = (result.nodes as Array<Record<string, unknown>>) ?? [];
    const nodes = rawNodes.map((n) => this.toHit(n)) as unknown as MemoryGraphNode[];
    return {
      nodes,
      edges: (result.edges as MemoryGraphEdge[]) ?? [],
      total: (result.total as number) ?? 0,
      truncated: Boolean(result.truncated),
      reason: result.reason as string | undefined,
    };
  }

  /**
   * Expand a folded Artifacts/Papers aggregate node into its member products
   * (the "click an Artifacts/Papers aggregate to expand it" payload). A folded
   * scope with >1 product of one kind collapses into a single virtual
   * ``_group:<scopeId>:<Kind>`` node in the folded view; this unpacks it into
   * the real member product nodes + one surrogate ``scope→member`` produces
   * edge each. Mirrors ``getScopeExpansion``'s defensive POST contract: an
   * unreachable sidecar or a malformed/absent ``groupId`` resolves to an empty
   * subgraph with a ``reason`` rather than throwing, so the frontend's
   * aggregate expand toggle can degrade gracefully.
   */
  async getGroupExpansion(groupId: string, sessionId: string): Promise<MemorySubgraph> {
    const body = await this.postJson("/query/group-expansion", {
      group_id: groupId,
      session_id: sessionId,
    });
    const result = body as Record<string, unknown>;
    const rawNodes = (result.nodes as Array<Record<string, unknown>>) ?? [];
    const nodes = rawNodes.map((n) => this.toHit(n)) as unknown as MemoryGraphNode[];
    return {
      nodes,
      edges: (result.edges as MemoryGraphEdge[]) ?? [],
      total: (result.total as number) ?? 0,
      truncated: Boolean(result.truncated),
      reason: result.reason as string | undefined,
    };
  }

  /** Aggregate one Artifact version's provenance addressing info + derived-from
   * dependencies via the ``input``/``produces`` 2-hop (the ``input`` edge
   * written by ``upsert_execution``). Returns the five fields' hashes/routing
   * keys + dependencies; ``reason`` is set (and other fields absent) when the
   * graph is off/unreachable or the version node is absent (produced while the
   * graph was off), so the handler can fall back to the store/CAS path. Mirrors
   * ``getSubgraph``'s defensive GET contract: never throws into the agent loop. */
  async getArtifactProvenance(
    artifactId: string,
    version: number,
    sessionId?: string,
  ): Promise<ArtifactProvenanceGraphResult | null> {
    const params = new URLSearchParams({ artifact_id: artifactId, version: String(version) });
    if (sessionId) params.set("session_id", sessionId);
    const url = `${this.baseUrl}/query/artifact-provenance?${params}`;
    let response: Response;
    try {
      response = await fetch(url, { headers: this.initHeaders() });
    } catch (error) {
      mgLog.warn("getArtifactProvenance error: cannot reach memory-graph service (artifact=%s v%s): %s",
        artifactId, version, error instanceof Error ? error.message : String(error));
      return null;
    }
    if (response.status === 404) {
      mgLog.info("getArtifactProvenance out: artifact=%s v%s not found", artifactId, version);
      return { reason: "node_not_found" };
    }
    if (!response.ok) {
      mgLog.warn("getArtifactProvenance not ok: memory-graph returned HTTP %s (artifact=%s v%s)",
        response.status, artifactId, version);
      return null;
    }
    const result = (await response.json()) as Record<string, unknown>;
    if (result.reason) {
      mgLog.info("getArtifactProvenance out: empty for artifact=%s v%s (reason=%s)",
        artifactId, version, result.reason);
      return { reason: result.reason as string };
    }
    return this.toArtifactProvenance(result);
  }

  // --- Cross-session read endpoints -----------------------------------------
  //
  // All five mirror `getSubgraph`'s defensive contract: a disabled or
  // unreachable sidecar never throws into the agent loop or UI — the call
  // resolves to an empty result carrying a `reason`. The Node API server's
  // reverse-proxy layer also short-circuits when the client itself is null
  // (feature off), see server.ts.

  async queryMatch(
    query: string,
    sessionId?: string,
    mode?: "any_term" | "all_terms",
  ): Promise<MemoryGraphMatchResponse> {
    const body = await this.postJson("/query/match", {
      query,
      session_id: sessionId ?? null,
      // Default any_term (OR) preserves the prior behavior; callers that need
      // term-AND (the frontend search box) pass "all_terms" explicitly.
      mode: mode ?? "any_term",
    });
    return this.toMatchResponse(body);
  }

  async byNodeType(nodeTypes: MemoryGraphNodeLabel[], sessionId?: string): Promise<MemoryGraphMatchResponse> {
    const body = await this.postJson("/query/by-node-type", { node_types: nodeTypes, session_id: sessionId ?? null });
    return this.toMatchResponse(body);
  }

  async byEdgeType(edgeTypes: MemoryGraphEdgeType[], sessionId?: string): Promise<MemoryGraphByEdgeResult> {
    const body = await this.postJson("/query/by-edge-type", { edge_types: edgeTypes, session_id: sessionId ?? null });
    const result = body as Record<string, unknown>;
    const rawNodes = (result.nodes as Array<Record<string, unknown>>) ?? [];
    return {
      edges: (result.edges as MemoryGraphByEdgeResult["edges"]) ?? [],
      nodes: rawNodes.map((n) => this.toHit(n)),
      total: (result.total as number) ?? 0,
      truncated: Boolean(result.truncated),
      reason: result.reason as string | undefined,
    };
  }

  async getChain(
    nodeId: string,
    sessionId?: string,
    version?: number,
    kind?: string,
  ): Promise<MemoryGraphChainResult> {
    const body = await this.postJson("/query/chain", {
      node_id: nodeId,
      session_id: sessionId ?? null,
      // Pins an Artifact source to a specific version (composite key); absent
      // → sidecar uses the latest version. Ignored for non-Artifact labels.
      ...(version != null ? { version } : {}),
      // A button-level chain key into the sidecar's hop table (e.g.
      // "viewOutput", "viewCitingArtifactForEvidence") — each key walks
      // exactly that button's directed short chain. Required; there is no
      // default.
      kind: kind ?? "",
    });
    const result = body as Record<string, unknown>;
    const rawNodes = (result.nodes as Array<Record<string, unknown>>) ?? [];
    // Chain nodes carry `extra` + `created_at` like hits; reuse the hit shaping.
    const nodes = rawNodes.map((n) => this.toHit(n)) as unknown as MemoryGraphNode[];
    return {
      nodes,
      edges: (result.edges as MemoryGraphEdge[]) ?? [],
      total: (result.total as number) ?? 0,
      truncated: Boolean(result.truncated),
      reason: result.reason as string | undefined,
    };
  }

  /**
   * Batch existence check for a node's button chain kinds. For each ``kind``
   * in ``kinds``, returns ``true`` when that button's hop walk reaches at
   * least one node beyond the source. The frontend uses this to hide buttons
   * whose chain is empty *before* the user clicks them — same hop table as a
   * click, so a shown button is guaranteed to have a non-empty chain when
   * opened. Returns ``{}`` on a degraded/unreachable sidecar.
   */
  async chainExists(
    nodeId: string,
    sessionId: string | undefined,
    version: number | undefined,
    kinds: string[],
  ): Promise<Record<string, boolean>> {
    if (!kinds.length) return {};
    const body = await this.postJson("/query/chain-exists", {
      node_id: nodeId,
      ...(sessionId != null ? { session_id: sessionId } : {}),
      ...(version != null ? { version } : {}),
      kinds,
    });
    const result = body as Record<string, unknown>;
    const out: Record<string, boolean> = {};
    for (const kind of kinds) out[kind] = Boolean(result[kind]);
    return out;
  }

  /**
   * Trace the provenance chain from a node and return whether it is intact
   * (``broken``/``truncated``/``reason``). Mirrors ``getChain``'s defensive
   * contract: an unreachable sidecar never throws into the reviewer/agent
   * loop — it resolves to ``{broken:true, reason:"memory_graph_unreachable"}``
   * so the reviewer can mark the artifact for manual verification rather than
   * erroring. The sidecar's snake_case body (``via_edge``/``is_terminal``/
   * ``start_node``) is mapped to camelCase here.
   */
  async traceProvenance(
    input: {
      nodeId: string;
      targetLabel?: string;
      maxHops?: number;
      version?: number;
    },
    sessionId?: string,
  ): Promise<MemoryGraphTraceResult> {
    const body = await this.postJson("/trace/provenance", {
      node_id: input.nodeId,
      target_label: input.targetLabel ?? null,
      max_hops: input.maxHops ?? 8,
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(input.version != null ? { version: input.version } : {}),
    });
    return this.toTraceResult(body);
  }

  /** Shape the sidecar's trace response (snake_case → camelCase), and
   * translate ``postJson``'s degraded-empty shell (``{reason, no chain}``,
   * produced on a network failure or a non-2xx, where ``reason`` is the
   * sidecar's ``detail.code`` when present) into ``broken:true`` so a down or
   * refusing graph surfaces as "needs manual verification" rather than an
   * intact chain. */
  private toTraceResult(body: unknown): MemoryGraphTraceResult {
    const r = (body ?? {}) as Record<string, unknown>;
    // postJson returns {hits:[], total:0, truncated:false, reason} on failure
    // — no chain/start_node. Collapse that into the broken-trace shape.
    if (r.chain === undefined) {
      return { startNode: null, chain: [], broken: true, truncated: false, reason: r.reason as string | undefined };
    }
    const rawChain = (r.chain as Array<Record<string, unknown>>) ?? [];
    return {
      startNode: r.start_node ? this.toTraceNode(r.start_node as Record<string, unknown>) : null,
      chain: rawChain.map((hop) => ({
        hop: hop.hop as number,
        node: this.toTraceNode(hop.node as Record<string, unknown>),
        viaEdge: hop.via_edge as string,
        ...(hop.is_terminal ? { isTerminal: true } : {}),
      })),
      broken: Boolean(r.broken),
      truncated: Boolean(r.truncated),
      reason: r.reason as string | undefined,
    };
  }

  private toTraceNode(raw: Record<string, unknown>): MemoryGraphTraceNode {
    return {
      label: raw.label as MemoryGraphNodeLabel,
      id: raw.id as string,
      excerpt: (raw.excerpt as string) ?? "",
      // content_hash (Artifact/SourceFile: content_hash; Code: code_hash) →
      // contentHash. SourceFile has no version; its content_hash is the latest
      // recorded snapshot hash that Evidence source previews resolve against
      // (overwriting re-uploads can refresh it). Omitted by the sidecar for
      // labels with no body hash.
      ...(typeof raw.content_hash === "string" && raw.content_hash
        ? { contentHash: raw.content_hash }
        : {}),
      ...(typeof raw.version === "number" ? { version: raw.version } : {}),
    };
  }

  /** Shape the sidecar's aggregate row into the typed result. Each field is a
   * hash or routing key — never content. Dependencies are split by ``kind``:
   * an ``artifact`` input has ``artifactId``/``version`` (links to an Artifact
   * version node); a ``source_file`` input has ``fileId``/``name`` (links to a
   * SourceFile node — uploaded files have no version). */
  private toArtifactProvenance(raw: Record<string, unknown>): ArtifactProvenanceGraphResult {
    const dependencies = (raw.dependencies as Array<Record<string, unknown>> | undefined) ?? [];
    return {
      artifactId: raw.artifact_id as string,
      version: raw.version as number,
      logicalName: (raw.logical_name as string | null) ?? null,
      mediaType: (raw.media_type as string | null) ?? null,
      contentHash: (raw.content_hash as string | null) ?? null,
      turnId: (raw.turn_id as string | null) ?? null,
      codeHash: (raw.code_hash as string | null) ?? null,
      stdoutHash: (raw.stdout_hash as string | null) ?? null,
      stderrHash: (raw.stderr_hash as string | null) ?? null,
      envHash: (raw.env_hash as string | null) ?? null,
      exitCode: raw.exit_code as number | null,
      status: (raw.status as string | null) ?? null,
      finishedAt: (raw.finished_at as string | null) ?? null,
      startedAt: (raw.started_at as string | null) ?? null,
      codeId: (raw.code_id as string | null) ?? null,
      language: (raw.language as string | null) ?? null,
      tool: (raw.tool as string | null) ?? null,
      messagesTurnId: (raw.messages_turn_id as string | null) ?? null,
      dependencies: dependencies.map((dep) =>
        dep.kind === "source_file"
          ? {
              kind: "source_file" as const,
              fileId: (dep.file_id as string | null) ?? "",
              name: (dep.name as string | null) ?? null,
              mediaType: (dep.media_type as string | null) ?? null,
              path: (dep.path as string | null) ?? null,
            }
          : {
              kind: "artifact" as const,
              artifactId: (dep.artifact_id as string | null) ?? "",
              version: (dep.version as number | null) ?? 0,
              logicalName: (dep.logical_name as string | null) ?? null,
              mediaType: (dep.media_type as string | null) ?? null,
              path: (dep.path as string | null) ?? null,
            },
      ),
    };
  }

  // --- declare_* (LLM tools; surface business errors, do NOT degrade) --------
  //
  // The read endpoints above degrade to an empty result when the sidecar is
  // unreachable (the agent loop must not break). These declare methods do the
  // opposite: they return a structured {status:"error", code} so the LLM can
  // decide what to do — the sidecar's 422 body carries {code, message}, and a
  // network failure becomes code:"internal_error" / "memory_graph_disabled".

  async declareEvidence(input: DeclareEvidenceInput, sessionId: string): Promise<DeclareResult> {
    try {
      const body = await this.postJsonWithBody("/persist/evidence", {
        content: input.content,
        // Source routing: exactly one of source_paper_link / source_file_id /
        // source_webpage_link (the sidecar 422's on all-empty / multi-set).
        // Each is optional; pass only when set so an undefined never shadows
        // a real source on a different field.
        ...(input.sourcePaperLink ? { source_paper_link: input.sourcePaperLink } : {}),
        ...(input.sourceFileId ? { source_file_id: input.sourceFileId } : {}),
        ...(input.sourceWebpageLink ? { source_webpage_link: input.sourceWebpageLink } : {}),
        locator: input.locator,
        evidence_type: input.evidenceType,
        confidence: input.confidence,
        strength: input.strength,
        session_id: sessionId,
      }) as Record<string, unknown>;
      if (body.status === "degraded" || body.status === "disabled") {
        return { status: "error", code: "memory_graph_disabled", message: "memory graph not available" };
      }
      return { status: "ok", evidenceId: body.evidence_id as string | undefined };
    } catch (error) {
      return this.toDeclareError(error, "/persist/evidence");
    }
  }

  async declareClaim(input: DeclareClaimInput, sessionId: string): Promise<DeclareClaimResult> {
    try {
      const body = await this.postJsonWithBody("/persist/claim", {
        content: input.content,
        claim_type: input.claimType,
        confidence: input.confidence,
        locator: input.locator,
        cites_evidence_aliases: input.citesEvidenceAliases ?? {},
        cites_artifact_aliases: input.citesArtifactAliases ?? {},
        // Pins each cited artifact alias to its exact version (composite key).
        // The Node-side declare callback fills this from the store; the LLM
        // never sees versions. Absent → sidecar falls back to latest.
        ...(input.citesArtifactVersions ? { cites_artifact_versions: input.citesArtifactVersions } : {}),
        // The same versions' authoritative catalog records. The sidecar repairs
        // a missing Artifact node from these before writing the supports edge:
        // the graph mirror can lag or miss a version entirely (fire-and-forget
        // failure, no execution run, package import, backend switch), while
        // list_artifacts/read_artifact keep reading the catalog. Keys align with
        // cites_artifact_aliases.
        ...(input.citesArtifactMetadata
          ? {
              cites_artifact_metadata: Object.fromEntries(
                Object.entries(input.citesArtifactMetadata).map(([alias, ref]) => [alias, {
                  artifact_id: ref.artifactId,
                  version: ref.version,
                  session_id: ref.sessionId,
                  ...(ref.projectId ? { project_id: ref.projectId } : {}),
                  ...(ref.path ? { path: ref.path } : {}),
                  ...(ref.logicalName ? { logical_name: ref.logicalName } : {}),
                  ...(ref.mediaType ? { media_type: ref.mediaType } : {}),
                  ...(ref.contentHash ? { content_hash: ref.contentHash } : {}),
                  ...(ref.turnId ? { turn_id: ref.turnId } : {}),
                  ...(ref.executionRunId ? { execution_id: ref.executionRunId } : {}),
                }]),
              ),
            }
          : {}),
        // sourcefile cites: alias → file_id for uploaded non-PDF data files
        // that directly support the claim (SourceFile -[:supports]-> Claim).
        // No version companion (SourceFile has no version); its content_hash
        // is the latest recorded snapshot hash for the cite (overwrite
        // re-uploads can refresh it). Absent → no sourcefile cite.
        ...(input.citesSourceFileAliases ? { cites_source_file_aliases: input.citesSourceFileAliases } : {}),
        // dbrecord cites: alias → "source:identifier" for db-search records
        // that directly support the claim (DbRecord -[:supports]-> Claim). No
        // version companion (DbRecord has no version). Absent → no dbrecord
        // cite.
        ...(input.citesDbrecordAliases ? { cites_dbrecord_aliases: input.citesDbrecordAliases } : {}),
        ...(input.artifactId ? { artifact_id: input.artifactId } : {}),
        // The report version pins stated_in to the report's exact version; may
        // be absent at declare time (report not landed), re-linked by
        // persist/stated_in.
        ...(input.artifactId && input.artifactVersion != null ? { artifact_version: input.artifactVersion } : {}),
        session_id: sessionId,
      }) as Record<string, unknown>;
      if (body.status === "degraded" || body.status === "disabled") {
        return { status: "error", code: "memory_graph_disabled", message: "memory graph not available" };
      }
      const chipMap = this.toChipMap(body.chip_map);
      return { status: "ok", claimId: body.claim_id as string, chipMap };
    } catch (error) {
      return this.toDeclareError(error, "/persist/claim") as DeclareClaimResult;
    }
  }

  /** Link the Claims declared in a turn to the report Artifact version via
   * ``stated_in`` edges (Claim → Artifact). Called by the provenance recorder
   * after a report version lands; never throws into the report write path
   * (the sink wraps this). ``artifactVersion`` pins the stated_in edge to the
   * report's exact version (composite key). */
  async linkClaimsToReport(artifactId: string, artifactVersion: number, claimIds: string[], sessionId: string): Promise<void> {
    await this.postJsonWithBody("/persist/stated_in", {
      artifact_id: artifactId,
      artifact_version: artifactVersion,
      claim_ids: claimIds,
      session_id: sessionId,
    });
  }

  /** Rebuild one Artifact version node from its authoritative catalog record.
   *  Idempotent (the sidecar MERGEs on the composite key). The compensating
   *  mirror for versions the execution mirror never wrote (no run) or lost
   *  (fire-and-forget failure). Citation repairs travel inline with the claim
   *  instead of through this call, so a citation never races the repair. */
  async reconcileArtifactVersion(ref: ArtifactVersionMirror): Promise<void> {
    await this.post("/observe/artifact-version", {
      artifact_id: ref.artifactId,
      version: ref.version,
      session_id: ref.sessionId,
      ...(ref.projectId ? { project_id: ref.projectId } : {}),
      ...(ref.path ? { path: ref.path } : {}),
      ...(ref.logicalName ? { logical_name: ref.logicalName } : {}),
      ...(ref.mediaType ? { media_type: ref.mediaType } : {}),
      ...(ref.contentHash ? { content_hash: ref.contentHash } : {}),
      ...(ref.turnId ? { turn_id: ref.turnId } : {}),
      ...(ref.executionRunId ? { execution_id: ref.executionRunId } : {}),
    });
  }

  /** Post helper that preserves the 422 {code, message} body for declare tools.
   *
   * The read path's `postJson` swallows non-2xx into a degraded-empty result;
   * declare tools need the business code, so this throws a `DeclareError`
   * shaped object the caller turns into its return value. */
  private async postJsonWithBody(path: string, body: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        signal: this.shutdown.signal,
        method: "POST",
        headers: this.initHeaders(true),
        body: JSON.stringify(body),
      });
    } catch (error) {
      mgLog.warn("postJsonWithBody %s error: cannot reach memory-graph service: %s",
        path, error instanceof Error ? error.message : String(error));
      throw { status: "error", code: "memory_graph_disabled", message: "memory graph not available" } as DeclareError;
    }
    const respBody = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      // FastAPI HTTPException detail is {code, message, instruction?} from the
      // sidecar's _error. instruction is an actionable next step for the LLM.
      const detail = (respBody.detail ?? respBody) as Record<string, unknown>;
      const code = (detail.code as string) ?? "internal_error";
      const message = (detail.message as string) ?? `memory-graph ${path} failed: ${response.status}`;
      const instruction = (detail.instruction as string) ?? undefined;
      mgLog.warn("postJsonWithBody %s not ok: HTTP %s code=%s", path, response.status, code);
      throw { status: "error", code, message, ...(instruction ? { instruction } : {}) } as DeclareError;
    }
    this.recordSnapshotChange(body);
    return respBody;
  }

  private toDeclareError(error: unknown, path: string): DeclareError {
    if (error && typeof error === "object" && "status" in error && (error as DeclareError).status === "error") {
      return error as DeclareError;
    }
    mgLog.warn("declare %s unexpected error: %s", path, error instanceof Error ? error.message : String(error));
    return { status: "error", code: "internal_error", message: String(error) };
  }

  /** Shape the sidecar's chip_map {alias: {kind,id,label,session_id}} into the
   *  typed form. */
  private toChipMap(raw: unknown): Record<string, DeclareChipEntry> {
    const map = (raw ?? {}) as Record<string, Record<string, unknown>>;
    const out: Record<string, DeclareChipEntry> = {};
    for (const [alias, entry] of Object.entries(map)) {
      if (!entry || typeof entry.id !== "string" || typeof entry.kind !== "string") continue;
      const chip: DeclareChipEntry = { id: entry.id, kind: entry.kind as ComposerReferenceKind, label: (entry.label as string) ?? entry.id };
      // The node's owning Session: the chip's card reads the node there instead
      // of in the report's Session, where a node created elsewhere is absent.
      if (typeof entry.session_id === "string" && entry.session_id !== "") {
        chip.sessionId = entry.session_id;
      }
      // artifact chips carry the cited version so the frontend opens that
      // version instead of the latest (which would drift on regeneration).
      if (entry.kind === "artifact" && typeof entry.version === "number") {
        chip.version = entry.version;
      }
      out[alias] = chip;
    }
    return out;
  }

  private toMatchResponse(body: unknown): MemoryGraphMatchResponse {
    const result = body as Record<string, unknown>;
    const rawHits = (result.hits as Array<Record<string, unknown>>) ?? [];
    return {
      hits: rawHits.map((h) => this.toHit(h)),
      total: (result.total as number) ?? 0,
      truncated: Boolean(result.truncated),
      reason: result.reason as string | undefined,
    };
  }

  private toHit(raw: Record<string, unknown>): MemoryGraphHit {
    return {
      label: raw.label as MemoryGraphNodeLabel,
      id: raw.id as string,
      sessionId: raw.session_id as string | undefined,
      sessionTitle: raw.session_title as string | undefined,
      excerpt: (raw.excerpt as string) ?? "",
      extra: (raw.extra as Record<string, unknown>) ?? {},
      createdAt: (raw.created_at as string) ?? "",
    };
  }

  private async postJson(path: string, body: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        signal: this.shutdown.signal,
        method: "POST",
        headers: this.initHeaders(true),
        body: JSON.stringify(body),
      });
    } catch (error) {
      mgLog.warn("postJson %s error: cannot reach memory-graph service: %s",
        path, error instanceof Error ? error.message : String(error));
      return { hits: [], total: 0, truncated: false, reason: "memory_graph_unreachable" };
    }
    if (!response.ok) {
      // FastAPI's HTTPException detail is the sidecar's {code, message} object
      // (``_error``, and the budget handler's memory_graph_query_limit). Carry
      // that business code into ``reason`` so a resource limit is not reported
      // as an unreachable service; a detail without a code (e.g. a bare
      // string) still degrades to memory_graph_unreachable.
      const respBody = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      const detail = respBody?.detail;
      const code = detail !== null && typeof detail === "object"
        ? (detail as Record<string, unknown>).code
        : undefined;
      // A 401/403 is the sidecar answering "not you", not an outage. The
      // sidecar's FastAPI detail for a bad token is a bare string (no `code`),
      // so without this check it fell through to memory_graph_unreachable and
      // the citation card blamed a timeout for a credential mismatch.
      const reason = isAuthRejection(response.status)
        ? MEMORY_GRAPH_UNAUTHORIZED
        : typeof code === "string" ? code : "memory_graph_unreachable";
      mgLog.warn("postJson %s not ok: memory-graph returned HTTP %s code=%s",
        path, response.status, reason);
      return { hits: [], total: 0, truncated: false, reason };
    }
    return response.json();
  }

  /**
   * Mirror one batch of a search's events.
   *
   * Batched rather than one call per event: a search emits four to six events
   * per expansion, so a request each would be hundreds of round trips for a run
   * that takes minutes. The producer owns the sequence numbers and the sidecar
   * drops anything at or below its stored watermark, which is what makes a
   * replay — after a reconnect, or a whole-log backfill once Neo4j comes back —
   * a no-op rather than a double-count.
   */
  async observeSearchProgress(payload: ObserveSearchProgressPayload): Promise<void> {
    mgLog.info("observeSearchProgress in: search=%s records=%d", payload.searchId, payload.records.length);
    try {
      await this.post("/observe/search-progress", {
        records: payload.records,
        search_id: payload.searchId,
        session_id: payload.sessionId,
        task_id: payload.taskId ?? null,
      });
      mgLog.info("observeSearchProgress done: search=%s delivered", payload.searchId);
    } catch (error) {
      mgLog.warn("observeSearchProgress failed: search=%s, error %s",
        payload.searchId, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  async linkSearchArtifacts(payload: LinkSearchArtifactsPayload): Promise<void> {
    try {
      await this.post("/observe/search-artifacts", {
        artifacts: payload.artifacts.map((art) => ({
          artifact_id: art.artifactId,
          logical_name: art.logicalName,
          media_type: art.mediaType,
          role: art.role,
          version: art.version,
        })),
        search_id: payload.searchId,
        session_id: payload.sessionId,
      });
    } catch (error) {
      mgLog.warn("linkSearchArtifacts failed: search=%s, error %s",
        payload.searchId, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /** Read one search's graph back. Degrades to a reason rather than throwing,
   *  like every other read path here. */
  async getSearchGraph(searchId: string, maxNodes?: number): Promise<unknown> {
    try {
      const response = await fetch(`${this.baseUrl}/query/search-graph`, {
        body: JSON.stringify({ max_nodes: maxNodes ?? null, search_id: searchId }),
        headers: this.initHeaders(true),
        method: "POST",
      });
      if (response.status === 404) return { cells: [], edges: [], nodes: [], reason: "search_not_found", truncated: false };
      if (!response.ok) {
        return {
          cells: [], edges: [], nodes: [], truncated: false,
          reason: isAuthRejection(response.status) ? MEMORY_GRAPH_UNAUTHORIZED : "memory_graph_unreachable",
        };
      }
      return await response.json();
    } catch {
      return { cells: [], edges: [], nodes: [], reason: "memory_graph_unreachable", truncated: false };
    }
  }

  private async post(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      signal: signal ? AbortSignal.any([signal, this.shutdown.signal]) : this.shutdown.signal,
      method: "POST",
      headers: this.initHeaders(true),
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      mgLog.warn("post %s not ok: memory-graph returned HTTP %s", path, response.status);
      throw new Error(`memory-graph ${path} failed: ${response.status}`);
    }
    this.recordSnapshotChange(body);
    return response;
  }

  private initHeaders(json = false): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (json) headers["content-type"] = "application/json";
    return headers;
  }
}

/** One batch of a search's events, as the sidecar's `/observe/search-progress`
 *  expects them. `taskId` rides along with the first batch so the
 *  `SubTask -[:searches]-> SearchRun` binding lands without a second call. */
export interface SearchArtifactLink {
  artifactId: string;
  version: number;
  logicalName: string;
  mediaType: string;
  /** Which part this version played in the search: `seed` or `winner`. */
  role: string;
}

export interface LinkSearchArtifactsPayload {
  searchId: string;
  sessionId: string;
  artifacts: SearchArtifactLink[];
}

export interface ObserveSearchProgressPayload {
  records: unknown[];
  searchId: string;
  sessionId: string;
  taskId?: string;
}

export class MemoryGraphSink {
  private closed = false;
  private readonly pending = new Set<Promise<unknown>>();
  private readonly retryTimers = new Set<ReturnType<typeof setTimeout>>();

  private track(work: Promise<unknown>): void {
    this.pending.add(work);
    void work.then(() => this.pending.delete(work), () => this.pending.delete(work));
  }

  /** Mirrors are projections of durable records. Cancel deferred work and join
   * admitted requests (including their logging) before releasing the API root. */
  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.retryTimers) clearTimeout(timer);
    this.retryTimers.clear();
    for (const buffer of this.searchBuffers.values()) if (buffer.timer) clearTimeout(buffer.timer);
    this.searchBuffers.clear();
    this.client?.close?.();
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }
  private readonly client: MemoryGraphClient | null;
  private readonly isEnabled: () => boolean;
  /** Backoff between mirror retries; overridable so tests do not sleep. */
  private readonly retryDelaysMs: readonly number[];
  /** Per-search event buffers; see `observeSearchProgress`. */
  private readonly searchBuffers = new Map<string, {
    records: unknown[];
    sessionId: string;
    taskId?: string;
    timer?: NodeJS.Timeout;
  }>();

  constructor(client: MemoryGraphClient | null, enabled: () => boolean, options: { retryDelaysMs?: readonly number[] } = {}) {
    this.client = client;
    this.isEnabled = enabled;
    this.retryDelaysMs = options.retryDelaysMs ?? [250, 1000];
  }

  /** Live toggle state, read from the store on each call so flipping the
   *  System Settings switch takes effect on the next mirror without a
   *  restart. Preserved as a getter so existing `sink.enabled` readers
   *  (e.g. run-metadata population) keep working and stay live. */
  get enabled(): boolean {
    return !this.closed && this.isEnabled();
  }

  /** Run one fire-and-forget mirror, retrying a bounded number of times.
   *
   * A transient sidecar failure used to drop the write for good. The Artifact
   * node it would have written is exactly what a later `declare_claim` looks
   * for, so the user-visible symptom was a citation that failed forever.
   * Only transport/5xx failures retry: `MemoryGraphClient.post` reports those
   * as ``failed: <status>``, while a 4xx payload error cannot heal. Never
   * throws into the caller. */
  private mirrorWithRetry(description: string, run: () => Promise<void>): void {
    const attempt = (index: number): void => {
      if (this.closed) return;
      this.track(run()
        .then(() => undefined)
        .catch((error: unknown) => {
          if (this.closed) return;
          const message = error instanceof Error ? error.message : String(error);
          const delay = this.retryDelaysMs[index];
          if (delay !== undefined && !/\bfailed: 4\d\d\b/.test(message)) {
            mgLog.warn("%s (attempt %d), retrying in %dms: %s",
              description, index + 1, delay, message);
            const timer = setTimeout(() => {
              this.retryTimers.delete(timer);
              attempt(index + 1);
            }, delay);
            this.retryTimers.add(timer);
            return;
          }
          mgLog.warn("%s: %s", description, message);
        }));
    };
    attempt(0);
  }

  /** Never throws into the caller. Errors are swallowed and logged. */
  observeExecution(payload: ObserveExecutionPayload): void {
    if (this.closed) return;
    if (!this.enabled || !this.client) {
      mgLog.debug("mirror skipped: memory graph not enabled (execution=%s)", payload.executionId);
      return;
    }
    mgLog.info("execution finished, mirroring to memory graph: execution=%s session=%s",
      payload.executionId, payload.sessionId);
    this.mirrorWithRetry(
      `mirror failed: execution=${payload.executionId} session=${payload.sessionId}`,
      () => this.client!.observeExecution(payload),
    );
  }

  /** Rebuild one Artifact version node from its catalog record. Never throws;
   *  a disabled/unreachable graph leaves the write to the citation path, which
   *  carries the same record inline. */
  reconcileArtifactVersion(ref: ArtifactVersionMirror): void {
    if (this.closed) return;
    if (!this.enabled || !this.client) {
      mgLog.debug("mirror skipped: memory graph not enabled (artifact=%s v%s)", ref.artifactId, ref.version);
      return;
    }
    mgLog.info("artifact version registered, reconciling memory graph node: artifact=%s v%s session=%s",
      ref.artifactId, ref.version, ref.sessionId);
    this.mirrorWithRetry(
      `artifact version mirror failed: artifact=${ref.artifactId} v${ref.version}`,
      () => this.client!.reconcileArtifactVersion(ref),
    );
  }

  /** Mirror a tool call into one ToolCall + its products (unified path).
   *  Never throws; a disabled/unreachable graph leaves the agent loop
   *  unblocked. The MCP broker emits literature_search / db_search products
   *  and the WebBroker emits web_search products — both
   *  funnel through this single write ticket. */
  observeToolCall(payload: ObserveToolCallPayload): void {
    void this.scheduleToolCall(payload);
  }

  /** PTC needs an acknowledged write before the caller can cite the products. */
  observeToolCallAndWait(payload: ObserveToolCallPayload, confirmation: { signal: AbortSignal }): Promise<boolean> {
    return this.scheduleToolCall(payload, confirmation);
  }

  private scheduleToolCall(payload: ObserveToolCallPayload, confirmation?: { signal: AbortSignal }): Promise<boolean> {
    if (!this.enabled || !this.client) {
      mgLog.debug("mirror skipped: memory graph not enabled (tool_call=%s)", payload.taskId);
      return Promise.resolve(false);
    }
    mgLog.info("tool call finished, mirroring to memory graph: task_id=%s session=%s products=%d",
      payload.taskId, payload.sessionId, payload.products.length);
    const work = this.client.observeToolCall(payload, confirmation)
      .then(() => true)
      .catch((error: unknown) => {
        mgLog.warn("mirror failed: task_id=%s session=%s, error %s",
          payload.taskId, payload.sessionId,
          error instanceof Error ? error.message : String(error));
        return false;
      });
    this.track(work);
    return work;
  }

  /** Mirror a subagent's lifecycle into one scope SubTask node. Never throws;
   * a disabled/unreachable graph leaves the subagent unblocked. Called twice
   * (start + terminal); MERGE on task_id makes both calls idempotent. The
   * scope never carries products — each internal toolcall is a separate child
   * hung off this scope by upsert_execution / upsert_tool_call. */
  observeSubagent(payload: ObserveSubagentPayload): void {
    if (this.closed) return;
    if (!this.enabled || !this.client) {
      mgLog.debug("mirror skipped: memory graph not enabled (subagent=%s)", payload.subagentId);
      return;
    }
    mgLog.info("subagent %s, mirroring to memory graph: subagent=%s session=%s",
      payload.status === "running" ? "started" : "finished", payload.subagentId, payload.sessionId);
    this.track(this.client
      .observeSubagent(payload)
      .then(() => undefined)
      .catch((error: unknown) => {
        mgLog.warn("mirror failed: subagent=%s session=%s, error %s",
          payload.subagentId, payload.sessionId,
          error instanceof Error ? error.message : String(error));
      }));
  }

  /** Mirror a session's first user message into a ResearchGoal.
   * Never throws; a disabled/unreachable graph leaves chat unblocked. */
  observeSessionFirstMessage(payload: ObserveSessionFirstMessagePayload): void {
    if (this.closed) return;
    if (!this.enabled || !this.client) {
      mgLog.debug("mirror skipped: memory graph not enabled (first-message session=%s)", payload.sessionId);
      return;
    }
    mgLog.info("first user message, mirroring ResearchGoal to memory graph: session=%s goal=%s",
      payload.sessionId, payload.goalId);
    this.track(this.client
      .observeSessionFirstMessage(payload)
      .then(() => undefined)
      .catch((error: unknown) => {
        mgLog.warn("mirror failed: first-message session=%s goal=%s, error %s",
          payload.sessionId, payload.goalId,
          error instanceof Error ? error.message : String(error));
      }));
  }

  /** Mirror an uploaded file into a SourceFile node + ``feeds`` edge to
   * ResearchGoal. Never throws; an upload must never fail because the graph is
   * degraded or disabled. Idempotent (MERGE on deterministic file_id) so
   * re-uploading the same file creates no duplicate. */
  observeUploadFile(payload: ObserveUploadFilePayload): void {
    if (this.closed) return;
    if (!this.enabled || !this.client) {
      mgLog.debug("mirror skipped: memory graph not enabled (upload session=%s file=%s)",
        payload.sessionId, payload.fileId);
      return;
    }
    mgLog.info("file uploaded, mirroring SourceFile to memory graph: session=%s file=%s",
      payload.sessionId, payload.fileId);
    this.track(this.client
      .observeUploadFile(payload)
      .then(() => undefined)
      .catch((error: unknown) => {
        mgLog.warn("mirror failed: upload session=%s file=%s, error %s",
          payload.sessionId, payload.fileId,
          error instanceof Error ? error.message : String(error));
      }));
  }

  /** Link a just-landed report Artifact version to its turn's Claims via
   * ``stated_in`` edges (Claim → Artifact). Fire-and-forget; a degraded or
   * unreachable graph never blocks the report write. ``artifactVersion`` pins
   * stated_in to the report's exact version (composite key). */
  linkClaimsToReport(artifactId: string, artifactVersion: number, claimIds: string[], sessionId: string): void {
    if (this.closed) return;
    if (!this.enabled || !this.client || !claimIds.length) {
      mgLog.debug("stated_in link skipped: memory graph not enabled or no claims (artifact=%s v%s)",
        artifactId, artifactVersion);
      return;
    }
    mgLog.info("report landed, linking stated_in to claims: artifact=%s v%s session=%s claims=%d",
      artifactId, artifactVersion, sessionId, claimIds.length);
    this.track(this.client
      .linkClaimsToReport(artifactId, artifactVersion, claimIds, sessionId)
      .then(() => undefined)
      .catch((error: unknown) => {
        mgLog.warn("stated_in link failed: artifact=%s v%s session=%s, error %s",
          artifactId, artifactVersion, sessionId,
          error instanceof Error ? error.message : String(error));
      }));
  }

  /** Delete one explicitly named Evidence record, reporting the outcome to
   *  the caller (the desktop card). Unlike the cleanup mirrors this is a user
   *  action, so it must not silently claim success when the graph is off. */
  deleteNode(
    nodeId: string,
    nodeType: MemoryGraphNodeLabel,
    sessionId?: string,
  ): Promise<MemoryGraphDeleteResult> {
    if (!this.enabled || !this.client) {
      mgLog.debug("delete skipped: memory graph not enabled (type=%s id=%s)", nodeType, nodeId);
      return Promise.resolve({ status: "degraded", reason: "memory_graph_disabled", deleted: 0 });
    }
    return this.client.deleteNode(nodeId, nodeType, sessionId);
  }

  /** Delete a session's graph footprint (soft-mark its Artifact versions,
   *  physically delete private nodes). Fire-and-forget; a degraded or
   *  unreachable graph never blocks the HTTP deletion response — the store
   *  deletion has already committed, the graph is a mirror. */
  cleanupSession(sessionId: string): void {
    if (this.closed) return;
    if (!this.enabled || !this.client) {
      mgLog.debug("cleanup skipped: memory graph not enabled (session=%s)", sessionId);
      return;
    }
    mgLog.info("session deleted, cleaning graph: session=%s", sessionId);
    this.track(this.client
      .cleanupSession(sessionId)
      .then(() => undefined)
      .catch((error: unknown) => {
        mgLog.warn("cleanup failed: session=%s, error %s",
          sessionId, error instanceof Error ? error.message : String(error));
      }));
  }

  /** Repoint a moved Session's Artifact nodes at its new Project.
   *  Fire-and-forget like the other mirrors; a degraded or unreachable graph
   *  never blocks the move. */
  reprojectArtifacts(projectId: string, artifactIds: string[]): void {
    if (this.closed) return;
    if (!this.enabled || !this.client) {
      mgLog.debug("reproject skipped: memory graph not enabled (project=%s)", projectId);
      return;
    }
    if (artifactIds.length === 0) return;
    this.track(this.client
      .reprojectArtifacts(projectId, artifactIds)
      .then(() => undefined)
      .catch((error: unknown) => {
        mgLog.warn("reproject failed: project=%s, error %s",
          projectId, error instanceof Error ? error.message : String(error));
      }));
  }

  /** Delete every node of a project (by its session-id snapshot).
   *  Fire-and-forget; never blocks the HTTP deletion response. */
  cleanupProject(projectId: string, sessionIds: string[]): void {
    if (this.closed) return;
    if (!this.enabled || !this.client) {
      mgLog.debug("cleanup skipped: memory graph not enabled (project=%s)", projectId);
      return;
    }
    mgLog.info("project deleted, cleaning graph: project=%s sessions=%d", projectId, sessionIds.length);
    this.track(this.client
      .cleanupProject(projectId, sessionIds)
      .then(() => undefined)
      .catch((error: unknown) => {
        mgLog.warn("cleanup failed: project=%s, error %s",
          projectId, error instanceof Error ? error.message : String(error));
      }));
  }

  /**
   * Buffer a search's events and mirror them in batches.
   *
   * A search emits several events per second; a POST each would be hundreds of
   * round trips, and every one of them on the path of a run that must not be
   * slowed down by its own bookkeeping. Records accumulate until the batch is
   * full or the timer fires, and a terminal event flushes immediately so the
   * graph is not left a beat behind a finished run.
   *
   * Never throws into the caller, like every other sink method: the graph is a
   * projection of `events.ndjson`, so a write that does not land is repaired by
   * a replay rather than by failing the run.
   */
  /** The run's published result — fire-and-forget like every other observe.
   *  No buffering: this fires once per run, after the terminal event. */
  linkSearchArtifacts(payload: LinkSearchArtifactsPayload): void {
    if (this.closed) return;
    if (!this.enabled || !this.client || !payload.artifacts.length) return;
    this.track(this.client.linkSearchArtifacts(payload).catch(() => {
      // Logged inside the client; the graph is a projection and the artifact
      // stays real in SessionStore either way.
    }));
  }

  observeSearchProgress(payload: ObserveSearchProgressPayload): void {
    if (this.closed) return;
    if (!this.enabled || !this.client || !payload.records.length) return;
    const buffer = this.searchBuffers.get(payload.searchId) ?? {
      records: [] as unknown[],
      sessionId: payload.sessionId,
      taskId: payload.taskId,
      timer: undefined as NodeJS.Timeout | undefined,
    };
    buffer.records.push(...payload.records);
    buffer.taskId = buffer.taskId ?? payload.taskId;
    this.searchBuffers.set(payload.searchId, buffer);

    const terminal = payload.records.some((record) => isTerminalSearchRecord(record));
    if (terminal || buffer.records.length >= SEARCH_BATCH_SIZE) {
      this.flushSearchProgress(payload.searchId);
      return;
    }
    buffer.timer ??= setTimeout(() => this.flushSearchProgress(payload.searchId), SEARCH_FLUSH_MS);
  }

  /** Send whatever has accumulated for one search. Safe to call at any time. */
  flushSearchProgress(searchId: string): void {
    if (this.closed) return;
    const buffer = this.searchBuffers.get(searchId);
    if (!buffer) return;
    if (buffer.timer) clearTimeout(buffer.timer);
    this.searchBuffers.delete(searchId);
    if (!this.enabled || !this.client || !buffer.records.length) return;
    mgLog.info("search progress, mirroring to memory graph: search=%s records=%d",
      searchId, buffer.records.length);
    this.track(this.client
      .observeSearchProgress({
        records: buffer.records,
        searchId,
        sessionId: buffer.sessionId,
        ...(buffer.taskId ? { taskId: buffer.taskId } : {}),
      })
      .then(() => undefined)
      .catch((error: unknown) => {
        mgLog.warn("search progress mirror failed: search=%s, error %s",
          searchId, error instanceof Error ? error.message : String(error));
      }));
  }
}

/** Flush at this many buffered records even if the timer has not fired. */
const SEARCH_BATCH_SIZE = 50;
/** How long a partial batch waits. Long enough to coalesce one expansion's
 *  worth of events, short enough that a retrospective view opened right after a
 *  run is already complete. */
const SEARCH_FLUSH_MS = 250;

function isTerminalSearchRecord(record: unknown): boolean {
  const event = (record as { event?: { type?: string } } | null)?.event;
  return event?.type === "search_finished";
}
