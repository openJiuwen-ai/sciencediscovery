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

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { gunzipSync } from "node:zlib";

import { CasStore, sha256, sha256File, VersionStore } from "@sciencediscovery/cas";
import type {
  ArtifactOrigin,
  ArtifactOriginMeta,
  Project,
  RunStreamEvent,
  ScientificArtifactKind,
  Subagent,
  SubagentStep,
  WorkspaceFileProvenance,
  WorkspaceFileRevision,
} from "@sciencediscovery/schema";

import { apiLog } from "../logging.js";
import type { SessionStore } from "../store.js";
import { SAMPLE_SESSION_GZIP_BASE64 } from "./payload.js";

/**
 * What a first install opens on.
 *
 * A new user lands on an empty sidebar: nothing to read, nothing to try, and
 * no way to tell whether a run is worth waiting for. This seeds one real
 * Session — the conversation, its run and that run's streams, the workspace
 * the analysis wrote, and the artifacts it published — so the transcript, the
 * tool blocks, the panel and the 产物 tab all have something in them before the
 * user has typed anything.
 *
 * The seed happens once, on an install that has no conversations of its own.
 * Its marker file is what makes that "once": deleting the sample is a decision
 * the user made, and a later start must not undo it.
 */
export const SAMPLE_SESSION_MARKER = ".sample-session-seeded";

/** One published version of one artifact, as the catalog records it. */
interface SampleArtifact {
  /** The version's bytes. An artifact's content lives in the content store,
   *  not in the workspace, so it travels with the payload rather than under
   *  `files`. */
  contentBase64: string;
  description: string;
  /** The runs the version came from, limited to the runs this payload ships. */
  executionRunIds: string[];
  kind: ScientificArtifactKind;
  logicalName: string;
  mediaType: string;
  origin: ArtifactOrigin;
  originMeta?: ArtifactOriginMeta;
  /** The Artifact id the recorded transcript cites, when one of its messages
   *  carries a chip for this document. Seeding mints new ids, so the reference
   *  is rewritten to the new one — a citation has to open the seeded document,
   *  not a row that does not exist on this install. */
  recordedArtifactId?: string;
  sourcePath: string;
  title: string;
  turnId: string;
  /** 1 for a first version. A later one is written on top of the version
   *  before it in this list, which is what makes it the same artifact. */
  version: number;
}

/** One recorded model-input snapshot, with the compact records the trajectory
 *  reader needs to attach it to its request. */
interface SampleContext {
  /** The `contextRef` digest in the shipped run streams. */
  recordedDigest: string;
  /** `main:__SESSION_ID__` or `subagent:<id>`. */
  agentId: string;
  /** The model's own run id, used as the state's trajectory id. */
  runId?: string;
  turn: number;
  modelContext: {
    digest: string;
    mediaType: string;
    size: number;
  };
}

interface SampleSession {
  /** The workspace's text files, by the path the store reads them from. */
  files: Record<string, string>;
  /** The ones that are not text — a figure, an image — as base64. Kept apart
   *  so a text file is written back byte for byte through utf8 and an image is
   *  not mangled through it. */
  encoded: Record<string, string>;
  /** The artifacts the analysis published, oldest version first. */
  artifacts: SampleArtifact[];
  /** Complete model input snapshots, once per request. Absent on older
   *  payloads, whose run streams are shipped without them. */
  contexts?: SampleContext[];
  projectName: string;
  sessionTitle: string;
}

/** The payload as it was packed; exported for the seeds and for tests. */
export function sampleSession(): SampleSession {
  const json = gunzipSync(Buffer.from(SAMPLE_SESSION_GZIP_BASE64, "base64")).toString("utf8");
  return JSON.parse(json) as SampleSession;
}

/**
 * The payload with this install's own ids in place of the placeholders.
 *
 * The Session and Project are created by the store like any other, so they get
 * new ids; every reference to the originals inside the streams is rewritten
 * here. The data directory is rewritten too, because the run streams record
 * the absolute paths the run worked in.
 */
export function fillSampleSession(
  text: string,
  ids: { dataDir: string; projectId: string; sessionId: string },
): string {
  return text
    .split("__DATA_DIR__").join(ids.dataDir)
    .split("__SESSION_ID__").join(ids.sessionId)
    .split("__PROJECT_ID__").join(ids.projectId);
}

/**
 * The children the recorded run delegated, with the execution the catalog is
 * the only place to read.
 *
 * The parent's stream carries a `subagent.updated` snapshot whenever a child
 * changes and no steps at all — the steps travel on the child's own substream.
 * A live child writes both into the catalog, so a Session that arrives as a
 * recording opens every delegation on "no execution recorded" unless the seed
 * puts those rows back. They are rebuilt from the same two sources: the child's
 * last snapshot, and the steps its substream recorded, merged by step id
 * because a step is re-emitted as it changes.
 *
 * A child the recording left `running` is left out. The catalog closes such a
 * row on load as interrupted by a restart, and this install has no attempt of
 * its own to continue it.
 */
function recordedSubagents(
  sample: SampleSession,
  ids: { dataDir: string; projectId: string; sessionId: string },
): Subagent[] {
  const files = new Map<string, string>();
  for (const [path, text] of Object.entries(sample.files)) {
    files.set(fillSampleSession(path, ids), fillSampleSession(text, ids));
  }
  const streams = new Map<string, string>();
  const snapshots = new Map<string, Subagent>();
  for (const [path, text] of files) {
    const child = /\/subagent-([^/]+)\.jsonl$/.exec(path);
    if (child) streams.set(child[1]!, text);
    if (!path.endsWith("/main.jsonl")) continue;
    for (const event of parseStream(text)) {
      if (event.type === "subagent.updated") snapshots.set(event.subagent.id, event.subagent);
    }
  }
  const children: Subagent[] = [];
  for (const [id, snapshot] of snapshots) {
    if (snapshot.status === "running") continue;
    const steps = new Map<string, SubagentStep>();
    for (const event of parseStream(streams.get(id) ?? "")) {
      if (event.type === "subagent.step") steps.set(event.step.id, event.step);
    }
    children.push({ ...snapshot, steps: [...steps.values()] });
  }
  return children;
}

/** One stream's events. A recording is data, not code, so a line this build
 *  cannot read is skipped rather than allowed to take the sample with it. */
function parseStream(text: string): RunStreamEvent[] {
  const events: RunStreamEvent[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const record = JSON.parse(line) as { event?: RunStreamEvent };
      if (record.event !== undefined) events.push(record.event);
    } catch {
      continue;
    }
  }
  return events;
}

/**
 * The files the recorded reader uploaded to ask with, named by their path in
 * the workspace.
 *
 * The payload ships the bytes and the transcript, but not the provenance
 * catalog that says where a file came from. A transcript draws an attachment
 * from that catalog alone, so this seed has to restore it: the sample's first
 * question names its input table, and a question that arrives with no card
 * looks like the table was always there.
 */
const SAMPLE_ATTACHMENT_CANDIDATES = ["subspace_score_table.csv", "data/subspace_score_table.csv"] as const;

/** When the recorded reader asked their first question, in the recording's
 *  own clock. `undefined` when the payload has no readable transcript. */
function firstQuestionAtIn(messages: ReadonlyArray<{ createdAt?: unknown; kind?: unknown; role?: unknown }>): string | undefined {
  // The transcript's own definition of a question: a user row that is a
  // message, not one of the runtime notices stored under the same role.
  const question = messages.find((message) => message.role === "user"
    && (message.kind === undefined || message.kind === "message")
    && typeof message.createdAt === "string" && !Number.isNaN(Date.parse(message.createdAt)));
  return typeof question?.createdAt === "string" ? question.createdAt : undefined;
}

function firstQuestionAt(sample: SampleSession): string | undefined {
  const text = sample.files["messages/__SESSION_ID__.json"];
  if (text === undefined) return undefined;
  let messages: Array<{ createdAt?: unknown; kind?: unknown; role?: unknown }>;
  try {
    messages = JSON.parse(text) as typeof messages;
  } catch {
    return undefined;
  }
  return firstQuestionAtIn(messages);
}

/** The bytes the payload ships for one workspace path. The payload names files
 *  by the store path it writes them to, so the workspace segment is what maps
 *  a relative path back to its entry. */
function sampleWorkspaceBytes(sample: SampleSession, path: string): string | undefined {
  const suffix = `/workspace/${path}`;
  const key = Object.keys(sample.files).find((candidate) => candidate.endsWith(suffix));
  return key === undefined ? undefined : sample.files[key];
}

/** A payload's own copy of the input table, including the layout the other
 *  payload version shipped, so the byte check still applies during repair. */
function sampleAttachmentBytes(sample: SampleSession, path: string): string | undefined {
  const direct = sampleWorkspaceBytes(sample, path);
  if (direct !== undefined) return direct;
  const alternate = path === "subspace_score_table.csv" ? "data/subspace_score_table.csv"
    : path === "data/subspace_score_table.csv" ? "subspace_score_table.csv" : undefined;
  return alternate === undefined ? undefined : sampleWorkspaceBytes(sample, alternate);
}

/**
 * Restore the upload provenance the recording left out.
 *
 * The transcript places an uploaded file above the first question asked at or
 * after the file's newest revision, so the revision is stamped one millisecond
 * before that question. Seeding it with today's clock instead would send the
 * card to the "waiting for the next question" slot, where no question follows
 * and nothing is drawn.
 *
 * Only a file this install has not attributed yet is restored: an `agent` or
 * `tool` revision means something wrote the path after the sample landed, and
 * calling that an upload would put the reader's card over someone else's bytes.
 * The bytes are checked against the payload for the same reason. The stat is
 * the one the first workspace listing will scan, so reconciliation recognizes
 * this revision as the current state and keeps it rather than replacing it
 * with an unattributed one.
 */
async function seedAttachments(
  store: SessionStore,
  session: { id: string; projectId: string; title: string },
  sample: SampleSession,
  askedAt: string | undefined = firstQuestionAt(sample),
): Promise<void> {
  if (askedAt === undefined) return;
  const recordedAt = new Date(Date.parse(askedAt) - 1).toISOString();
  const workspaceRoot = store.workspacePath(session.id);
  const snapshots: WorkspaceFileProvenance[] = [];
  for (const path of SAMPLE_ATTACHMENT_CANDIDATES) {
    const target = resolve(workspaceRoot, path);
    if (!existsSync(target)) continue;
    const current = store.getWorkspaceFileProvenance(session.id, path)?.currentRevision;
    if (current !== undefined && current.origin !== "unknown") continue;
    const expected = sampleAttachmentBytes(sample, path);
    if (expected !== undefined && await sha256File(target) !== sha256(Buffer.from(expected, "utf8"))) continue;
    const metadata = await stat(target);
    const fileId = randomUUID();
    const revision: WorkspaceFileRevision = {
      artifactVersionIds: [],
      createdAt: recordedAt,
      fileId,
      id: randomUUID(),
      modifiedAt: metadata.mtime.toISOString(),
      origin: "upload",
      originMeta: { uploadedFilename: path },
      path,
      projectId: session.projectId,
      sessionId: session.id,
      size: metadata.size,
    };
    snapshots.push({
      artifacts: [],
      currentRevision: revision,
      file: {
        createdAt: recordedAt,
        currentRevisionId: revision.id,
        id: fileId,
        path,
        projectId: session.projectId,
        sessionId: session.id,
        sessionTitle: session.title,
        updatedAt: recordedAt,
      },
      lineage: [],
      revisions: [revision],
      sourceSession: { deleted: false, id: session.id, title: session.title },
    });
  }
  if (snapshots.length > 0) await store.restoreWorkspaceFileProvenance(session.id, snapshots);
}

/**
 * Give an install that seeded the sample before this repair existed the
 * attachment its transcript expects.
 *
 * The marker records the sample's Session id, which is also what makes
 * "deleted" stick: an id that no longer resolves is left alone. A failure here
 * is a missing card, not a reason to refuse to start, and the next boot tries
 * again — the guard in `seedAttachments` stops it from touching a file it
 * already attributed.
 */
async function repairSampleAttachments(store: SessionStore, marker: string): Promise<void> {
  try {
    const sessionId = (await readFile(marker, "utf8")).trim();
    if (!sessionId) return;
    const session = store.getSession(sessionId);
    if (session === undefined) return;
    // The common boot after the repair has happened: the attachment the
    // payload ships is already attributed, so decompressing the payload to say
    // so again would spend the sample's whole cost on a no-op.
    const workspaceRoot = store.workspacePath(session.id);
    const present = SAMPLE_ATTACHMENT_CANDIDATES.filter((path) => existsSync(resolve(workspaceRoot, path)));
    if (present.length === 0) return;
    if (present.every((path) => {
      const current = store.getWorkspaceFileProvenance(session.id, path)?.currentRevision;
      return current !== undefined && current.origin !== "unknown";
    })) return;
    const sample = sampleSession();
    // An existing install's transcript keeps its own question time; stamping
    // the upload with the new payload's question would place it after that
    // session's only user turn, where the composer never draws it.
    const storedAskedAt = firstQuestionAtIn(await store.readMessages(session.id));
    await seedAttachments(store, session, sample, storedAskedAt ?? firstQuestionAt(sample));
  } catch (error) {
    apiLog.warn("sample_attachment_repair_failed", {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Seed the sample Session, if this install should have one.
 *
 * Returns whether anything was written. Never throws: a sample that cannot be
 * written is a missing convenience, not a reason to refuse to start.
 */
/**
 * Rebuild the CAS records a model-input snapshot hangs from.
 *
 * The payload ships the complete ModelContextSnapshot bytes, but not the large
 * ContextAssemblyRecord/AgentStateSnapshot closure the recording used. For each
 * request this creates a compact assembly whose state only identifies the new
 * Session's Agent, plus the recorded model context. The run streams' old
 * contextRefs are then rewritten to these records, so the trajectory reader can
 * show the request input without carrying the recording host's full state.
 */
async function seedSampleContexts(
  store: SessionStore,
  sessionId: string,
  projectId: string,
  contexts: readonly SampleContext[] | undefined,
): Promise<Map<string, { digest: string; size: number }>> {
  const renames = new Map<string, { digest: string; size: number }>();
  if (contexts === undefined) return renames;
  const versions = new VersionStore(store.dataDir);
  for (const context of contexts) {
    const agentId = context.agentId.split("__SESSION_ID__").join(sessionId).split("__PROJECT_ID__").join(projectId);
    const state = await versions.putJsonRecord("AgentStateSnapshot", {
      agentId,
      ...(context.runId === undefined ? {} : { trajectoryId: context.runId }),
      turn: context.turn,
    });
    const assembly = await versions.putJsonRecord("ContextAssemblyRecord", {
      turn: context.turn,
      state,
      modelContext: {
        digest: `sha256:${context.modelContext.digest}`,
        mediaType: context.modelContext.mediaType,
        pool: "agent-state",
        size: context.modelContext.size,
      },
    });
    renames.set(context.recordedDigest, { digest: assembly.digest.replace(/^sha256:/, ""), size: assembly.size });
  }
  return renames;
}

export async function seedSampleSession(store: SessionStore): Promise<boolean> {
  const marker = resolve(store.dataDir, SAMPLE_SESSION_MARKER);
  if (existsSync(marker)) {
    // The sample itself stays seeded once. The attachment is provenance rather
    // than new sample content, and an install written before it was restored
    // would otherwise keep opening its first question with no card forever.
    await repairSampleAttachments(store, marker);
    return false;
  }
  const existing = store.listUserProjects().flatMap((project) => store.listSessions(project.id, "all"));
  if (existing.length > 0) {
    // An install that already has conversations was not waiting for a sample.
    await writeMarker(store.dataDir, "existing workspace\n");
    return false;
  }
  let created: Project | undefined;
  try {
    const sample = sampleSession();
    const project = await store.createProject(sample.projectName);
    created = project;
    const session = await store.createSession(project.id, sample.sessionTitle, {}, {}, {
      allowUnconfiguredModel: true,
    });
    const ids = { dataDir: store.dataDir, projectId: project.id, sessionId: session.id };
    const contextRenames = await seedSampleContexts(store, session.id, project.id, sample.contexts);
    // Streams retain their inline transcript, but a recording must not claim
    // that this install owns state objects the published sample did not ship.
    // A compact context shim replaces the recording host's assembly/state and
    // keeps the full model-input snapshot; every other absent ref is stripped.
    const shipped = new Set([...Object.keys(sample.files), ...Object.keys(sample.encoded)]);
    for (const [path, text] of Object.entries(sample.files)) {
      if (!path.startsWith("run-events/") || !path.endsWith(".jsonl")) continue;
      sample.files[path] = text.split("\n").map((line) => line.trim() ? JSON.stringify(JSON.parse(line, (key, value: unknown) => {
        if (key.endsWith("Ref") && value && typeof value === "object" && "pool" in value && value.pool === "agent-state" && "digest" in value && typeof value.digest === "string") {
          const ref = value as { digest: string; size?: number };
          const digest = ref.digest.replace(/^sha256:/, "");
          if (key === "contextRef") {
            const rename = contextRenames.get(digest);
            if (rename !== undefined) {
              ref.digest = `sha256:${rename.digest}`;
              ref.size = rename.size;
              return ref;
            }
          }
          if (!shipped.has(`versioning/agent-state/blobs/sha256/${digest}`)) return undefined;
        }
        return value;
      })) : line).join("\n");
    }
    const artifactIds = await seedArtifacts(store, session.id, sample.artifacts);
    for (const [path, text] of Object.entries(sample.files)) {
      // CAS records are hash-addressed and the packer already neutralised
      // their contents; placeholder rewriting would invalidate their digests.
      const filled = path.startsWith("versioning/") ? text : fillSampleSession(text, ids);
      // Only the transcript carries chip references. A run stream is a
      // recording of what happened, and its artifact events are snapshots of
      // the ids the run minted — rewriting those would make the recording
      // disagree with the version ids beside them.
      await writeSample(store.dataDir, path, ids, path.startsWith("messages/")
        ? rewriteArtifactIds(filled, artifactIds)
        : filled);
    }
    for (const [path, base64] of Object.entries(sample.encoded)) {
      await writeSample(store.dataDir, path, ids, Buffer.from(base64, "base64"));
    }
    await seedAttachments(store, session, sample);
    await store.restoreSubagents(recordedSubagents(sample, ids));
    await writeMarker(store.dataDir, `${session.id}\n`);
    apiLog.info("sample_session_seeded", { projectId: project.id, sessionId: session.id });
    return true;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // All or nothing. A seed that stopped part-way leaves its own Project
    // behind, and the next start reads any Project with a Session as "this
    // install already has conversations" — so the half-written sample would
    // stay forever, as the transcript this PR exists to stop shipping: a
    // first step that reads a file nothing wrote. Removing it lets the next
    // start seed the sample whole.
    if (created) {
      try {
        await store.deleteProject(created.id, created.id);
      } catch (cleanupError) {
        apiLog.warn("sample_session_cleanup_failed", {
          projectId: created.id,
          reason: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      }
    }
    apiLog.warn("sample_session_failed", { reason });
    return false;
  }
}

/**
 * Publish the sample's artifacts the way the run published them: bytes into
 * the content store, metadata into the catalog, versions on top of each other.
 *
 * The 产物 tab reads the catalog, and the workspace alone cannot fill it — a
 * sample that ships only files opens on an empty artifacts panel, which is the
 * one part of the transcript a new user has nothing else to compare against.
 *
 * A version whose predecessor is missing is skipped rather than flattened into
 * a first version: the panel would then claim a history that did not happen.
 *
 * Returns the ids the transcript has to be rewritten with: recorded id → the
 * id this install minted.
 */
async function seedArtifacts(
  store: SessionStore,
  sessionId: string,
  artifacts: SampleArtifact[],
): Promise<Map<string, string>> {
  const cas = new CasStore(store.dataDir, "data");
  const previous = new Map<string, { artifactId: string; versionId: string }>();
  const rewritten = new Map<string, string>();
  for (const artifact of artifacts) {
    const base = previous.get(artifact.logicalName);
    if (artifact.version > 1 && !base) continue;
    const content = await cas.put(Buffer.from(artifact.contentBase64, "base64"));
    const written = await store.createArtifactVersion({
      ...(base ? { artifactId: base.artifactId, baseVersionId: base.versionId } : {}),
      // The sample replays a recorded history, so keep every recorded version
      // even when two drafts happen to have identical bytes (#1317).
      ...(base ? { forceNewVersion: true } : {}),
      content,
      ...(artifact.description ? { description: artifact.description } : {}),
      ...(artifact.executionRunIds.length > 0 ? { executionRunIds: artifact.executionRunIds } : {}),
      kind: artifact.kind,
      logicalName: artifact.logicalName,
      mediaType: artifact.mediaType,
      origin: artifact.origin,
      ...(artifact.originMeta ? { originMeta: artifact.originMeta } : {}),
      sessionId,
      ...(artifact.sourcePath ? { sourcePath: artifact.sourcePath } : {}),
      ...(artifact.title ? { title: artifact.title } : {}),
      ...(artifact.turnId ? { turnId: artifact.turnId } : {}),
    });
    previous.set(artifact.logicalName, { artifactId: written.artifact.id, versionId: written.version.id });
    if (artifact.recordedArtifactId) rewritten.set(artifact.recordedArtifactId, written.artifact.id);
  }
  return rewritten;
}

/** Point the transcript's chip references at the artifacts this install minted. */
function rewriteArtifactIds(text: string, ids: ReadonlyMap<string, string>): string {
  let rewritten = text;
  for (const [recorded, seeded] of ids) rewritten = rewritten.split(recorded).join(seeded);
  return rewritten;
}

async function writeSample(
  dataDir: string,
  path: string,
  ids: { dataDir: string; projectId: string; sessionId: string },
  body: string | Buffer,
): Promise<void> {
  const target = resolve(dataDir, fillSampleSession(path, ids));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, body);
}

async function writeMarker(dataDir: string, body: string): Promise<void> {
  await writeFile(resolve(dataDir, SAMPLE_SESSION_MARKER), body, "utf8");
}
