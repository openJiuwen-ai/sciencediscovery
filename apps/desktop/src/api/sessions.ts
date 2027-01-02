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

import { ApiRequestError, type ApiClient } from "./client.js";
import type {
  ArtifactVersionProvenance,
  CreateSessionRequest,
  Environment,
  Project,
  RuntimeSettingsDetails,
  ScientificArtifact,
  ScientificArtifactVersion,
  Session,
  SessionArtifactOutput,
  SessionDetail,
  SessionExecutionRun,
  SessionFileDiff,
  SessionListState,
  SessionRun,
  SessionEnvironmentSelection,
  Subagent,
  UpdateSessionRequest,
  WorkspaceConflictPolicy,
  WorkspaceFile,
  WorkspaceUploadResult,
} from "./types.js";

/** The Projects the user made, oldest first. The server keeps one more Project
 *  than it lists — the inbox that holds standalone conversations — and hands it
 *  out through `ensureInbox` instead. */
export function listProjects(client: ApiClient): Promise<Project[]> {
  return client.request<Project[]>("/api/projects");
}

/**
 * The Project standalone conversations live in.
 *
 * Idempotent: the server creates it on the first call and returns the same one
 * afterwards. Its id is the only way to reach it, because it is deliberately
 * missing from `GET /api/projects`; `/api/projects/:id/sessions` then works for
 * it like for any other Project.
 */
export function ensureInbox(client: ApiClient): Promise<Project> {
  return client.request<Project>("/api/inbox", { method: "POST" });
}

/**
 * Create a Project and adopt the first Session the server makes with it.
 *
 * `POST /api/projects` always creates one untitled Session alongside the
 * Project. Returning it means the caller does not have to immediately create
 * a second one — but the caller is free to ignore it and start from the empty
 * state instead.
 */
export async function createProject(
  client: ApiClient,
  name: string,
  externalRoot?: string,
): Promise<{ firstSession: Session; project: Project }> {
  return client.request<{ firstSession: Session; project: Project }>("/api/projects", {
    body: JSON.stringify({ name, ...(externalRoot ? { externalRoot, workspaceKind: "external" } : {}) }),
    method: "POST",
  });
}

/** Whether a Project's workspace is usable right now. A managed Project always
 *  answers `exists: true`; an external one reports a moved or missing folder
 *  instead of the app creating a new empty one. */
export function getProjectWorkspace(
  client: ApiClient,
  projectId: string,
): Promise<{
  exists: boolean;
  externalRoot?: string;
  reason?: string;
  workspaceKind: "managed" | "external";
  writable: boolean;
}> {
  return client.request(`/api/projects/${encodeURIComponent(projectId)}/workspace`);
}

/** Point an external Project at another folder. The server validates the path
 *  and refuses a managed Project: only the folder of an external Project can
 *  be reassigned, and only through this explicit request. */
export function updateProjectWorkspace(
  client: ApiClient,
  projectId: string,
  externalRoot: string,
): Promise<Project> {
  return client.request<Project>(`/api/projects/${encodeURIComponent(projectId)}/workspace`, {
    body: JSON.stringify({ externalRoot }),
    method: "PUT",
  });
}

export function listSessions(
  client: ApiClient,
  projectId: string,
  state: SessionListState = "active",
): Promise<Session[]> {
  return client.request<Session[]>(
    `/api/projects/${encodeURIComponent(projectId)}/sessions?state=${state}`,
  );
}

/**
 * `modelId` is sent whenever one is selected. That matters beyond convenience:
 * without it the Session inherits whatever the global default becomes later,
 * and the route only tolerates a missing model when neither the Session nor
 * its overrides name one. Naming it fails early and honestly instead.
 */
export function createSession(
  client: ApiClient,
  projectId: string,
  body: CreateSessionRequest,
): Promise<Session> {
  return client.request<Session>(`/api/projects/${encodeURIComponent(projectId)}/sessions`, {
    body: JSON.stringify(body),
    method: "POST",
  });
}

export function getSession(client: ApiClient, sessionId: string): Promise<SessionDetail> {
  return client.request<SessionDetail>(`/api/sessions/${encodeURIComponent(sessionId)}`);
}

/**
 * `approvalMode` cannot travel with anything else — the route rejects a mixed
 * body — which is why this function only ever touches settings and titles.
 */
export function updateSession(
  client: ApiClient,
  sessionId: string,
  body: UpdateSessionRequest,
): Promise<Session> {
  return client.request<Session>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    body: JSON.stringify(body),
    method: "PATCH",
  });
}

/** Move a Session (with its workspace, artifacts and live state) to another
 *  Project, including the inbox Project. The server validates the target and
 *  refuses a read-only Session, an active run, or a running export. */
export function moveSession(
  client: ApiClient,
  sessionId: string,
  projectId: string,
): Promise<Session> {
  return client.request<Session>(`/api/sessions/${encodeURIComponent(sessionId)}/move`, {
    body: JSON.stringify({ projectId }),
    method: "POST",
  });
}

/** The Session's own settings record: `overrides` is what it has pinned,
 *  `sources` says which layer each field came from. The Idea Tree card reads
 *  this so it opens on the values in force rather than on the global ones. */
export function getSessionSettings(client: ApiClient, sessionId: string): Promise<RuntimeSettingsDetails> {
  return client.request<RuntimeSettingsDetails>(`/api/sessions/${encodeURIComponent(sessionId)}/settings`);
}

/** The environment choices offered to one Session. External records are global. */
export function listExternalEnvironments(client: ApiClient): Promise<Environment[]> {
  return client.request<Environment[]>("/api/environments");
}

export function updateSessionEnvironment(
  client: ApiClient,
  sessionId: string,
  selection: SessionEnvironmentSelection,
): Promise<RuntimeSettingsDetails> {
  return client.request<RuntimeSettingsDetails>(`/api/sessions/${encodeURIComponent(sessionId)}/environment`, {
    body: JSON.stringify(selection),
    method: "PUT",
  });
}

/** The only place a run id is available after the fact: `POST /messages`
 *  never returns one. Ordered by `queueOrder`, so the last entry is the most
 *  recent run. */
export function listRuns(client: ApiClient, sessionId: string): Promise<SessionRun[]> {
  return client.request<SessionRun[]>(`/api/sessions/${encodeURIComponent(sessionId)}/runs`);
}

/**
 * Every child this Session ever delegated, each with the steps it recorded.
 *
 * The run's own event log deliberately stores `subagent.updated` snapshots
 * without their steps (the steps live on the child's substream, which a run
 * replay does not read). This catalog is therefore the one place a finished
 * run's execution can be shown in full.
 */
export function listSubagents(client: ApiClient, sessionId: string): Promise<Subagent[]> {
  return client.request<Subagent[]>(`/api/sessions/${encodeURIComponent(sessionId)}/subagents`);
}

/**
 * One child's record, with the steps it recorded.
 *
 * The panel shows a single child, so reading the catalog to pick from it would
 * move every sibling's steps over the wire for text no one opened. The list
 * route stays for callers that need the roster.
 */
export function getSubagent(
  client: ApiClient,
  sessionId: string,
  subagentId: string,
): Promise<Subagent> {
  return client.request<Subagent>(
    `/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(subagentId)}`,
  );
}

export function cancelRun(client: ApiClient, sessionId: string, runId: string): Promise<SessionRun> {
  return client.request<SessionRun>(
    `/api/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/cancel`,
    { method: "POST" },
  );
}

/** The queue card's drag-to-reorder: send the complete ordering of the
 *  still-queued runs and the server rewrites their `queueOrder` under the
 *  same barrier that assigns it on insert. Returns the queued runs in their
 *  new order, which is what the card re-renders from. */
export function reorderSessionRunQueue(
  client: ApiClient,
  sessionId: string,
  orderedRunIds: string[],
): Promise<SessionRun[]> {
  return client.request<SessionRun[]>(
    `/api/sessions/${encodeURIComponent(sessionId)}/queue-order`,
    { method: "PUT", body: JSON.stringify({ orderedRunIds }) },
  );
}

/**
 * Put a queued run into the conversation now, instead of waiting for it to
 * reach the head of the queue.
 *
 * The press is the whole instruction: the server either marks the run for the
 * running answer's next turn boundary or, on a backend that can steer but not
 * poll deliveries (Hyperbot gateway), steers the active turn immediately and
 * consumes the queued row. Nothing is aborted — the answer that is streaming
 * keeps streaming, and the message joins it. On a turn-boundary backend the
 * run stays queued server-side until it is actually delivered, so undoing is
 * just a delete on the same path; a backend that can do neither refuses with
 * an explicit error instead of answering `queued`.
 */
export function deliverQueuedRun(client: ApiClient, sessionId: string, runId: string): Promise<SessionRun> {
  return client.request<SessionRun>(
    `/api/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/deliver`,
    { method: "POST" },
  );
}

/**
 * Send one waiting row on its own while the queue is held (#2622).
 *
 * Unlike `deliverQueuedRun`, which only records a press for the running answer
 * to pick up at its next turn boundary, this asks the server to start the row
 * directly: the run is marked `directSend` and the scheduler starts it at once.
 * The gate stays closed, so every other waiting row stays held where it is.
 * Used by the queue card's 立即发送 whenever no turn is streaming — the idle
 * held queue after a Stop, and any other idle queue where the route is
 * idempotent for a row that is not waiting.
 */
export function sendQueuedRunNow(client: ApiClient, sessionId: string, runId: string): Promise<SessionRun> {
  return client.request<SessionRun>(
    `/api/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/send-now`,
    { method: "POST" },
  );
}

/**
 * True for a run that belongs in the queue card: it is still waiting for its
 * turn, has NOT been pressed ↑, and has not been handed over yet.
 *
 * `status === "queued"` is not the same question, and neither is the mark on
 * its own. A run waits in two different states, and the card must draw the row
 * in neither of them:
 *
 * - Pressed, not yet taken in. The press only records the request; the run
 *   keeps `queued` until the running answer reaches its next turn boundary. A
 *   filter that asks about the status alone puts the row back under the bubble
 *   standing for it on every refresh.
 * - Taken in, not yet started. The server writes the message, clears the
 *   request mark and names the message it wrote (`userMessageId`) — but it
 *   leaves `status: "queued"`, because the run itself has not begun. So this
 *   state looks exactly like a run nobody has touched: queued, unmarked. Asking
 *   about the mark alone put the row back the moment the delivery landed, which
 *   is the press apparently doing nothing.
 *
 * `userMessageId` is the second half of the answer: a run that has already
 * written its message is no longer waiting for a slot, whatever its status
 * says. Together the two fields describe the whole of "still in the card".
 */
export function isAwaitingQueueSlot(run: SessionRun): boolean {
  // `directSend` is not a delivery mark (#2622): the server's own predicate
  // keeps a directly sent row in the queue until the scheduler actually starts
  // it, and a row sent while the queue is held can wait behind the active run.
  // It therefore stays in the card, like any other row waiting for its slot,
  // until it starts or leaves `queued`.
  return run.status === "queued"
    && run.sendNowRequestedAt === undefined && run.userMessageId === undefined;
}

/**
 * Stop whichever run is active. Cancelling is not optional UI: a browser that
 * disconnects does not cancel its run, so closing the tab or reloading leaves
 * the model working and the account paying. Only this call stops it.
 */
export function cancelCurrentRun(client: ApiClient, sessionId: string): Promise<{ cancelled: boolean; runId?: string }> {
  return client.request<{ cancelled: boolean; runId?: string }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/runs/current/cancel`,
    { method: "POST" },
  );
}

/** A Session workspace listing and whether the server capped it. The array
 *  stays the same; only the truncation flag travels beside it. */
export interface WorkspaceFileListing {
  files: WorkspaceFile[];
  truncated: boolean;
}

const WORKSPACE_FILES_TRUNCATED_HEADER = "x-workspace-files-truncated";

export async function listWorkspaceFilesWithStatus(
  client: ApiClient,
  sessionId: string,
): Promise<WorkspaceFileListing> {
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/files`;
  // Older clients and test doubles only implement request; a missing header is
  // an untruncated listing, never an error.
  if (typeof client.requestWithHeaders === "function") {
    const { body, headers } = await client.requestWithHeaders<WorkspaceFile[]>(path);
    return { files: body, truncated: headers.get(WORKSPACE_FILES_TRUNCATED_HEADER) === "true" };
  }
  return { files: await client.request<WorkspaceFile[]>(path), truncated: false };
}

export async function listWorkspaceFiles(client: ApiClient, sessionId: string): Promise<WorkspaceFile[]> {
  return (await listWorkspaceFilesWithStatus(client, sessionId)).files;
}

export function listArtifacts(client: ApiClient, sessionId: string): Promise<ScientificArtifact[]> {
  return client.request<ScientificArtifact[]>(`/api/sessions/${encodeURIComponent(sessionId)}/artifacts`);
}

/** Each Artifact paired with the version this Session produced, so the panel
 *  does not have to ask again which version is current.
 *
 * This is the turn-attributed list: the route only answers versions carrying a
 * `turnId`, which is what lets a transcript place one under the run that wrote
 * it. Uploads have no turn, so they are not here; `listSessionArtifactDirectory`
 * is the list for 产物. */
export function listArtifactOutputs(
  client: ApiClient,
  sessionId: string,
): Promise<SessionArtifactOutput[]> {
  return client.request<SessionArtifactOutput[]>(
    `/api/sessions/${encodeURIComponent(sessionId)}/artifact-outputs`,
  );
}

/**
 * The Session's Artifact directory, and the Artifacts whose versions could not
 * be read this time.
 *
 * `outputs` holds every version of the Artifacts that answered. A caller that
 * already listed the Session must not treat a `failedArtifactIds` entry as
 * deleted: a transient versions failure says nothing about whether the
 * Artifact is still there.
 */
export interface SessionArtifactDirectory {
  failedArtifactIds: string[];
  outputs: SessionArtifactOutput[];
}

/** Remembers whether a server answers the single-request directory route, so
 *  talking to an older API does not probe a 404 for every listed Session. */
const artifactDirectoryRoute = new WeakMap<ApiClient, boolean>();
const artifactDirectoryProbe = new WeakMap<ApiClient, Promise<void>>();

function isMissingArtifactDirectoryRoute(reason: unknown): boolean {
  return reason instanceof ApiRequestError
    && (reason.status === 405
      || (reason.status === 404 && !/^session not found\b/i.test(reason.message.trim())));
}

/**
 * The Session's Artifact directory: every Artifact the Session created or
 * produced, paired with each of its versions.
 *
 * 产物 used to be drawn from `artifact-outputs` alone, so an uploaded file —
 * registered as an Artifact when it arrives, but without a `turnId` — was in
 * the workspace and in `/artifacts` and still never appeared in the panel.
 * This reads the single-request `/artifact-directory` endpoint first so a
 * workspace with many Sessions and Artifacts avoids an N×M fan-out of per-
 * Artifact `/versions` calls, and falls back to `/artifacts` plus `/versions`
 * when talking to an older server that lacks the route. In the fallback path,
 * one artifact's failed versions read leaves that artifact out and reports its
 * id rather than discarding the versions the other reads returned.
 */
export async function listSessionArtifactDirectory(
  client: ApiClient,
  sessionId: string,
): Promise<SessionArtifactDirectory> {
  const directoryPath = `/api/sessions/${encodeURIComponent(sessionId)}/artifact-directory`;
  while (artifactDirectoryRoute.get(client) === undefined) {
    const pending = artifactDirectoryProbe.get(client);
    if (pending !== undefined) {
      await pending;
      continue;
    }
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    artifactDirectoryProbe.set(client, gate);
    try {
      const outputs = await client.request<SessionArtifactOutput[]>(directoryPath);
      artifactDirectoryRoute.set(client, true);
      return { failedArtifactIds: [], outputs };
    } catch (reason) {
      if (!isMissingArtifactDirectoryRoute(reason)) throw reason;
      artifactDirectoryRoute.set(client, false);
    } finally {
      artifactDirectoryProbe.delete(client);
      release();
    }
  }
  if (artifactDirectoryRoute.get(client) === true) {
    const outputs = await client.request<SessionArtifactOutput[]>(directoryPath);
    return { failedArtifactIds: [], outputs };
  }
  const artifacts = await listArtifacts(client, sessionId);
  const versions = await Promise.allSettled(
    artifacts.map((artifact) => listArtifactVersions(client, sessionId, artifact.id)),
  );
  const outputs: SessionArtifactOutput[] = [];
  const failedArtifactIds: string[] = [];
  artifacts.forEach((artifact, index) => {
    const read = versions[index];
    if (read?.status === "fulfilled") {
      outputs.push(...read.value.map((version) => ({ artifact, version })));
    } else {
      failedArtifactIds.push(artifact.id);
    }
  });
  return { failedArtifactIds, outputs };
}

/**
 * One Artifact and all its versions, resolved by id for the citation dialog.
 *
 * A citation carries an artifact id, not a listed output: an upload has no
 * `artifact-outputs` row, and its version picker needs the whole version list.
 * `artifact-outputs` is still read as a fallback so a Session whose version
 * list predates the route keeps the version it already listed.
 *
 * The two directory reads are independent: a failed `/artifacts` must not take
 * the dialog down for a turn output `artifact-outputs` still lists, because the
 * dialog rendered that output before the directory existed. If both fail the
 * read is a failure, not a missing Artifact, and stays one.
 */
export async function readArtifactRecord(
  client: ApiClient,
  sessionId: string,
  artifactId: string,
): Promise<{ artifact: ScientificArtifact; versions: ScientificArtifactVersion[] } | undefined> {
  const [artifacts, outputs] = await Promise.allSettled([
    listArtifacts(client, sessionId),
    listArtifactOutputs(client, sessionId),
  ]);
  if (artifacts.status === "rejected" && outputs.status === "rejected") throw artifacts.reason;
  const directory = artifacts.status === "fulfilled" ? artifacts.value : [];
  const attributed = outputs.status === "fulfilled" ? outputs.value : [];
  const artifact = directory.find((candidate) => candidate.id === artifactId)
    ?? attributed.find((candidate) => candidate.artifact.id === artifactId)?.artifact;
  if (artifact === undefined) return undefined;
  const versions = await listArtifactVersions(client, sessionId, artifactId);
  if (versions.length > 0) return { artifact, versions };
  const fallback = attributed
    .filter((candidate) => candidate.artifact.id === artifactId)
    .map((candidate) => candidate.version);
  return fallback.length > 0 ? { artifact, versions: fallback } : undefined;
}

/**
 * The code and shell executions recorded for a Session: what ran, and which
 * workspace files each one created or modified. A run that never reached
 * `declare_artifact` still leaves this record, which is what lets the transcript
 * say what a turn wrote without asking the model to.
 */
export function listExecutionRuns(client: ApiClient, sessionId: string): Promise<SessionExecutionRun[]> {
  return client.request<SessionExecutionRun[]>(
    `/api/sessions/${encodeURIComponent(sessionId)}/execution-runs`,
  );
}

/**
 * How one run changed one workspace file, as lines: the content before its
 * first write against the content after its last.
 *
 * The run is the turn's run id, which is what the transcript's file list is
 * keyed by; a file the run wrote more than once is compared as one change.
 */
export function readRunFileDiff(
  client: ApiClient,
  sessionId: string,
  runId: string,
  path: string,
): Promise<SessionFileDiff> {
  return client.request<SessionFileDiff>(
    `/api/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/file-diff`
      + `?path=${encodeURIComponent(path)}`,
  );
}

/**
 * Publish one existing workspace file as an Artifact.
 *
 * The model declares artifacts with `declare_artifact`, which a cancelled or
 * failed run never reaches. The reader picks the file instead, and `runId` is
 * the run whose notice listed it. The service resolves the version's `turnId`
 * from the file's newest recorded producer when that names a Session run, and
 * falls back to `runId` only when it does not; either way the version is what
 * `artifact-outputs` lists.
 */
export function publishWorkspaceArtifact(
  client: ApiClient,
  sessionId: string,
  input: { path: string; runId: string },
): Promise<{ artifact: ScientificArtifact; version: ScientificArtifactVersion }> {
  return client.request(
    `/api/sessions/${encodeURIComponent(sessionId)}/workspace/artifacts`,
    { body: JSON.stringify(input), method: "POST" },
  );
}

/** Every version of one Artifact, oldest first. The artifact dialog's picker
 *  lists them newest first; a citation pins a version *number*, which this
 *  list turns into the version id the provenance and content routes read. */
export function listArtifactVersions(
  client: ApiClient,
  sessionId: string,
  artifactId: string,
): Promise<ScientificArtifactVersion[]> {
  return client.request<ScientificArtifactVersion[]>(
    `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/versions`,
  );
}

/** The version's own record of how it was made: the files it was derived
 *  from, the code that ran, the execution log, and the managed environment. */
export function readArtifactProvenance(
  client: ApiClient,
  sessionId: string,
  versionId: string,
): Promise<ArtifactVersionProvenance> {
  return client.request<ArtifactVersionProvenance>(
    `/api/sessions/${encodeURIComponent(sessionId)}/artifact-versions/${encodeURIComponent(versionId)}/provenance`,
  );
}

/** A document as it came off the wire: the bytes, and the type the server gave
 *  them. The panel decides what to do with the two together — decode the bytes
 *  as text, or hand them to a renderer as a data URL. */
export interface DocumentBytes {
  bytes: Uint8Array;
  mediaType: string;
}

/** Artifact bytes, as the CAS stored them: the hash is not part of the URL, and
 *  the response carries the version's own media type. */
export async function readArtifactVersion(
  client: ApiClient,
  sessionId: string,
  versionId: string,
): Promise<DocumentBytes> {
  const response = await client.fetchStream(
    `/api/sessions/${encodeURIComponent(sessionId)}/artifact-versions/${encodeURIComponent(versionId)}/content`,
  );
  return { bytes: new Uint8Array(await response.arrayBuffer()), mediaType: response.headers.get("content-type") ?? "" };
}

/**
 * One workspace file's bytes, addressed by its workspace-relative path. The
 * server resolves the path inside the session workspace and refuses escapes.
 *
 * `maxBytes` is checked against the declared length before the body is read, so
 * a caller that only needs an image preview cannot be made to hold a very large
 * file in memory. A response that declares no length is bounded as it streams,
 * so a chunked or proxied file cannot slip past the same limit.
 */
export async function readWorkspaceFile(
  client: ApiClient,
  sessionId: string,
  path: string,
  maxBytes?: number,
): Promise<DocumentBytes> {
  const response = await client.fetchStream(
    `/api/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(path)}`,
  );
  const mediaType = response.headers.get("content-type") ?? "";
  const declared = Number(response.headers.get("content-length"));
  const tooLarge = () => new ApiRequestError(`File exceeds ${maxBytes} bytes`, 413, "FILE_TOO_LARGE");
  if (maxBytes !== undefined && Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  // A response may omit `content-length` (chunked or proxied). The bound is
  // enforced on the bytes as they arrive, so such a file is never read whole
  // into memory before the size is known.
  if (maxBytes === undefined) {
    return { bytes: new Uint8Array(await response.arrayBuffer()), mediaType };
  }
  // A body-less response carries no payload; the bound is met trivially rather
  // than falling back to a read that the limit would not see.
  if (response.body === null) return { bytes: new Uint8Array(0), mediaType };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, mediaType };
}

/** The server requires the id repeated back as confirmation, so a stray call
 *  cannot delete anything a user did not name. */
export function deleteSession(client: ApiClient, sessionId: string): Promise<{ deleted: string }> {
  return client.request<{ deleted: string }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    body: JSON.stringify({ confirmationId: sessionId }),
    method: "DELETE",
  });
}

/** Reversible: the Session stops appearing in 活跃 and becomes read-only. The
 *  service answers with the Session as stored, which is what the row shows. */
export function archiveSession(client: ApiClient, sessionId: string): Promise<Session> {
  return client.request<Session>(`/api/sessions/${encodeURIComponent(sessionId)}/archive`, {
    method: "POST",
  });
}

/** The inverse of {@link archiveSession}; the service answers with the restored
 *  Session so the row can move back into 活跃 without a second read. */
export function restoreSession(client: ApiClient, sessionId: string): Promise<Session> {
  return client.request<Session>(`/api/sessions/${encodeURIComponent(sessionId)}/restore`, {
    method: "POST",
  });
}

/** A Project the user made goes away whole — its Sessions, their transcripts
 *  and their workspaces. The inbox is not a Project the user made: the service
 *  refuses it with a 409, so the sidebar never offers this for 会话. The id
 *  is repeated back as confirmation, the same gate a Session has. */
export function deleteProject(client: ApiClient, projectId: string): Promise<{ deleted: string }> {
  return client.request<{ deleted: string }>(`/api/projects/${encodeURIComponent(projectId)}`, {
    body: JSON.stringify({ confirmationId: projectId }),
    method: "DELETE",
  });
}

/** The name is the only field this sends, and the service answers with the
 *  Project as stored — which is what the row should show, not what was typed. */
export function renameProject(client: ApiClient, projectId: string, name: string): Promise<Project> {
  return client.request<Project>(`/api/projects/${encodeURIComponent(projectId)}`, {
    body: JSON.stringify({ name }),
    method: "PATCH",
  });
}

/**
 * Which execution machines a Project's Sessions may use.
 *
 * The list is the whole permission, not a hint: the API refuses a run whose
 * runner is not in the effective list (`Runner <id> is not allowed by this
 * Session`), and an empty array is meaningful — it forbids every machine. So
 * the array is always sent complete, and always including `"local"` when the
 * local machine should stay allowed, because omitting it disables local
 * execution too.
 */
export function setProjectRunnerIds(
  client: ApiClient,
  projectId: string,
  runnerIds: string[],
): Promise<Project> {
  return client.request<Project>(`/api/projects/${encodeURIComponent(projectId)}`, {
    body: JSON.stringify({ runnerIds }),
    method: "PATCH",
  });
}

/**
 * Put files into this Session's workspace, where the agent reads them.
 *
 * One multipart request for the whole batch rather than one per file: the
 * server counts the batch against the request-size quota, and a batch is also
 * what the user did — they dropped a selection.
 *
 * `rename` is the default conflict policy because the alternative silently
 * destroys the file the agent may already have read. A collision therefore
 * produces `<name> (2)` rather than an error, and the result says which path
 * each file actually landed on — the path, not the name, is what the caller
 * has to report, since that is the only one that is true.
 */
/**
 * The name a file travels under, or nothing when it has none worth sending.
 *
 * Only the last segment may go: a directory selection, and a drop a page
 * crafted, both hand over names like `../outside.csv`, and the route stores the
 * part under the name it is given. This is also the string the answer echoes
 * back as `originalName`, so the composer's cards are matched against it rather
 * than against the file the browser held — see `mergeUpload`. Kept here, beside
 * the request that names the part, so the two cannot disagree.
 */
export function uploadFileName(name: string): string | undefined {
  const base = name.split(/[/\\]/u).at(-1);
  return base === undefined || base === "" || base === "." || base === ".." ? undefined : base;
}

export function uploadWorkspaceFiles(
  client: ApiClient,
  sessionId: string,
  files: File[],
  conflict: WorkspaceConflictPolicy = "rename",
): Promise<WorkspaceUploadResult> {
  const body = new FormData();
  for (const file of files) {
    const name = uploadFileName(file.name);
    if (name === undefined) throw new Error("Choose a file with a valid name.");
    body.append("files", file, name);
  }
  return client.request<WorkspaceUploadResult>(
    `/api/sessions/${encodeURIComponent(sessionId)}/workspace/upload?conflict=${conflict}`,
    { body, method: "POST" },
  );
}

/**
 * The per-file ceiling the upload route enforces, read off `GET /api/health`.
 *
 * It is a quota setting rather than a constant, so it is only known once the
 * service answers — and the block is absent in a build without the environment
 * feature, hence `undefined` rather than a made-up default. The caller decides
 * what to do about not knowing; this layer does not guess.
 *
 * The other two limits `health.workspace` carries are for a whole request and
 * for the workspace, and this UI never shows either, so they are not read here.
 */
export async function getWorkspaceUploadLimit(client: ApiClient): Promise<number | undefined> {
  const health = await client.request<{ workspace?: { maxFileBytes?: number } }>("/api/health");
  return health.workspace?.maxFileBytes;
}
