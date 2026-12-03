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

import { applyIdeaResearchFrame, reconcileIdeaResearchFrame } from "@sciencediscovery/schema";
import type {
  AnalyzePaperVisionRequest,
  CancelRunResult,
  Claim,
  ArtifactDerivation,
  ArtifactJob,
  ArtifactPlan,
  ArtifactCandidate,
  ArtifactAnnotation,
  ArtifactReviewRun,
  ReviewerAuditTask,
  ReviewFeedback,
  ArtifactVersionProvenance,
  MemoryGraphByEdgeResult,
  MemoryGraphChainResult,
  MemoryGraphEdgeType,
  MemoryGraphMatchResponse,
  MemoryGraphNodeLabel,
  MemorySubgraph,
  ArtifactVersionDiff,
  CreateArtifactAnnotationRequest,
  CreateArtifactPlanRequest,
  EvidenceLink,
  IdeaTreeGraph,
  McpInvocation,
  PermissionRequest,
  PaperAcquisition,
  PaperVisionRun,
  Session,
  ScientificArtifact,
  ScientificArtifactVersion,
  SessionArtifactOutput,
  UploadFileRequest,
  WorkspaceCapabilities,
  WorkspaceFile,
  WorkspaceFileProvenance,
  WorkspaceUploadResult,
} from "@sciencediscovery/schema";
import type { ArtifactDashboard, ArtifactPreviewPayload } from "../artifact-dashboard.js";
import { translateActive } from "../i18n/index.js";

import { ApiRequestError } from "./auth.js";
import { RunsApiClient } from "./runs.js";

export interface ManualReviewerSpecialistResult { task: ReviewerAuditTask; }

export class ArtifactsApiClient extends RunsApiClient {
  listArtifactDerivations(sessionId: string): Promise<ArtifactDerivation[]> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/artifact-derivations`);
  }

  listMcpArtifactPlans(sessionId: string): Promise<ArtifactPlan[]> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/mcp/artifact-plans`);
  }

  listMcpArtifactCandidates(sessionId: string): Promise<Array<{ candidate: ArtifactCandidate; invocationId: string }>> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/mcp/artifact-candidates`);
  }

  createMcpArtifactPlan(sessionId: string, body: CreateArtifactPlanRequest): Promise<{
    job?: ArtifactJob;
    permissionRequest?: PermissionRequest;
    plan: ArtifactPlan;
  }> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/mcp/artifact-plans`, {
      body: JSON.stringify(body),
      method: "POST",
    });
  }

  approveMcpArtifactPlan(sessionId: string, planId: string): Promise<{ job: ArtifactJob; plan: ArtifactPlan }> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/mcp/artifact-plans/${encodeURIComponent(planId)}/approve`, {
      method: "POST",
    });
  }

  listMcpArtifactJobs(sessionId: string): Promise<ArtifactJob[]> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/mcp/artifact-jobs`);
  }

  cancelMcpArtifactJob(sessionId: string, jobId: string): Promise<ArtifactJob> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/mcp/artifact-jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: "POST",
    });
  }

  retryMcpArtifactJob(sessionId: string, jobId: string): Promise<ArtifactJob> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/mcp/artifact-jobs/${encodeURIComponent(jobId)}/retry`, {
      method: "POST",
    });
  }

  listArtifacts(sessionId: string): Promise<ScientificArtifact[]> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/artifacts`);
  }

  listArtifactOutputs(sessionId: string): Promise<SessionArtifactOutput[]> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/artifact-outputs`);
  }

  listProjectArtifacts(projectId: string): Promise<ScientificArtifact[]> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/artifacts`);
  }

  deleteProjectArtifact(projectId: string, artifactId: string): Promise<{ deleted: string }> {
    return this.request(
      `/api/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(artifactId)}`,
      { method: "DELETE" },
    );
  }

  listProjectArtifactVersions(projectId: string, artifactId: string): Promise<ScientificArtifactVersion[]> {
    return this.request(`/api/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(artifactId)}/versions`);
  }

  async readProjectArtifactVersion(projectId: string, versionId: string): Promise<Blob> {
    const response = await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/artifact-versions/${encodeURIComponent(versionId)}/content`,
      { headers: { authorization: `Bearer ${this.token}` } },
    );
    if (!response.ok) {
      this.reportAuthStatus(response.status);
      throw new ApiRequestError(translateActive("error.loadArtifactVersion"), response.status);
    }
    return await response.blob();
  }

  /** Single roundtrip aggregating the whole-session dashboard. */

  getArtifactDashboard(sessionId: string): Promise<ArtifactDashboard> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/artifact-dashboard`);
  }

  listIdeaResearch(sessionId: string): Promise<{items: import("@sciencediscovery/schema").IdeaResearchSummary[]}> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/idea-tree/research`);
  }

  ideaResearchCommand(sessionId: string, body: Record<string, unknown>): Promise<import("@sciencediscovery/schema").IdeaResearchView> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/idea-tree/research`, {method: "POST", body: JSON.stringify(body)});
  }

  /** Follow one research's stream, folding its deltas into the view it reports.
   *
   * The first frame of a stream is the whole tree; every later frame carries only
   * the nodes and edges that changed. A frame the held tree is too old for means a
   * frame was lost, so one whole read answers it — and that read is newer than the
   * frame, so its state and revision win rather than being merged with it. */
  async subscribeIdeaResearch(sessionId: string, researchId: string, onView: (view: import("@sciencediscovery/schema").IdeaResearchView) => void, signal: AbortSignal): Promise<void> {
    const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/idea-tree/research/${encodeURIComponent(researchId)}/events`, {
      headers: {accept: "text/event-stream", authorization: `Bearer ${this.token}`}, signal,
    });
    if (!response.ok) {
      this.reportAuthStatus(response.status);
      throw new ApiRequestError(`Idea Tree stream failed: HTTP ${response.status}`, response.status);
    }
    if (!response.body) throw new Error(`Idea Tree stream failed: HTTP ${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let view: import("@sciencediscovery/schema").IdeaResearchView | undefined;
    try {
      for (;;) {
        const {done, value} = await reader.read();
        buffer += decoder.decode(value, {stream: !done});
        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          const data = frame.split("\n").filter(line => line.startsWith("data: ")).map(line => line.slice(6)).join("\n");
          if (!data) continue;
          let payload: import("@sciencediscovery/schema").IdeaResearchFrame;
          // A torn frame is stepped over: the frame after it no longer applies, and
          // that gap is what fetches a whole view.
          try { payload = JSON.parse(data) as import("@sciencediscovery/schema").IdeaResearchFrame; } catch { continue; }
          let next = applyIdeaResearchFrame(view, payload);
          if (next === undefined) {
            // The read that fills the gap is newer than the frame that exposed it,
            // so it wins over the superseded frame rather than being merged with it.
            const restored = await this.ideaResearchCommand(sessionId, {operation: "get", researchId});
            next = reconcileIdeaResearchFrame(restored, payload);
          }
          if (next === undefined) continue;
          view = next;
          onView(next);
        }
        if (done) break;
      }
    } finally { reader.releaseLock(); }
  }

  ideaResearchDefaults(sessionId: string): Promise<{prompts: Record<string, string>; criteria: Record<string, string>}> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/idea-tree/research`, {method: "POST", body: JSON.stringify({operation: "defaults"})});
  }

  getIdeaTreeGraph(sessionId: string, treeId?: string): Promise<{
    graph: IdeaTreeGraph | null;
    hasIdeaTreeRun: boolean;
    treeIds: string[];
  }> {
    const query = treeId ? `?tree_id=${encodeURIComponent(treeId)}` : "";
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/idea-tree/graph${query}`);
  }

  /** Per-version structured preview payload routed by `kind`. */

  getArtifactVersionPreview(
    sessionId: string,
    versionId: string,
    params: { maxRows?: number; maxChars?: number; maxCells?: number } = {},
  ): Promise<ArtifactPreviewPayload> {
    const query = new URLSearchParams();
    if (params.maxRows !== undefined) query.set("maxRows", String(params.maxRows));
    if (params.maxChars !== undefined) query.set("maxChars", String(params.maxChars));
    if (params.maxCells !== undefined) query.set("maxCells", String(params.maxCells));
    const suffix = query.toString();
    return this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/artifact-versions/${encodeURIComponent(versionId)}/preview${suffix ? `?${suffix}` : ""}`,
    );
  }

  getMemorySubgraph(sessionId: string): Promise<MemorySubgraph> {
    return this.request(`/api/memory/subgraph?session_id=${encodeURIComponent(sessionId)}`);
  }

  /** Memory-graph health from the aggregated `/health`: "healthy" | "degraded" | "unauthorized" | "disabled" | "needs-password".
   *  `unauthorized` means the service is reachable but rejected this installation's internal token. */

  getMemoryHealth(): Promise<{ memoryGraph: string }> {
    return this.request("/health");
  }

  // --- Cross-session memory-graph read endpoints ---

  queryMemoryMatch(query: string, sessionId?: string): Promise<MemoryGraphMatchResponse> {
    return this.request("/api/memory/query/match", { body: JSON.stringify({ query, session_id: sessionId }), method: "POST" });
  }

  byMemoryNodeType(nodeTypes: MemoryGraphNodeLabel[], sessionId?: string): Promise<MemoryGraphMatchResponse> {
    return this.request("/api/memory/query/by-node-type", { body: JSON.stringify({ node_types: nodeTypes, session_id: sessionId }), method: "POST" });
  }

  byMemoryEdgeType(edgeTypes: MemoryGraphEdgeType[], sessionId?: string): Promise<MemoryGraphByEdgeResult> {
    return this.request("/api/memory/query/by-edge-type", { body: JSON.stringify({ edge_types: edgeTypes, session_id: sessionId }), method: "POST" });
  }

  getMemoryChain(
    nodeId: string,
    sessionId?: string,
    version?: number,
    kind?: string,
  ): Promise<MemoryGraphChainResult> {
    return this.request("/api/memory/query/chain", {
      body: JSON.stringify({ node_id: nodeId, session_id: sessionId, version, kind: kind ?? "" }),
      method: "POST",
    });
  }

  /** Batch existence check: for each button ``kind``, whether a non-empty
   * chain is reachable from the node. The explorer hides buttons that report
   * false before the user clicks them. See MemoryGraphClient.chainExists. */
  chainExists(
    nodeId: string,
    sessionId: string | undefined,
    version: number | undefined,
    kinds: string[],
  ): Promise<Record<string, boolean>> {
    return this.request("/api/memory/query/chain-exists", {
      body: JSON.stringify({ node_id: nodeId, session_id: sessionId, version, kinds }),
      method: "POST",
    });
  }

  /**
   * Expand a subagent scope into its child ToolCalls + real produces/contains
   * /next edges (the "click to expand a scope" payload).
   * `/api/memory/query/scope-expansion` is reverse-proxied by the Node API to
   * the memory-graph service's `POST /query/scope-expansion`. A 404 (scope
   * absent / not a subagent) or an unreachable graph rejects the promise — the
   * caller's catch shows a "scope gone" notice instead of crashing, keeping
   * the scope collapsed.
   */
  getScopeExpansion(scopeTaskId: string, sessionId: string): Promise<MemorySubgraph> {
    return this.request("/api/memory/query/scope-expansion", {
      body: JSON.stringify({ scope_task_id: scopeTaskId, session_id: sessionId }),
      method: "POST",
    });
  }

  /**
   * Expand a folded Artifacts/Papers aggregate node into its member products
   * (the "click an Artifacts/Papers aggregate to expand it" payload, 需求3).
   * `/api/memory/query/group-expansion` is reverse-proxied by the Node API to
   * the memory-graph service's `POST /query/group-expansion`. A 404 (malformed
   * id / scope gone) or an unreachable graph rejects the promise — the caller's
   * catch leaves the aggregate collapsed instead of crashing.
   */
  getGroupExpansion(groupId: string, sessionId: string): Promise<MemorySubgraph> {
    return this.request("/api/memory/query/group-expansion", {
      body: JSON.stringify({ group_id: groupId, session_id: sessionId }),
      method: "POST",
    });
  }

  listArtifactVersions(sessionId: string, artifactId: string): Promise<ScientificArtifactVersion[]> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/versions`);
  }

  getArtifactProvenance(sessionId: string, versionId: string): Promise<ArtifactVersionProvenance> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/artifact-versions/${encodeURIComponent(versionId)}/provenance`);
  }

  async getMemoryArtifactProvenance(
    artifactId: string,
    version: number,
    sessionId?: string,
  ): Promise<{ dependencies: Array<{ artifact: ScientificArtifact; version: ScientificArtifactVersion; kind?: "artifact" | "source_file" }>; reason?: string }> {
    const params = new URLSearchParams({ artifact_id: artifactId, version: String(version) });
    if (sessionId) params.set("session_id", sessionId);
    const body = await this.request<{
      dependencies?: Array<{
        kind?: string | null;
        artifact_id?: string;
        version?: number;
        logical_name?: string | null;
        media_type?: string | null;
        path?: string | null;
        // source_file deps: fileId/name instead of artifact_id/version.
        file_id?: string;
        name?: string | null;
      }>;
      reason?: string;
    }>(`/api/memory/query/artifact-provenance?${params}`);
    const dependencies = (body.dependencies ?? []).map((dependency) => {
      const mediaType = dependency.media_type ?? "application/octet-stream";
      // A source_file dependency (an uploaded file the run read) has no
      // version and links to a SourceFile node, not an Artifact version. Map
      // it onto the {artifact, version} shape the provenance panel renders,
      // tagged with kind:"source_file" + origin:"user_upload" so the panel
      // shows the bare name (no "v0") and navigates to the SourceFile node.
      if (dependency.kind === "source_file") {
        const fileId = dependency.file_id ?? "";
        const sourceName = dependency.name ?? dependency.path ?? fileId;
        return {
          kind: "source_file" as const,
          artifact: {
            createdAt: "",
            createdInSessionId: sessionId ?? "",
            createdInSessionTitle: "",
            currentVersion: 0,
            id: fileId,
            kind: "dataset" as const,
            logicalName: sourceName,
            name: sourceName,
            origin: "user_upload" as const,
            projectId: "",
            sessionId: sessionId ?? "",
            updatedAt: "",
          },
          version: {
            artifactId: fileId,
            content: { hash: "", size: 0 },
            createdAt: "",
            executionRunIds: [],
            id: `${fileId}#v0`,
            inputArtifactVersionIds: [],
            mediaType,
            projectId: "",
            sessionId: sessionId ?? "",
            version: 0,
          },
        };
      }
      const logicalName = dependency.logical_name ?? dependency.path ?? dependency.artifact_id ?? "";
      const dependencyArtifactId = dependency.artifact_id ?? "";
      const dependencyVersion = dependency.version ?? 0;
      return {
        kind: "artifact" as const,
        artifact: {
          createdAt: "",
          createdInSessionId: sessionId ?? "",
          createdInSessionTitle: "",
          currentVersion: dependencyVersion,
          id: dependencyArtifactId,
          kind: "dataset" as const,
          logicalName,
          name: logicalName,
          origin: "legacy_auto" as const,
          projectId: "",
          sessionId: sessionId ?? "",
          updatedAt: "",
        },
        version: {
          artifactId: dependencyArtifactId,
          content: { hash: "", size: 0 },
          createdAt: "",
          executionRunIds: [],
          id: `${dependencyArtifactId}#v${dependencyVersion}`,
          inputArtifactVersionIds: [],
          mediaType,
          projectId: "",
          sessionId: sessionId ?? "",
          version: dependencyVersion,
        },
      };
    });
    return { dependencies, ...(body.reason ? { reason: body.reason } : {}) };
  }

  listArtifactReviews(sessionId: string): Promise<ArtifactReviewRun[]> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/artifact-reviews`);
  }

  listReviewerAuditTasks(sessionId: string): Promise<ReviewerAuditTask[]> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/reviewer-audit-tasks`);
  }

  listReviewFeedback(sessionId: string): Promise<ReviewFeedback[]> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/review-feedback`);
  }

  runReviewerSpecialist(sessionId: string, messageId: string): Promise<ManualReviewerSpecialistResult> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/reviewer-specialist/review`, {
      body: JSON.stringify({ messageId }),
      method: "POST",
    });
  }

  cancelReviewerSpecialist(sessionId: string): Promise<CancelRunResult> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/reviewer-specialist/cancel`, {
      method: "POST",
    });
  }

  getArtifactDiff(sessionId: string, versionId: string, againstVersionId?: string): Promise<ArtifactVersionDiff> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/artifact-versions/${encodeURIComponent(versionId)}/diff${againstVersionId ? `?against=${encodeURIComponent(againstVersionId)}` : ""}`);
  }

  listArtifactAnnotations(sessionId: string, versionId: string): Promise<ArtifactAnnotation[]> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/artifact-versions/${encodeURIComponent(versionId)}/annotations`);
  }

  createArtifactAnnotation(sessionId: string, versionId: string, body: CreateArtifactAnnotationRequest): Promise<ArtifactAnnotation> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/artifact-versions/${encodeURIComponent(versionId)}/annotations`, {
      body: JSON.stringify(body),
      method: "POST",
    });
  }

  async readArtifactVersion(sessionId: string, versionId: string, signal?: AbortSignal): Promise<Blob> {
    const response = await fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/artifact-versions/${encodeURIComponent(versionId)}/content`,
      { headers: { authorization: `Bearer ${this.token}` }, signal },
    );
    if (!response.ok) {
      this.reportAuthStatus(response.status);
      throw new ApiRequestError(translateActive("error.loadArtifactVersion"), response.status);
    }
    return await response.blob();
  }

  /**
   * Fetch the raw body of a WebPage node from the CAS data pool. The broker
   * stored only the SHA-256 on the WebPage node and landed the body in CAS;
   * this
   * reverse-proxy call is what makes the WebPageDetail card show its "Full
   * Text" section. The endpoint is session-scoped on the server side, so a
   * foreign session's WebPage id is rejected before the CAS lookup. The
   * response is text/plain (HTML or text — the card's stripHtml helper does
   * the cleanup); we read it as a string so the MarkdownSection can render
   * it directly. 404 is a normal outcome for WebPages that were never fetched
   * (snippet-only); the card distinguishes that from a real failure.
   */
  async readWebPageContent(sessionId: string, webPageId: string, signal?: AbortSignal): Promise<string> {
    const response = await fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/web-pages/${encodeURIComponent(webPageId)}/content`,
      { headers: { authorization: `Bearer ${this.token}` }, signal },
    );
    if (!response.ok) {
      this.reportAuthStatus(response.status);
      const reason = response.status === 404
        ? translateActive("error.webPageContentUnavailable")
        : translateActive("error.webPageContentLoadFailed");
      throw new ApiRequestError(reason, response.status);
    }
    return await response.text();
  }

  listPapers(sessionId: string): Promise<PaperAcquisition[]> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/papers`);
  }

  listMcpInvocations(sessionId: string): Promise<McpInvocation[]> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/mcp/invocations`);
  }

  uploadPaper(sessionId: string, file: File): Promise<PaperAcquisition> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/papers/upload?title=${encodeURIComponent(file.name)}`, {
      body: file,
      headers: { "content-type": "application/pdf" },
      method: "POST",
    });
  }

  listPaperVisionRuns(sessionId: string): Promise<PaperVisionRun[]> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/papers/vision-runs`);
  }

  analyzePaperVision(sessionId: string, paperId: string, body: AnalyzePaperVisionRequest): Promise<PaperVisionRun> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/papers/${encodeURIComponent(paperId)}/vision`, {
      body: JSON.stringify(body),
      method: "POST",
    });
  }

  listClaims(sessionId: string): Promise<Claim[]> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/claims`);
  }

  listEvidenceLinks(sessionId: string): Promise<EvidenceLink[]> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/evidence-links`);
  }

  listFiles(sessionId: string): Promise<WorkspaceFile[]> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/files`);
  }

  getWorkspaceFileProvenance(sessionId: string, path: string): Promise<WorkspaceFileProvenance> {
    return this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/workspace/provenance?path=${encodeURIComponent(path)}`,
    );
  }

  uploadFile(sessionId: string, body: UploadFileRequest): Promise<WorkspaceFile> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/files`, {
      body: JSON.stringify(body),
      method: "POST",
    });
  }

  uploadWorkspaceFiles(
    sessionId: string,
    files: File[],
    conflict: "reject" | "overwrite" | "rename" = "rename",
  ): Promise<WorkspaceUploadResult> {
    const body = new FormData();
    for (const file of files) body.append("files", file, file.name);
    return this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/workspace/upload?conflict=${encodeURIComponent(conflict)}`,
      { body, method: "POST" },
    );
  }

  async uploadDroppedFiles(sessionId: string, files: File[]): Promise<WorkspaceUploadResult> {
    const isPdf = (file: File) => file.type.toLowerCase() === "application/pdf" || /\.pdf$/i.test(file.name);
    const papers = files.filter(isPdf);
    const attachments = files.filter((file) => !isPdf(file));
    if (!papers.length) return this.uploadWorkspaceFiles(sessionId, attachments);

    const result: WorkspaceUploadResult = { errors: [], files: [], uploaded: [] };
    const failed = (file: File, reason: unknown) => {
      const error = reason instanceof Error ? reason.message : String(reason);
      result.errors.push({ error, name: file.name });
      result.uploaded.push({ error, originalName: file.name, status: "failed" });
    };
    if (attachments.length) {
      try {
        const uploaded = await this.uploadWorkspaceFiles(sessionId, attachments);
        result.uploaded.push(...uploaded.uploaded);
        result.errors.push(...uploaded.errors);
      } catch (reason) {
        for (const file of attachments) failed(file, reason);
      }
    }
    // Reuse paper intake so the session receives the extraction and provenance.
    // Parse sequentially and retain per-file errors so one bad PDF cannot stop a batch.
    for (const file of papers) {
      try {
        const paper = await this.uploadPaper(sessionId, file);
        result.uploaded.push({ originalName: file.name, path: paper.pdfPath, size: file.size, status: "created" });
      } catch (reason) {
        failed(file, reason);
      }
    }
    result.files = await this.listFiles(sessionId);
    return result;
  }

  getWorkspaceCapabilities(): Promise<WorkspaceCapabilities> {
    return this.request<{ workspace?: WorkspaceCapabilities }>("/api/health").then((health) => ({
      maxFileBytes: health.workspace?.maxFileBytes ?? 1_073_741_824,
      maxRequestBytes: health.workspace?.maxRequestBytes ?? 10_737_418_240,
      maxWorkspaceBytes: health.workspace?.maxWorkspaceBytes ?? 10_737_418_240,
    }));
  }

  async readFile(sessionId: string, path: string, signal?: AbortSignal): Promise<Blob> {
    const response = await fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(path)}`,
      { headers: { authorization: `Bearer ${this.token}` }, signal },
    );
    if (!response.ok) {
      this.reportAuthStatus(response.status);
      throw new ApiRequestError(translateActive("error.loadFile", { path }), response.status);
    }
    return await response.blob();
  }

  async readFilePreview(sessionId: string, path: string, signal?: AbortSignal): Promise<{ blob: Blob; size: number; truncated: boolean }> {
    const response = await fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(path)}&preview=true`,
      { headers: { authorization: `Bearer ${this.token}` }, signal },
    );
    if (!response.ok) {
      this.reportAuthStatus(response.status);
      throw new ApiRequestError(translateActive("error.loadFile", { path }), response.status);
    }
    const blob = await response.blob();
    const size = Number(response.headers.get("x-workspace-file-size") ?? blob.size);
    return { blob, size, truncated: response.headers.get("x-workspace-preview-truncated") === "true" };
  }

  /** Stop the run currently streaming for this Session; 409 when nothing is running. */
}
