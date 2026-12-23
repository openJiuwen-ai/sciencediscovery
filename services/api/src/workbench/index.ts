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

import { INBOX_PROJECT_KIND, MAX_CONTEXT_REFERENCES, MAX_MESSAGE_ATTACHMENTS, type ChatMessage, type ComposerReference, type Project, type Session, type WorkbenchSearchResponse, type WorkbenchSearchResult } from "@sciencediscovery/schema";
import { isAbsolute, win32 } from "node:path";

import { SkillCatalog } from "@sciencediscovery/specialist";
import { MAX_SCAN_ARTIFACTS, scanArtifacts, type ArtifactScanCandidate } from "../search/artifact-scan.js";
import type { ArtifactTextReader } from "../search/artifact-text.js";
import { artifactSearchability } from "../search/searchability.js";
import { snippetFor } from "../search/snippet.js";
import { INTERRUPTED_DRAFT_NOTE, SessionStore } from "../store.js";

const MAX_SEARCH_RESULTS = 250;
/** A name hit reads no body, but saying *why* its body was not searched costs
 *  one catalog listing, so those listings are bounded at the same figure as the
 *  content scan: a query that matches hundreds of artifact names must not walk
 *  the catalog neighbourhood by neighbourhood. */
const MAX_CONTENT_MARKERS = MAX_SCAN_ARTIFACTS;
/** How many Sessions one content search reads, newest first. A transcript is a
 *  single JSON file read whole, so the scan is deliberately bounded: the 200
 *  most recently active live Sessions outside the inbox are what a reader is
 *  likely to remember saying. Older conversations stay findable by name, title
 *  and Session id, which never need a transcript.
 *  A query that exactly names an existing Session is a lookup, not a content
 *  search, and reads nothing. */
const MAX_CONTENT_SCAN_SESSIONS = 200;
/** Messages scanned per Session before the scan stops, counted from the newest
 *  turn backwards: a transcript is stored oldest-first, and the end of it is
 *  what a reader is likely to remember saying. */
const MAX_CONTENT_SCAN_MESSAGES = 500;
/** Message-body characters scanned per Session, spent from the newest message
 *  backwards for the same reason, so a long Session loses its oldest text to
 *  the budget rather than its newest. */
const MAX_CONTENT_SCAN_CHARS = 2_000_000;
/** Across the whole query, at most this many bytes of serialized transcripts
 *  are charged. A Session is charged for the whole file `readMessages` parsed,
 *  including `modelContext` and every key outside the message body, not only
 *  the text up to the first match. One unusually large transcript still costs
 *  one whole parse — about 200 ms at 30 MB (190-240 ms measured) — but the
 *  budget stops the query from opening every Session after it. */
const MAX_CONTENT_SCAN_TOTAL_BYTES = 8_000_000;

function boundedInteger(value: number | undefined, fallback: number, minimum: number, maximum?: number): number {
  if (!Number.isFinite(value)) return fallback;
  const integer = Math.max(minimum, Math.trunc(value!));
  return maximum === undefined ? integer : Math.min(maximum, integer);
}

async function transcriptSnippet(
  store: SessionStore,
  sessionId: string,
  needle: string,
  remaining: number,
): Promise<{ charged: number; snippet?: string }> {
  let messages: ChatMessage[];
  try {
    messages = await store.readMessages(sessionId);
  } catch {
    // A Session deleted while the search runs has nothing to match; the rest
    // of the answer is still useful.
    return { charged: 0 };
  }
  // Charge what this read cost: the serialized transcript that `readMessages`
  // parsed, including modelContext and keys outside the message body. The 2M
  // character cap below only limits how much body text is scanned for the
  // needle; the whole file still had to be read, so a hit cannot under-count.
  const charged = Buffer.byteLength(JSON.stringify(messages), "utf8");
  // A transcript is stored oldest-first, so the newest turns are the last
  // entries: the message cap and the character budget are both spent from that
  // end, and a body longer than what is left is cut from its start.
  const loaded = messages.slice(-MAX_CONTENT_SCAN_MESSAGES);
  const limit = Math.min(MAX_CONTENT_SCAN_CHARS, remaining);
  let scanned = 0;
  for (let index = loaded.length - 1; index >= 0; index -= 1) {
    const room = limit - scanned;
    if (room <= 0) break;
    const content = typeof loaded[index]!.content === "string" ? loaded[index]!.content as string : "";
    const body = content.length > room ? content.slice(content.length - room) : content;
    scanned += body.length;
    const snippet = snippetFor(body, needle, { fromEnd: true });
    if (snippet) return { charged, snippet };
  }
  return { charged };
}

/** Session id → matching line, for the bounded set a content search reads. */
async function contentSnippets(
  store: SessionStore,
  projects: Project[],
  sessionsByProject: Map<string, Session[]>,
  needle: string,
  titleMatches: (session: Session, project: Project) => boolean,
): Promise<Map<string, string>> {
  const candidates = projects.flatMap((project) => (sessionsByProject.get(project.id) ?? [])
    .filter((session) => !session.archivedAt && !titleMatches(session, project)));
  candidates.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const snippets = new Map<string, string>();
  let charged = 0;
  for (const session of candidates.slice(0, MAX_CONTENT_SCAN_SESSIONS)) {
    if (charged >= MAX_CONTENT_SCAN_TOTAL_BYTES) break;
    const remainingScan = Math.min(MAX_CONTENT_SCAN_CHARS, MAX_CONTENT_SCAN_TOTAL_BYTES - charged);
    const result = await transcriptSnippet(store, session.id, needle, remainingScan);
    charged += result.charged;
    if (result.snippet) snippets.set(session.id, result.snippet);
  }
  return snippets;
}

export async function searchWorkbench(
  store: SessionStore,
  query: string,
  options: { cas?: ArtifactTextReader; limit?: number; offset?: number } = {},
): Promise<WorkbenchSearchResponse> {
  const needle = query.trim().toLocaleLowerCase().slice(0, 200);
  const limit = boundedInteger(options.limit, MAX_SEARCH_RESULTS, 1, MAX_SEARCH_RESULTS);
  const offset = boundedInteger(options.offset, 0, 0);
  const matches = (...values: string[]) => !needle || values.some((value) => value.toLocaleLowerCase().includes(needle));
  const projects = store.listProjects();
  const sessionsByProject = new Map(projects.map((project) => [project.id, store.listSessions(project.id, "all")]));
  // The recent-sessions Project is a bucket, not a name any client prints, so a
  // standalone Session is matched on its own title and id only — never on the
  // stored English label of the bucket it lives in.
  const scopeName = (project: Project) => (project.kind === INBOX_PROJECT_KIND ? "" : project.name);
  const titleMatches = (session: Session, project: Project) => matches(session.title, scopeName(project), session.id);
  // An exact Session id is the Desktop client's "open this Session" lookup, not a
  // request to search what was said: the id hit already answers it.
  const idLookup = needle !== "" && [...sessionsByProject.values()].some((sessions) => sessions.some((session) => session.id.toLocaleLowerCase() === needle));
  const snippets = needle && !idLookup
    ? await contentSnippets(store, projects, sessionsByProject, needle, titleMatches)
    : new Map<string, string>();
  const results: WorkbenchSearchResult[] = [];
  /** Bodies to search after the name pass, with the row they belong to. */
  const contentCandidates: ArtifactScanCandidate[] = [];
  /** Project id -> the index just past that Project's rows in `results`. */
  const blockEnds = new Map<string, number>();
  const artifactRows = new Map<string, WorkbenchSearchResult>();
  let markersLeft = MAX_CONTENT_MARKERS;
  /** Why a name hit carries no matching line, when the body could not have been
   *  read at all: the searchability predicate's own reason (F: the field the
   *  client renders). `undefined` when this query reads no bodies, when the body
   *  is searchable text and the name is simply what matched, or when the catalog
   *  listing budget for these lookups is spent. */
  const contentUnsearchableReason = (
    projectId: string,
    artifactId: string,
    name: string,
  ): WorkbenchSearchResult["contentUnsearchable"] => {
    if (!needle || options.cas === undefined || idLookup || markersLeft <= 0) return undefined;
    markersLeft -= 1;
    const latest = store.listProjectArtifactVersions(projectId, artifactId).at(-1);
    if (latest === undefined) return undefined;
    const searchability = artifactSearchability({ bytes: latest.content.size, mime: latest.mediaType, name });
    return searchability.searchable ? undefined : searchability.reason;
  };

  for (const project of projects) {
    // The bucket itself is not a row a reader can navigate to, so it never
    // becomes a Project result — but the conversations inside it are ordinary
    // Sessions, and a reader searching for one expects to find it.
    const inbox = project.kind === INBOX_PROJECT_KIND;
    const sessions = sessionsByProject.get(project.id) ?? [];
    if (!inbox) {
      // A Project has no stamp of its own worth ordering by: what moved is the
      // newest Session inside it, and a Project with none falls back to its birth.
      const projectStamp = sessions.reduce<string>(
        (latest, session) => (session.updatedAt > latest ? session.updatedAt : latest),
        project.createdAt,
      );
      if (matches(project.name)) {
        results.push({
          detail: "Project",
          id: `project:${project.id}`,
          kind: "project",
          label: project.name,
          projectId: project.id,
          projectName: project.name,
          updatedAt: projectStamp,
        });
      }
    }
    for (const session of sessions) {
      const snippet = snippets.get(session.id);
      if (titleMatches(session, project) || snippet !== undefined) {
        results.push({
          detail: (inbox ? "Standalone conversation" : project.name) + (session.archivedAt ? " · Archived" : ""),
          id: `session:${session.id}`,
          kind: "session",
          label: session.title,
          projectId: project.id,
          ...(inbox ? {} : { projectName: project.name }),
          sessionId: session.id,
          updatedAt: session.updatedAt,
          ...(session.archivedAt ? { archived: true } : {}),
          ...(snippet !== undefined ? { snippet } : {}),
        });
      }
    }
    for (const artifact of store.listProjectArtifacts(project.id)) {
      const session = sessions.find((item) => item.id === artifact.createdInSessionId);
      const row: WorkbenchSearchResult = {
        detail: `${inbox ? "Standalone conversation" : project.name} / ${session?.title ?? "Deleted Session"} · ${artifact.origin}`,
        id: `artifact:${artifact.id}`,
        kind: "artifact",
        label: artifact.name,
        origin: artifact.origin,
        path: artifact.name,
        projectId: project.id,
        ...(inbox ? {} : { projectName: project.name }),
        updatedAt: artifact.updatedAt,
        ...(session ? { sessionId: session.id, sessionTitle: session.title } : {}),
      };
      if (matches(artifact.name, artifact.title ?? "", artifact.createdInSessionTitle, scopeName(project))) {
        // The row is a name hit, so no body was read — but a reader seeing a hit
        // with no matching line deserves the reason when the body could not have
        // been searched at all (F, G: the reason block A's predicate names).
        const reason = contentUnsearchableReason(project.id, artifact.id, artifact.name);
        results.push(reason === undefined ? row : { ...row, contentUnsearchable: reason });
        continue;
      }
      // The name did not match: the body may still carry the query (#1687).
      // An exact Session-id lookup is a request to open that Session, never a
      // content search, so it does not pay for one (F1). The gathering is also
      // bounded by the same ceiling the scan uses, because listing an
      // Artifact's versions is itself a catalog-wide read (F2).
      if (!needle || options.cas === undefined || idLookup) continue;
      if (contentCandidates.length >= MAX_SCAN_ARTIFACTS) continue;
      const versions = store.listProjectArtifactVersions(project.id, artifact.id);
      const latest = versions.at(-1);
      if (latest === undefined) continue;
      artifactRows.set(artifact.id, row);
      contentCandidates.push({
        bytes: latest.content.size,
        hash: latest.content.hash,
        id: artifact.id,
        mime: latest.mediaType,
        name: artifact.name,
      });
    }
    // The rows of one Project are contiguous, so this is the end of its block —
    // whether or not any of its Artifacts produced a row (F5).
    blockEnds.set(project.id, results.length);
  }
  if (needle && options.cas !== undefined && contentCandidates.length > 0) {
    const scan = await scanArtifacts(options.cas, contentCandidates, query);
    const byProject = new Map<string, WorkbenchSearchResult[]>();
    for (const hit of scan.hits) {
      if (hit.matched !== "content" || hit.snippet === undefined) continue;
      const row = artifactRows.get(hit.id);
      if (row === undefined) continue;
      const bucket = byProject.get(row.projectId) ?? [];
      bucket.push({ ...row, snippet: hit.snippet });
      byProject.set(row.projectId, bucket);
    }
    // Each Project's content hits sit at the end of that Project's own block,
    // so a page that only carries the first rows still reaches them (F3). The
    // boundary comes from where the Project's rows were built to end, not from
    // the kind of its last row: a Project whose Artifacts all missed by name
    // contributes no Artifact row at all — the ordinary case for a body-only hit
    // — and a Project with no other row contributes no row at all, so neither
    // case may leave its hit behind every later Project's rows (F5).
    const ordered: WorkbenchSearchResult[] = [];
    let cursor = 0;
    for (const project of projects) {
      const end = blockEnds.get(project.id) ?? results.length;
      ordered.push(...results.slice(cursor, end));
      cursor = end;
      const bucket = byProject.get(project.id);
      if (bucket !== undefined) ordered.push(...bucket);
    }
    ordered.push(...results.slice(cursor));
    results.length = 0;
    results.push(...ordered);
  }
  const total = results.length;
  const page = results.slice(offset, offset + limit);
  return {
    hasMore: offset + page.length < total,
    limit,
    offset,
    results: page,
    total,
  };
}

/** Whether a path names an absolute host path on any supported desktop
 *  platform. The API may validate a reference submitted by Windows while tests
 *  or a remote runner read the same stored record on another OS, so both path
 *  grammars are recognised here; the OS itself still enforces what it can open. */
function isAbsoluteLocalPath(path: string): boolean {
  return isAbsolute(path) || win32.isAbsolute(path);
}

/** The display label for a local path when the caller supplied none. */
function localPathBaseName(path: string): string {
  const parts = path.split(/[\\/]+/u).filter((part) => part !== "");
  return parts.at(-1) ?? path;
}

/** Validate the shape of a local-path reference. Mount authorization (realpath,
 *  sensitive roots, the <=16 session mount list and dedup) lives with the
 *  session-level mount chain; this admission only refuses malformed transport
 *  values and keeps the read-only path reference exact. */
function resolveLocalPathReference(reference: ComposerReference): { label: string; path: string; pathKind?: "file" | "directory" } {
  const requested = reference.path ?? reference.id;
  if (typeof requested !== "string" || requested.trim() === "") {
    throw new Error("Local context path is missing or malformed");
  }
  if (requested.includes("\0")) throw new Error("Local context path contains a NUL byte");
  if (!isAbsoluteLocalPath(requested)) throw new Error("Local context path must be absolute");
  if (reference.pathKind !== undefined && reference.pathKind !== "file" && reference.pathKind !== "directory") {
    throw new Error("Local context path kind must be file or directory");
  }
  const label = typeof reference.label === "string" && reference.label.trim() !== ""
    ? reference.label.trim()
    : localPathBaseName(requested);
  return {
    label,
    path: requested,
    ...(reference.pathKind === undefined ? {} : { pathKind: reference.pathKind }),
  };
}

export async function resolveComposerReferences(
  references: ComposerReference[] | undefined,
  sessionId: string,
  store: SessionStore,
  skillCatalog: SkillCatalog,
): Promise<ComposerReference[]> {
  if (!references?.length) return [];
  const attachmentCount = references.filter((reference) => reference?.kind === "workspace_file").length;
  if (references.length - attachmentCount > MAX_CONTEXT_REFERENCES) {
    throw new Error(`A message can contain at most ${MAX_CONTEXT_REFERENCES} context references`);
  }
  if (attachmentCount > MAX_MESSAGE_ATTACHMENTS) throw new Error(`A message can contain at most ${MAX_MESSAGE_ATTACHMENTS} workspace attachments`);
  const resolved: ComposerReference[] = [];
  const currentSession = store.getSession(sessionId);
  if (!currentSession) throw new Error("Session not found");
  for (const reference of references) {
    if (!reference || typeof reference.id !== "string" || typeof reference.kind !== "string") {
      throw new Error("Composer reference is malformed");
    }
    if (reference.kind === "workspace_file") {
      const requestedPath = reference.path ?? reference.id;
      if (typeof requestedPath !== "string") throw new Error("Workspace attachment path is malformed");
      const provenance = store.getWorkspaceFileProvenance(sessionId, requestedPath);
      if (!provenance) throw new Error(`Attached file is unavailable in this Session: ${requestedPath}`);
      const { id, path } = provenance.file;
      resolved.push({ id, kind: "workspace_file", label: path, path, sessionId });
      continue;
    }
    if (reference.kind === "local_path") {
      const local = resolveLocalPathReference(reference);
      resolved.push({
        id: local.path,
        kind: "local_path",
        label: local.label,
        path: local.path,
        ...(local.pathKind === undefined ? {} : { pathKind: local.pathKind }),
      });
      continue;
    }
    if (reference.kind === "artifact") {
      const artifact = store.getProjectArtifact(currentSession.projectId, reference.id)
        ?? (reference.path ? store.getArtifactByName(sessionId, reference.path) : undefined);
      if (!artifact) throw new Error(`Referenced Project artifact is unavailable: ${reference.path ?? reference.id}`);
      resolved.push({
        createdInSessionTitle: artifact.createdInSessionTitle,
        id: artifact.id,
        kind: "artifact",
        label: artifact.name,
        origin: artifact.origin,
        path: artifact.name,
        projectId: artifact.projectId,
        sessionId: artifact.createdInSessionId,
      });
      continue;
    }
    if (reference.kind === "session") {
      const target = store.getSession(reference.id);
      if (!target) throw new Error(`Referenced Session is unavailable: ${reference.id}`);
      resolved.push({
        id: target.id,
        kind: "session",
        label: target.title,
        projectId: target.projectId,
        sessionId: target.id,
      });
      continue;
    }
    if (reference.kind === "skill") {
      const skill = skillCatalog.get(reference.id);
      if (!skill) throw new Error(`Referenced skill is unavailable: ${reference.id}`);
      resolved.push({ id: skill.id, kind: "skill", label: skill.name });
      continue;
    }
    throw new Error(`Unsupported Composer reference kind: ${reference.kind}`);
  }

  return resolved.filter((reference, index, values) =>
    values.findIndex((candidate) => candidate.kind === reference.kind && candidate.id === reference.id) === index);
}

export function messagePromptContent(
  message: Pick<ChatMessage, "annotations" | "content" | "interrupted" | "references" | "runtimeNotice">,
): string {
  // Runtime records are stored beside the message body, never inside it. The
  // model input is the only place they are re-attached.
  const withNotice = message.runtimeNotice
    ? [message.content, message.runtimeNotice.prompt].filter((part) => part.trim()).join("\n\n")
    : message.content;
  // The same rule for a stopped answer: its draft text is stored alone so the
  // transcript draws exactly what the reader saw, and the sentence that tells
  // the model this paragraph is a draft rather than a conclusion is added here.
  const body = message.interrupted ? [INTERRUPTED_DRAFT_NOTE, "", withNotice].join("\n") : withNotice;
  if (!message.references?.length && !message.annotations?.length) return body;
  const lines = (message.references ?? []).map((reference) => {
    if (reference.kind === "workspace_file") {
      return `- Uploaded workspace file: ${JSON.stringify(reference.path ?? reference.label)} (pass this exact path to read_file to inspect it)`;
    }
    if (reference.kind === "local_path") {
      const kind = reference.pathKind === "directory" ? "folder" : "file";
      // The label is a user-controlled file name: JSON-encode it so a newline,
      // quote or structured-context marker cannot inject another prompt line.
      const label = JSON.stringify(String(reference.label ?? ""));
      const mountNote = process.platform === "win32"
        ? "read-only cannot be OS-enforced on Windows; do not modify it"
        : "mounted read-only on the local Runner for this Session (write attempts are denied; not mounted on remote machines); do not modify it";
      return `- Local path context: ${JSON.stringify(reference.path ?? reference.id)} (${label}, ${kind}); referenced in place, not copied into the workspace; ${mountNote}`;
    }
    if (reference.kind === "artifact") {
      return `- Artifact: ${reference.label} (artifact_id=${reference.id}, origin=${reference.origin ?? "unknown"}, created in session ${reference.createdInSessionTitle ?? reference.sessionId ?? "unknown"}); use the Project artifact reader to read its content`;
    }
    if (reference.kind === "session") return `- Session: ${reference.label} (id: ${reference.id})`;
    return `- Attached skill: ${reference.label} (id: ${reference.id})`;
  });
  const annotations = (message.annotations ?? []).map((annotation) => {
    const region = annotation.width !== undefined && annotation.height !== undefined
      ? `region x=${annotation.x.toFixed(4)}, y=${annotation.y.toFixed(4)}, width=${annotation.width.toFixed(4)}, height=${annotation.height.toFixed(4)}`
      : `point x=${annotation.x.toFixed(4)}, y=${annotation.y.toFixed(4)}`;
    return `- Figure annotation on ${annotation.artifactLogicalName} (version id ${annotation.artifactVersionId}), ${region}: ${annotation.note}`;
  });
  return `${body}\n\nStructured context references:\n${[...lines, ...annotations].join("\n")}`;
}
