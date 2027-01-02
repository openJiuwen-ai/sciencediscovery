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

import type { Claim } from "./provenance.js";
import type { ComposerReferenceKind } from "./session.js";

export type MemoryGraphNodeLabel =
  | "ResearchGoal"
  | "Task"
  | "ToolCall"
  | "Paper"
  | "Evidence"
  | "Claim"
  | "Code"
  | "Artifact"
  /** One `/evolve-design` search: run-level identity and aggregates. A resumed run is a
   * second ToolCall pointing at the same SearchRun. */
  | "SearchRun"
  /** One candidate, including a failed one. Excluded from the session subgraph —
   * hundreds of them would crowd out the nodes a session is actually about. */
  | "SearchNode"
  /** One MAP-Elites cell (openevolve only); bounded by islands x bins^2. */
  | "SearchCell"
  /** An uploaded file's existence/origin record (auto-built at upload). */
  | "SourceFile"
  /** One web page from web_search / llm-wiki search results. Dedup priority:
   *  (identifier_type, identifier) when present (llm-wiki's wiki path), else
   *  normalized URL. This iteration's only "content" is snippet — full page
   *  text lands when get_page / web_fetch enter the registry. */
  | "WebPage"
  /** One record from a database search (uniprot/pdb/reactome/clinvar/chembl/
   *  geo). Dedup key: (source, identifier) composite. source participates in
   *  dedup only — the UI never renders it. */
  | "DbRecord";

/**
 * Memory-graph edge types. `produces` is persisted by the MVP/SubTask mirror;
 * `extracts` / `supports` land with the declare tools; `stated_in` links a
 * Claim to the report Artifact it is stated in (Claim → Artifact). `extracts`
 * runs Paper → Evidence (a paper extracts the evidence drawn from it);
 * `supports` runs Evidence/Artifact → Claim (the cited evidence/produced
 * artifact supports a claim). `supersedes` links a new Artifact version to the
 * one it replaces (Artifact → Artifact, new → old), written whenever a
 * version > 1 is produced. `input` links an Artifact version that a Code run
 * read to that Code (Artifact → Code), symmetric to `produces`
 * (Code → Artifact); together they form the derived-from chain `input
 * Artifact -[:input]-> Code -[:produces]-> output Artifact`.
 * `contains` links a subagent scope (Task, task_type=subagent) to its *first*
 * internal child ToolCall (scope → first child — the entry point into the
 * scope's internal run). The remaining child ToolCalls are linked to each
 * other by `next` in seq order (first → second → …), so a scope's internal
 * run reads as an ordered chain rather than a star. Not written by the MVP
 * mirror; lands with the subagent write chain and is surfaced read-side via
 * the chain helpers. `feeds` links an uploaded SourceFile to the ResearchGoal
 * it feeds into (SourceFile → ResearchGoal), written fire-and-forget at
 * upload time to express "this user-uploaded file provides input to this
 * research".
 */

export type MemoryGraphEdgeType =
  | "next"
  | "produces"
  | "extracts"
  | "supports"
  | "stated_in"
  | "supersedes"
  | "input"
  | "contains"
  /** ToolCall -> SearchRun: the binding between one step of work and the search
   * graph it produced. */
  | "searches"
  /** SearchRun -> SearchNode: the seed (baseline) candidate. */
  | "root"
  /** SearchNode -> SearchNode: parent to child. The lineage in both algorithms. */
  | "expands"
  /** SearchNode -> SearchNode: openevolve's prompt also carries `best` and an
   * `inspiration`; what the model saw is the only thing that explains a jump. */
  | "inspires"
  /** SearchRun -> SearchNode: the current best, re-pointed when it changes. */
  | "elected"
  /** SearchNode -> SearchCell: openevolve grid occupancy, carrying `current`
   * and `via` so an eviction is history rather than a deletion. */
  | "occupies"
  /** SourceFile -> ResearchGoal: an uploaded file feeds into the session goal. */
  | "feeds";

export interface MemoryGraphNode {
  label: MemoryGraphNodeLabel;
  id: string;
  sessionId?: string;
  /** Label-specific fields. Paper: { link, title, identifier, identifier_type, year?, authors?, abstract?, source, retrieved_at, retrieval_count, created_at }. Task (subagent scope): { task_id, session_id, status, task_type:"subagent", subagent_type?, objective?, summary?, failure_reason?, seq, created_at, finished_at?, turn_id? }. ToolCall (tool_type: execution/search, plus program_evolution on evolve runs; pre-collapse nodes carry code_execution/literature_search/…): { task_id, session_id, status, tool_type, tool_name?, parent_subtask_id?, source?, result_count?, finished_at, created_at, turn_id?, seq }. Code/Artifact: as persisted by their upsert path. ResearchGoal: { goal_id, core_objective, domain, topic_scope?, created_at }. SourceFile: { file_id, session_id, name, path, media_type?, size?, content_hash?, origin:"user_upload", created_at }. WebPage: { url, identifier?, identifier_type?, title?, snippet?, source_refs? (string[]), content? (empty until get_page), retrieved_at?, retrieval_count?, created_at, session_id }. DbRecord: { source (dedup key member, not rendered), identifier, identifier_type?, url?, title?, snippet?, retrieved_at?, retrieval_count?, created_at, session_id }. */
  extra?: Record<string, unknown>;
  createdAt?: string;
}

export interface MemoryGraphEdge {
  source: string;
  target: string;
  type: MemoryGraphEdgeType;
  /** Edge props forwarded from Neo4j: a temporal-chain fallback carries { inferred, basis:"finish_time", method:"temporal_chain" }; produces edges carry none. Used by the frontend to style temporal_chain links as a fallback. */
  extra?: Record<string, unknown>;
}

export interface MemorySubgraph {
  nodes: MemoryGraphNode[];
  edges: MemoryGraphEdge[];
  total: number;
  truncated: boolean;
  reason?: string;
}

/**
 * A search hit (substring match or by-node-type filter result). `excerpt` is a
 * label-specific snippet trimmed to <= 240 chars; `extra` carries the full
 * label-specific payload. Shared by `query/match`, `by-node-type`, and the
 * single-node detail endpoint.
 */

export interface MemoryGraphHit {
  label: MemoryGraphNodeLabel;
  id: string;
  sessionId?: string;
  sessionTitle?: string;
  excerpt: string;
  extra: Record<string, unknown>;
  createdAt: string;
}

/** Response for `POST /query/match` and `POST /query/by-node-type`. */

export interface MemoryGraphMatchResponse {
  hits: MemoryGraphHit[];
  total: number;
  truncated: boolean;
  reason?: string;
}

/**
 * Response for `POST /query/by-edge-type`: the matched edges plus the
 * de-duplicated endpoint nodes.
 */

export interface MemoryGraphByEdgeResult {
  edges: Array<{ type: MemoryGraphEdgeType; source: string; target: string; extra?: Record<string, unknown> }>;
  nodes: MemoryGraphHit[];
  total: number;
  truncated: boolean;
  reason?: string;
}

/**
 * Response for `POST /delete/node`: one explicitly named, whitelisted graph
 * node was removed together with its edges. `status` is `not_found` or
 * `rejected` when the sidecar answered 404/400, and `degraded` when the graph
 * could not be reached (the write did not happen).
 */
export interface MemoryGraphDeleteResult {
  status: "healthy" | "not_found" | "rejected" | "degraded";
  deleted: number;
  reason?: string;
}

/**
 * Response for `POST /query/chain`: the upstream↔downstream subgraph around a
 * selected node, with the backend's preset rules deciding which edge/node
 * types to walk based on the source node's label.
 */

export interface MemoryGraphChainResult {
  nodes: MemoryGraphNode[];
  edges: MemoryGraphEdge[];
  total: number;
  truncated: boolean;
  reason?: string;
}

/**
 * `trace_provenance` 链上单跳的节点摘要(精简:label/id/excerpt + 该节点的
 * 文件 hash 寻址)。与 `MemoryGraphHit` 不同,trace 不带 session/extra/
 * created_at——reviewer 只需要"走到哪个节点 + 它的正文 hash"的线性链,
 * 不需要节点全量信息(那些从 GET /nodes/:label/:id 取)。
 *
 * `contentHash` 是该节点所代表内容的 CAS 正文 hash,reviewer 据此定位
 * 产物的真实正文(图谱只存 hash 寻址,正文留 CAS/store,见 !70 provenance
 * -fields)。按 label 取:Artifact→`content_hash`,Code→`code_hash`;其它
 * label 无正文 hash 该字段省略。
 */
export interface MemoryGraphTraceNode {
  label: MemoryGraphNodeLabel;
  id: string;
  excerpt: string;
  /** 该节点正文内容的 CAS hash(Artifact: content_hash; Code: code_hash)。
   * 无正文 hash 的 label(Task/ToolCall/ResearchGoal/…) 省略此字段。 */
  contentHash?: string;
  /** Artifact 节点解析到的版本号(其他 label 省略此字段)。 */
  version?: number;
}

/**
 * `trace_provenance` 响应(见 docs/05 §3.1)。给 reviewer specialist 消费的
 * 结构化上游证据链 + 真实性信号:
 * - `broken:false` 链完整,产物可追溯到 `target_label`(默认 ResearchGoal)
 * - `broken:true`  链中途断裂或图不可达,真实性存疑
 * - `truncated:true` 超 `max_hops` 截断(链未断但未到终点,需深查)
 * - `reason` 可读说明(到达终点 / 在哪断 / 为何截断)
 *
 * 注意:本类型**只输出 `broken`,不输出 verdict/decision**;后者由 reviewer
 * agent 内部从 `broken` 派生(见 08 文档 §8),不属于 trace 的响应字段。
 */
export interface MemoryGraphTraceResult {
  startNode: MemoryGraphTraceNode | null;
  chain: Array<{
    hop: number;
    node: MemoryGraphTraceNode;
    viaEdge: string;
    isTerminal?: boolean;
  }>;
  broken: boolean;
  truncated: boolean;
  reason?: string;
}

// --- declare_* tool contracts (Claim + Evidence writes) --------------------
//
// Shared between the Node memory-graph client and the workspace tool contracts
// (`packages/memory` and `packages/workspace`), so the two cannot drift on
// the LLM tool's input/output shape. Business errors surface as a structured
// {status:"error", code} so the LLM can react (swap a Paper, add a cite, give
// up); availability failures use code:"memory_graph_disabled".

export interface DeclareEvidenceInput {
  content: string;
  /** The source Paper's link (URL/DOI); resolved against existing Paper nodes.
   * Mutually exclusive with sourceFileId and sourceWebpageLink — exactly one
   * must be set (the sidecar 422's on all-empty / multi-set with no_source /
   * ambiguous_source). */
  sourcePaperLink?: string;
  /** An uploaded PDF SourceFile's file_id (media_type=application/pdf). The
   * sidecar gates media_type: a non-PDF data file is rejected with
   * source_file_not_pdf (data files are not extractable prose — use
   * declare_claim's citesSourceFileAliases instead). PDFs are an Evidence
   * source here, mirroring the Paper path (SourceFile -[:extracts]-> Evidence). */
  sourceFileId?: string;
  /** A WebPage's URL (normalized by the sidecar), resolved against existing
   * WebPage nodes from web_search / llm-wiki. Mutually exclusive with
   * sourcePaperLink and sourceFileId — exactly one source per Evidence. The
   * sidecar gates on the page's content: a WebPage whose full text has not
   * been retrieved (content empty — the norm this iteration, search returns
   * only snippets) is rejected with source_webpage_no_content; this path
   * lights up when page-fetch tools populate content. */
  sourceWebpageLink?: string;
  locator: string;
  evidenceType: string;
  confidence: string;
  strength: string;
}

/** The Project-catalog record of one Artifact version, as the sidecar needs it
 *  to rebuild a missing graph node. The store is authoritative for Artifacts;
 *  the memory graph is a rebuildable index. `sessionId` is the version's
 *  owning Session (not the declaring one): a report may cite a version an
 *  earlier Session of the same Project produced. */
export interface ArtifactVersionMirror {
  /** Composite key with `version` — the graph's Artifact identity. */
  artifactId: string;
  version: number;
  /** The owning Session (`ScientificArtifactVersion.sessionId`). */
  sessionId: string;
  projectId?: string;
  /** `sourcePath` from the version, or the artifact name. */
  path?: string;
  logicalName?: string;
  mediaType?: string;
  contentHash?: string;
  turnId?: string;
  /** The execution that produced this version, when one exists. The sidecar
   *  links `Code -[:produces]-> Artifact` on it if that Code node survives. */
  executionRunId?: string;
}

export interface DeclareClaimInput {
  content: string;
  claimType: string;
  confidence: string;
  locator: string;
  /** alias → evidence_id, e.g. {"evidence1": "<uuid>"}; the alias is what the LLM
   * writes into the report body, the evidence_id resolves it to an Evidence.
   * A Claim no longer cites a Paper directly — to cite a paper the LLM
   * declares an Evidence extracted from it and cites the Evidence here. */
  citesEvidenceAliases?: Record<string, string>;
  /** alias → artifact_id, e.g. {"artifact1": "<artifact_id>"}; the alias is what
   * the LLM writes into the report body, the artifact_id resolves it to an
   * Artifact this session's code produced. Use this (not declare_evidence)
   * for code-execution findings that have no source paper. */
  citesArtifactAliases?: Record<string, string>;
  /** alias → version, e.g. {"artifact1": 1}; pins each cited artifact alias to the
   * exact version it cites. Filled by the Node-side declare callback. */
  citesArtifactVersions?: Record<string, number>;
  /** alias → the cited version's authoritative Project-catalog record. Filled by
   * the Node-side declare callback so the sidecar can rebuild an Artifact node
   * the mirror missed before it writes the `supports` edge. The catalog is
   * authoritative for artifacts; the graph is a rebuildable index, and a
   * version can be cited from another Session of the same Project. */
  citesArtifactMetadata?: Record<string, ArtifactVersionMirror>;
  /** alias → file_id, e.g. {"sourcefile1": "<file_id>"}; the alias is what the
   * LLM writes into the report body, the file_id resolves it to an uploaded
   * non-PDF SourceFile (CSV/image/etc) that directly supports the claim
   * (SourceFile -[:supports]-> Claim). A PDF is NOT allowed here — a PDF must
   * go via declare_evidence (extracts → Evidence) and be cited as Evidence via
   * citesEvidenceAliases (the sidecar rejects a PDF with source_file_is_pdf). */
  citesSourceFileAliases?: Record<string, string>;
  /** alias → "source:identifier", e.g. {"dbrecord1": "uniprot:P38398"}; the alias
   * is what the LLM writes into the report body, the value resolves to a DbRecord
   * this session retrieved via db_search (DbRecord -[:supports]-> Claim, mirroring
   * the Artifact path — a curated database record directly backs an assertion).
   * The value format is "<source>:<identifier>" (source = the db source id as it
   * appeared in the search results / the node's badge, e.g. uniprot|pdb|chembl);
   * a bare identifier is tolerated when unambiguous within the session. */
  citesDbrecordAliases?: Record<string, string>;
  /** The report Artifact this claim is stated in; builds the stated_in edge
   * (Claim → Artifact) so the graph can navigate claim → its report. */
  artifactId?: string;
  /** The report Artifact's version; pins the stated_in edge to the specific
   * report version. Filled by the Node-side declare callback when available. */
  artifactVersion?: number;
}

/** One cited node surfaced back for chip rendering. Artifact chips carry the
 * cited version so opening them does not drift to the latest version.
 * SourceFile chips carry no version (SourceFile has no version concept). The
 * owning Session is carried too: a report may cite a node created in another
 * Session of the same project, and the card reads it from there. */
export interface DeclareChipEntry {
  kind: ComposerReferenceKind;
  id: string;
  label: string;
  /** The Session that owns the cited node, when the graph reported one. */
  sessionId?: string;
  version?: number;
}

export interface DeclareError {
  status: "error";
  /** Business code from the sidecar (no_cites_target, source_paper_not_found,
   * source_file_not_found, source_file_not_pdf, source_file_is_pdf,
   * source_webpage_not_found, source_webpage_no_content,
   * no_source, ambiguous_source, evidence_not_found,
   * artifact_version_not_found (the Project catalog has no such version),
   * artifact_version_not_mirrored (the catalog has it but the graph node is
   * missing or still in flight), db_record_not_found) or
   * memory_graph_disabled / internal_error for availability failures. */
  code: string;
  message: string;
  /** Actionable next step surfaced to the LLM (e.g. re-call declare_evidence
   * for a missing evidence_id). Absent on availability failures. */
  instruction?: string;
}

/** Declare result: either ok (with the created id) or a structured error. */
export type DeclareResult =
  | { status: "ok"; evidenceId?: string }
  | DeclareError;

export interface DeclareClaimOk {
  status: "ok";
  claimId: string;
  /** alias → {kind, id, label}; the LLM writes these aliases into the report
   * body and the frontend turns them into clickable chips. */
  chipMap: Record<string, DeclareChipEntry>;
}

export type DeclareClaimResult = DeclareClaimOk | DeclareError;
