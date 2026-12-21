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
import { gzipSync } from "node:zlib";

import { CasStore } from "@sciencediscovery/cas";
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

interface SampleSession {
  artifacts: SampleArtifact[];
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
  for (const entry of await readdir(current, { withFileTypes: true })) {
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

function placeholder(text: string): string {
  return text
    .split(dataDir).join("__DATA_DIR__")
    .split(session.id).join("__SESSION_ID__")
    .split(session.projectId).join("__PROJECT_ID__")
    .split(session.title).join(sessionTitle)
    // Tool listings print the host account name; keep the sample neutral.
    .split("administrator").join("researcher");
}

const files: Record<string, string> = {};
const encoded: Record<string, string> = {};

async function addText(key: string, text: string): Promise<void> {
  files[placeholder(key)] = placeholder(text);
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
// digests but not their bytes. Ship those records unchanged under their CAS
// path (base64, because the seeder must not rewrite bytes that are checked
// against their digest) so the trajectory board can show assistant text and
// usage after seeding.
const agentStateRoot = join(dataDir, "versioning", "agent-state", "blobs", "sha256");
async function addAgentStateRecord(hash: string): Promise<boolean> {
  const key = `versioning/agent-state/blobs/sha256/${hash}`;
  if (encoded[key] !== undefined || files[key] !== undefined) return true;
  try {
    const bytes = await readFile(join(agentStateRoot, hash));
    encoded[key] = bytes.toString("base64");
    return true;
  } catch {
    return false;
  }
}

const runEventsRoot = join(dataDir, "run-events", session.id);
for (const path of await walk(runEventsRoot)) {
  const full = join(runEventsRoot, path);
  const bytes = await readFile(full);
  for (const line of bytes.toString("utf8").split("\n")) {
    if (line.trim() === "") continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const event = (record as { event?: { payloadRef?: { pool?: string; digest?: string } } }).event;
    const ref = event?.payloadRef;
    if (ref?.pool !== "agent-state" || typeof ref.digest !== "string" || !ref.digest.startsWith("sha256:")) continue;
    await addAgentStateRecord(ref.digest.slice("sha256:".length));
  }
  await addText(`run-events/${session.id}/${path}`, bytes.toString("utf8"));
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
artifacts.sort((left, right) => left.logicalName.localeCompare(right.logicalName) || left.version - right.version);

const sample: SampleSession = { artifacts, encoded, files, projectName, sessionTitle };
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
// replies keep their assistant text and usage, the workspace the analysis
// worked in with its input table, and the artifacts it published with their
// bytes.
//
// Left out: hidden reviewer checkpoints (the desktop transcript does not render
// them), bytecode caches, and the large historical context/state snapshots
// whose agent-state refs the seeder strips when their blobs are not shipped.
// Session id, Project id and data directory are replaced by placeholders the
// seeder fills in, the recorded Session title is rewritten to the title the
// sample ships with, and the host account name a directory listing printed is
// replaced with a neutral one. The shipped CAS records stay byte-identical
// because readers check them against their digests, so they travel as base64
// under their CAS paths.

export const SAMPLE_SESSION_GZIP_BASE64 = [
${chunks.map((line) => `  "${line}",`).join("\n")}
].join("");
`;
await writeFile(output, header, "utf8");
console.error(JSON.stringify({
  artifacts: artifacts.length,
  encoded: Object.keys(encoded).length,
  files: Object.keys(files).length,
  output,
  packedBytes: packed.length,
  rawBytes: JSON.stringify(sample).length,
}));
