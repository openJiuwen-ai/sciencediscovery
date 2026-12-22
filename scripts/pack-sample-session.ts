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
 * Pack a recorded Session from a data directory into the bundled sample
 * payload (`services/api/src/sample-session/payload.ts`).
 *
 * Usage:
 *   node --import tsx scripts/pack-sample-session.ts \
 *     --data-dir .sciencediscovery-data --session <session-id> \
 *     --project-name 示例项目 --session-title 脓毒症内型评分聚类分析 \
 *     --output services/api/src/sample-session/payload.ts
 *
 * The archive carries everything the seeder writes back to a fresh install:
 * the conversation's messages and run metadata, every run stream (the main
 * turn, its subagents and their tool calls), the workspace the analysis worked
 * in, and the published artifacts with their bytes. Session, Project and data
 * directory ids are replaced by the placeholders `fillSampleSession` fills in.
 * The recorded Session title is rewritten to the title the payload ships with.
 * Hidden reviewer checkpoints are left out because the desktop transcript
 * does not render them, and bytecode caches are left out because they are not
 * part of the analysis.
 */
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { gzipSync } from "node:zlib";

import { canonicalize, CasStore } from "@sciencediscovery/cas";
import { SessionStore } from "../services/api/src/store.ts";

interface SampleArtifact {
  contentBase64: string;
  description: string;
  executionRunIds: string[];
  kind: string;
  logicalName: string;
  mediaType: string;
  origin: string;
  originMeta?: unknown;
  recordedArtifactId?: string;
  sourcePath: string;
  title: string;
  turnId: string;
  version: number;
}

interface SampleContext {
  recordedDigest: string;
  agentId: string;
  turn: number;
  runId?: string;
  modelContext: { digest: string; size: number; mediaType: string };
}

interface SampleSession {
  artifacts: SampleArtifact[];
  contexts?: SampleContext[];
  encoded: Record<string, string>;
  files: Record<string, string>;
  projectName: string;
  sessionTitle: string;
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function required(name: string): string {
  const value = arg(name);
  if (value === undefined || value === "") throw new Error(`${name} is required`);
  return value;
}

const EXCLUDED_DIRS = new Set(["__pycache__", ".git", "node_modules"]);
const EXCLUDED_FILES = new Set([".DS_Store"]);
const BINARY_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf", ".zip", ".gz", ".xlsx", ".parquet"]);

async function walk(root: string, current = root): Promise<string[]> {
  const found: string[] = [];
  const entries = (await readdir(current, { withFileTypes: true }))
    .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const path = join(current, entry.name);
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      found.push(...await walk(root, path));
    } else if (entry.isFile() && !EXCLUDED_FILES.has(entry.name)) {
      found.push(relative(root, path).split(sep).join("/"));
    }
  }
  return found;
}

function isBinary(path: string, bytes: Buffer): boolean {
  const lower = path.toLowerCase();
  for (const ext of BINARY_EXTENSIONS) if (lower.endsWith(ext)) return true;
  return bytes.includes(0);
}

const dataDir = resolve(required("--data-dir"));
const sessionId = required("--session");
const output = resolve(required("--output"));
const store = new SessionStore(dataDir);
await store.load();
const session = store.getSession(sessionId);
if (!session) throw new Error(`Session not found: ${sessionId}`);
const project = store.getProject(session.projectId);
if (!project) throw new Error(`Project not found: ${session.projectId}`);
const projectName = arg("--project-name") ?? project.name;
const sessionTitle = arg("--session-title") ?? session.title;

function pathForms(value: string): string[] {
  return [...new Set([
    value,
    value.split(sep).join("/"),
    // JSON text holds a Windows path as `C:\\...`; replace that spelling too.
    JSON.stringify(value).slice(1, -1),
  ])].filter((form) => form !== "");
}

function replaceForms(text: string, forms: readonly string[], replacement: string): string {
  let result = text;
  for (const form of forms) result = result.split(form).join(replacement);
  return result;
}

function neutraliseHomePaths(text: string): string {
  return text
    .replace(/(\/home\/)[^/\s"'\\]+/g, "$1researcher")
    .replace(/(\/Users\/)[^/\s"'\\]+/g, "$1researcher")
    .replace(/([A-Za-z]:\\Users\\)[^\\/\s"']+/g, "$1researcher");
}

const dataDirForms = pathForms(dataDir);
const homeForms = pathForms(homedir());

function placeholder(text: string): string {
  let result = text.replace(/\r\n/g, "\n");
  result = replaceForms(result, dataDirForms, "__DATA_DIR__");
  result = replaceForms(result, homeForms, "/home/researcher");
  result = neutraliseHomePaths(result);
  return result
    .split(session.id).join("__SESSION_ID__")
    .split(session.projectId).join("__PROJECT_ID__")
    .split(session.title).join(sessionTitle)
    // Tool listings print the host account name; keep the sample neutral.
    .split("administrator").join("researcher");
}

/** Neutralise recording-host text inside a JSON record. Unlike file text this
 *  cannot use seed placeholders: the bytes are hash-addressed. */
function neutraliseText(text: string): string {
  let result = replaceForms(text, dataDirForms, "/workspace");
  result = replaceForms(result, homeForms, "/home/researcher");
  result = neutraliseHomePaths(result);
  for (const host of removedHosts) result = result.split(host).join("example.invalid");
  return result
    .split(session.id).join("sample-session")
    .split(session.projectId).join("sample-project")
    .split("administrator").join("researcher");
}

function neutraliseValue(value: unknown): unknown {
  if (typeof value === "string") return neutraliseText(value);
  if (Array.isArray(value)) return value.map(neutraliseValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, neutraliseValue(child)]));
  }
  return value;
}

/** Provider thinking signatures are opaque credentials tied to the recording
 *  request; the sample must not carry them. */
function stripSignatures(value: unknown): void {
  if (Array.isArray(value)) {
    for (const child of value) stripSignatures(child);
    return;
  }
  if (value === null || typeof value !== "object") return;
  const object = value as Record<string, unknown>;
  delete object.signature;
  for (const child of Object.values(object)) stripSignatures(child);
}

function hasKey(value: unknown, key: string): boolean {
  if (Array.isArray(value)) return value.some((child) => hasKey(child, key));
  if (value === null || typeof value !== "object") return false;
  const object = value as Record<string, unknown>;
  if (Object.hasOwn(object, key)) return true;
  return Object.values(object).some((child) => hasKey(child, key));
}

const files: Record<string, string> = {};
const encoded: Record<string, string> = {};

async function addText(key: string, text: string): Promise<void> {
  files[placeholder(key)] = placeholder(text);
}

/** Text under a CAS path is already neutral and hash-addressed; it must not
 *  pass through the placeholder rewriting that ordinary file text uses. */
function addCasText(hash: string, text: string): void {
  files[`versioning/agent-state/blobs/sha256/${hash}`] = text;
}

// Messages: drop the internal reviewer checkpoint rows the transcript never renders.
const messagesPath = join(dataDir, "messages", `${session.id}.json`);
const rawMessages = JSON.parse(await readFile(messagesPath, "utf8")) as Array<{ kind?: string; reviewerCheckpoint?: unknown }>;
const messages = rawMessages.filter((message) => message.kind !== "reviewer_checkpoint" && message.reviewerCheckpoint === undefined);
await addText(`messages/${session.id}.json`, JSON.stringify(messages, null, 2) + "\n");

const runsPath = join(dataDir, "session-runs", `${session.id}.json`);
const runs = JSON.parse(await readFile(runsPath, "utf8")) as Array<{ id?: string }>;
await addText(`session-runs/${session.id}.json`, await readFile(runsPath, "utf8"));

const runIds = new Set(runs.flatMap((run) => typeof run.id === "string" ? [run.id] : []));

// Model replies are recorded as ModelAction records referenced by the
// `payloadRef` of each model.completed event; the run stream keeps their
// digests but not their bytes. Sanitize environment-specific fields, ship the
// records under their (new) CAS paths as base64, and rewrite the matching
// payloadRef digests in the run streams.
const agentStateRoot = join(dataDir, "versioning", "agent-state", "blobs", "sha256");
const removedHosts = new Set<string>();

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function sanitizeAgentStateRecord(hash: string): Promise<{ hash: string; size: number; base64: string } | undefined> {
  let bytes: Buffer;
  try {
    bytes = await readFile(join(agentStateRoot, hash));
  } catch {
    return undefined;
  }
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
  } catch {
    return { hash, size: bytes.length, base64: bytes.toString("base64") };
  }
  if ((record.kind === "ModelAction")) {
    const value = record.value as Record<string, unknown> | undefined;
    const result = value?.result as Record<string, unknown> | undefined;
    if (result && typeof result === "object") {
      const diagnostics = result.wireDiagnostics as Record<string, unknown> | undefined;
      if (diagnostics && typeof diagnostics === "object") {
        if (typeof diagnostics.endpoint === "string") {
          try {
            removedHosts.add(new URL(diagnostics.endpoint).hostname);
          } catch {
            // A malformed endpoint has no host to check; still drop the value.
          }
        }
        delete diagnostics.endpoint;
        delete diagnostics.requestId;
        delete diagnostics.upstreamRequestId;
        delete diagnostics.model;
      }
      const message = result.assistantMessage as Record<string, unknown> | undefined;
      const content = message?.anthropic_content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block && typeof block === "object" && "signature" in block) {
            delete (block as Record<string, unknown>).signature;
          }
        }
      }
    }
    const canonical = canonicalize(record);
    const newHash = sha256Hex(canonical);
    if (newHash === hash) return { hash, size: bytes.length, base64: bytes.toString("base64") };
    const canonicalBytes = Buffer.from(canonical, "utf8");
    return { hash: newHash, size: canonicalBytes.length, base64: canonicalBytes.toString("base64") };
  }
  return { hash, size: bytes.length, base64: bytes.toString("base64") };
}

const runEventsRoot = join(dataDir, "run-events", session.id);
const runEventTexts = new Map<string, string>();
const payloadDigests = new Set<string>();
const contextRefs = new Map<string, { agentId: string; turn?: number; runId?: string }>();
for (const path of await walk(runEventsRoot)) {
  const text = (await readFile(join(runEventsRoot, path))).toString("utf8");
  runEventTexts.set(path, text);
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const event = (record as {
      event?: {
        payloadRef?: { pool?: string; digest?: string };
        evidence?: { agentId?: unknown; agentRunId?: unknown; turn?: unknown; contextRef?: { pool?: string; digest?: string } };
      };
    }).event;
    const ref = event?.payloadRef;
    if (ref?.pool === "agent-state" && typeof ref.digest === "string" && ref.digest.startsWith("sha256:")) {
      payloadDigests.add(ref.digest.slice("sha256:".length));
    }
    const context = event?.evidence?.contextRef;
    if (context?.pool === "agent-state" && typeof context.digest === "string" && context.digest.startsWith("sha256:")) {
      const digest = context.digest.slice("sha256:".length);
      if (!contextRefs.has(digest)) {
        const agentId = typeof event?.evidence?.agentId === "string" ? event.evidence.agentId : `main:${session.id}`;
        contextRefs.set(digest, {
          agentId,
          ...(typeof event?.evidence?.turn === "number" ? { turn: event.evidence.turn } : {}),
          ...(typeof event?.evidence?.agentRunId === "string" ? { runId: event.evidence.agentRunId } : {}),
        });
      }
    }
  }
}
const digestRenames = new Map<string, { hash: string; size: number }>();
for (const oldHash of payloadDigests) {
  const sanitized = await sanitizeAgentStateRecord(oldHash);
  if (sanitized === undefined) continue;
  if (sanitized.hash !== oldHash) digestRenames.set(oldHash, { hash: sanitized.hash, size: sanitized.size });
  encoded[`versioning/agent-state/blobs/sha256/${sanitized.hash}`] = sanitized.base64;
}

async function sanitizeModelContext(hash: string): Promise<{ hash: string; size: number; base64: string } | undefined> {
  let bytes: Buffer;
  try {
    bytes = await readFile(join(agentStateRoot, hash));
  } catch {
    return undefined;
  }
  const record = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
  if (record.kind !== "ModelContextSnapshot") throw new Error(`Expected ModelContextSnapshot at ${hash}`);
  const value = record.value as Record<string, unknown> | undefined;
  const config = value?.config as Record<string, unknown> | undefined;
  if (config && typeof config === "object") {
    delete config.provider;
    if (typeof config.model === "string") config.model = "sample-model";
  }
  stripSignatures(record.value);
  const sanitized = { ...record, value: neutraliseValue(record.value) };
  const canonical = canonicalize(sanitized);
  const newHash = sha256Hex(canonical);
  if (newHash === hash) return { hash, size: bytes.length, base64: bytes.toString("base64") };
  const canonicalBytes = Buffer.from(canonical, "utf8");
  return { hash: newHash, size: canonicalBytes.length, base64: canonicalBytes.toString("base64") };
}

const sampleContexts: SampleContext[] = [];
for (const [recordedDigest, info] of [...contextRefs].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) {
  const assembly = JSON.parse(await readFile(join(agentStateRoot, recordedDigest), "utf8")) as {
    kind?: string; value?: { turn?: unknown; modelContext?: { digest?: string; size?: number; mediaType?: string } };
  };
  if (assembly.kind !== "ContextAssemblyRecord") throw new Error(`Expected ContextAssemblyRecord at ${recordedDigest}`);
  const modelContext = assembly.value?.modelContext;
  if (!modelContext || typeof modelContext.digest !== "string" || !modelContext.digest.startsWith("sha256:")
    || typeof modelContext.size !== "number") throw new Error(`Context ${recordedDigest} has no model context`);
  const sanitized = await sanitizeModelContext(modelContext.digest.slice("sha256:".length));
  if (sanitized === undefined) throw new Error(`Model context for ${recordedDigest} is missing`);
  addCasText(sanitized.hash, Buffer.from(sanitized.base64, "base64").toString("utf8"));
  const turn = typeof assembly.value?.turn === "number" ? assembly.value.turn : info.turn;
  if (turn === undefined) throw new Error(`Context ${recordedDigest} has no turn`);
  sampleContexts.push({
    recordedDigest,
    agentId: info.agentId.split(session.id).join("__SESSION_ID__").split(session.projectId).join("__PROJECT_ID__"),
    turn,
    ...(info.runId === undefined ? {} : { runId: info.runId }),
    modelContext: {
      digest: sanitized.hash,
      size: sanitized.size,
      mediaType: modelContext.mediaType ?? "application/vnd.sciencediscovery.record.v1+json",
    },
  });
}
function rewriteRunEventLine(line: string): string {
  if (digestRenames.size === 0) return line;
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return line;
  }
  let changed = false;
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (value === null || typeof value !== "object") return;
    const object = value as Record<string, unknown>;
    if (object.pool === "agent-state" && typeof object.digest === "string" && object.digest.startsWith("sha256:")) {
      const rename = digestRenames.get(object.digest.slice("sha256:".length));
      if (rename !== undefined) {
        object.digest = `sha256:${rename.hash}`;
        object.size = rename.size;
        changed = true;
      }
    }
    for (const child of Object.values(object)) visit(child);
  };
  visit(record);
  return changed ? JSON.stringify(record) : line;
}
for (const [path, text] of runEventTexts) {
  const rewritten = digestRenames.size === 0 ? text : text.split("\n").map(rewriteRunEventLine).join("\n");
  await addText(`run-events/${session.id}/${path}`, rewritten);
}
if (digestRenames.size > 0) {
  const rewritten: Record<string, string> = {};
  for (const [key, value] of Object.entries(files)) {
    let nextKey = key;
    let nextValue = value;
    for (const [oldHash, rename] of digestRenames) {
      nextKey = nextKey.split(oldHash).join(rename.hash);
      nextValue = nextValue.split(`sha256:${oldHash}`).join(`sha256:${rename.hash}`);
    }
    rewritten[nextKey] = nextValue;
  }
  for (const key of Object.keys(files)) delete files[key];
  Object.assign(files, rewritten);
}

const workspaceRoot = store.workspacePath(session.id);
for (const path of await walk(workspaceRoot)) {
  const full = join(workspaceRoot, path);
  const bytes = await readFile(full);
  const key = `projects/${session.projectId}/sessions/${session.id}/workspace/${path}`;
  if (isBinary(path, bytes)) encoded[placeholder(key)] = bytes.toString("base64");
  else await addText(key, bytes.toString("utf8"));
}

const cas = new CasStore(dataDir, "data");
const messageText = await readFile(messagesPath, "utf8");
const outputs = store.listSessionArtifactOutputs(session.id);
const artifacts: SampleArtifact[] = [];
for (const { artifact, version } of outputs) {
  const content = await cas.read(version.content.hash);
  const entry: SampleArtifact = {
    contentBase64: content.toString("base64"),
    description: artifact.description ?? "",
    executionRunIds: (version.executionRunIds ?? []).filter((id) => runIds.has(id)),
    kind: artifact.kind,
    logicalName: artifact.logicalName,
    mediaType: version.mediaType,
    origin: artifact.origin,
    ...(artifact.originMeta !== undefined ? { originMeta: artifact.originMeta } : {}),
    ...(messageText.includes(artifact.id) ? { recordedArtifactId: artifact.id } : {}),
    sourcePath: version.sourcePath ?? artifact.sourcePath ?? "",
    title: artifact.title ?? version.title ?? "",
    turnId: version.turnId ?? "",
    version: version.version,
  };
  artifacts.push(entry);
}
artifacts.sort((left, right) => left.logicalName < right.logicalName ? -1 : left.logicalName > right.logicalName ? 1 : left.version - right.version);

const sortRecord = (record: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(record).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
const sample: SampleSession = {
  artifacts,
  ...(sampleContexts.length === 0 ? {} : { contexts: sampleContexts }),
  encoded: sortRecord(encoded),
  files: sortRecord(files),
  projectName,
  sessionTitle,
};
const privateHostPattern = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|[^/\s"'<>]+\.(?:local|internal|lan|corp)(?=[/:]))/i;
function assertPublicText(key: string, text: string): void {
  if (privateHostPattern.test(text)) throw new Error(`Non-public hostname left in ${key}`);
}
for (const host of removedHosts) {
  for (const [key, value] of Object.entries(files)) {
    if (value.includes(host)) throw new Error(`Sanitized host ${host} still appears in ${key}`);
  }
  for (const [key, value] of Object.entries(encoded)) {
    if (!key.startsWith("versioning/")) continue;
    if (Buffer.from(value, "base64").toString("utf8").includes(host)) {
      throw new Error(`Sanitized host ${host} still appears in ${key}`);
    }
  }
}
for (const [key, value] of Object.entries(files)) assertPublicText(key, value);
for (const [key, value] of Object.entries(encoded)) {
  if (key.startsWith("versioning/")) assertPublicText(key, Buffer.from(value, "base64").toString("utf8"));
}
for (const [key, value] of Object.entries(encoded)) {
  if (!key.startsWith("versioning/")) continue;
  const bytes = Buffer.from(value, "base64");
  if (sha256Hex(bytes.toString("utf8")) !== key.split("/").at(-1)) {
    throw new Error(`CAS record digest mismatch for ${key}`);
  }
  const record = JSON.parse(bytes.toString("utf8")) as { value?: { result?: { wireDiagnostics?: Record<string, unknown>; assistantMessage?: { anthropic_content?: unknown[] } } } };
  const diagnostics = record.value?.result?.wireDiagnostics;
  if (diagnostics && ["endpoint", "requestId", "upstreamRequestId", "model"].some((field) => field in diagnostics)) {
    throw new Error(`Environment-specific wireDiagnostics field left in ${key}`);
  }
  const content = record.value?.result?.assistantMessage?.anthropic_content;
  if (Array.isArray(content) && content.some((block) => block && typeof block === "object" && "signature" in block)) {
    throw new Error(`Provider signature left in ${key}`);
  }
}
for (const context of sampleContexts) {
  const key = `versioning/agent-state/blobs/sha256/${context.modelContext.digest}`;
  const value = files[key];
  if (value === undefined) throw new Error(`Missing model context blob for ${key}`);
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length !== context.modelContext.size) throw new Error(`Model context size mismatch for ${key}`);
  if (sha256Hex(value) !== context.modelContext.digest) throw new Error(`Model context digest mismatch for ${key}`);
  const record = JSON.parse(value) as { kind?: string; value?: unknown };
  if (record.kind !== "ModelContextSnapshot" || record.value === null || typeof record.value !== "object") {
    throw new Error(`Invalid model context record for ${key}`);
  }
  if (hasKey(record.value, "signature")) throw new Error(`Provider signature left in model context ${key}`);
  const text = JSON.stringify(record.value);
  for (const form of [...dataDirForms, ...homeForms, session.id, session.projectId]) {
    if (text.includes(form)) throw new Error(`Recording-host value left in model context ${key}`);
  }
}
for (const [key, value] of Object.entries(files)) {
  if (!key.startsWith("run-events/")) continue;
  for (const line of value.split("\n")) {
    if (!line.includes("payloadRef")) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const check = (candidate: unknown): void => {
      if (Array.isArray(candidate)) {
        for (const item of candidate) check(item);
        return;
      }
      if (candidate === null || typeof candidate !== "object") return;
      const object = candidate as Record<string, unknown>;
      if (object.pool === "agent-state" && typeof object.digest === "string" && typeof object.size === "number") {
        const blob = encoded[`versioning/agent-state/blobs/sha256/${object.digest.replace(/^sha256:/, "")}`];
        if (blob !== undefined && Buffer.from(blob, "base64").length !== object.size) {
          throw new Error(`CAS ref size mismatch in ${key} for ${object.digest}`);
        }
      }
      for (const child of Object.values(object)) check(child);
    };
    check(record);
  }
}
const packed = gzipSync(Buffer.from(JSON.stringify(sample), "utf8"), { level: 9 }).toString("base64");
const chunks = packed.match(/.{1,120}/g) ?? [];
const header = `// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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

// GENERATED — do not edit by hand. Regenerate from a recorded data directory:
//   node --import tsx scripts/pack-sample-session.ts --data-dir <dir> --session <id> \\
//     --project-name "${projectName}" --session-title "${sessionTitle}" \\
//     --output services/api/src/sample-session/payload.ts
//
// One real Session, compressed: a first install has something to open before
// the user has run anything themselves. The recording is a sepsis endotyping
// analysis run (da-14-1) recorded on the native backend. It keeps the request,
// the Run it started, that Run's streams (the main turn, its subagents and
// their tool calls), the ModelAction records those streams reference so model
// replies keep their assistant text and usage, the complete
// ModelContextSnapshot of every request, the workspace the analysis worked in
// with its input table, and the artifacts it published with their bytes.
//
// The recording's large AgentStateSnapshot/ContextAssemblyRecord closure is
// not shipped: the seeder creates a compact assembly and state for each request
// so the trajectory reader can attach the complete model input without carrying
// the recording host's full runtime state. Left out: hidden reviewer
// checkpoints (the desktop transcript does not render them) and bytecode
// caches. Session id, Project id and data directory are replaced by
// placeholders the seeder fills in; the recorded Session title is rewritten to
// the title the sample ships with; host account and path text is neutralised.
// Environment-specific model gateway diagnostics (endpoint, request ids, model
// name and provider signatures) are stripped from shipped records, their
// digests are recomputed, and matching payloadRef digests and sizes are
// rewritten in the run streams. File discovery and JSON key order are sorted,
// so the Linux, Windows and macOS packers produce the same payload bytes.

export const SAMPLE_SESSION_GZIP_BASE64 = [
${chunks.map((line) => `  "${line}",`).join("\n")}
].join("");
`;
await writeFile(output, header, "utf8");
console.error(JSON.stringify({
  artifacts: artifacts.length,
  contexts: sampleContexts.length,
  encoded: Object.keys(encoded).length,
  files: Object.keys(files).length,
  output,
  packedBytes: packed.length,
  rawBytes: JSON.stringify(sample).length,
}));
