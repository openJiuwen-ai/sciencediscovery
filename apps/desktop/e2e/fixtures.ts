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
 * An in-memory control plane, intercepted in the browser.
 *
 * The desktop app only talks to `/api/**`, so `page.route` is enough to put a
 * workspace of any shape in front of it without running the Python service.
 * The fixture is stateful for the writes the current specs exercise —
 * renaming, deleting and creating a Session — so a reload can prove the write
 * reached the server rather than only the local state.
 *
 * Routes not modelled here fail loudly with `not mocked`; a silent empty
 * answer would let a spec pass while the app was calling an endpoint nobody
 * taught the mock about.
 */
import type { Locator, Page, Route } from "@playwright/test";

import { sessionSettingsDetails } from "./session-settings-fixture.js";

export const TOKEN = "e2e-token";
export const TOKEN_STORAGE_KEY = "sciencediscovery-token";
/** `GUIDE_STORAGE_KEY` in `src/state/storage.ts`. Spelled out rather than
 *  imported because these specs do not load the app's module graph; the
 *  string is the contract between them. */
export const GUIDE_STORAGE_KEY = "sciencediscovery-desktop:guide";

export const CREATED_AT = "2026-10-01T08:00:00.000Z";
const UPDATED_AT = "2026-10-01T09:30:00.000Z";

export interface ProjectRecord {
  createdAt: string;
  id: string;
  name: string;
  /** The Runner allowlist. Absent means the server's legacy default, which
   *  includes the local machine implicitly. */
  remoteRunnerHostIds?: string[];
  runnerIds?: string[];
  updatedAt: string;
}

/** A file body the mock serves as-is. A picture, a PDF or a workbook is not
 *  text, so the spec says both the bytes and the type the server would send —
 *  which for these extensions is the type the app has to trust. */
export interface FileContent {
  body: Buffer | string;
  contentType: string;
}

export interface SessionRecord {
  /** What the composer's permission row prints. A Session the fixture writes
   *  without one reads as asking, which is the service's default. */
  approvalMode?: string;
  archivedAt?: string;
  createdAt: string;
  id: string;
  messages?: unknown[];
  modelId?: string;
  projectId: string;
  title: string;
  updatedAt: string;
  /** An imported evidence snapshot, which the composer's upload refusal reads
   *  as read-only. Only the role and state matter to `isEvidenceSessionReadOnly`. */
  researchSnapshot?: { role?: string; state?: string };
}

/** The title the service stores for a Session nobody has written in yet. */
const UNTITLED_TITLE = "Untitled session";

export interface ModelRecord {
  id: string;
  model: string;
  name: string;
  providerId?: string;
}

/** The settings records are read whole by their page; a fixture supplies the
 *  fields that page prints and leaves the rest to the component's defaults. */
export type JsonRecord = Record<string, any>;

/** One run a Session already took: the row `GET .../runs` lists, and the event
 *  bodies its log holds in the order the server wrote them.
 *
 *  The `run` row is what makes the app replay the log at all — it is listed,
 *  found terminal, and then read back whole with `?after=0`. The wrapper fields
 *  a `SessionRunEvent` also carries (`runId`, `sessionId`, `sequence`) are the
 *  fixture's to add, because the order of `events` already says the sequence. */
export interface ReplayRecord {
  events: JsonRecord[];
  run: JsonRecord;
}

/** One evolution run, as the list route and its event stream hand it over. */
export interface EvolveFixture {
  events: JsonRecord[];
  run: JsonRecord;
}

export interface MockOptions {
  /** Fail the health probe, for the offline screen. */
  healthStatus?: number;
  /** Extra fields merged into the `/api/health` body, such as the Hyperbot
   *  backend's `hyperbotConfigured`. */
  healthExtra?: Record<string, unknown>;
  /** Fail the first authenticated read, for the rejected-credential screen. */
  modelsStatus?: number;
  models?: ModelRecord[];
  overrides?: Record<string, unknown>;
  projects?: ProjectRecord[];
  sessions?: SessionRecord[];
  /** The hits `GET /api/search` holds, already in the shape the route answers.
   *  The mock matches them the way the service does — a hit whose `label` or
   *  `snippet` contains the query — so a spec can type a word and watch the
   *  list narrow, and a query nothing matches answers an empty list. */
  search?: { hasMore?: boolean; results: JsonRecord[]; total?: number };
  artifacts?: unknown[];
  /** One Session's outputs, for the cases where the panel has to draw more
   *  than one group. Takes precedence over `artifacts` for that Session. */
  artifactsBySession?: Record<string, unknown[]>;
  /** The Artifact rows behind `GET .../artifacts`, keyed by Session id. Unlike
   *  `artifactsBySession` these are catalog entries, not turn outputs: an
   *  uploaded Artifact belongs here even when it has no `turnId` and therefore
   *  no row in `artifact-outputs`. Its versions come from `artifactVersions`. */
  sessionArtifacts?: Record<string, unknown[]>;
  /** The recorded executions behind `GET .../execution-runs`, keyed by Session
   *  id. They say which files each execution wrote, which is what a turn's file
   *  list is read from; a Session with no entry ran nothing. */
  executionRunsBySession?: Record<string, unknown[]>;
  /** The bytes behind `GET .../artifact-versions/:id/content`, keyed by version
   *  id. A version with no entry reads as empty. */
  artifactContents?: Record<string, string>;
  /** Every version of one Artifact, keyed `<session id>|<artifact id>`. The
   *  provenance tab turns the cited version number into a version id here. */
  artifactVersions?: Record<string, JsonRecord[]>;
  /** The record behind `GET .../artifact-versions/:id/provenance`, keyed by
   *  version id. A missing entry answers 404, which the tab reports as an
   *  error rather than as "nothing was recorded". */
  artifactProvenance?: Record<string, JsonRecord>;
  /** 科学记忆's read side. The card list answers once for both kinds; each
   *  provenance hop is keyed `<node id>|<kind>` and a missing key reads empty,
   *  which is what a node with no recorded relation actually returns. */
  memory?: {
    hits?: JsonRecord[];
    reason?: string;
    truncated?: boolean;
    chains?: Record<string, JsonRecord>;
    /** Per-scope answers for POST /api/memory/query/by-node-type, keyed
     *  `${sessionId ?? "unscoped"}|${label}` (where `label` is a requested
     *  node type). When a key matches, its hits/reason/truncated answer
     *  instead of the single global list, so a spec can model a scoped miss
     *  followed by an unscoped hit, a truncated page, or a per-session
     *  failure. */
    pages?: Record<string, { hits?: JsonRecord[]; reason?: string; truncated?: boolean }>;
  };
  /** 设置 › 科学记忆, and the `memoryGraph` the health probe reports. A write
   *  replaces only the fields it names, like the real route. */
  memorySettings?: {
    backend?: string;
    enabled?: boolean;
    hasNeo4jPassword?: boolean;
    memoryGraphStatus?: string;
    neo4jHttp?: string;
    neo4jUser?: string;
  };
  files?: unknown[];
  /** Hold the upload answer for this long, so a spec can exercise a gesture
   *  that arrives while another batch is still on the wire. */
  uploadDelayMs?: number;
  /** Model what the service does when a file is uploaded: register it as a
   *  `user_upload` Artifact with no `turnId` (so it is absent from
   *  `artifact-outputs`) and give it one version. Off by default, because most
   *  specs upload only to check the card and the workspace tree. */
  uploadsRegisterArtifacts?: boolean;
  /** The runs each Session already took, keyed by Session id. A Session with no
   *  entry has taken none, which is the fresh workspace every other spec opens
   *  on. The transcript is rebuilt from these alone — the stored messages stay
   *  as they were listed. */
  runsBySession?: Record<string, ReplayRecord[]>;
  /** Frames of a Session's trajectory index, one per read, the last repeating.
   *  A spec uses this to watch the board pick up records while a run is live;
   *  a Session with no entry answers the one static fixture. */
  trajectoryFramesBySession?: Record<string, unknown[]>;
  /** Per-Session trajectory detail records, keyed by entry id. Falls back to
   *  `trajectoryFixture(sessionId)` when a Session or entry is absent. */
  trajectoryDetailsBySession?: Record<string, Record<string, unknown>>;
  /** Per-Session `GET .../trajectory/input-rows` request rows. Falls back to
   *  `trajectoryFixture(sessionId)` when a Session is absent. */
  trajectoryRequestsBySession?: Record<string, JsonRecord[]>;
  /** The catalog behind `GET .../subagents`, keyed by Session id. It is the only
   *  place a replayed child's steps live, so a spec that opens one needs both
   *  the snapshot in the run's log and the row here. */
  subagentsBySession?: Record<string, JsonRecord[]>;
  /** Program-evolution runs per Session, with the event log each replays. A
   *  Session with no entry has never evolved anything. */
  evolveRunsBySession?: Record<string, EvolveFixture[]>;
  /** What `GET /api/evolve/status` answers. The runtime is ready by default:
   *  the cards and the panel are about watching a search, and only the setup
   *  spec is about installing one. */
  evolveStatus?: JsonRecord;
  /** The deployment's Idea Tree parameters. The card reads them together with
   *  the Evolve status, so a spec can put the sidecar down while this route
   *  keeps answering — which is what the real API does. */
  ideaTreeSettings?: JsonRecord;
  /** What `POST /api/evolve/init` answers, and what the status route answers
   *  from then on. Defaults to ready. */
  evolveInit?: JsonRecord;
  /** Source bodies behind `GET /api/evolve/runs/:id/candidates/:hash`, keyed by
   *  hash. A hash with no entry reads as an empty program. */
  evolveSources?: Record<string, string>;
  /** Hashes whose candidate read answers 404 instead of an empty body: the
   *  pruned-run case the inspector has to name rather than showing a diff
   *  against nothing. */
  evolveUnavailableSources?: string[];
  /** The run a retry of a failed search starts. The server creates a new run
   *  from the failed record's frozen goal; the fixture appends this one to the
   *  same Session, leaving the failed record beside it. Without it the failed
   *  record itself is re-listed as running, which is what the card's own status
   *  reads when only "back in progress" is under test. */
  evolveRetryRun?: EvolveFixture;
  /** Replay only through this sequence on the first subscription, then close
   *  the stream. The client resumes with `?after=` from the last record it
   *  folded, so the fixture is a connection that dropped mid-log: the panel
   *  must still end with every record and no duplicates. */
  evolveStreamSplit?: number;
  /** The bytes behind `GET .../file?path=`, keyed by workspace path. A path
   *  with no entry reads as the fixture's small CSV. A string is served as
   *  `text/plain`; `FileContent` carries bytes of its own type. */
  fileContents?: Record<string, FileContent | string>;
  /** Workspace file reads that answer an HTTP error instead of bytes, keyed by
   *  path. Defaults to 404 when the value is 404. */
  fileStatusByPath?: Record<string, number>;
  /** External environments offered to the settings pane and the Session row. */
  externalEnvironments?: JsonRecord[];
  /** The Session's environment override: absent follows the global default,
   *  `null` pins the managed environment, a string pins an external record. */
  sessionEnvironment?: string | null;
  runners?: unknown[];
  connectors?: JsonRecord[];
  skills?: JsonRecord[];
  jiuwenSwarmSkills?: JsonRecord[];
  skillToggleFailures?: string[];
  /** Skills the mock's bulk route refuses, by JiuwenSwarm name or skill id.
   *  The single-switch route uses `skillToggleFailures`; a bulk action reaches
   *  the same adapter through `PUT /api/jiuwenswarm/skills-batch`, where the
   *  refusal is one `ok: false` result instead of an HTTP error. */
  skillBatchFailures?: string[];
  specialists?: JsonRecord[];
  /** The Reviewer Specialist. `reviews` are the saved verdicts and `tasks` the
   *  durable audit queue; the settings are the server's system-wide switch and
   *  each Session's own layer. The desktop never writes the system-wide one —
   *  its expert is always listed and always on — but it reads it, so a page
   *  can show a Session whose reviewer another client switched off. A Session
   *  with no `sessionSettings` entry reads the product default: automatic
   *  review on, Quick. */
  reviewer?: {
    /** Keep a manual review outstanding after its `POST`. The real coordinator
     *  answers 202 and finishes on its own; the default fixture writes the
     *  finished task and checkpoint at once so a poll settles. A spec that has
     *  to look at the in-flight card, or stop it, leaves this on: the task stays
     *  `running`, the checkpoint keeps its progress, and the cancel route
     *  settles both instead of only answering. */
    keepRunning?: boolean;
    reviews?: JsonRecord[];
    settings?: JsonRecord;
    sessionSettings?: Record<string, JsonRecord>;
    tasks?: JsonRecord[];
  };
  mcpServers?: JsonRecord[];
  mcpSources?: JsonRecord[];
  /** Providers the catalog already has, for the add-model form's reuse path
   *  (same baseUrl/presetId) and the proxy policy that comes with it. */
  providers?: JsonRecord[];
  timeouts?: Record<string, number>;
  projectSettings?: JsonRecord;
  /** The entries `GET /api/remote-hosts/ssh-config` offers to import. */
  sshConfig?: JsonRecord[];
  /** The NPU catalog behind `GET /api/runners/npu`. */
  npuDevices?: JsonRecord;
  /** The key a newly registered or probed machine presents. Its presence makes
   *  the record untrusted until the trust route accepts it. */
  hostKey?: JsonRecord;
  /** Lines `GET /api/runners/:id/connect-log` answers, for a failed connect. */
  connectLog?: string[];
  /** Makes every connect fail with this reason, leaving the log on screen. */
  connectError?: string;
  /** Make one write fail, for the "the reason stays on screen" cases. */
  fail?: { method: string; path: string | RegExp; status?: number; message?: string };
  /** Fail the first matching request and then allow the real stateful route. */
  failOnce?: { method: string; path: string | RegExp; status?: number; message?: string };
  /** Hold one route's answer until `mock.release()`. For a spec that has to
   *  look at the screen while a read it is waiting for is still outstanding —
   *  the write that came before it has already landed, and what the page shows
   *  in between is the thing under test. */
  hold?: { method: string; path: string | RegExp };
  /** What `POST /api/mcp/servers/:id/test` answers. The default is a healthy
   *  server; `error` is the provider's own refusal, not an HTTP failure. */
  mcpTest?: "error" | "ok";
  /** What `POST /api/models/:id/test` and the draft probe
   *  `POST /api/providers/test-connection` answer. */
  modelTest?: { category?: string; latencyMs?: number; message?: string; ok: boolean };
  /** The sandbox network policy behind 设置 › 网络. 开放网络 by default, so a
   *  spec can save something by moving to 无网络 — the only info-tone notice the
   *  app raises now that an upload is reported by its card. */
  sandboxNetwork?: { allowedDomains: string[]; mode: string };
  /** File names the upload route refuses per file, with a reason of its own.
   *  Mutable through `Mock.state` so a spec can watch the tray's 重试 succeed on
   *  the second attempt — the route answering "no" once is the only way to get
   *  a failed card without also failing the request. */
  uploadRejects?: string[];
  /** Whether the browser has already read the first-run guide. Every spec but
   *  the guide's own is about a returning user, and the guide covers the page
   *  it would otherwise have to click through. Set `false` to get the guide. */
  guideSeen?: boolean;
  /** The assistant answer a newly sent message streams back. The default is
   *  the one-line crystal answer every other spec reads; a spec that wants a
   *  checkpoint card hands in the fenced block the evolve-design skill writes. */
  assistantAnswer?: string;
  /** One scripted assistant answer per newly sent message, in order; the last
   *  entry repeats once the list is spent. Takes precedence over
   *  `assistantAnswer`. A spec uses this to make successive automatic turns
   *  return a different non-advancing step each time. */
  assistantAnswers?: string[];
}

export interface RecordedCall {
  body?: string;
  method: string;
  path: string;
}

export interface MockState {
  artifacts: unknown[];
  connectors: JsonRecord[];
  files: unknown[];
  /** External environments the settings pane and the Session row can offer. */
  externalEnvironments: JsonRecord[];
  /** The Session's environment override: absent follows the global default,
   *  `null` pins the managed environment, a string pins an external record. */
  sessionEnvironment?: string | null;
  mcpServers: JsonRecord[];
  /** 设置 › 科学记忆 and the state read beside it. */
  memorySettings: {
    backend: string;
    enabled: boolean;
    hasNeo4jPassword: boolean;
    memoryGraphStatus: string;
    neo4jHttp: string;
    neo4jUser: string;
  };
  /** The mutable graph cards read: a delete removes one record, so the same
   *  citation opens the card's not-found state afterwards. */
  memoryHits: JsonRecord[];
  models: ModelRecord[];
  overrides: Record<string, unknown>;
  projectSettings: JsonRecord;
  projects: ProjectRecord[];
  providers: Record<string, unknown>[];
  /** Every registered Runner, the local entry included. The local one is not a
   *  remote host and is added by the fixture rather than by a spec. */
  runners: JsonRecord[];
  /** Which NPU cards each Runner may hand to a sandbox. */
  npuSelections: Record<string, number[]>;
  /** 设置 › 网络's sandbox policy. A `PUT` replaces it, so a spec can read back
   *  what the page wrote. */
  sandboxNetwork: { allowedDomains: string[]; mode: string };
  sessions: SessionRecord[];
  skills: JsonRecord[];
  /** Every version of every artifact, by `${sessionId}|${artifactId}`. Mutable
   *  so a spec can replace a version and watch the earlier verdict become
   *  history, the way the service computes it on read. */
  artifactVersions: Record<string, JsonRecord[]>;
  /** The Reviewer Specialist's mutable half: both settings layers, the saved
   *  reviews, and the audit queue a manual request appends to. */
  reviewer: {
    reviews: JsonRecord[];
    sessionSettings: Record<string, JsonRecord>;
    settings: JsonRecord;
    tasks: JsonRecord[];
  };
  jiuwenSwarmSkills: JsonRecord[];
  specialists: JsonRecord[];
  timeouts: Record<string, number>;
  /** Names the upload route refuses, per file. See `MockOptions.uploadRejects`. */
  uploadRejects: string[];
  /** How long the upload route holds its answer. See `MockOptions.uploadDelayMs`. */
  uploadDelayMs: number;
  /** Artifacts the upload route registered, keyed by Session id, plus their
   *  versions keyed `<session id>|<artifact id>`. Empty unless
   *  `MockOptions.uploadsRegisterArtifacts` asked for the service's behavior. */
  uploadedArtifacts: Record<string, JsonRecord[]>;
  uploadedVersions: Record<string, JsonRecord[]>;
}

export interface Mock {
  calls: RecordedCall[];
  state: MockState;
  /** Let the route `hold` is holding answer, so the spec can finish with the
   *  page's own read-back instead of leaving a request hanging. */
  release: () => void;
  /** Replace what `GET /api/evolve/status` answers from now on, so a spec can
   *  move the runtime between installing, ready and error without a reload. */
  setEvolveStatus: (status: JsonRecord) => void;
  /** Replace one Session's evolution runs from now on, so a spec can let a
   *  search appear after the client's own turn completed. */
  setEvolveRuns: (sessionId: string, fixtures: EvolveFixture[]) => void;
}

const DEFAULT_MODEL: ModelRecord = {
  id: "model-1",
  model: "qwen-max",
  name: "Qwen Max",
  providerId: "provider-1",
};

export const DEFAULT_PROJECT: ProjectRecord = {
  createdAt: CREATED_AT,
  id: "project-1",
  name: "默认项目",
  updatedAt: UPDATED_AT,
};

/** The Project standalone conversations live in. Its name is never shown — the
 *  interface calls it 会话 — so only its id matters here. */
export const INBOX_PROJECT: ProjectRecord = {
  createdAt: CREATED_AT,
  id: "inbox-1",
  name: "未归档",
  updatedAt: UPDATED_AT,
};

/**
 * The trajectory board's read side for one Session: one request, its prompt,
 * an assistant reply, a tool call and its result. Deterministic so a spec can
 * name the rows it expects.
 *
 * The model call has a wall clock: the input was captured at 08:00:00, the
 * thinking channel's first packet came at 08:00:01, the reply text at 08:00:02
 * and the call completed at 08:00:03. The reply entry carries no `endTime` of
 * its own — the completion timestamp is the request's end, as the service
 * records it — so the board must read the request's span.
 */
export function trajectoryFixture(sessionId: string) {
  const agentId = `main:${sessionId}`, childId = "subagent:child";
  const base = { agentId, contextId: "context:one", timestamp: CREATED_AT, turn: 1, runId: "run-1" };
  const thinkAt = "2026-10-01T08:00:01.000Z";
  const textAt = "2026-10-01T08:00:02.000Z";
  const replyAt = "2026-10-01T08:00:03.000Z";
  const toolDoneAt = "2026-10-01T08:00:05.000Z";
  const captured = { id: "entry-0", kind: "input", eventType: "context.captured", label: "context.captured", ...base };
  const thinking = { id: "entry-8", kind: "output", eventType: "assistant.thinking.delta", label: "assistant.thinking.delta", ...base, timestamp: thinkAt, endTime: "2026-10-01T08:00:01.500Z" };
  const text = { id: "entry-9", kind: "output", eventType: "assistant.delta", label: "assistant.delta", ...base, timestamp: textAt, endTime: "2026-10-01T08:00:02.500Z" };
  const answer = {
    id: "entry-1", kind: "output", eventType: "model.completed", label: "model.completed", ...base, timestamp: replyAt,
    preview: "结构已读取，晶格为立方。", usage: { input: 104857, output: 1048576, reasoning: 180 },
  };
  const call = { id: "entry-2", kind: "tool", eventType: "tool.started", label: "run_shell", ...base, callId: "call-shell", preview: 'run_shell {"command":"cat a.cif"}' };
  const result = { id: "entry-3", kind: "tool", eventType: "tool.completed", label: "run_shell", endTime: toolDoneAt, ...base, callId: "call-shell", resultPreview: "lattice" };
  const taskCall = { id: "entry-4", kind: "tool", eventType: "tool.started", label: "task", ...base, runId: "agent-run-1", requestExecutionId: "run-1", callId: "call-task" };
  const taskResult = { id: "entry-5", kind: "tool", eventType: "tool.completed", label: "task", endTime: toolDoneAt, ...base, runId: "agent-run-1", requestExecutionId: "run-1", callId: "call-task", resultPreview: "核对完成" };
  const childBase = { agentId: childId, contextId: "context:sub", timestamp: CREATED_AT, turn: 1, runId: "run-1" };
  const childAnswer = { id: "entry-6", kind: "output", eventType: "model.completed", label: "model.completed", ...childBase };
  const childTool = { id: "entry-7", kind: "tool", eventType: "tool.started", label: "read_file", ...childBase };
  return {
    index: {
      schemaVersion: 1, sessionId, capturedAt: UPDATED_AT,
      agents: [
        { id: agentId, label: "Main Agent" },
        { id: childId, label: "核查结构", parentId: agentId, parentRunId: "run-1" },
      ],
      entries: [captured, thinking, text, answer, call, result, taskCall, taskResult, childAnswer, childTool], warnings: [],
    },
    requests: [{
      id: "context:one", agentId, turn: 1, first: true,
      systemPrompt: "你是科研助手。", toolCount: 1, messageCount: 123456,
      rows: [{ kind: "user", text: "读取结构文件", position: 0 }],
    }, {
      id: "context:sub", agentId: childId, turn: 1, first: true,
      systemPrompt: "子 Agent 提示词。", toolCount: 1, messageCount: 2,
      rows: [{ kind: "user", text: "检查结构", position: 0 }],
    }],
    details: {
      // The request boundary and the system-prompt row open this snapshot; it is
      // the first recorded entry of the context, as `context.captured` is.
      "entry-0": {
        entry: captured,
        value: { assistantMessage: { anthropic_content: [{ type: "text", text: "已读取" }] } },
        context: {
          input: {
            systemPrompt: "你是科研助手。",
            history: [{ role: "user", content: "读取结构文件" }],
            tools: [{ name: "run_shell", description: "Run a shell command." }],
          },
          blocks: [], assembly: {}, state: {},
        },
      },
      "entry-1": {
        entry: answer,
        value: { assistantMessage: { anthropic_content: [{ type: "text", text: "已读取" }] } },
        context: {
          input: {
            systemPrompt: "你是科研助手。",
            history: [{ role: "user", content: "读取结构文件" }],
            tools: [{ name: "run_shell", description: "Run a shell command." }],
          },
          blocks: [], assembly: {}, state: {},
        },
      },
      "entry-2": {
        entry: call,
        value: { trace: { id: "call-1", name: "run_shell", args: { command: "cat a.cif" } } },
        context: {
          input: { systemPrompt: "", history: [], tools: [{ name: "run_shell", description: "Run a shell command." }] },
          blocks: [], assembly: {}, state: {},
        },
      },
      "entry-3": {
        entry: result,
        value: { trace: { id: "call-1", name: "run_shell", output: "lattice" } },
        context: { input: { systemPrompt: "", history: [], tools: [] }, blocks: [], assembly: {}, state: {} },
      },
      "entry-4": {
        entry: taskCall,
        value: { trace: { args: { description: "核查结构", subagent_type: "general" } } },
        context: { input: {}, blocks: [], assembly: {}, state: {} },
      },
      "entry-5": {
        entry: taskResult,
        value: { trace: { details: { summary: { id: childId, status: "completed", finalText: "核对完成" } } } },
        context: { input: {}, blocks: [], assembly: {}, state: {} },
      },
    } as Record<string, unknown>,
  };
}

export function makeSession(over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    approvalMode: "ask",
    createdAt: CREATED_AT,
    id: "session-1",
    modelId: DEFAULT_MODEL.id,
    projectId: DEFAULT_PROJECT.id,
    title: "晶体结构分析",
    updatedAt: UPDATED_AT,
    ...over,
  };
}

/**
 * A Session that has something to read.
 *
 * The task header — the title, the panel entry, the 对话/轨迹 switch — belongs to
 * a conversation with content: an empty Session is the welcome page and draws
 * none of it (#2217). A spec that drives one of those through the header starts
 * from this fixture, so the header is there for the reason a user's would be.
 */
export function makeSessionWithTranscript(over: Partial<SessionRecord> = {}): SessionRecord {
  return makeSession({
    messages: [
      { content: "看一下这个晶体结构", createdAt: CREATED_AT, id: "message-user", role: "user" },
      { content: "晶格常数是 5.43 Å。", createdAt: CREATED_AT, id: "message-assistant", role: "assistant" },
    ],
    ...over,
  });
}

/** The clock every write on a Session moves forward, so a record the fixture
 *  writes reads as newer than the seeded one — and a spec can seed a replay
 *  that is older than the write it must not undo. */
let writeClock = Date.parse(UPDATED_AT);

function newUpdatedAt(): string {
  writeClock += 1000;
  return new Date(writeClock).toISOString();
}

function sse(events: readonly unknown[]): string {
  return events
    .map((event, index) => `id: ${index + 1}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
}

function json(route: Route, status: number, body: unknown): Promise<void> {
  return route.fulfill({
    body: JSON.stringify(body),
    contentType: "application/json",
    status,
  });
}

/**
 * Mark a verdict on a version that has since been replaced as history.
 *
 * The service computes this marker on read rather than storing it, so a review
 * that was current when it was written becomes stale as soon as the artifact
 * has a newer version. The mock does the same from its mutable version
 * catalog; an explicit `stale` (the shape the service would answer with) is
 * kept either way, so a fixture can still describe a stale review directly.
 */
function annotateReviewStaleness(
  reviews: readonly JsonRecord[],
  versionsByArtifact: Record<string, JsonRecord[]>,
  sessionId: string,
): JsonRecord[] {
  const latestVersionByArtifactId = new Map<string, string>();
  for (const review of reviews) {
    const artifactId = String(review.artifactId);
    if (latestVersionByArtifactId.has(artifactId)) continue;
    const versions = (versionsByArtifact[`${sessionId}|${artifactId}`] ?? [])
      .filter((candidate) => candidate.sessionId === sessionId)
      .toSorted((left, right) => Number(left.version) - Number(right.version));
    const latest = versions.at(-1);
    if (latest) latestVersionByArtifactId.set(artifactId, String(latest.id));
  }
  return reviews.map((review) => {
    const latestVersionId = latestVersionByArtifactId.get(String(review.artifactId));
    const stale = review.stale === true
      || Boolean(latestVersionId && latestVersionId !== review.artifactVersionId);
    if (!stale) return review;
    return {
      ...review,
      stale: true,
      ...(latestVersionId === undefined ? {} : { staleSinceVersionId: latestVersionId }),
    };
  });
}

export async function installMockApi(page: Page, options: MockOptions = {}): Promise<Mock> {
  // Seeded before the app's first script runs, which is the only moment the
  // guide's decision is made. A spec that wants the guide passes `guideSeen:
  // false`; the rest get the page without it.
  if (options.guideSeen !== false) {
    await page.addInitScript(
      ([key, value]) => localStorage.setItem(key, value),
      [GUIDE_STORAGE_KEY, "1"] as const,
    );
  }

  const state: MockState = {
    artifacts: [...(options.artifacts ?? [])],
    connectors: [...(options.connectors ?? [])],
    externalEnvironments: structuredClone(options.externalEnvironments ?? []),
    files: [...(options.files ?? [])],
    ...(options.sessionEnvironment !== undefined ? { sessionEnvironment: options.sessionEnvironment } : {}),
    mcpServers: [...(options.mcpServers ?? [])],
    memorySettings: {
      backend: "local",
      enabled: true,
      hasNeo4jPassword: false,
      memoryGraphStatus: "healthy",
      neo4jHttp: "",
      neo4jUser: "",
      ...(options.memorySettings ?? {}),
    },
    memoryHits: structuredClone(options.memory?.hits ?? []),
    models: [...(options.models ?? [DEFAULT_MODEL])],
    overrides: { ...options.overrides },
    projectSettings: {
      effective: { enabledSkillIds: [] },
      overrides: {},
      sources: {},
      ...(options.projectSettings ?? {}),
    },
    projects: [...(options.projects ?? [DEFAULT_PROJECT])],
    providers: structuredClone(options.providers ?? []),
    reviewer: {
      reviews: structuredClone(options.reviewer?.reviews ?? []),
      sessionSettings: structuredClone(options.reviewer?.sessionSettings ?? {}),
      settings: structuredClone(options.reviewer?.settings ?? { enabled: true, feedbackPolicy: "record" }),
      tasks: structuredClone(options.reviewer?.tasks ?? []),
    },
    runners: structuredClone(options.runners ?? []) as JsonRecord[],
    npuSelections: {},
    sandboxNetwork: structuredClone(options.sandboxNetwork ?? { allowedDomains: [], mode: "open" }),
    sessions: [...(options.sessions ?? [])],
    skills: [...(options.skills ?? [])],
    artifactVersions: structuredClone(options.artifactVersions ?? {}),
    jiuwenSwarmSkills: structuredClone(options.jiuwenSwarmSkills ?? []),
    specialists: [...(options.specialists ?? [])],
    uploadRejects: [...(options.uploadRejects ?? [])],
    uploadedArtifacts: {},
    uploadedVersions: {},
    // What a fresh data directory reports: the shipped defaults.
    uploadDelayMs: options.uploadDelayMs ?? 0,
    timeouts: {
      gatewayIdleTimeoutMs: 900_000,
      gatewayTurnTimeoutMs: 0,
      kernelIdleTimeoutMs: 0,
      permissionWaitTimeoutMs: 0,
      runnerExecTimeoutMs: 0,
      ...(options.timeouts ?? {}),
    },
  };
  const calls: RecordedCall[] = [];
  /** The evolution runtime's state, mutable so an install changes what the
   *  status route answers next — the polling client would otherwise undo it. */
  let evolveRuntime: JsonRecord = structuredClone(
    options.evolveStatus ?? { canInitialize: true, state: "ready" },
  );
  /** The runs each Session took, mutable so a retry can answer with the run its
   *  route wrote rather than only what the spec seeded. */
  const evolveRuns: Record<string, EvolveFixture[]> = structuredClone(
    options.evolveRunsBySession ?? {},
  );
  /** Which scripted assistant answer the next message POST gets. */
  let assistantAnswerIndex = 0;

  // One gate for the route `hold` names, resolved by the spec through
  // `release`. Everything else answers immediately.
  let released = false;
  let failOnceUsed = false;
  // How many times each Session's trajectory index has been read, so a spec
  // can hand out one frame per read and watch a live board grow.
  const trajectoryReads = new Map<string, number>();
  let resolveHeld: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    resolveHeld = resolve;
  });

  // Match the API by its path, not by a `**/api/**` glob: that glob also
  // matches Vite's own module URLs (`/src/api/client.ts`), which would make
  // the mock answer the app's source code with a 404.
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    async (route) => {
      const request = route.request();
      const method = request.method();
      const url = new URL(request.url());
      const path = decodeURIComponent(url.pathname);
      const body = request.postData() ?? undefined;
      calls.push({ body, method, path });

      if (
        options.hold !== undefined
        && !released
        && options.hold.method === method
        && (typeof options.hold.path === "string"
          ? options.hold.path === path
          : options.hold.path.test(path))
      ) {
        await held;
      }

      if (
        options.fail !== undefined
        && options.fail.method === method
        && (typeof options.fail.path === "string" ? options.fail.path === path : options.fail.path.test(path))
      ) {
        return json(route, options.fail.status ?? 500, {
          error: options.fail.message ?? "the server refused this write",
        });
      }

      if (
        options.failOnce !== undefined
        && !failOnceUsed
        && options.failOnce.method === method
        && (typeof options.failOnce.path === "string" ? options.failOnce.path === path : options.failOnce.path.test(path))
      ) {
        failOnceUsed = true;
        return json(route, options.failOnce.status ?? 500, {
          error: options.failOnce.message ?? "the server refused this request once",
        });
      }

      if (path === "/api/health") {
        if (options.healthStatus !== undefined && options.healthStatus >= 400) {
          return json(route, options.healthStatus, { error: "control plane unavailable" });
        }
        return json(route, 200, {
          status: "ok",
          workspace: { maxFileBytes: 10 * 1024 * 1024 },
          // The switch on 设置 › 科学记忆 is what the state line beside it
          // reports, so the mock derives the answer from the same state the
          // page writes.
          memoryGraph: state.memorySettings.enabled ? state.memorySettings.memoryGraphStatus : "disabled",
          ...options.healthExtra,
        });
      }

      if (path === "/api/models" && method === "GET") {
        if (options.modelsStatus !== undefined && options.modelsStatus >= 400) {
          return json(route, options.modelsStatus, { error: "token rejected" });
        }
        return json(route, 200, state.models);
      }

      if (path === "/api/settings" && method === "GET") {
        return json(route, 200, {
          effective: { enabledConnectorIds: ["web"], ...state.overrides },
          // The initial default is what the first boot would adopt from the
          // catalog; a spec that needs a different one passes `overrides`.
          overrides: { modelId: state.models[0]?.id, ...state.overrides },
          sources: {},
        });
      }

      if (path === "/api/settings" && method === "PUT") {
        // `PUT` replaces the whole override object, so the mock does too.
        state.overrides = JSON.parse(body ?? "{}") as Record<string, unknown>;
        return json(route, 200, {
          effective: { enabledConnectorIds: ["web"], ...state.overrides },
          overrides: state.overrides,
          sources: {},
        });
      }

      if (path === "/api/settings/idea-tree" && method === "GET") {
        return json(route, 200, options.ideaTreeSettings ?? {
          explorationIntensity: "standard",
          maxDepth: 5,
          maxNodes: 100,
          maxTokens: null,
          scoreDirection: "maximize",
          templateId: "scientific-hypothesis-general/v1",
        });
      }

      if (path === "/api/providers" && method === "GET") {
        return json(route, 200, { presets: [], providers: state.providers });
      }

      if (path === "/api/providers" && method === "POST") {
        const input = JSON.parse(body ?? "{}") as Record<string, unknown>;
        // A save reuses the provider that already answers this endpoint, so
        // the server's own idempotence is part of what this mock reproduces.
        // 测试连接 no longer reaches this route: it probes the draft.
        const existing = state.providers.find(
          (entry) => entry.baseUrl === input.baseUrl && entry.presetId === input.presetId,
        );
        if (existing) return json(route, 200, existing);
        const provider = { ...input, id: `provider-${state.providers.length + 1}` };
        state.providers.push(provider);
        return json(route, 201, provider);
      }

      const providerRoute = /^\/api\/providers\/([^/]+)$/.exec(path);
      if (providerRoute && method === "PUT") {
        const input = JSON.parse(body ?? "{}") as Record<string, unknown>;
        const index = state.providers.findIndex((entry) => entry.id === providerRoute[1]);
        if (index === -1) return json(route, 404, { error: "provider not found" });
        state.providers[index] = { ...state.providers[index], ...input };
        return json(route, 200, state.providers[index]);
      }

      if (path === "/api/providers/preview-models" && method === "POST") {
        return json(route, 200, { models: [] });
      }

      // The draft probe of the add-model form. Like the server it answers with
      // the connectivity result and records no provider or model; the spec
      // asserts that through `mock.calls`.
      if (path === "/api/providers/test-connection" && method === "POST") {
        return json(route, 200, options.modelTest ?? {
          category: "ok",
          latencyMs: 12,
          message: "",
          ok: true,
        });
      }

      const providerModel = /^\/api\/providers\/([^/]+)\/models$/.exec(path);
      if (providerModel && method === "POST") {
        const provider = state.providers.find((entry) => entry.id === providerModel[1]);
        const input = JSON.parse(body ?? "{}") as { model?: string };
        const existing = state.models.find(
          (entry) => entry.providerId === providerModel[1] && entry.model === input.model,
        );
        if (existing) return json(route, 200, existing);
        const profile: ModelRecord = {
          id: `model-${state.models.length + 1}`,
          model: input.model ?? "",
          name: `${provider?.name ?? "自定义网关"} · ${input.model ?? ""}`,
          providerId: providerModel[1],
        };
        state.models.push(profile);
        return json(route, 201, profile);
      }

      const testModel = /^\/api\/models\/([^/]+)\/test$/.exec(path);
      if (testModel && method === "POST") {
        return json(route, 200, options.modelTest ?? {
          category: "ok",
          latencyMs: 12,
          message: "",
          ok: true,
        });
      }

      const modelRecord = /^\/api\/models\/([^/]+)$/.exec(path);
      if (modelRecord && method === "DELETE") {
        const index = state.models.findIndex((profile) => profile.id === modelRecord[1]);
        if (index === -1) return json(route, 404, { error: "model not found" });
        state.models.splice(index, 1);
        return json(route, 200, { deleted: modelRecord[1] });
      }

      if (path === "/api/connectors" && method === "GET") {
        return json(route, 200, state.connectors);
      }

      if (path === "/api/jiuwenswarm/skills" && method === "GET") {
        return json(route, 200, { backend: "jiuwenswarm", skills: state.jiuwenSwarmSkills });
      }
      // One write for a whole page, answering one result per target. The two
      // single-switch routes below are still the paths a row's own switch uses,
      // so a bulk action cannot silently be proved by a per-skill request.
      if (path === "/api/jiuwenswarm/skills-batch" && method === "PUT") {
        const input = JSON.parse(body ?? "{}") as {
          enabled?: boolean;
          targets?: Array<{ name?: string; skillId?: string }>;
        };
        const enabled = input.enabled === true;
        const results = (input.targets ?? []).map((target) => {
          const installed = state.jiuwenSwarmSkills.find((skill) => (
            target.name === undefined ? skill.skillId === target.skillId : skill.name === target.name
          ));
          const name = target.name ?? (installed?.name as string | undefined) ?? target.skillId;
          const refused = name !== undefined
            && (options.skillBatchFailures?.includes(name) === true
              || (target.skillId !== undefined && options.skillBatchFailures?.includes(target.skillId) === true));
          if (!refused && name !== undefined) {
            if (installed) installed.enabled = enabled;
            else if (enabled) state.jiuwenSwarmSkills.push({ skillId: target.skillId ?? name, name, enabled, source: "sciencediscovery", description: "" });
          }
          return {
            ...(target.name === undefined ? {} : { name: target.name }),
            ...(target.skillId === undefined ? {} : { skillId: target.skillId }),
            ...(refused ? { error: "Skill switch failed", ok: false } : { ok: true }),
          };
        });
        return json(route, 200, { enabled, results });
      }
      const namedSkillSwitch = path.match(/^\/api\/jiuwenswarm\/skills\/([^/]+)$/u);
      if (namedSkillSwitch && method === "PUT") {
        const name = decodeURIComponent(namedSkillSwitch[1]!);
        if (options.skillToggleFailures?.includes(name)) return json(route, 502, { error: "Skill switch failed" });
        const installed = state.jiuwenSwarmSkills.find((skill) => skill.name === name);
        if (!installed) return json(route, 404, { error: "Skill not found" });
        const input = JSON.parse(body ?? "{}") as JsonRecord;
        installed.enabled = input.enabled;
        return json(route, 200, { name, enabled: input.enabled });
      }
      const skillSwitch = path.match(/^\/api\/jiuwenswarm\/skills-by-id\/([^/]+)$/u);
      if (skillSwitch && method === "PUT") {
        const skillId = decodeURIComponent(skillSwitch[1]!);
        if (options.skillToggleFailures?.includes(skillId)) return json(route, 502, { error: "Skill switch failed" });
        const input = JSON.parse(body ?? "{}") as JsonRecord;
        const existing = state.jiuwenSwarmSkills.find((skill) => skill.skillId === skillId);
        if (existing) existing.enabled = input.enabled;
        else state.jiuwenSwarmSkills.push({ skillId, name: skillId, enabled: input.enabled, source: "sciencediscovery", description: "" });
        return json(route, 200, { skillId, name: skillId, enabled: input.enabled });
      }

      if (path === "/api/skills" && method === "GET") {
        return json(route, 200, state.skills);
      }

      // The expanded card reads the package's own SKILL.md. The list record
      // carries no body, so the mock composes one from the description: a spec
      // can then assert that the card really opened the file, rather than only
      // that it stopped loading.
      const skillDetail = /^\/api\/skills\/([^/]+)$/.exec(path);
      if (skillDetail && method === "GET") {
        const found = state.skills.find((skill) => skill.id === decodeURIComponent(skillDetail[1]!));
        if (found === undefined) return json(route, 404, { error: "skill not found" });
        return json(route, 200, {
          ...found,
          frontmatter: {},
          instructions: `# ${String(found.name)}\n\n${String(found.description ?? "")}`,
          resources: [],
        });
      }

      const projectSettings = /^\/api\/projects\/([^/]+)\/settings$/.exec(path);
      if (projectSettings) {
        if (method === "GET") return json(route, 200, state.projectSettings);
        if (method === "PUT") {
          const overrides = JSON.parse(body ?? "{}") as JsonRecord;
          state.projectSettings = {
            effective: {
              enabledSkillIds: overrides.enabledSkillIds ?? [],
              skillSelectionMode: overrides.skillSelectionMode,
            },
            overrides,
            sources: {},
          };
          return json(route, 200, state.projectSettings);
        }
      }

      if (path === "/api/specialists" && method === "GET") {
        return json(route, 200, state.specialists);
      }

      if (path === "/api/specialists" && method === "POST") {
        const input = JSON.parse(body ?? "{}") as JsonRecord;
        const specialist = {
          createdAt: CREATED_AT,
          enabled: true,
          id: `specialist-${state.specialists.length + 1}`,
          updatedAt: UPDATED_AT,
          ...input,
        };
        state.specialists.push(specialist);
        return json(route, 201, specialist);
      }

      const specialist = /^\/api\/specialists\/([^/]+)$/.exec(path);
      if (specialist) {
        const index = state.specialists.findIndex((entry) => entry.id === specialist[1]);
        if (index === -1) return json(route, 404, { error: "specialist not found" });
        if (method === "PUT") {
          state.specialists[index] = {
            ...state.specialists[index],
            ...JSON.parse(body ?? "{}"),
            updatedAt: UPDATED_AT,
          };
          return json(route, 200, state.specialists[index]);
        }
        if (method === "DELETE") {
          state.specialists.splice(index, 1);
          return json(route, 200, { deleted: specialist[1] });
        }
      }

      if (path === "/api/mcp/sources" && method === "GET") {
        return json(route, 200, options.mcpSources ?? []);
      }

      if (path === "/api/mcp/servers" && method === "GET") {
        return json(route, 200, state.mcpServers);
      }

      if (path === "/api/mcp/servers" && method === "POST") {
        const input = JSON.parse(body ?? "{}") as JsonRecord;
        const server = {
          id: `mcp-${state.mcpServers.length + 1}`,
          sourceId: `custom-${state.mcpServers.length + 1}`,
          status: input.enabled ? "untested" : "disabled",
          tools: [],
          ...input,
        };
        state.mcpServers.push(server);
        return json(route, 201, server);
      }

      if (path === "/api/mcp/servers/import" && method === "POST") {
        const spec = JSON.parse(body ?? "{}") as { mcpServers: Record<string, JsonRecord> };
        const imported = Object.entries(spec.mcpServers).map(([name, input], index) => ({
          args: [], authMode: "headers", command: "", cwd: "", description: "",
          env: {}, headers: {}, timeoutSeconds: 60, url: "",
          ...input,
          transport: input.transport ?? input.type ?? (input.url ? "http" : "stdio"),
          id: `mcp-${state.mcpServers.length + index + 1}`, sourceId: `custom-${state.mcpServers.length + index + 1}`,
          name, enabled: false, status: "disabled", tools: [],
        }));
        state.mcpServers.push(...imported);
        return json(route, 200, imported);
      }

      const testMcp = /^\/api\/mcp\/servers\/([^/]+)\/test$/.exec(path);
      if (testMcp && method === "POST") {
        const server = state.mcpServers.find((entry) => entry.id === testMcp[1]);
        if (server === undefined) return json(route, 404, { error: "mcp server not found" });
        if (options.mcpTest === "error") {
          server.status = "error";
          server.error = "connection refused";
        } else {
          server.status = server.enabled ? "ready" : "disabled";
          server.error = undefined;
        }
        server.checkedAt = UPDATED_AT;
        return json(route, 200, server);
      }

      const mcpServer = /^\/api\/mcp\/servers\/([^/]+)$/.exec(path);
      if (mcpServer) {
        const index = state.mcpServers.findIndex((entry) => entry.id === mcpServer[1]);
        if (index === -1) return json(route, 404, { error: "mcp server not found" });
        if (method === "PUT") {
          const patch = JSON.parse(body ?? "{}");
          const updated = { ...state.mcpServers[index], ...patch };
          // The product derives readiness from enablement and its latest check.
          if (typeof patch.enabled === "boolean") {
            updated.status = !updated.enabled ? "disabled" : updated.error ? "error" : updated.checkedAt ? "ready" : "untested";
          }
          state.mcpServers[index] = updated;
          return json(route, 200, state.mcpServers[index]);
        }
        if (method === "DELETE") {
          state.mcpServers.splice(index, 1);
          return json(route, 200, { deleted: true });
        }
      }

      if (path === "/api/timeout-settings" && method === "GET") {
        return json(route, 200, state.timeouts);
      }

      if (path === "/api/timeout-settings" && method === "PUT") {
        const next = JSON.parse(body ?? "{}") as Record<string, number>;
        const idle = next.gatewayIdleTimeoutMs ?? 0;
        const turn = next.gatewayTurnTimeoutMs ?? 0;
        // The product's store refuses a finite turn limit below a finite idle
        // limit (`normalizeTimeoutSettings` in services/api/src/store/settings.ts).
        // The mock answers like that store, so a page that skips its own check
        // fails here instead of only in production.
        if (idle > 0 && turn > 0 && turn < idle) {
          return json(route, 400, {
            error: "gatewayTurnTimeoutMs must be greater than or equal to gatewayIdleTimeoutMs when both timeouts are finite",
          });
        }
        state.timeouts = next;
        return json(route, 200, state.timeouts);
      }

      if (path === "/api/sandbox-network-settings" && method === "GET") {
        return json(route, 200, state.sandboxNetwork);
      }

      if (path === "/api/sandbox-network-settings" && method === "PUT") {
        state.sandboxNetwork = JSON.parse(body ?? "{}") as MockState["sandboxNetwork"];
        return json(route, 200, state.sandboxNetwork);
      }

      if (path === "/api/search" && method === "GET") {
        // The route matches names, titles and message bodies; a content hit is
        // still a Session hit and carries the matching line in `snippet`. The
        // fixture filters on what the row would show, including that snippet.
        // It does answer hits for an archived Session and for its artifacts —
        // the `archived` flag exists for a client that marks them — so a
        // fixture proving the page's own rule seeds one and watches it disappear.
        const term = (url.searchParams.get("q") ?? "").trim().toLowerCase();
        const hits = options.search?.results ?? [];
        const results = term === ""
          ? hits
          : hits.filter((hit) => `${String(hit.label ?? "")}\n${String(hit.snippet ?? "")}`.toLowerCase().includes(term));
        const limit = Number(url.searchParams.get("limit") ?? 20);
        const offset = Number(url.searchParams.get("offset") ?? 0);
        return json(route, 200, {
          hasMore: options.search?.hasMore ?? false,
          limit,
          offset,
          results: results.slice(offset, offset + limit),
          total: options.search?.total ?? results.length,
        });
      }

      if (path === "/api/projects" && method === "GET") {
        return json(route, 200, state.projects);
      }

      // The inbox is a Project the server keeps but leaves out of the list; the
      // app asks for it by this route at boot and files standalone Sessions in
      // it, so a mock without it stops the workspace from opening at all.
      if (path === "/api/inbox" && method === "POST") {
        return json(route, 200, INBOX_PROJECT);
      }

      if (path === "/api/projects" && method === "POST") {
        const project: ProjectRecord = {
          createdAt: CREATED_AT,
          id: `project-${state.projects.length + 1}`,
          name: JSON.parse(body ?? "{}").name ?? "默认项目",
          updatedAt: UPDATED_AT,
        };
        state.projects.push(project);
        // The server writes a Project's first Session with it, and that Session
        // is untitled until a message names it. A spec can then tell a row the
        // reader asked for from one a button made.
        const firstSession = makeSession({
          id: `session-${state.sessions.length + 1}`,
          projectId: project.id,
          title: UNTITLED_TITLE,
        });
        state.sessions.push(firstSession);
        return json(route, 201, { firstSession, project });
      }

      const projectSessions = /^\/api\/projects\/([^/]+)\/sessions$/.exec(path);
      if (projectSessions) {
        const projectId = projectSessions[1]!;
        if (method === "GET") {
          return json(route, 200, state.sessions.filter((entry) => entry.projectId === projectId));
        }
        if (method === "POST") {
          const input = JSON.parse(body ?? "{}") as Partial<SessionRecord>;
          const created = makeSession({
            ...input,
            id: `session-${state.sessions.length + 1}`,
            projectId,
            title: input.title ?? UNTITLED_TITLE,
          });
          state.sessions.push(created);
          return json(route, 201, created);
        }
      }

      const trajectoryExport = /^\/api\/sessions\/([^/]+)\/trajectory\/export$/.exec(path);
      if (trajectoryExport && method === "GET") {
        const session = state.sessions.find((entry) => entry.id === trajectoryExport[1]);
        if (!session) return json(route, 404, { error: "Session not found" });
        // The shape the API streams: a trajectory line, one entry line per
        // indexed record and a complete line whose count matches the entries.
        const frames = options.trajectoryFramesBySession?.[session.id];
        const lastRead = Math.max(0, (trajectoryReads.get(session.id) ?? 1) - 1);
        const frame = frames !== undefined && frames.length > 0 ? frames[Math.min(lastRead, frames.length - 1)] : undefined;
        const exportFixture = trajectoryFixture(session.id);
        const index = (frame ?? exportFixture.index) as {
          capturedAt?: string;
          entries?: JsonRecord[];
          untimedEntries?: JsonRecord[];
          historicalEntries?: JsonRecord[];
          [key: string]: unknown;
        };
        const details = options.trajectoryDetailsBySession?.[session.id] ?? exportFixture.details;
        const entries = [...(index.entries ?? []), ...(index.untimedEntries ?? index.historicalEntries ?? [])];
        const records = entries.map((entry) => ({
          type: "entry",
          ...(details[String(entry.id)] ?? { entry, value: null }),
        }));
        const lines = [
          JSON.stringify({ type: "trajectory", ...index }),
          ...records.map((record) => JSON.stringify(record)),
          JSON.stringify({ type: "complete", entries: records.length, capturedAt: index.capturedAt ?? CREATED_AT }),
        ];
        return route.fulfill({
          body: `${lines.join("\n")}\n`,
          headers: {
            "content-disposition": "attachment; filename=trajectory.ndjson",
            "content-type": "application/x-ndjson",
          },
          status: 200,
        });
      }

      const trajectoryIndex = /^\/api\/sessions\/([^/]+)\/trajectory$/.exec(path);
      if (trajectoryIndex && method === "GET") {
        const session = state.sessions.find((entry) => entry.id === trajectoryIndex[1]);
        if (!session) return json(route, 404, { error: "Session not found" });
        const frames = options.trajectoryFramesBySession?.[session.id];
        if (frames !== undefined && frames.length > 0) {
          const read = trajectoryReads.get(session.id) ?? 0;
          trajectoryReads.set(session.id, read + 1);
          return json(route, 200, frames[Math.min(read, frames.length - 1)]);
        }
        return json(route, 200, trajectoryFixture(session.id).index);
      }
      const trajectoryDetail = /^\/api\/sessions\/([^/]+)\/trajectory\/detail$/.exec(path);
      if (trajectoryDetail && method === "GET") {
        const id = new URL(route.request().url()).searchParams.get("id") ?? "";
        const sessionId = trajectoryDetail[1]!;
        const detail = options.trajectoryDetailsBySession?.[sessionId]?.[id]
          ?? trajectoryFixture(sessionId).details[id];
        return detail === undefined
          ? json(route, 404, { error: "Trajectory entry not found" })
          : json(route, 200, detail);
      }
      const trajectoryInputs = /^\/api\/sessions\/([^/]+)\/trajectory\/input-rows$/.exec(path);
      if (trajectoryInputs && method === "GET") {
        const ids = new Set(new URL(route.request().url()).searchParams.getAll("ids").flatMap((value) => value.split(",")));
        const sessionId = trajectoryInputs[1]!;
        const requests = options.trajectoryRequestsBySession?.[sessionId]
          ?? trajectoryFixture(sessionId).requests;
        return json(route, 200, {
          schemaVersion: 1, sessionId,
          requests: requests.filter((request) => ids.has(String(request.id))),
        });
      }

      const sessionMove = /^\/api\/sessions\/([^/]+)\/move$/.exec(path);
      if (sessionMove && method === "POST") {
        const id = sessionMove[1]!;
        const index = state.sessions.findIndex((entry) => entry.id === id);
        if (index === -1) return json(route, 404, { error: "session not found" });
        const input = JSON.parse(body ?? "{}") as { projectId?: string };
        if (!input.projectId) return json(route, 400, { error: "projectId is required" });
        state.sessions[index] = { ...state.sessions[index]!, projectId: input.projectId, updatedAt: newUpdatedAt() };
        return json(route, 200, state.sessions[index]);
      }

      const sessionRoute = /^\/api\/sessions\/([^/]+)$/.exec(path);
      if (sessionRoute) {
        const id = sessionRoute[1]!;
        const index = state.sessions.findIndex((entry) => entry.id === id);
        if (index === -1) return json(route, 404, { error: "session not found" });
        if (method === "GET") {
          return json(route, 200, { ...state.sessions[index], messages: state.sessions[index]!.messages ?? [] });
        }
        if (method === "PATCH") {
          const patch = JSON.parse(body ?? "{}") as Partial<SessionRecord>;
          // Every write on the service stamps `updatedAt`, and the app leans on
          // that to drop an older copy of the record arriving out of order. A
          // mock that left the timestamp alone would let a stale replay look
          // exactly as fresh as the rename it must not undo.
          state.sessions[index] = { ...state.sessions[index]!, ...patch, updatedAt: newUpdatedAt() };
          return json(route, 200, state.sessions[index]);
        }
        if (method === "DELETE") {
          state.sessions.splice(index, 1);
          return json(route, 200, { deleted: id });
        }
      }

      // The conversational configuration surface reads this on every session
      // open, and a failure hides the welcome page behind an error notice
      // (`App.tsx`, `landing`). An empty list is the normal answer for a
      // session that has nothing to confirm.
      const configurationRequests = /^\/api\/sessions\/([^/]+)\/configuration-requests$/.exec(path);
      if (configurationRequests && method === "GET") {
        return json(route, 200, { items: [] });
      }

      const messages = /^\/api\/sessions\/([^/]+)\/messages$/.exec(path);
      if (messages && method === "POST") {
        const session = state.sessions.find((entry) => entry.id === messages[1]);
        if (!session) return json(route, 404, { error: "session not found" });
        const parsedBody = JSON.parse(body ?? "{}") as { content?: string; references?: unknown[] };
        const prompt = parsedBody.content ?? "";
        const scriptedAnswers = options.assistantAnswers;
        const answer = scriptedAnswers !== undefined && scriptedAnswers.length > 0
          ? scriptedAnswers[Math.min(assistantAnswerIndex++, scriptedAnswers.length - 1)]!
          : options.assistantAnswer ?? "晶格常数是 5.43 Å。";
        const userMessage = {
          content: prompt,
          createdAt: CREATED_AT,
          id: "message-user",
          role: "user",
          ...(Array.isArray(parsedBody.references) && parsedBody.references.length > 0
            ? { references: parsedBody.references }
            : {}),
        };
        const assistantMessage = {
          content: answer,
          createdAt: CREATED_AT,
          id: "message-assistant",
          role: "assistant",
        };
        session.messages = [...(session.messages ?? []), userMessage, assistantMessage];
        // The service names a Session from its first message and publishes the
        // rename ahead of the run; the mock does both, so a spec can watch the
        // sidebar row appear with the message.
        const renamed = session.title === UNTITLED_TITLE;
        if (renamed) session.title = prompt.trim().slice(0, 24) || session.title;
        const run = {
          createdAt: CREATED_AT,
          finishedAt: CREATED_AT,
          id: "run-1",
          prompt,
          queueOrder: 0,
          sessionId: session.id,
          status: "running",
        };
        // What the event carries is the Session record, and the service's has no
        // transcript in it: the messages live in their own list. The mock keeps
        // them on the record for its own convenience, so the published copy
        // leaves them behind — an event that carried them would hand the page a
        // second copy of a conversation it is already drawing.
        const published = renamed ? { ...session, messages: undefined } : undefined;
        return route.fulfill({
          body: sse([
            ...(published ? [{ session: published, type: "session.updated" }] : []),
            { run, type: "run.queued" },
            { model: { name: "Qwen Max" }, runId: "run-1", settings: {}, type: "run.started" },
            { responseId: "response-1", turn: 1, type: "assistant.response.started" },
            { delta: answer, responseId: "response-1", turn: 1, type: "assistant.delta" },
            { files: [], message: assistantMessage, type: "run.completed" },
            { run: { ...run, status: "completed" }, status: "completed", type: "run.status" },
          ]),
          contentType: "text/event-stream",
          status: 200,
        });
      }

      const runs = /^\/api\/sessions\/([^/]+)\/runs$/.exec(path);
      if (runs && method === "GET") {
        return json(route, 200, (options.runsBySession?.[runs[1]!] ?? []).map((entry) => entry.run));
      }

      const runEvents = /^\/api\/sessions\/([^/]+)\/runs\/([^/]+)\/events$/.exec(path);
      if (runEvents && method === "GET") {
        const [sessionId, runId] = [runEvents[1]!, runEvents[2]!];
        const entry = (options.runsBySession?.[sessionId] ?? []).find((candidate) => candidate.run.id === runId);
        // One route, two readers: rebuilding a finished run reads it as JSON,
        // and following a run that is still going subscribes to it as a stream.
        // The subscription replays from cursor 0, which is what puts an older
        // `session.updated` in front of a page that has just read a newer one.
        if ((request.headers().accept ?? "").includes("text/event-stream")) {
          return route.fulfill({
            body: sse(entry?.events ?? []),
            contentType: "text/event-stream",
            status: 200,
          });
        }
        return json(route, 200, (entry?.events ?? []).map((event, index) => ({
          createdAt: String(entry?.run.createdAt ?? CREATED_AT),
          event,
          runId,
          sequence: index + 1,
          sessionId,
        })));
      }

      // ── program evolution ──────────────────────────────────────────────────
      if (path === "/api/evolve/status" && method === "GET") {
        return json(route, 200, evolveRuntime);
      }
      if (path === "/api/evolve/init" && method === "POST") {
        evolveRuntime = structuredClone(
          options.evolveInit ?? { canInitialize: true, state: "ready" },
        );
        return json(route, 200, evolveRuntime);
      }
      if (path === "/api/evolve/runs" && method === "GET") {
        const sessionId = url.searchParams.get("sessionId") ?? "";
        return json(route, 200, (evolveRuns[sessionId] ?? []).map((entry) => entry.run));
      }

      const evolveEvents = /^\/api\/evolve\/runs\/([^/]+)\/events$/.exec(path);
      if (evolveEvents && method === "GET") {
        const runId = evolveEvents[1]!;
        const entry = Object.values(evolveRuns)
          .flat()
          .find((candidate) => candidate.run.id === runId);
        // The wire carries whole records — sequence and event — because the
        // client resumes from `sequence`; a bare event body would be read as a
        // record with no event and counted as a torn frame. `after` is the
        // cursor the client folded, so a resume replays only what it missed.
        const after = Number(url.searchParams.get("after") ?? 0);
        const split = options.evolveStreamSplit;
        const records = (entry?.events ?? [])
          .map((event, index) => ({
            createdAt: String(entry?.run.createdAt ?? CREATED_AT),
            event,
            runId,
            sequence: index + 1,
          }))
          .filter((record) => record.sequence > after)
          // A connection that drops mid-log: the first subscription stops at
          // the split, and the next one (`after=split`) carries the rest.
          .filter((record) => split === undefined || after >= split || record.sequence <= split);
        return route.fulfill({
          body: records
            .map((record) => `id: ${record.sequence}\ndata: ${JSON.stringify(record)}\n\n`)
            .join(""),
          contentType: "text/event-stream",
          status: 200,
        });
      }

      const evolveStop = /^\/api\/evolve\/runs\/([^/]+)\/stop$/.exec(path);
      if (evolveStop && method === "POST") {
        // The run's own record is the fixture's, so the stop answers the
        // transport shape the client reads and leaves the record alone.
        return json(route, 200, { runId: evolveStop[1], stopping: true });
      }

      const evolveRetry = /^\/api\/evolve\/runs\/([^/]+)\/retry$/.exec(path);
      if (evolveRetry && method === "POST") {
        const runId = evolveRetry[1]!;
        const entry = Object.values(evolveRuns)
          .flat()
          .find((candidate) => candidate.run.id === runId);
        if (entry === undefined) return json(route, 404, { error: "Run not found" });
        // The server only re-creates a failed search; anything else is a
        // refusal the card shows as "retry failed".
        if (entry.run.status !== "failed") {
          return json(route, 409, { error: "Only a failed search can be retried." });
        }
        if (options.evolveRetryRun !== undefined) {
          const sessionId = String(entry.run.sessionId);
          const retry = structuredClone(options.evolveRetryRun);
          evolveRuns[sessionId] = [...(evolveRuns[sessionId] ?? []), retry];
          return json(route, 201, retry.run);
        }
        entry.run = {
          ...entry.run,
          error: undefined,
          failure: undefined,
          finishedAt: undefined,
          status: "running",
        };
        return json(route, 201, entry.run);
      }

      const evolveCandidate = /^\/api\/evolve\/runs\/([^/]+)\/candidates\/(.+)$/.exec(path);
      if (evolveCandidate && method === "GET") {
        const hash = evolveCandidate[2]!;
        if (options.evolveUnavailableSources?.includes(hash)) {
          return json(route, 404, {
            detail: { code: "candidate_source_unavailable", message: "the candidate source is no longer retained" },
          });
        }
        return json(route, 200, { hash, source: options.evolveSources?.[hash] ?? "" });
      }

      const subagents = /^\/api\/sessions\/([^/]+)\/subagents$/.exec(path);
      if (subagents && method === "GET") {
        return json(route, 200, options.subagentsBySession?.[subagents[1]!] ?? []);
      }

      // The panel reads only the child it is about to show; the roster above
      // stays for callers that need every one.
      const subagent = /^\/api\/sessions\/([^/]+)\/subagents\/([^/]+)$/.exec(path);
      if (subagent && method === "GET") {
        const child = (options.subagentsBySession?.[subagent[1]!] ?? [])
          .find((entry) => entry.id === subagent[2]);
        return child === undefined
          ? json(route, 404, { error: "Subagent not found" })
          : json(route, 200, child);
      }

      const artifacts = /^\/api\/sessions\/([^/]+)\/artifacts$/.exec(path);
      if (artifacts && method === "GET") {
        const registered = state.uploadedArtifacts[artifacts[1]!] ?? [];
        return json(route, 200, [...(options.sessionArtifacts?.[artifacts[1]!] ?? []), ...registered]);
      }

      const outputs = /^\/api\/sessions\/([^/]+)\/artifact-outputs$/.exec(path);
      if (outputs && method === "GET") {
        // The panel reads each Session's list on its own, so a fixture with two
        // Sessions' groups has to say which output belongs to which.
        const perSession = options.artifactsBySession?.[outputs[1]!];
        return json(route, 200, perSession ?? state.artifacts);
      }

      const executions = /^\/api\/sessions\/([^/]+)\/execution-runs$/.exec(path);
      if (executions && method === "GET") {
        return json(route, 200, options.executionRunsBySession?.[executions[1]!] ?? []);
      }

      if (path === "/api/memory/settings" && method === "GET") {
        return json(route, 200, state.memorySettings);
      }

      if (path === "/api/memory/settings" && method === "PUT") {
        const input = JSON.parse(body ?? "{}") as {
          backend?: string;
          enabled?: boolean;
          neo4jHttp?: string;
          neo4jPassword?: string | null;
          neo4jUser?: string;
        };
        // The password is write-only: a string stores one, `null` removes it,
        // and its absence leaves whatever is stored alone.
        if (typeof input.neo4jPassword === "string") state.memorySettings.hasNeo4jPassword = true;
        if (input.neo4jPassword === null) state.memorySettings.hasNeo4jPassword = false;
        if (input.backend !== undefined) state.memorySettings.backend = input.backend;
        if (input.enabled !== undefined) state.memorySettings.enabled = input.enabled;
        if (input.neo4jHttp !== undefined) state.memorySettings.neo4jHttp = input.neo4jHttp;
        if (input.neo4jUser !== undefined) state.memorySettings.neo4jUser = input.neo4jUser;
        return json(route, 200, state.memorySettings);
      }

      if (path === "/api/memory/query/by-node-type" && method === "POST") {
        const request = JSON.parse(body ?? "{}") as { node_types?: string[]; session_id?: string };
        if (!state.memorySettings.enabled) {
          return json(route, 200, { hits: [], total: 0, truncated: false, reason: "memory_graph_disabled" });
        }
        const scope = request.session_id ?? "unscoped";
        const labels = request.node_types ?? [];
        const keys = labels.map((label) => `${scope}|${label}`);
        const matched = keys.filter((key) => options.memory?.pages?.[key] !== undefined);
        if (matched.length > 0) {
          const pages = matched.map((key) => options.memory!.pages![key]!);
          const hits = pages.flatMap((page) => page.hits ?? []);
          const failure = pages.find((page) => page.reason !== undefined);
          const truncated = pages.some((page) => page.truncated === true);
          return json(route, 200, {
            hits,
            total: hits.length,
            truncated,
            ...(failure?.reason === undefined ? {} : { reason: failure.reason }),
          });
        }
        const hits = state.memoryHits;
        return json(route, 200, {
          hits,
          total: hits.length,
          truncated: options.memory?.truncated ?? false,
          ...(options.memory?.reason === undefined ? {} : { reason: options.memory.reason }),
        });
      }

      if (path === "/api/memory/delete/node" && method === "POST") {
        const input = JSON.parse(body ?? "{}") as {
          node_id?: string;
          node_type?: string;
          session_id?: string;
        };
        if (input.node_type !== "Evidence" || typeof input.node_id !== "string") {
          return json(route, 400, { code: "node_type_not_deletable", error: "node_type must be Evidence" });
        }
        if (!state.memorySettings.enabled) {
          return json(route, 409, { code: "memory_graph_disabled", error: "Scientific memory is not enabled" });
        }
        const index = state.memoryHits.findIndex((hit) => hit.label === "Evidence"
          && hit.id === input.node_id
          && (input.session_id === undefined || hit.sessionId === input.session_id));
        if (index < 0) return json(route, 404, { code: "node_not_found", error: "Memory node not found" });
        state.memoryHits.splice(index, 1);
        for (const page of Object.values(options.memory?.pages ?? {})) {
          const pageHits = page.hits ?? [];
          const pageIndex = pageHits.findIndex((hit) => hit.label === "Evidence"
            && hit.id === input.node_id
            && (input.session_id === undefined || hit.sessionId === input.session_id));
          if (pageIndex >= 0) pageHits.splice(pageIndex, 1);
        }
        return json(route, 200, { status: "healthy", deleted: 1 });
      }

      if (path === "/api/memory/query/chain" && method === "POST") {
        const input = JSON.parse(body ?? "{}") as { kind?: string; node_id?: string };
        if (!state.memorySettings.enabled) {
          return json(route, 200, { edges: [], nodes: [], total: 0, truncated: false, reason: "memory_graph_disabled" });
        }
        const answer = options.memory?.chains?.[`${input.node_id ?? ""}|${input.kind ?? ""}`] ?? {};
        // The real chain always includes its source node; a fixture that wants
        // one says so, and the surface filters it out again by id.
        return json(route, 200, {
          edges: [],
          nodes: [],
          total: 0,
          truncated: false,
          ...answer,
        });
      }

      const versions = /^\/api\/sessions\/([^/]+)\/artifacts\/([^/]+)\/versions$/.exec(path);
      if (versions && method === "GET") {
        return json(route, 200, state.uploadedVersions[`${versions[1]}|${versions[2]}`]
          ?? options.artifactVersions?.[`${versions[1]}|${versions[2]}`]
          ?? []);
      }

      const provenance = /^\/api\/sessions\/([^/]+)\/artifact-versions\/([^/]+)\/provenance$/.exec(path);
      if (provenance && method === "GET") {
        const record = options.artifactProvenance?.[provenance[2]!];
        return record === undefined
          ? json(route, 404, { error: "Artifact version not found" })
          : json(route, 200, record);
      }

      const versionContent = /^\/api\/sessions\/([^/]+)\/artifact-versions\/([^/]+)\/content$/.exec(path);
      if (versionContent && method === "GET") {
        return route.fulfill({
          body: options.artifactContents?.[versionContent[2]!] ?? "",
          contentType: "text/plain",
          status: 200,
        });
      }

      const files = /^\/api\/sessions\/([^/]+)\/files$/.exec(path);
      if (files && method === "GET") return json(route, 200, state.files);

      const upload = /^\/api\/sessions\/([^/]+)\/workspace\/upload$/.exec(path);
      if (upload && method === "POST") {
        if (state.uploadDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, state.uploadDelayMs));
        }
        // The filenames live in the multipart framing; reading them back is what
        // lets the result carry the path the server says each file landed on.
        const raw = request.postDataBuffer()?.toString("latin1") ?? "";
        // One match per part, decoded back to UTF-8: the browser writes the
        // filename's bytes as they are, and reading the whole body as latin1 —
        // which is the only way to keep the file bytes intact — would turn
        // 报告.pdf into mojibake on the way out.
        const names = [...raw.matchAll(/name="files"; filename="([^"]*)"/g)]
          .map((match) => Buffer.from(match[1]!, "latin1").toString("utf8"));
        const errors: { error: string; name: string }[] = [];
        const uploaded = names.map((name) => {
          if (state.uploadRejects.includes(name)) {
            errors.push({ error: "refused by the fixture", name });
            return { error: "refused by the fixture", originalName: name, status: "failed" as const };
          }
          const file = { modifiedAt: CREATED_AT, path: name, size: 16 };
          state.files.push(file);
          if (options.uploadsRegisterArtifacts === true) {
            // The service registers the upload as an Artifact when it lands. It
            // has no turn, so `/artifacts` is the only list that holds it —
            // which is exactly what Issue #1659 is about.
            const sessionId = upload[1]!;
            const registered = state.uploadedArtifacts[sessionId]
              ?? (state.uploadedArtifacts[sessionId] = []);
            const artifactId = `uploaded-artifact-${registered.length + 1}`;
            const stamp = newUpdatedAt();
            const projectId = state.sessions.find((session) => session.id === sessionId)?.projectId
              ?? DEFAULT_PROJECT.id;
            const artifact: JsonRecord = {
              createdAt: stamp,
              createdInSessionId: sessionId,
              currentVersion: 1,
              id: artifactId,
              kind: name.toLowerCase().endsWith(".csv") ? "dataset" : "file",
              logicalName: name,
              name,
              origin: "user_upload",
              projectId,
              sessionId,
              updatedAt: stamp,
            };
            const version: JsonRecord = {
              artifactId,
              content: { hash: `sha256:${artifactId}`, size: file.size },
              createdAt: stamp,
              executionRunIds: [],
              id: `${artifactId}-v1`,
              inputArtifactVersionIds: [],
              mediaType: name.toLowerCase().endsWith(".csv") ? "text/csv" : "application/octet-stream",
              projectId,
              sessionId,
              sourcePath: name,
              version: 1,
            };
            registered.push(artifact);
            state.uploadedVersions[`${sessionId}|${artifactId}`] = [version];
          }
          return { originalName: name, path: name, status: "stored" as const };
        });
        return json(route, 200, { errors, uploaded });
      }

      const file = /^\/api\/sessions\/([^/]+)\/file$/.exec(path);
      if (file && method === "GET") {
        const wanted = url.searchParams.get("path") ?? "";
        const forced = options.fileStatusByPath?.[wanted];
        if (forced !== undefined) {
          return json(route, forced, { error: forced === 404 ? "Workspace file not found" : "Workspace file read failed" });
        }
        const entry = options.fileContents?.[wanted];
        const body = typeof entry === "string" ? entry : entry?.body ?? "a,b\n1,2\n";
        const contentType = typeof entry === "string" ? "text/plain" : entry?.contentType ?? "text/plain";
        return route.fulfill({ body, contentType, status: 200 });
      }

      const cancel = /^\/api\/sessions\/([^/]+)\/runs\/([^/]+)\/cancel$/.exec(path);
      if (cancel && method === "POST") return json(route, 200, { cancelled: true });

      /* -- 审查专家 -------------------------------------------------------- */

      if (path === "/api/reviewer-specialist/settings") {
        if (method === "GET") return json(route, 200, state.reviewer.settings);
        if (method === "PUT") {
          // Only the master switch is written; the legacy policy is echoed back
          // unchanged, which is what the page sends it.
          const input = JSON.parse(body ?? "{}") as { enabled?: boolean };
          state.reviewer.settings = {
            ...state.reviewer.settings,
            enabled: input.enabled ?? state.reviewer.settings.enabled,
          };
          return json(route, 200, state.reviewer.settings);
        }
      }

      const reviewerSettings = /^\/api\/sessions\/([^/]+)\/reviewer-specialist\/settings$/.exec(path);
      if (reviewerSettings) {
        const id = reviewerSettings[1]!;
        if (method === "GET") {
          return json(route, 200, state.reviewer.sessionSettings[id]
            ?? { automaticReviewEnabled: true, level: "quick" });
        }
        if (method === "PUT") {
          const input = JSON.parse(body ?? "{}") as JsonRecord;
          state.reviewer.sessionSettings[id] = {
            automaticReviewEnabled: input.automaticReviewEnabled ?? true,
            level: input.level ?? "quick",
          };
          return json(route, 200, state.reviewer.sessionSettings[id]);
        }
      }

      const reviews = /^\/api\/sessions\/([^/]+)\/artifact-reviews$/.exec(path);
      if (reviews && method === "GET") {
        return json(route, 200, annotateReviewStaleness(
          state.reviewer.reviews,
          state.artifactVersions,
          reviews[1]!,
        ));
      }

      const auditTasks = /^\/api\/sessions\/([^/]+)\/reviewer-audit-tasks$/.exec(path);
      if (auditTasks && method === "GET") return json(route, 200, state.reviewer.tasks);

      const requestReview = /^\/api\/sessions\/([^/]+)\/reviewer-specialist\/review$/.exec(path);
      if (requestReview && method === "POST") {
        const { messageId } = JSON.parse(body ?? "{}") as { messageId?: string };
        // The store refuses an existing checkpoint id whose tool call id is not
        // this manual task's; a re-run that reused the id it was pressed on
        // answered 400 in production. The fixture says so too, so the specs
        // cannot keep passing while that bug is back.
        const target = state.sessions.find((entry) => entry.id === requestReview[1]);
        if ((target?.messages as JsonRecord[] | undefined)?.some((message) => message.id === messageId)) {
          return json(route, 400, { error: "Reviewer checkpoint message id is already in use" });
        }
        const task: JsonRecord = {
          artifactVersionIds: [],
          checkpointMessageId: messageId,
          createdAt: UPDATED_AT,
          feedbackPolicy: "record",
          id: `task-manual-${state.reviewer.tasks.length + 1}`,
          inputFingerprint: "manual",
          origin: "manual",
          // The coordinator reads the Session's level for a manual run too.
          reviewLevel: state.reviewer.sessionSettings[requestReview[1]!]?.level ?? "quick",
          sessionId: requestReview[1],
          status: "queued",
          // The coordinator's own identity for a manual run: the checkpoint
          // message id it was given, not the task id.
          toolCallId: `manual-review:${messageId ?? ""}`,
        };
        // The queue answers 202 with the task still queued; the review it
        // produces arrives on a later read, so the next listing carries a
        // finished record and the dialog's poll settles. A spec that needs the
        // in-flight state asks for it instead: the task stays running, and the
        // checkpoint it writes keeps the coordinator's progress so a reopened
        // session draws the same stage line.
        const keepRunning = options.reviewer?.keepRunning === true;
        state.reviewer.tasks = [
          ...state.reviewer.tasks,
          keepRunning ? task : { ...task, finishedAt: UPDATED_AT, status: "completed" },
        ];
        // The coordinator writes the checkpoint message the request named, so
        // the transcript the app reads back carries a card under that id.
        const session = state.sessions.find((entry) => entry.id === requestReview[1]);
        if (session && messageId !== undefined) {
          session.messages = [...(session.messages ?? []), {
            content: "",
            createdAt: UPDATED_AT,
            id: messageId,
            kind: "reviewer_checkpoint",
            reviewerCheckpoint: keepRunning
              ? {
                progress: {
                  artifactCompleted: 0,
                  artifactLogicalName: "report.md",
                  artifactTotal: 1,
                  completed: 0,
                  failed: 0,
                  phase: "preparing",
                  queued: 2,
                  total: 0,
                },
                status: "running",
                toolCallId: task.toolCallId,
              }
              : { status: "completed", toolCallId: task.toolCallId },
            role: "assistant",
          }];
        }
        return json(route, 202, { task });
      }

      const cancelReview = /^\/api\/sessions\/([^/]+)\/reviewer-specialist\/cancel$/.exec(path);
      if (cancelReview && method === "POST") {
        // The service settles what it stops: the task becomes cancelled and the
        // checkpoint it was feeding becomes a failed card. Only a spec holding
        // a review open needs that state, so the default keeps the route inert.
        if (options.reviewer?.keepRunning === true) {
          const sessionId = cancelReview[1]!;
          state.reviewer.tasks = state.reviewer.tasks.map((entry) => (
            entry.sessionId === sessionId && (entry.status === "queued" || entry.status === "running")
              ? { ...entry, errorSummary: "Review cancelled by user", finishedAt: UPDATED_AT, status: "cancelled" }
              : entry
          ));
          const session = state.sessions.find((entry) => entry.id === sessionId);
          if (session !== undefined) {
            session.messages = (session.messages ?? []).map((message) => {
              const record = message as JsonRecord;
              const checkpoint = record.reviewerCheckpoint as JsonRecord | undefined;
              return record.kind === "reviewer_checkpoint" && checkpoint?.status === "running"
                ? {
                  ...record,
                  reviewerCheckpoint: { ...checkpoint, error: "Review cancelled by user", status: "failed" },
                }
                : message;
            });
          }
        }
        return json(route, 200, { cancelled: true });
      }

      /* -- 远程机器 -------------------------------------------------------- */

      if (path === "/api/runners" && method === "GET") return json(route, 200, state.runners);

      if (path === "/api/environment-source-settings" && method === "GET") {
        return json(route, 200, { condaSource: "upstream", pipSource: "upstream" });
      }
      if (path === "/api/environments/default" && method === "GET") {
        return json(route, 200, { environmentId: null });
      }
      if (path === "/api/environments" && method === "GET") {
        return json(route, 200, state.externalEnvironments);
      }
      const sessionSettings = /^\/api\/sessions\/([^/]+)\/settings$/.exec(path);
      if (sessionSettings && method === "GET") {
        return json(route, 200, sessionSettingsDetails({
          effective: { externalEnvironmentId: state.sessionEnvironment },
          overrides: state.sessionEnvironment === undefined ? {} : { externalEnvironmentId: state.sessionEnvironment },
        }));
      }
      const sessionEnvironment = /^\/api\/sessions\/([^/]+)\/environment$/.exec(path);
      if (sessionEnvironment && method === "PUT") {
        const input = await route.request().postDataJSON() as { mode?: string; environmentId?: string };
        state.sessionEnvironment = input.mode === "inherit"
          ? undefined
          : input.mode === "managed" ? null : input.environmentId;
        return json(route, 200, {
          effective: { externalEnvironmentId: state.sessionEnvironment },
          overrides: state.sessionEnvironment === undefined ? {} : { externalEnvironmentId: state.sessionEnvironment },
          sources: {},
        });
      }
      const environmentRead = /^\/api\/runners\/([^/]+)\/(environment-setup|environments|environment-revisions)$/.exec(path);
      if (environmentRead && method === "GET") {
        if (!state.runners.some(runner => runner.id === environmentRead[1])) {
          return json(route, 404, { error: "runner not found" });
        }
        if (environmentRead[2] !== "environment-setup") return json(route, 200, []);
        const component = { action: null, completedAt: null, error: null, message: "Ready", phase: "complete", startedAt: null, state: "ready", updatedAt: "" };
        return json(route, 200, {
          state: "ready", phase: "complete", allowedChannels: [], completedAt: null,
          components: { conda: component, micromamba: component }, error: null,
          managedProvisioner: true, message: "Ready", networkPolicy: "allowed-channels",
          provisioner: "micromamba", provisionerVersion: "2", startedAt: null,
          starterPackages: { python: [], r: [] }, updatedAt: "",
        });
      }

      if (path === "/api/runners/npu" && method === "GET") {
        // The local machine has no connection status to carry its inventory, so
        // its cards and every Runner's selection come from their own read.
        return json(route, 200, {
          local: null,
          selections: state.npuSelections,
          ...(options.npuDevices ?? {}),
        });
      }

      const npuDevices = /^\/api\/runners\/([^/]+)\/npu-devices$/.exec(path);
      if (npuDevices && method === "PUT") {
        const devices = (JSON.parse(body ?? "{}") as { devices?: number[] }).devices ?? [];
        state.npuSelections[npuDevices[1]!] = devices;
        return json(route, 200, { devices, runnerId: npuDevices[1] });
      }

      if (path === "/api/remote-hosts/generate-key" && method === "POST") {
        return json(route, 200, {
          privateKeyPath: "/data/keys/generated_ed25519",
          publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIE2E e2e@this-host",
        });
      }

      if (path === "/api/remote-hosts/ssh-config" && method === "GET") {
        const alias = url.searchParams.get("alias");
        if (alias === null) return json(route, 200, options.sshConfig ?? []);
        const entry = (options.sshConfig ?? []).find((candidate) => candidate.alias === alias);
        if (entry === undefined) return json(route, 404, { error: "ssh_config entry not found" });
        return json(route, 200, entry);
      }

      if (path === "/api/remote-hosts/key-files" && method === "GET") {
        // Metadata only, like the real route: nothing here reads a key's bytes.
        return json(route, 200, {
          directory: url.searchParams.get("path") ?? "/home/me/.ssh",
          entries: [
            { kind: "file", name: "id_ed25519", path: "/home/me/.ssh/id_ed25519" },
            { kind: "file", name: "id_rsa", path: "/home/me/.ssh/id_rsa" },
          ],
          nextOffset: null,
          parentDirectory: "/home/me",
        });
      }

      if (path === "/api/remote-hosts" && method === "POST") {
        const input = JSON.parse(body ?? "{}") as JsonRecord;
        // `id` is how the trust retry addresses the record the first attempt
        // created; without it this registers a new machine.
        const id = typeof input.id === "string" ? input.id : `runner-${state.runners.length + 1}`;
        const previous = state.runners.find((entry) => entry.id === id);
        const trusted = options.hostKey === undefined || input.trustHostKey !== undefined;
        const record: JsonRecord = {
          alias: input.alias ?? previous?.alias,
          connectionKind: input.connectionKind ?? previous?.connectionKind ?? "ssh",
          createdAt: previous?.createdAt ?? CREATED_AT,
          hasPassword: Boolean(input.password) || Boolean(previous?.hasPassword),
          hasPrivateKey: Boolean(input.privateKeyPath) || Boolean(previous?.hasPrivateKey),
          hasToken: Boolean(input.token) || Boolean(previous?.hasToken),
          id,
          runnerCommand: input.runnerCommand ?? previous?.runnerCommand ?? "sciencediscovery-runner",
          // A machine that has not been trusted has not answered, so it cannot
          // claim the platform Runner execution needs.
          status: trusted ? "ready" : "error",
          updatedAt: UPDATED_AT,
          ...(input.endpoint === undefined ? (previous?.endpoint === undefined ? {} : { endpoint: previous.endpoint }) : { endpoint: input.endpoint }),
          ...(input.port === undefined || input.port === null ? (previous?.port === undefined ? {} : { port: previous.port }) : { port: input.port }),
          ...(input.username === undefined ? (previous?.username === undefined ? {} : { username: previous.username }) : { username: input.username }),
          ...(options.hostKey === undefined
            ? (previous?.hostKey === undefined ? {} : { hostKey: previous.hostKey })
            : { hostKey: { ...options.hostKey, trusted } }),
          ...(trusted ? { capabilities: { platform: "Linux" } } : {}),
          runnerStatus: { hostId: id, state: "disconnected" },
        };
        state.runners = [...state.runners.filter((entry) => entry.id !== id), record];
        return json(route, previous === undefined ? 201 : 200, record);
      }

      const trustHostKey = /^\/api\/remote-hosts\/([^/]+)\/trust-host-key$/.exec(path);
      if (trustHostKey && method === "POST") {
        const index = state.runners.findIndex((entry) => entry.id === trustHostKey[1]);
        if (index === -1) return json(route, 404, { error: "remote host not found" });
        const record = state.runners[index]!;
        state.runners[index] = {
          ...record,
          capabilities: { platform: "Linux" },
          hostKey: { ...(record.hostKey ?? options.hostKey ?? {}), trusted: true },
          status: "ready",
        };
        return json(route, 200, state.runners[index]);
      }

      const credentials = /^\/api\/remote-hosts\/([^/]+)\/credentials$/.exec(path);
      if (credentials && method === "PUT") {
        const index = state.runners.findIndex((entry) => entry.id === credentials[1]);
        if (index === -1) return json(route, 404, { error: "remote host not found" });
        const input = JSON.parse(body ?? "{}") as JsonRecord;
        const record = state.runners[index]!;
        state.runners[index] = {
          ...record,
          ...(input.username === undefined ? {} : { username: input.username }),
          ...(input.password === undefined ? {} : { hasPassword: input.password !== null }),
          ...(input.privateKeyPath === undefined ? {} : { hasPrivateKey: input.privateKeyPath !== null }),
          updatedAt: UPDATED_AT,
        };
        // The route answers with a fresh probe, so the card shows the new login
        // working rather than merely stored.
        return json(route, 200, state.runners[index]);
      }

      const remoteHost = /^\/api\/remote-hosts\/([^/]+)$/.exec(path);
      if (remoteHost && method === "DELETE") {
        const id = remoteHost[1]!;
        state.runners = state.runners.filter((entry) => entry.id !== id);
        return json(route, 200, { deleted: id });
      }

      const probe = /^\/api\/runners\/([^/]+)\/probe$/.exec(path);
      if (probe && method === "POST") {
        const record = state.runners.find((entry) => entry.id === probe[1]);
        if (record === undefined) return json(route, 404, { error: "runner not found" });
        if (options.hostKey !== undefined && record.hostKey?.trusted !== true) {
          // The key is a question, not a failure: the record comes back with
          // `trusted: false` and the page asks before trying again.
          const challenged = { ...record, hostKey: { ...options.hostKey, trusted: false }, status: "error" };
          const index = state.runners.findIndex((entry) => entry.id === record.id);
          state.runners[index] = challenged;
          return json(route, 200, challenged);
        }
        return json(route, 200, { ...record, runnerStatus: { hostId: record.id, state: "disconnected" } });
      }

      const connectLog = /^\/api\/runners\/([^/]+)\/connect-log$/.exec(path);
      if (connectLog && method === "GET") {
        return json(route, 200, {
          entries: (options.connectLog ?? []).map((line) => ({ at: UPDATED_AT, line })),
          hostId: connectLog[1],
        });
      }

      const connect = /^\/api\/runners\/([^/]+)\/(?:connect|disconnect)$/.exec(path);
      if (connect && method === "POST") {
        const index = state.runners.findIndex((entry) => entry.id === connect[1]);
        if (index === -1) return json(route, 404, { error: "runner not found" });
        const connecting = path.endsWith("/connect");
        if (connecting && options.connectError !== undefined) {
          return json(route, 500, { error: options.connectError });
        }
        const record = state.runners[index]!;
        state.runners[index] = {
          ...record,
          runnerStatus: {
            hostId: record.id,
            ...(connecting ? { connectedAt: UPDATED_AT, remoteVersion: "0.9.0" } : {}),
            state: connecting ? "ready" : "disconnected",
          },
        };
        return json(route, 200, { connected: connecting });
      }

      const project = /^\/api\/projects\/([^/]+)$/.exec(path);
      if (project) {
        const id = project[1]!;
        const index = state.projects.findIndex((entry) => entry.id === id);
        if (index === -1) return json(route, 404, { error: "project not found" });
        if (method === "PATCH") {
          const patch = JSON.parse(body ?? "{}") as JsonRecord;
          state.projects[index] = { ...state.projects[index]!, ...patch, updatedAt: UPDATED_AT };
          return json(route, 200, state.projects[index]);
        }
        if (method === "DELETE") {
          // The server refuses a delete whose body does not repeat the id; a
          // mock that accepted anything would let a broken client pass.
          const { confirmationId } = JSON.parse(body ?? "{}") as { confirmationId?: string };
          if (confirmationId !== id) {
            return json(route, 400, { error: "Project deletion confirmation does not match the target" });
          }
          state.projects.splice(index, 1);
          // A Project takes its Sessions with it.
          state.sessions = state.sessions.filter((session) => session.projectId !== id);
          return json(route, 200, { deleted: id });
        }
      }

      return json(route, 404, { error: `not mocked: ${method} ${path}` });
  });

  return {
    calls,
    release: () => {
      released = true;
      resolveHeld();
    },
    setEvolveStatus: (status: JsonRecord) => {
      evolveRuntime = structuredClone(status);
    },
    setEvolveRuns: (sessionId: string, fixtures: EvolveFixture[]) => {
      evolveRuns[sessionId] = structuredClone(fixtures);
    },
    state,
  };
}

/**
 * Presses one of the column's row controls, arriving on the row first.
 *
 * The column keeps a row's `+` and `⋯` out of sight until the pointer is on the
 * row or the row holds focus (`opacity: 0` with `pointer-events: none`).
 * Playwright hit-tests a click point before it moves the mouse, so a bare
 * `.click()` is answered by whatever lies under the invisible control — a
 * Session's clock, or the label the 新建项目 `+` belongs to — and retries until
 * it times out. Pointing at the row is part of the gesture here rather than a
 * workaround: it is what a reader does before pressing either control, and the
 * row that reveals a control is the one that contains it.
 */
/**
 * The paired answer `?defaults=1` returns: one measurement per profile on the same
 * revision. A spec mocking `/research-package/preview` answers that shape for the
 * dialog's paired request; a custom file selection keeps a single profile.
 */
export function previewPair(preview: JsonRecord): JsonRecord {
  return { revision: preview.revision,
    necessary: preview, complete: preview,
    completeWithTrajectory: preview, completeWithMemoryGraph: preview,
    completeWithTrajectoryAndMemoryGraph: preview };
}

/** True for the export dialog's paired default-scope preview request. */
export function isPairedPreview(url: URL): boolean {
  return url.pathname.endsWith("/preview") && url.searchParams.get("defaults") === "1";
}

export async function revealAndClick(page: Page, control: Locator): Promise<void> {
  await page.locator(".side-row, .side-label-row").filter({ has: control }).first().hover();
  await control.click();
}
