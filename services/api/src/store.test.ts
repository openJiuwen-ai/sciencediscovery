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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";

import { DatabaseSync } from "node:sqlite";
import { VersionStore, RefStore, workspaceHeadName, withWorkspaceMutation } from "@sciencediscovery/cas";

import type { ArtifactDerivation, ArtifactJob, ComposerReference, Environment, EnvironmentRevision, ExecutionRun, McpInvocation, ModelInvocationUsage, Subagent } from "@sciencediscovery/schema";
import {
  INBOX_PROJECT_NAME,
  UNTITLED_SESSION_TITLE,
  lookupModelCatalog,
  resolveModelFacts,
  reviewerSpecialistSupportsLevel,
  setModelCatalogSnapshot,
} from "@sciencediscovery/schema";
import { ToolOutputStore, toolOutputStoreRoot } from "@sciencediscovery/tools";
import {
  DEFAULT_SUBAGENT_MAX_TURNS,
  DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
} from "@sciencediscovery/orchestration";

import {
  SessionStore,
  SessionStoreHttpError,
  isAwaitingQueueSlot,
  isConsumedRun,
  isDeliveredRun,
  isRunnableQueuedRun,
  isSchedulableRun,
} from "./store.js";
import { listWorkspaceFiles, workspaceFileProvenance } from "./artifacts/index.js";
import { API_TEST_CATALOG_RECORDS, installApiTestModelCatalog } from "./model-catalog.fixture.js";
import { generateSshKeyPair } from "@sciencediscovery/executor";
import { encryptModelApiToken } from "./store/secrets.js";
import { normalizeMemoryGraphSettings } from "./store/settings.js";
import { resolveRunModelFacts } from "./runs/index.js";

test("Runner recovery policy is opt-in, validated and persisted independently of runtime settings", async t => {
  const root = resolve(process.cwd(), ".tmp/r", `recovery-${randomUUID()}`);
  const store = new SessionStore(root); await store.load();
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const project = await store.createProject("Recovery policy");
  const session = await store.createSession(project.id, "Default", {}, {}, { allowUnconfiguredModel: true });
  assert.equal(session.runnerRecovery, undefined);
  const asked = await store.createSession(project.id, "Interactive", {}, { runnerRecovery: "ask" }, { allowUnconfiguredModel: true });
  assert.equal(asked.runnerRecovery, "ask");
  const before = structuredClone(session.settingsOverrides);
  await store.updateSession(session.id, { runnerRecovery: "ask" });
  assert.deepEqual(session.settingsOverrides, before);
  const invalid = JSON.parse('{"runnerRecovery":"automatic"}');
  await assert.rejects(store.updateSession(session.id, invalid), /Invalid Runner recovery policy/);
  await assert.rejects(store.createSession(project.id, "Invalid", {}, invalid, { allowUnconfiguredModel: true }), /Invalid Runner recovery policy/);
  assert.equal(store.getSession(session.id)?.runnerRecovery, "ask", "rejection preserves the saved policy");
  const reopened = new SessionStore(root); await reopened.load();
  t.after(() => reopened.close());
  assert.equal(reopened.getSession(session.id)?.runnerRecovery, "ask");
  assert.equal(reopened.getSession(asked.id)?.runnerRecovery, "ask");
  await reopened.updateSession(session.id, { runnerRecovery: "fail" });
  assert.equal(reopened.getSession(session.id)?.runnerRecovery, "fail");
});

test("CFG connector proposals require a user decision and preserve inherited connectors", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `connector-configuration-${randomUUID()}`);
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionStore(root); await store.load();
  await store.replaceGlobalSettings({ enabledConnectorIds: ["pubmed"] });
  const project = await store.createProject("Configuration test");
  const session = await store.createSession(project.id, "One", {}, {}, { allowUnconfiguredModel: true });
  const other = await store.createSession(project.id, "Two", {}, {}, { allowUnconfiguredModel: true });
  const input = { sessionId: session.id, runId: "user-request:run-1", connectorId: "uniprot", connectorName: "UniProt", reason: "Needed for this task" };
  const request = store.proposeConnectorConfiguration(input);
  assert.equal(store.proposeConnectorConfiguration(input).id, request.id, "repeated tool calls share one pending proposal");
  assert.deepEqual(store.getSessionSettings(session.id).effective.enabledConnectorIds, ["pubmed"], "proposing does not write settings");
  await assert.rejects(store.decideConnectorConfiguration({ sessionId: other.id, requestId: request.id, decision: "apply" }), /not found/);
  await assert.rejects(store.decideConnectorConfiguration({ sessionId: session.id, requestId: request.id, decision: "apply", assertReady: () => { throw new Error("not ready"); } }), /not ready/);
  assert.equal(store.listConnectorConfigurationRequests(session.id)[0]?.state, "awaiting_confirmation");
  const applied = await store.decideConnectorConfiguration({ sessionId: session.id, requestId: request.id, decision: "apply" });
  assert.equal(applied.state, "applied");
  assert.deepEqual(store.getSessionSettings(session.id).effective.enabledConnectorIds, ["pubmed", "uniprot"]);
  assert.deepEqual(store.getSessionSettings(other.id).effective.enabledConnectorIds, ["pubmed"]);
  assert.deepEqual(store.getSessionSettings(session.id).overrides.enabledConnectorIds, ["pubmed", "uniprot"]);
  assert.equal((await store.decideConnectorConfiguration({ sessionId: session.id, requestId: request.id, decision: "apply" })).state, "applied", "repeated decisions are idempotent");
  const reopened = new SessionStore(root); await reopened.load();
  assert.equal(reopened.listConnectorConfigurationRequests(session.id)[0]?.state, "applied", "proposal survives restart");
  assert.deepEqual(reopened.getSessionSettings(session.id).effective.enabledConnectorIds, ["pubmed", "uniprot"]);
  await reopened.updateSession(session.id, { enabledConnectorIds: ["pubmed"] });
  const requestedAgain = reopened.proposeConnectorConfiguration({ ...input, runId: "user-request:2", reason: "USER_REQUESTED_CONNECTOR" });
  assert.notEqual(requestedAgain.id, request.id, "an old applied proposal does not block a new request after the connector is disabled");
  assert.equal(reopened.proposeConnectorConfiguration({ ...input, runId: "user-request:3" }).id, requestedAgain.id,
    "a pending request is reused across repeated user submissions");
  await reopened.deleteProject(project.id, project.id);
  await reopened.whenDeletionsSettle();
  const db = new DatabaseSync(resolve(root, "catalog.sqlite"));
  try {
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM connector_configuration_requests WHERE session_id = ?").get(session.id) as { count: number }).count, 0);
  } finally { db.close(); }
});

test("shutdown drains an in-flight array write before the data directory goes away", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `write-drain-${randomUUID()}`);
  context.after(() => rm(tempRoot, { recursive: true, force: true }));
  const store = new SessionStore(tempRoot); await store.load();
  const project = await store.createProject("Drain test");
  const session = await store.createSession(project.id, "One", {}, {}, { allowUnconfiguredModel: true });
  // Gate the window that actually races teardown - inside the write, between
  // writing the temp file and renaming it - and drive it through a DIRECT
  // writeArray caller, not a mutateArray one. appendMessage now serializes its
  // complete mutation, so call the direct writer explicitly to keep this drain
  // test exercising writers outside the mutating-caller queue.
  const store$ = store as unknown as {
    writeArray(path: string, values: unknown[]): Promise<void>;
    writeArrayFile(path: string, values: unknown[]): Promise<void>;
    whenWritesSettle(timeoutMs?: number): Promise<boolean>;
    arrayMutationQueues: Map<string, Promise<void>>;
  };
  const writeArrayFile = store$.writeArrayFile.bind(store);
  let entered!: () => void;
  const inWrite = new Promise<void>((resolveEntered) => { entered = resolveEntered; });
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  store$.writeArrayFile = async (path, values) => { entered(); await gate; return writeArrayFile(path, values); };
  const pending = store$.writeArray(resolve(tempRoot, "messages", `${session.id}.json`), []);
  await inWrite;
  assert.equal(store$.arrayMutationQueues.size, 0, "a direct caller registers nothing in the mutating-caller queue");
  let settled = false;
  const waiting = store$.whenWritesSettle().then((drained) => { settled = true; return drained; });
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(settled, false, "the drain must not resolve while a write is between its two steps");
  release();
  await pending;
  assert.equal(await waiting, true, "the drain reports a clean wait once the write lands");
  assert.equal(settled, true);
  const leftovers = (await readdir(dirname(resolve(tempRoot, "messages", `${session.id}.json`))))
    .filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(leftovers, [], "the write-temp-then-rename step leaves no temp behind");
});

test("a write that never finishes is reported rather than hanging shutdown", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `write-drain-bound-${randomUUID()}`);
  context.after(() => rm(tempRoot, { recursive: true, force: true }));
  const store = new SessionStore(tempRoot); await store.load();
  const project = await store.createProject("Bound test");
  const session = await store.createSession(project.id, "One", {}, {}, { allowUnconfiguredModel: true });
  const store$ = store as unknown as {
    writeArrayFile(path: string, values: unknown[]): Promise<void>;
    whenWritesSettle(timeoutMs?: number): Promise<boolean>;
  };
  const writeArrayFile = store$.writeArrayFile.bind(store);
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  let entered!: () => void;
  const inWrite = new Promise<void>((resolveEntered) => { entered = resolveEntered; });
  store$.writeArrayFile = async (path, values) => { entered(); await gate; return writeArrayFile(path, values); };
  const pending = store.appendMessage(session.id, "user", "hello");
  await inWrite;
  assert.equal(await store$.whenWritesSettle(20), false, "an unbounded writer must not hold shutdown open");
  release();
  await pending;
});

test("a write that fails during the drain is reported, not rethrown, and leaves no timer armed", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `write-drain-failing-${randomUUID()}`);
  context.after(() => rm(tempRoot, { recursive: true, force: true }));
  const store = new SessionStore(tempRoot); await store.load();
  const project = await store.createProject("Failing write test");
  const session = await store.createSession(project.id, "One", {}, {}, { allowUnconfiguredModel: true });
  const store$ = store as unknown as {
    writeArrayFile(path: string, values: unknown[]): Promise<void>;
    whenWritesSettle(timeoutMs?: number): Promise<boolean>;
  };
  let entered!: () => void;
  const inWrite = new Promise<void>((resolveEntered) => { entered = resolveEntered; });
  store$.writeArrayFile = async () => {
    entered();
    await new Promise((done) => setTimeout(done, 50));
    throw Object.assign(new Error("injected write failure"), { code: "ENOENT" });
  };
  const pending = store.appendMessage(session.id, "user", "boom").catch((error: Error) => error.message);
  await inWrite;
  const startedAt = Date.now();
  // A rejection inside the race would skip the timer cleanup, and the timer is
  // deliberately not unref'd, so a leaked one would hold the process for the
  // whole bound. Resolving well before it is the observable half of that.
  assert.equal(await store$.whenWritesSettle(5_000), true, "the drain reports on a failed write instead of rejecting");
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 2_000, `the drain returned when the write settled (${elapsed}ms), not at the bound`);
  assert.equal(await pending, "injected write failure", "the failure still reaches the write's own caller");
});

test("CFG connector proposal becomes stale after an independent settings change", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `connector-configuration-stale-${randomUUID()}`);
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionStore(root); await store.load();
  const project = await store.createProject("Configuration stale test");
  const session = await store.createSession(project.id, "One", {}, {}, { allowUnconfiguredModel: true });
  const request = store.proposeConnectorConfiguration({ sessionId: session.id, runId: "user-request:run-1", connectorId: "uniprot", connectorName: "UniProt", reason: "Needed" });
  await store.updateSession(session.id, { enabledConnectorIds: ["pubmed"] });
  const decision = await store.decideConnectorConfiguration({ sessionId: session.id, requestId: request.id, decision: "apply" });
  assert.equal(decision.state, "stale");
  assert.deepEqual(store.getSessionSettings(session.id).effective.enabledConnectorIds, ["pubmed"]);
});

test("CFG connector confirmation creates one durable continuation of the source task", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `connector-continuation-${randomUUID()}`);
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionStore(root); await store.load();
  const project = await store.createProject("Configuration continuation");
  const session = await store.createSession(project.id, "Task", {}, {}, { allowUnconfiguredModel: true });
  const source = await store.createSessionRun({ sessionId: session.id, prompt: "Search PubMed and summarize", settingsSnapshot: store.resolveRuntimeSettings(session.id).effective, uiLocale: "zh-CN" });
  await store.updateSessionRunStatus(session.id, source.id, "interrupted");
  const request = store.proposeConnectorConfiguration({ sessionId: session.id, runId: source.id,
    connectorId: "pubmed", connectorName: "PubMed", reason: "CONNECTOR_REQUIRED_FOR_TASK" });
  await store.decideConnectorConfiguration({ sessionId: session.id, requestId: request.id, decision: "apply" });
  const [first, repeated] = await Promise.all([
    store.ensureConnectorContinuationRun({ sessionId: session.id, requestId: request.id }),
    store.ensureConnectorContinuationRun({ sessionId: session.id, requestId: request.id }),
  ]);
  assert.equal(first?.id, repeated?.id);
  assert.equal(first?.configurationContinuation?.sourceRunId, source.id);
  assert.equal(first?.uiLocale, "zh-CN", "the continuation keeps the source run's interface locale");
  assert.deepEqual(first?.settingsSnapshot.enabledConnectorIds,
    [...new Set([...source.settingsSnapshot.enabledConnectorIds, "pubmed"])],
    "the continuation retains the frozen source connectors and adds only the approved one");
  assert.equal((await store.listSessionRuns(session.id)).length, 2);
  const reopened = new SessionStore(root); await reopened.load();
  const afterRestart = await reopened.ensureConnectorContinuationRun({ sessionId: session.id, requestId: request.id });
  assert.equal(afterRestart?.id, first?.id);
  assert.equal((await reopened.listSessionRuns(session.id)).length, 2);
});

test("#3170 CFG connector confirmation copies the source run's model call policy onto the continuation", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `connector-continuation-policy-${randomUUID()}`);
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionStore(root); await store.load();
  const project = await store.createProject("Configuration continuation policy");
  const session = await store.createSession(project.id, "Task", {}, {}, { allowUnconfiguredModel: true });
  // The rollout pinned its resend budget; a continuation that reverted to the
  // deployment default would resend a turn the caller asked not to resend.
  const source = await store.createSessionRun({ sessionId: session.id, prompt: "Search PubMed and summarize",
    settingsSnapshot: store.resolveRuntimeSettings(session.id).effective, modelCallPolicy: { modelRequestRetries: 0, disableAuxiliaryCalls: true } });
  await store.updateSessionRunStatus(session.id, source.id, "interrupted");
  const request = store.proposeConnectorConfiguration({ sessionId: session.id, runId: source.id,
    connectorId: "pubmed", connectorName: "PubMed", reason: "CONNECTOR_REQUIRED_FOR_TASK" });
  await store.decideConnectorConfiguration({ sessionId: session.id, requestId: request.id, decision: "apply" });
  const continuation = await store.ensureConnectorContinuationRun({ sessionId: session.id, requestId: request.id });
  assert.deepEqual(continuation?.modelCallPolicy, { modelRequestRetries: 0, disableAuxiliaryCalls: true },
    "the continuation keeps the policy the source run pinned");
  assert.notEqual(continuation?.modelCallPolicy, source.modelCallPolicy, "the policy is cloned, not shared with the source run");
});

test("CFG checkpoint resumes the same run after approval, including after restart", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `connector-pause-${randomUUID()}`);
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionStore(root); await store.load();
  const project = await store.createProject("Configuration pause");
  const session = await store.createSession(project.id, "Task", {}, {}, { allowUnconfiguredModel: true });
  const run = await store.createSessionRun({ sessionId: session.id, prompt: "Search PubMed", settingsSnapshot: store.resolveRuntimeSettings(session.id).effective });
  const request = store.proposeConnectorConfiguration({ sessionId: session.id, runId: run.id,
    connectorId: "pubmed", connectorName: "PubMed", reason: "CONNECTOR_REQUIRED_FOR_TASK" });
  await store.updateSessionRun(session.id, run.id, { status: "blocked", configurationWait: true, configurationCheckpoint: {
    requestId: request.id, history: [{ role: "user", content: "Search PubMed" },
      { role: "tool", name: "propose_connector_enable", content: "pending" }],
    stopGeneration: store.notifications.generation(session.id), committedAt: new Date().toISOString(),
  } });
  await store.decideConnectorConfiguration({ sessionId: session.id, requestId: request.id, decision: "apply" });
  const reopened = new SessionStore(root); await reopened.load();
  const first = await reopened.ensureConnectorContinuationRun({ sessionId: session.id, requestId: request.id });
  const repeated = await reopened.ensureConnectorContinuationRun({ sessionId: session.id, requestId: request.id });
  assert.equal(first?.id, run.id);
  assert.equal(repeated?.id, run.id);
  assert.equal(first?.status, "queued");
  assert.equal(first?.configurationWait, false);
  assert.equal(first?.configurationResume?.decision, "apply");
  assert.equal(first?.settingsSnapshot.enabledConnectorIds.includes("pubmed"), true);
  assert.equal((await reopened.listSessionRuns(session.id)).length, 1);
  assert.equal((await reopened.readMessages(session.id)).filter((message) => message.kind === "configuration_notice").length, 1);
});

test("CFG refusal resumes the paused run without enabling its connector", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `connector-refusal-${randomUUID()}`);
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionStore(root); await store.load();
  const project = await store.createProject("Configuration refusal");
  const session = await store.createSession(project.id, "Task", {}, {}, { allowUnconfiguredModel: true });
  const run = await store.createSessionRun({ sessionId: session.id, prompt: "Search PubMed", settingsSnapshot: store.resolveRuntimeSettings(session.id).effective });
  const request = store.proposeConnectorConfiguration({ sessionId: session.id, runId: run.id,
    connectorId: "pubmed", connectorName: "PubMed", reason: "CONNECTOR_REQUIRED_FOR_TASK" });
  await store.updateSessionRun(session.id, run.id, { status: "blocked", configurationWait: true, configurationCheckpoint: {
    requestId: request.id, history: [{ role: "user", content: "Search PubMed" }],
    stopGeneration: store.notifications.generation(session.id), committedAt: new Date().toISOString(),
  } });
  await store.decideConnectorConfiguration({ sessionId: session.id, requestId: request.id, decision: "dismiss" });
  const resumed = await store.ensureConnectorContinuationRun({ sessionId: session.id, requestId: request.id });
  assert.equal(resumed?.id, run.id);
  assert.equal(resumed?.configurationResume?.decision, "dismiss");
  assert.equal(resumed?.settingsSnapshot.enabledConnectorIds.includes("pubmed"), false);
  assert.equal((await store.listSessionRuns(session.id)).length, 1);
});

test("CFG automatic application needs separate opt-in and a reviewed connector", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `connector-auto-policy-${randomUUID()}`);
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionStore(root); await store.load();
  const project = await store.createProject("Automatic configuration");
  const session = await store.createSession(project.id, "Task", {}, { approvalMode: "always_allow" }, { allowUnconfiguredModel: true });
  const manual = store.proposeConnectorConfiguration({ sessionId: session.id, runId: "user-request:run-a", connectorId: "pubmed", connectorName: "PubMed", reason: "Needed" });
  assert.equal(manual.autoApplyAt, undefined, "always_allow must not authorize configuration");
  await store.updateSession(session.id, { autoApplyLowRiskConfiguration: true });
  const reviewed = store.proposeConnectorConfiguration({ sessionId: session.id, runId: "user-request:run-b", connectorId: "uniprot", connectorName: "UniProt", reason: "Needed" });
  assert.equal(reviewed.autoApplyAt, undefined, "unreviewed connector remains manual");
  await store.decideConnectorConfiguration({ sessionId: session.id, requestId: manual.id, decision: "dismiss" });
  const timed = store.proposeConnectorConfiguration({ sessionId: session.id, runId: "user-request:run-c", connectorId: "pubmed", connectorName: "PubMed", reason: "Needed" });
  assert.ok(timed.autoApplyAt);
  await assert.rejects(store.decideConnectorConfiguration({ sessionId: session.id, requestId: timed.id, decision: "apply", source: "auto" }), /not authorized or not due/);
  await store.updateSession(session.id, { autoApplyLowRiskConfiguration: false });
  assert.equal(store.getConnectorConfigurationRequest(session.id, timed.id)?.autoApplyAt, undefined);
});

test("CFG Stop invalidates a pending task configuration before it can auto-apply", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `connector-stop-${randomUUID()}`);
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionStore(root); await store.load();
  const project = await store.createProject("Stopped configuration task");
  const session = await store.createSession(project.id, "Task", {}, { autoApplyLowRiskConfiguration: true }, { allowUnconfiguredModel: true });
  const request = store.proposeConnectorConfiguration({ sessionId: session.id, runId: "run-before-stop",
    connectorId: "pubmed", connectorName: "PubMed", reason: "Needed" });
  assert.ok(request.autoApplyAt);
  store.notifications.stop(session.id);
  store.invalidateConnectorConfigurationRequestsForStop(session.id);
  assert.equal(store.getConnectorConfigurationRequest(session.id, request.id)?.state, "stale");
  assert.equal(store.getConnectorConfigurationRequest(session.id, request.id)?.autoApplyAt, undefined);
  assert.equal((await store.decideConnectorConfiguration({ sessionId: session.id, requestId: request.id, decision: "apply", source: "auto" })).state, "stale");
  assert.deepEqual(store.getSessionSettings(session.id).effective.enabledConnectorIds.includes("pubmed"), false);
});

interface PersistedCatalog {
  environmentSourceSettings?: { condaSource: string; pipSource: string };
  globalSettings: Record<string, unknown>;
  models: Array<Record<string, unknown>>;
  permissionEpochs: Array<{ id: string; networkPolicy: string }>;
  projects: Array<{ id: string; name: string; settingsOverrides: Record<string, unknown> }>;
  providers?: Array<Record<string, unknown>>;
  reviewerSpecialistEnabled?: boolean;
  reviewerSpecialistFeedbackPolicy?: string;
  reviewerSpecialistLevel?: string;
  reviewerSpecialistDefaultOnMigrated?: boolean;
  subagents: Array<Record<string, unknown>>;
  sessions: Array<{
    approvalMode: "always_allow" | "ask_for_dangerous" | "auto";
    id: string;
    modelId?: string;
    permissionEpochId: string;
    reviewerAutomaticReviewEnabled?: boolean;
    reviewerSpecialistLevel?: string;
    reviewModelId?: string;
    settingsOverrides: Record<string, unknown>;
    title: string;
  }>;
  webConnectorMigrated?: boolean;
  workspaceFileRecords: Array<Record<string, unknown>>;
  workspaceFileRevisions: Array<Record<string, unknown>>;
}

test("remote environment audit revisions never replace the local catalog or disappear on refresh", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `remote-env-catalog-${Date.now()}-${process.pid}`);
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const local = { id: "starter-python", currentRevisionId: "rev-local" } as Environment;
  const remote = { id: "starter-python", currentRevisionId: "rev-remote" } as Environment;
  const revision = (id: string) => ({ id, environmentId: "starter-python" }) as EnvironmentRevision;
  await store.replaceScientificEnvironmentCatalog([local], [revision("rev-local")]);
  await store.replaceScientificEnvironmentCatalog([remote], [revision("rev-remote")], "runner-remote");
  assert.deepEqual(store.listEnvironments(), [local]);
  assert.ok(store.listEnvironmentRevisions().some((entry) => entry.id === "rev-remote"));
  await store.replaceScientificEnvironmentCatalog([local], [revision("rev-local-next")]);
  for (const id of ["rev-local", "rev-local-next", "rev-remote"]) {
    assert.ok(store.listEnvironmentRevisions().some((entry) => entry.id === id));
  }
});

test("default external environment only accepts external records and clears when it disappears", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `default-external-${Date.now()}-${process.pid}`);
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const now = new Date().toISOString();
  const managed = { createdAt: now, currentRevisionId: "rev-local", id: "starter-python", kind: "starter", language: "python", name: "base", updatedAt: now } as Environment;
  const external = {
    createdAt: now, currentRevisionId: "external-rev-1", id: "external-1", kind: "external",
    language: "python", name: "sci", status: "ready", updatedAt: now,
  } as Environment;
  await store.replaceScientificEnvironmentCatalog([managed, external], []);

  await store.setDefaultExternalEnvironmentId("external-1");
  assert.equal(store.getDefaultExternalEnvironmentId(), "external-1");
  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.equal(reopened.getDefaultExternalEnvironmentId(), "external-1", "the default survives a restart");
  await assert.rejects(
    () => store.setDefaultExternalEnvironmentId("starter-python"),
    /must be an external environment/,
  );

  await store.replaceScientificEnvironmentCatalog([managed], []);
  assert.equal(store.getDefaultExternalEnvironmentId(), undefined, "a removed environment cannot stay the default");
});

test("server-generated Artifacts reject non-server versions with the same logical name", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `server-artifact-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  store.setAvailableSkillIds([]);
  await store.load();
  const project = await store.createProject("Server Artifact boundary");
  const session = await store.createSession(
    project.id,
    "Protected score",
    {},
    {},
    { allowUnconfiguredModel: true },
  );
  const logicalName = "idea-tree/tree-1/1.1/execution/server-score/pms-score.json";
  const authoritative = await store.createArtifactVersion({
    content: { hash: "a".repeat(64), size: 10 },
    kind: "json",
    logicalName,
    mediaType: "application/json",
    origin: "server_generated",
    sessionId: session.id,
  });

  await assert.rejects(
    store.createArtifactVersion({
      content: { hash: "b".repeat(64), size: 11 },
      kind: "json",
      logicalName,
      mediaType: "application/json",
      origin: "llm_declared",
      sessionId: session.id,
    }),
    /Server-generated Artifacts accept new versions only from a server-generated writer/u,
  );
  assert.equal(store.getArtifact(session.id, authoritative.artifact.id)?.currentVersion, 1);
  assert.equal(store.listArtifactVersions(session.id, authoritative.artifact.id).length, 1);

  const serverUpdate = await store.createArtifactVersion({
    content: { hash: "c".repeat(64), size: 12 },
    kind: "json",
    logicalName,
    mediaType: "application/json",
    origin: "server_generated",
    sessionId: session.id,
  });
  assert.equal(serverUpdate.version.version, 2);
});

interface PersistedArtifactCatalogRow {
  artifactVersions: Array<Record<string, unknown> & { artifactId: string }>;
  artifacts: Array<{ currentVersion: number; id: string }>;
}

/** Rewrite the persisted catalog row while no SessionStore holds it. */
function editPersistedArtifactCatalog(root: string, edit: (catalog: PersistedArtifactCatalogRow) => void): void {
  const database = new DatabaseSync(resolve(root, "catalog.sqlite"));
  try {
    const row = database.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string };
    const catalog = JSON.parse(row.json) as PersistedArtifactCatalogRow;
    edit(catalog);
    database.prepare("UPDATE catalog_state SET json = ? WHERE id = 1").run(JSON.stringify(catalog));
  } finally {
    database.close();
  }
}

test("Artifact versions are numbered above the stored versions, not from a stale currentVersion pointer", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `artifact-version-allocation-${Date.now()}-${process.pid}`);
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Artifact version allocation");
  const session = await store.createSession(project.id, "Version numbers", {}, {}, { allowUnconfiguredModel: true });
  const allocate = (hash: string, size: number) => store.createArtifactVersion({
    content: { hash: hash.repeat(64), size },
    kind: "dataset",
    logicalName: "counts.csv",
    mediaType: "text/csv",
    sessionId: session.id,
  });
  const first = await allocate("a", 1);
  const second = await allocate("b", 2);
  assert.deepEqual([first.version.version, second.version.version], [1, 2]);

  // #1300: a pointer that fell behind the versions on disk used to hand out a
  // number that already existed.
  editPersistedArtifactCatalog(tempRoot, (catalog) => {
    catalog.artifacts.find((artifact) => artifact.id === first.artifact.id)!.currentVersion = 0;
  });

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  // #1300: the load also lifts a pointer that lagged, so publishing an edit of
  // the newest version is no longer rejected as a stale base.
  assert.equal(reopened.getArtifact(session.id, first.artifact.id)?.currentVersion, 2);
  const third = await reopened.createArtifactVersion({
    artifactId: first.artifact.id,
    baseVersionId: second.version.id,
    content: { hash: "c".repeat(64), size: 3 },
    kind: "dataset",
    logicalName: "counts.csv",
    mediaType: "text/csv",
    sessionId: session.id,
  });
  assert.equal(third.version.version, 3);
  assert.deepEqual(reopened.listArtifactVersions(session.id, first.artifact.id).map((version) => version.version), [1, 2, 3]);
});

test("an explicit republish of the newest body returns that version instead of a duplicate", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `artifact-unchanged-republish-${Date.now()}-${process.pid}`);
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Unchanged republish");
  const session = await store.createSession(project.id, "Report", {}, {}, { allowUnconfiguredModel: true });
  const firstBody = { hash: "a".repeat(64), size: 42 };
  const first = await store.createArtifactVersion({
    content: firstBody,
    kind: "markdown",
    logicalName: "README.md",
    mediaType: "text/markdown",
    sessionId: session.id,
  });
  const publishedAt = first.artifact.updatedAt;

  // #1317: the model republished a document after a verification pass that
  // changed nothing, and the old behaviour appended v2 with the same bytes.
  const unchanged = await store.createArtifactVersion({
    artifactId: first.artifact.id,
    baseVersionId: first.version.id,
    content: firstBody,
    kind: "markdown",
    logicalName: "README.md",
    mediaType: "text/markdown",
    sessionId: session.id,
  });
  assert.equal(unchanged.version.id, first.version.id, "the existing newest version is returned");
  assert.equal(unchanged.version.version, 1);
  assert.equal(unchanged.artifact.currentVersion, 1);
  assert.equal(unchanged.artifact.updatedAt, publishedAt, "a no-op publish must not reorder the Project");
  assert.equal(store.getArtifact(session.id, first.artifact.id)?.updatedAt, publishedAt);
  assert.deepEqual(store.listArtifactVersions(session.id, first.artifact.id).map((version) => version.version), [1]);

  // The no-op must not bypass the guards that ran before it: a kind change and a
  // non-server writer on a server-generated Artifact are still rejected.
  await assert.rejects(store.createArtifactVersion({
    artifactId: first.artifact.id,
    baseVersionId: first.version.id,
    content: firstBody,
    kind: "dataset",
    logicalName: "README.md",
    mediaType: "text/markdown",
    sessionId: session.id,
  }), /Artifact kind cannot change across versions/);
  const generated = await store.createArtifactVersion({
    content: { hash: "c".repeat(64), size: 44 },
    kind: "json",
    logicalName: "server.json",
    mediaType: "application/json",
    origin: "server_generated",
    sessionId: session.id,
  });
  await assert.rejects(store.createArtifactVersion({
    artifactId: generated.artifact.id,
    baseVersionId: generated.version.id,
    content: generated.version.content,
    kind: "json",
    logicalName: "server.json",
    mediaType: "application/json",
    sessionId: session.id,
  }), /Server-generated Artifacts accept new versions only from a server-generated writer/);

  // Different bytes still create the next version.
  const changed = await store.createArtifactVersion({
    artifactId: first.artifact.id,
    baseVersionId: first.version.id,
    content: { hash: "b".repeat(64), size: 43 },
    kind: "markdown",
    logicalName: "README.md",
    mediaType: "text/markdown",
    sessionId: session.id,
  });
  assert.equal(changed.version.version, 2);

  // Republishing the new body is again a no-op, not v3.
  const unchangedAgain = await store.createArtifactVersion({
    artifactId: first.artifact.id,
    baseVersionId: changed.version.id,
    content: { hash: "b".repeat(64), size: 43 },
    kind: "markdown",
    logicalName: "README.md",
    mediaType: "text/markdown",
    sessionId: session.id,
  });
  assert.equal(unchangedAgain.version.id, changed.version.id);
  assert.deepEqual(store.listArtifactVersions(session.id, first.artifact.id).map((version) => version.version), [1, 2]);

  // A caller that really wants a new number can ask for one.
  const forced = await store.createArtifactVersion({
    artifactId: first.artifact.id,
    baseVersionId: changed.version.id,
    content: { hash: "b".repeat(64), size: 43 },
    forceNewVersion: true,
    kind: "markdown",
    logicalName: "README.md",
    mediaType: "text/markdown",
    sessionId: session.id,
  });
  assert.equal(forced.version.version, 3);

  // mediaType is part of the comparison: the same bytes under a different media
  // type are a new representation, not a duplicate.
  const retyped = await store.createArtifactVersion({
    artifactId: first.artifact.id,
    baseVersionId: forced.version.id,
    content: { hash: "b".repeat(64), size: 43 },
    kind: "markdown",
    logicalName: "README.md",
    mediaType: "text/plain",
    sessionId: session.id,
  });
  assert.equal(retyped.version.version, 4);

  // The two no-ops were never persisted as versions.
  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.deepEqual(reopened.listArtifactVersions(session.id, first.artifact.id).map((version) => version.version), [1, 2, 3, 4]);
});

test("a path-only re-declaration in the Artifact's own Session is a no-op when the body is unchanged", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `artifact-path-only-declaration-${Date.now()}-${process.pid}`);
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Path-only declaration");
  const session = await store.createSession(project.id, "Report", {}, {}, { allowUnconfiguredModel: true });
  const body = { hash: "a".repeat(64), size: 42 };
  const chips: ComposerReference[] = [{ id: "evidence-1", kind: "evidence", label: "evidence1" }];
  // `declare_artifact` without artifact_id/base_version_id: the store resolves
  // the Artifact from the logical name, so `explicit` stays undefined.
  const write = (content: { hash: string; size: number }, extra: { forceNewVersion?: boolean; origin?: "llm_declared" | "user_upload"; references?: ComposerReference[] } = {}) =>
    store.createArtifactVersion({
      content,
      kind: "markdown",
      logicalName: "report.md",
      mediaType: "text/markdown",
      sessionId: session.id,
      sourcePath: "report.md",
      ...extra,
    });

  const first = await write(body, { references: chips });
  assert.equal(first.version.version, 1);
  assert.equal(first.version.baseVersionId, undefined, "the first version of a chain has no parent");
  assert.deepEqual(first.version.references, chips);
  const publishedAt = first.artifact.updatedAt;

  // #1660: an unchanged re-declaration in the Artifact's own Session used to
  // append v2 with the same bytes, no parent, and a bumped currentVersion.
  const unchanged = await write(body);
  assert.equal(unchanged.version.id, first.version.id, "the newest version is returned instead of a duplicate");
  assert.equal(unchanged.version.version, 1);
  assert.deepEqual(unchanged.version.references, chips, "a no-op keeps the version's chip references");
  assert.equal(unchanged.artifact.currentVersion, 1);
  assert.equal(unchanged.artifact.updatedAt, publishedAt, "a no-op re-declaration must not reorder the Project");
  assert.equal(store.getProjectArtifact(project.id, first.artifact.id)?.currentVersion, 1);
  assert.equal(store.getProjectArtifact(project.id, first.artifact.id)?.updatedAt, publishedAt);
  assert.deepEqual(store.listArtifactVersions(session.id, first.artifact.id).map((version) => version.version), [1]);

  // A changed body continues the chain: v2 records v1 as its parent. The parent
  // is lineage, not an input — this write never read v1 — so it must not appear
  // in inputArtifactVersionIds, which branch copies turn into `input` edges.
  const changed = await write({ hash: "b".repeat(64), size: 43 });
  assert.equal(changed.version.version, 2);
  assert.equal(changed.version.baseVersionId, first.version.id);
  assert.deepEqual(changed.version.inputArtifactVersionIds, []);
  assert.deepEqual(changed.version.references, chips, "the recorded parent supplies the chip references");
  assert.equal(changed.artifact.currentVersion, 2);
  assert.equal(changed.version.sessionId, session.id);

  // Re-declaring the new body is again a no-op, not v3.
  const unchangedAgain = await write({ hash: "b".repeat(64), size: 43 });
  assert.equal(unchangedAgain.version.id, changed.version.id);
  assert.equal(unchangedAgain.artifact.currentVersion, 2);

  // #1317 stays as it was for an explicit republish: same bytes are a no-op.
  const explicitUnchanged = await store.createArtifactVersion({
    artifactId: first.artifact.id,
    baseVersionId: changed.version.id,
    content: { hash: "b".repeat(64), size: 43 },
    kind: "markdown",
    logicalName: "report.md",
    mediaType: "text/markdown",
    sessionId: session.id,
  });
  assert.equal(explicitUnchanged.version.id, changed.version.id);

  // forceNewVersion remains the opt-out for a path-only declaration, and the
  // forced version still records the chain it continues.
  const forced = await write({ hash: "b".repeat(64), size: 43 }, { forceNewVersion: true });
  assert.equal(forced.version.version, 3);
  assert.equal(forced.version.baseVersionId, changed.version.id);
  assert.deepEqual(forced.version.inputArtifactVersionIds, []);

  // A path-only upload is never collapsed into a no-op — the comparison above is
  // scoped to `llm_declared` — but it does record the parent it continues.
  const uploaded = await write({ hash: "b".repeat(64), size: 43 }, { origin: "user_upload" });
  assert.equal(uploaded.version.version, 4);
  assert.equal(uploaded.version.baseVersionId, forced.version.id);
  assert.deepEqual(uploaded.version.inputArtifactVersionIds, []);

  // None of the no-ops were persisted as versions.
  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  const versions = reopened.listArtifactVersions(session.id, first.artifact.id);
  assert.deepEqual(versions.map((version) => version.version), [1, 2, 3, 4]);
  assert.deepEqual(versions.map((version) => version.baseVersionId), [undefined, first.version.id, changed.version.id, forced.version.id]);
  assert.deepEqual(versions.map((version) => version.inputArtifactVersionIds), [[], [], [], []]);
});

test("an import keeps the package's own version numbers", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `artifact-version-import-${Date.now()}-${process.pid}`);
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Imported version numbers");
  const session = await store.createSession(project.id, "Import", {}, {}, { allowUnconfiguredModel: true });
  const first = await store.createArtifactVersion({
    content: { hash: "a".repeat(64), size: 1 },
    kind: "dataset",
    logicalName: "counts.csv",
    mediaType: "text/csv",
    sessionId: session.id,
  });
  const second = await store.createArtifactVersion({
    content: { hash: "b".repeat(64), size: 2 },
    kind: "dataset",
    logicalName: "counts.csv",
    mediaType: "text/csv",
    sessionId: session.id,
  });
  const operationId = "import-operation";
  await store.setResearchSnapshots([{
    sessionId: session.id,
    snapshot: {
      createdAt: new Date().toISOString(),
      operationId,
      packageChecksum: "0".repeat(64),
      role: "imported_snapshot",
      sessionIds: [session.id],
      state: "importing",
    },
  }]);

  await store.withResearchRestoration(operationId, async () => {
    // A normally numbered package keeps 1..N exactly: the numbers
    // `createArtifactVersion` provisionally allocated must not shift it.
    await store.restoreArtifactVersionLineage(session.id, first.version.id, [], first.version.createdAt, 1);
    await store.restoreArtifactVersionLineage(session.id, second.version.id, [], second.version.createdAt, 2);
    await store.restoreArtifactMetadata(session.id, first.artifact.id, first.artifact);
    assert.deepEqual(store.listArtifactVersions(session.id, first.artifact.id).map((version) => version.version), [1, 2]);
    assert.equal(store.getArtifact(session.id, first.artifact.id)?.currentVersion, 2);

    // A well-formed package keeps the numbers it carries.
    await store.restoreArtifactVersionLineage(session.id, second.version.id, [], second.version.createdAt, 5);
    await store.restoreArtifactMetadata(session.id, first.artifact.id, first.artifact);
    assert.deepEqual(store.listArtifactVersions(session.id, first.artifact.id).map((version) => version.version), [1, 5]);
    assert.equal(store.getArtifact(session.id, first.artifact.id)?.currentVersion, 5);
  });
});

test("a catalog with malformed version numbers and timestamps still loads", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `artifact-version-malformed-${Date.now()}-${process.pid}`);
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Malformed version numbers");
  const session = await store.createSession(project.id, "Malformed", {}, {}, { allowUnconfiguredModel: true });
  for (const [hash, size] of [["a", 1], ["b", 2], ["c", 3]] as const) {
    await store.createArtifactVersion({
      content: { hash: hash.repeat(64), size },
      kind: "dataset",
      logicalName: "counts.csv",
      mediaType: "text/csv",
      sessionId: session.id,
    });
  }
  const artifactId = store.listProjectArtifacts(project.id)[0]!.id;
  editPersistedArtifactCatalog(tempRoot, (catalog) => {
    const rows = catalog.artifactVersions.filter((entry) => entry.artifactId === artifactId);
    const unusable = rows[0]!;
    const undated = rows[1]!;
    const duplicate = rows[2]!;
    unusable.version = "not-a-number";
    delete undated.createdAt;
    duplicate.version = 1;
  });

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  const numbers = reopened.listArtifactVersions(session.id, artifactId).map((version) => version.version);
  assert.equal(numbers.length, 3);
  assert.ok(numbers.every((number) => Number.isSafeInteger(number) && number > 0), `unusable numbers: ${numbers.join(",")}`);
  assert.equal(new Set(numbers).size, 3);

  // A pointer that is not a usable number must not survive the load and turn the
  // next allocation into NaN.
  editPersistedArtifactCatalog(tempRoot, (catalog) => {
    delete (catalog.artifacts.find((artifact) => artifact.id === artifactId) as { currentVersion?: number }).currentVersion;
  });
  const afterPointerRepair = new SessionStore(tempRoot);
  await afterPointerRepair.load();
  assert.equal(afterPointerRepair.getArtifact(session.id, artifactId)?.currentVersion, 3);
  const fourth = await afterPointerRepair.createArtifactVersion({
    content: { hash: "d".repeat(64), size: 4 },
    kind: "dataset",
    logicalName: "counts.csv",
    mediaType: "text/csv",
    sessionId: session.id,
  });
  assert.equal(fourth.version.version, 4);
});

test("a catalog holding duplicate Artifact version numbers is renumbered on load", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `artifact-version-duplicates-${Date.now()}-${process.pid}`);
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Duplicate version numbers");
  const session = await store.createSession(project.id, "Duplicates", {}, {}, { allowUnconfiguredModel: true });
  const first = await store.createArtifactVersion({
    content: { hash: "a".repeat(64), size: 1 },
    kind: "dataset",
    logicalName: "counts.csv",
    mediaType: "text/csv",
    sessionId: session.id,
  });
  const second = await store.createArtifactVersion({
    content: { hash: "b".repeat(64), size: 2 },
    kind: "dataset",
    logicalName: "counts.csv",
    mediaType: "text/csv",
    sessionId: session.id,
  });
  editPersistedArtifactCatalog(tempRoot, (catalog) => {
    for (const version of catalog.artifactVersions.filter((entry) => entry.artifactId === first.artifact.id)) {
      version.version = 1;
    }
  });

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  const versions = reopened.listArtifactVersions(session.id, first.artifact.id);
  assert.deepEqual(versions.map((version) => version.version), [1, 2]);
  assert.deepEqual(versions.map((version) => version.id).sort(), [first.version.id, second.version.id].sort());
  assert.equal(reopened.getArtifact(session.id, first.artifact.id)?.currentVersion, 2);

  // The repair is persisted, so a second load sees the same numbers.
  const reloaded = new SessionStore(tempRoot);
  await reloaded.load();
  assert.deepEqual(reloaded.listArtifactVersions(session.id, first.artifact.id).map((version) => version.version), [1, 2]);

  // A new version continues above the repaired range instead of colliding.
  const third = await reloaded.createArtifactVersion({
    content: { hash: "c".repeat(64), size: 3 },
    kind: "dataset",
    logicalName: "counts.csv",
    mediaType: "text/csv",
    sessionId: session.id,
  });
  assert.equal(third.version.version, 3);
});

test("SessionStore persists global package sources and migrates old catalogs to upstream", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `environment-sources-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  assert.deepEqual(store.getEnvironmentSourceSettings(), {
    condaSource: "upstream",
    pipSource: "upstream",
  });
  assert.deepEqual((await readPersistedCatalog(tempRoot)).environmentSourceSettings, {
    condaSource: "upstream",
    pipSource: "upstream",
  });

  const database = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"));
  const row = database.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string };
  const legacyCatalog = JSON.parse(row.json) as Record<string, unknown>;
  delete legacyCatalog.environmentSourceSettings;
  database.prepare("UPDATE catalog_state SET json = ? WHERE id = 1").run(JSON.stringify(legacyCatalog));
  database.close();

  const migrated = new SessionStore(tempRoot);
  await migrated.load();
  assert.deepEqual(migrated.getEnvironmentSourceSettings(), {
    condaSource: "upstream",
    pipSource: "upstream",
  });
  assert.deepEqual((await readPersistedCatalog(tempRoot)).environmentSourceSettings, {
    condaSource: "upstream",
    pipSource: "upstream",
  });

  await migrated.updateEnvironmentSourceSettings({ condaSource: "tsinghua", pipSource: "huawei" });
  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.deepEqual(reopened.getEnvironmentSourceSettings(), {
    condaSource: "tsinghua",
    pipSource: "huawei",
  });
  await assert.rejects(
    reopened.updateEnvironmentSourceSettings({ pipSource: "unknown" as "upstream" }),
    /known package source/,
  );
});

/** The catalog as the store would restore it: the row plus the three
 *  collections that live in tables of their own. */
async function readPersistedCatalog(tempRoot: string): Promise<PersistedCatalog> {
  const database = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"), { readOnly: true });
  try {
    const row = database.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string };
    const catalog = JSON.parse(row.json) as PersistedCatalog;
    catalog.subagents = (database.prepare("SELECT subagent_json FROM subagents").all() as Array<{ subagent_json: string }>)
      .map((entry) => JSON.parse(entry.subagent_json) as PersistedCatalog["subagents"][number]);
    catalog.workspaceFileRecords = (database.prepare("SELECT record_json FROM workspace_files").all() as Array<{ record_json: string }>)
      .map((entry) => JSON.parse(entry.record_json) as PersistedCatalog["workspaceFileRecords"][number]);
    catalog.workspaceFileRevisions = (database.prepare("SELECT revision_json FROM workspace_file_revisions").all() as Array<{ revision_json: string }>)
      .map((entry) => JSON.parse(entry.revision_json) as PersistedCatalog["workspaceFileRevisions"][number]);
    return catalog;
  } finally {
    database.close();
  }
}

test("SessionStore seeds web connector on first load of a pre-migration catalog and never re-seeds", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `web-connector-migration-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  // Build a catalog the way older versions did: globalSettings carries an
  // explicit enabledConnectorIds list (possibly empty) but no webConnectorMigrated flag.
  const seedStore = new SessionStore(tempRoot);
  await seedStore.load();
  await seedStore.replaceGlobalSettings({ enabledConnectorIds: [] });

  // Simulate a pre-migration persisted catalog: strip the migrated flag so the
  // next load sees an old catalog that never carried it.
  const stripDb = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"));
  const stripRow = stripDb.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string };
  const stripped = JSON.parse(stripRow.json) as PersistedCatalog;
  delete stripped.webConnectorMigrated;
  stripDb.prepare("UPDATE catalog_state SET json = ? WHERE id = 1").run(JSON.stringify(stripped));
  stripDb.close();

  const seeded = await readPersistedCatalog(tempRoot);
  assert.equal(seeded.webConnectorMigrated, undefined);
  assert.deepEqual(seeded.globalSettings.enabledConnectorIds, []);

  // Reload: the migration should seed "web" and set the migrated flag.
  const migrated = new SessionStore(tempRoot);
  await migrated.load();
  assert.deepEqual(migrated.getGlobalSettings().effective.enabledConnectorIds, ["web"]);
  const afterMigration = await readPersistedCatalog(tempRoot);
  assert.equal(afterMigration.webConnectorMigrated, true);

  // Reload again: the flag is persisted, so "web" must NOT be re-seeded even
  // though the persisted list still contains it. Simulate a user who removes
  // "web" at the global layer to prove the flag prevents re-seeding.
  const db = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"));
  const row = db.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string };
  const edited = JSON.parse(row.json) as PersistedCatalog;
  edited.globalSettings.enabledConnectorIds = [];
  db.prepare("UPDATE catalog_state SET json = ? WHERE id = 1").run(JSON.stringify(edited));
  db.close();

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.deepEqual(reopened.getGlobalSettings().effective.enabledConnectorIds, []);
  const afterReopen = await readPersistedCatalog(tempRoot);
  assert.equal(afterReopen.webConnectorMigrated, true);
});

test("a new Session inherits Web access unless a layer sets a list without it", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `web-access-default-${randomUUID()}`);
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionStore(root);
  await store.load();
  const project = await store.createProject("Web access default");
  const newSession = async () => (await store.createSession(project.id, "Inherits", {}, {}, { allowUnconfiguredModel: true })).id;

  // Clearing every Global override falls back to the built-in default, as the approval default does.
  await store.replaceGlobalSettings({});
  const cleared = store.getSessionSettings(await newSession());
  assert.deepEqual(cleared.effective.enabledConnectorIds, ["web"]);
  assert.equal(cleared.sources.enabledConnectorIds, "unset");

  // A list set at any layer, even an empty one, still replaces it.
  await store.replaceGlobalSettings({ enabledConnectorIds: [] });
  assert.deepEqual(store.getSessionSettings(await newSession()).effective.enabledConnectorIds, []);
  await store.replaceProjectSettings(project.id, { enabledConnectorIds: ["web", "pubmed"] });
  const overSession = await newSession();
  assert.deepEqual(store.getSessionSettings(overSession).effective.enabledConnectorIds, ["web", "pubmed"]);
  await store.replaceSessionSettings(overSession, { enabledConnectorIds: ["pubmed"] });
  assert.deepEqual(store.getSessionSettings(overSession).effective.enabledConnectorIds, ["pubmed"]);
});

test("late execution provenance retains history without rolling back the latest business revision", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `publication-order-${randomUUID()}`);
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionStore(root); await store.load();
  const project = await store.createProject("Ordering");
  const session = await store.createSession(project.id, "Ordering", {}, {}, { allowUnconfiguredModel: true });
  const workspace = store.workspacePath(session.id); const versions = new VersionStore(root);
  const publish = async (text: string) => {
    await withWorkspaceMutation(versions, workspace, () => writeFile(resolve(workspace, "file.txt"), text), { kind: "test" });
    const refs = await RefStore.open(versions);
    try { return refs.head(workspaceHeadName(workspace))!; } finally { refs.close(); }
  };
  const older = await publish("old"); const newer = await publish("new");
  const input = { path: "file.txt", mode: "write" as const, origin: "tool" as const, size: 3, modifiedAt: "2030-01-01T00:00:00Z" };
  const latest = await store.recordWorkspaceFileRevision(session.id, { ...input, publicationVersion: newer, executionRunId: "new" });
  const late = await store.recordWorkspaceFileRevision(session.id, { ...input, publicationVersion: older, executionRunId: "old", modifiedAt: "2040-01-01T00:00:00Z" });
  assert.notEqual(late.id, latest.id); assert.ok(late.publicationSequence! < latest.publicationSequence!);
  assert.equal(store.getWorkspaceFileProvenance(session.id, input.path)!.currentRevision.id, latest.id);
  const edit = await store.recordWorkspaceFileRevision(session.id, { ...input, origin: "upload" });
  await store.recordWorkspaceFileRevision(session.id, { ...input, publicationVersion: newer, executionRunId: "duplicate-late" });
  assert.equal(store.getWorkspaceFileProvenance(session.id, input.path)!.currentRevision.id, edit.id, "unreceipted newer writer wins ties with its baseline publication");
  const unrooted = await versions.putRecord("WorkspaceExecution", { executionId: "not-published" });
  await assert.rejects(store.recordWorkspaceFileRevision(session.id, { ...input, publicationVersion: unrooted }), /not rooted/);
});

test("createProject persists an optional trimmed description and omits blank ones", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `project-description-${randomUUID()}`);
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionStore(root); await store.load();
  const described = await store.createProject("Described project", {}, [], undefined, "  Compare tumor vs normal samples.  ");
  assert.equal(described.description, "Compare tumor vs normal samples.");
  const plain = await store.createProject("Plain project");
  assert.equal(plain.description, undefined);
  const blank = await store.createProject("Blank project", {}, [], undefined, "   ");
  assert.equal(blank.description, undefined);

  const reloaded = new SessionStore(root); await reloaded.load();
  assert.equal(reloaded.listProjects().find((project) => project.id === described.id)?.description, "Compare tumor vs normal samples.");
  assert.equal(reloaded.listProjects().find((project) => project.id === plain.id)?.description, undefined);
});

test("Reviewer Specialist levels are cumulative", () => {
  assert.equal(reviewerSpecialistSupportsLevel("quick", "quick"), true);
  assert.equal(reviewerSpecialistSupportsLevel("quick", "deep"), false);
  assert.equal(reviewerSpecialistSupportsLevel("deep", "quick"), true);
  assert.equal(reviewerSpecialistSupportsLevel("deep", "deep"), true);
});

test("SessionStore keeps stable Workspace file identities, revisions, and cross-Session lineage", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `workspace-provenance-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Workspace provenance");
  const sourceSession = await store.createSession(
    project.id,
    "Source Session with a retained title",
    {},
    {},
    { allowUnconfiguredModel: true },
  );
  const targetSession = await store.createSession(
    project.id,
    "Target Session",
    {},
    {},
    { allowUnconfiguredModel: true },
  );
  const firstModifiedAt = "2026-08-01T10:00:00.000Z";
  const firstScan = await store.reconcileWorkspaceFiles(sourceSession.id, [{
    modifiedAt: firstModifiedAt,
    path: "results/data.csv",
    size: 12,
  }]);
  const legacy = firstScan.get("results/data.csv");
  assert.ok(legacy);
  assert.equal(legacy.origin, "unknown");
  const unchangedScan = await store.reconcileWorkspaceFiles(sourceSession.id, [{
    modifiedAt: firstModifiedAt,
    path: "results/data.csv",
    size: 12,
  }]);
  assert.deepEqual(unchangedScan.get("results/data.csv"), legacy, "an unchanged scan reuses both stable ids");

  const uploaded = await store.recordWorkspaceFileRevision(sourceSession.id, {
    contentHash: "a".repeat(64),
    mode: "write",
    modifiedAt: "2026-08-01T10:01:00.000Z",
    origin: "upload",
    originMeta: { uploadedFilename: "data.csv" },
    path: "results/data.csv",
    size: 14,
  });
  const generated = await store.recordWorkspaceFileRevision(sourceSession.id, {
    contentHash: "b".repeat(64),
    executionRunId: "execution-1",
    mode: "write",
    modifiedAt: "2026-08-01T10:02:00.000Z",
    origin: "tool",
    path: "results/data.csv",
    runId: "run-1",
    size: 16,
    toolCallId: "tool-call-1",
    toolName: "run_python",
  });
  assert.equal(uploaded.fileId, legacy.fileId);
  assert.equal(generated.fileId, legacy.fileId);
  assert.notEqual(uploaded.id, generated.id);
  const source = store.getWorkspaceFileProvenance(sourceSession.id, "results/data.csv");
  assert.ok(source);
  assert.equal(source.currentRevision.id, generated.id);
  assert.equal(source.currentRevision.toolCallId, "tool-call-1");
  assert.deepEqual(source.revisions.map((revision) => revision.origin), ["unknown", "upload", "tool"]);

  const copied = await store.recordWorkspaceFileRevision(targetSession.id, {
    contentHash: generated.contentHash,
    mode: "write",
    modifiedAt: "2026-08-01T10:03:00.000Z",
    origin: "system",
    originMeta: { kind: "copy" },
    parentRevisionId: generated.id,
    path: "imports/data.csv",
    size: generated.size,
  });
  assert.notEqual(copied.fileId, generated.fileId, "a copy has a new logical file identity");

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  const persisted = reopened.getWorkspaceFileProvenance(targetSession.id, "imports/data.csv");
  assert.ok(persisted);
  assert.equal(persisted.lineage[0]?.revisionId, generated.id);
  assert.equal(persisted.lineage[0]?.session.title, sourceSession.title);

  const renamedSource = await reopened.updateSession(sourceSession.id, { title: "Renamed source before deletion" });
  await reopened.deleteSession(sourceSession.id, sourceSession.id);
  await reopened.whenDeletionsSettle();
  const afterSourceDeletion = reopened.getWorkspaceFileProvenance(targetSession.id, "imports/data.csv");
  assert.equal(afterSourceDeletion?.lineage[0]?.session.deleted, true);
  assert.equal(afterSourceDeletion?.lineage[0]?.session.title, renamedSource.title);
});

test("SessionStore marks an unrecorded Workspace overwrite as unknown", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `workspace-observation-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Workspace observation");
  const session = await store.createSession(project.id, "Observed Session", {}, {}, { allowUnconfiguredModel: true });
  const known = await store.recordWorkspaceFileRevision(session.id, {
    contentHash: "c".repeat(64),
    mode: "write",
    modifiedAt: "2026-08-01T11:00:00.000Z",
    origin: "upload",
    path: "sample.txt",
    size: 5,
  });
  const staleScanBaseline = store.snapshotWorkspaceFileRevisions(session.id);
  const concurrentWrite = await store.recordWorkspaceFileRevision(session.id, {
    contentHash: "d".repeat(64),
    mode: "write",
    modifiedAt: "2026-08-01T11:01:00.000Z",
    origin: "tool",
    path: "sample.txt",
    size: 7,
    toolName: "run_shell",
  });
  await store.reconcileWorkspaceFiles(session.id, [{
    modifiedAt: known.modifiedAt,
    path: "sample.txt",
    size: known.size,
  }], staleScanBaseline);
  assert.equal(
    store.getWorkspaceFileProvenance(session.id, "sample.txt")?.currentRevision.id,
    concurrentWrite.id,
    "a stale scan cannot replace a revision recorded after the scan began",
  );

  await store.reconcileWorkspaceFiles(session.id, [{
    modifiedAt: "2026-08-01T11:02:00.000Z",
    path: "sample.txt",
    size: 8,
  }]);
  const provenance = store.getWorkspaceFileProvenance(session.id, "sample.txt");
  assert.ok(provenance);
  assert.equal(provenance.file.id, known.fileId);
  assert.equal(provenance.currentRevision.origin, "unknown");
  assert.equal(provenance.revisions.length, 3);
});

test("truncated Workspace scans preserve provenance beyond the 500-file list limit", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `workspace-scan-limit-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Workspace scan limit");
  const session = await store.createSession(
    project.id,
    "Large Workspace",
    {},
    {},
    { allowUnconfiguredModel: true },
  );
  const workspaceRoot = store.workspacePath(session.id);
  const listedPaths = Array.from({ length: 500 }, (_, index) => `file-${String(index).padStart(3, "0")}.txt`);
  const overflowPath = "zz-overflow.txt";
  await Promise.all([...listedPaths, overflowPath].map(async (path) => {
    await writeFile(resolve(workspaceRoot, path), path);
  }));
  const overflowMetadata = await stat(resolve(workspaceRoot, overflowPath));
  const recorded = await store.recordWorkspaceFileRevision(session.id, {
    mode: "write",
    modifiedAt: overflowMetadata.mtime.toISOString(),
    origin: "upload",
    path: overflowPath,
    size: overflowMetadata.size,
  });

  const [listed, complete] = await Promise.all([
    listWorkspaceFiles(store, session.id),
    listWorkspaceFiles(store, session.id, true),
  ]);
  assert.equal(listed.length, 500);
  assert.equal(listed.some((file) => file.path === overflowPath), false);
  assert.equal(complete.length, 501);
  assert.ok(complete.some((file) => file.path === overflowPath), "complete export cannot reuse a truncated UI scan");
  const afterList = store.getWorkspaceFileProvenance(session.id, overflowPath);
  assert.equal(afterList?.file.id, recorded.fileId);
  assert.equal(afterList?.currentRevision.id, recorded.id);
  assert.equal(afterList?.currentRevision.origin, "upload");

  const exact = await workspaceFileProvenance(store, session.id, overflowPath);
  assert.equal(exact.file.id, recorded.fileId);
  assert.equal(exact.currentRevision.id, recorded.id);
  assert.equal(exact.currentRevision.origin, "upload");

  await rm(resolve(workspaceRoot, overflowPath));
  await listWorkspaceFiles(store, session.id);
  assert.equal(
    store.getWorkspaceFileProvenance(session.id, overflowPath),
    undefined,
    "an exact 500-file scan remains complete and can reconcile a real deletion",
  );
});

test("SessionStore persists a Reviewer Specialist conversation checkpoint", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `reviewer-message-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Reviewer project");
  const session = await store.createSession(
    project.id,
    "Reviewer session",
    {},
    {},
    { allowUnconfiguredModel: true },
  );
  const messageId = "11111111-1111-4111-8111-111111111111";
  const toolCallId = `manual-review:${messageId}`;

  const running = await store.appendReviewerCheckpointMessage(session.id, messageId, toolCallId);
  assert.equal(running.kind, "reviewer_checkpoint");
  assert.deepEqual(running.reviewerCheckpoint, { status: "running", toolCallId });

  const feedback = "Reviewer Specialist feedback\nStatus: PASSED";
  const completed = await store.updateReviewerCheckpointMessage(session.id, messageId, {
    content: feedback,
    status: "completed",
  });
  assert.equal(completed.reviewerCheckpoint?.status, "completed");
  assert.equal(completed.content, feedback);
  assert.deepEqual((await store.readMessages(session.id))[0], completed);

  const lateUpdate = await store.updateReviewerCheckpointMessage(session.id, messageId, {
    content: "Reviewer Specialist feedback\nStatus: REVISION_REQUIRED",
    status: "failed",
  });
  assert.deepEqual(lateUpdate, completed);
  const lateProgress = await store.updateReviewerCheckpointProgress(session.id, messageId, {
    artifactLogicalName: "evidence_brief.md",
    completed: 1,
    failed: 0,
    queued: 0,
    total: 1,
  });
  assert.deepEqual(lateProgress, completed);
});

test("SessionStore persists the global Reviewer switch and per-Session automatic review settings", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `reviewer-settings-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  assert.deepEqual(store.getReviewerSpecialistSettings(), { enabled: true, feedbackPolicy: "record" });

  await assert.rejects(
    store.updateReviewerSpecialistSettings({ enabled: true, feedbackPolicy: "suggest" }),
    /feedback policy is read-only; completed reviews always use record/,
  );
  assert.deepEqual(store.getReviewerSpecialistSettings(), { enabled: true, feedbackPolicy: "record" });
  assert.equal((await readPersistedCatalog(tempRoot)).reviewerSpecialistEnabled, true);
  assert.equal((await readPersistedCatalog(tempRoot)).reviewerSpecialistFeedbackPolicy, "record");
  const project = await store.createProject("Reviewer settings");
  const session = await store.createSession(project.id, "Quick by default", {}, {}, { allowUnconfiguredModel: true });
  assert.deepEqual(store.getSessionReviewerSpecialistSettings(session.id), {
    automaticReviewEnabled: true,
    level: "quick",
  });
  await store.updateSessionReviewerSpecialistSettings(session.id, {
    automaticReviewEnabled: false,
    level: "deep",
  });
  assert.deepEqual(store.getSessionReviewerSpecialistSettings(session.id), {
    automaticReviewEnabled: false,
    level: "deep",
  });
  const persistedSession = (await readPersistedCatalog(tempRoot)).sessions.find((item) => item.id === session.id);
  assert.equal(persistedSession?.reviewerAutomaticReviewEnabled, false);
  assert.equal(persistedSession?.reviewerSpecialistLevel, "deep");

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.deepEqual(reopened.getReviewerSpecialistSettings(), { enabled: true, feedbackPolicy: "record" });
  assert.deepEqual(reopened.getSessionReviewerSpecialistSettings(session.id), {
    automaticReviewEnabled: false,
    level: "deep",
  });
  await reopened.updateReviewerSpecialistSettings({ enabled: false });
  assert.deepEqual(reopened.getReviewerSpecialistSettings(), { enabled: false, feedbackPolicy: "record" });
  const disabledReload = new SessionStore(tempRoot);
  await disabledReload.load();
  assert.equal(disabledReload.getReviewerSpecialistSettings().enabled, false);
  await assert.rejects(
    store.updateReviewerSpecialistSettings({ enabled: "yes" }),
    /enabled must be a boolean/,
  );
  await assert.rejects(
    store.updateSessionReviewerSpecialistSettings(session.id, { automaticReviewEnabled: true, level: "extreme" }),
    /level must be quick or deep/,
  );
  await assert.rejects(
    store.updateReviewerSpecialistSettings({ enabled: true, feedbackPolicy: "unsafe" }),
    /feedback policy must be record, explain, suggest, or repair/,
  );
  store.close(); reopened.close(); disabledReload.close();
});

test("legacy Reviewer feedback policy stays readable but cannot be changed", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `reviewer-legacy-policy-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const catalog = await readPersistedCatalog(tempRoot);
  catalog.reviewerSpecialistFeedbackPolicy = "suggest";
  const database = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"));
  database.prepare("UPDATE catalog_state SET json = ? WHERE id = 1").run(JSON.stringify(catalog));
  database.close();
  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.deepEqual(reopened.getReviewerSpecialistSettings(), { enabled: true, feedbackPolicy: "suggest" });
  await assert.rejects(
    reopened.updateReviewerSpecialistSettings({ enabled: true, feedbackPolicy: "repair" }),
    /feedback policy is read-only; completed reviews always use record/,
  );
  assert.deepEqual(reopened.getReviewerSpecialistSettings(), { enabled: true, feedbackPolicy: "suggest" });
  await reopened.updateReviewerSpecialistSettings({ enabled: true, feedbackPolicy: "suggest" });
  assert.deepEqual(reopened.getReviewerSpecialistSettings(), { enabled: true, feedbackPolicy: "suggest" });
  reopened.close(); store.close();
});

test("catalogs without a Reviewer switch enable automatic review on migration", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `reviewer-default-migration-${Date.now()}-${process.pid}`);
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const catalog = await readPersistedCatalog(tempRoot);
  delete catalog.reviewerSpecialistEnabled;
  delete catalog.reviewerSpecialistDefaultOnMigrated;
  const database = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"));
  database.prepare("UPDATE catalog_state SET json = ? WHERE id = 1").run(JSON.stringify(catalog));
  database.close();
  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.equal(reopened.getReviewerSpecialistSettings().enabled, true);
  assert.equal((await readPersistedCatalog(tempRoot)).reviewerSpecialistDefaultOnMigrated, true);
});

test("pre-#353 Reviewer default-off catalogs migrate to enabled once", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `reviewer-legacy-off-${Date.now()}-${process.pid}`);
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const catalog = await readPersistedCatalog(tempRoot);
  catalog.reviewerSpecialistEnabled = false;
  delete catalog.reviewerSpecialistDefaultOnMigrated;
  const database = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"));
  database.prepare("UPDATE catalog_state SET json = ? WHERE id = 1").run(JSON.stringify(catalog));
  database.close();
  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.equal(reopened.getReviewerSpecialistSettings().enabled, true);
  const persisted = await readPersistedCatalog(tempRoot);
  assert.equal(persisted.reviewerSpecialistEnabled, true);
  assert.equal(persisted.reviewerSpecialistDefaultOnMigrated, true);
});

test("intentional Reviewer opt-out survives reload after default-on migration", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `reviewer-opt-out-${Date.now()}-${process.pid}`);
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  assert.equal(store.getReviewerSpecialistSettings().enabled, true);
  await store.updateReviewerSpecialistSettings({ enabled: false });
  assert.equal(store.getReviewerSpecialistSettings().enabled, false);
  assert.equal((await readPersistedCatalog(tempRoot)).reviewerSpecialistDefaultOnMigrated, true);
  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.equal(reopened.getReviewerSpecialistSettings().enabled, false);
});

test("new Session under an existing Project gets current Automatic review defaults without rewriting older Sessions", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `reviewer-new-session-defaults-${Date.now()}-${process.pid}`);
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Existing project with history");
  const legacy = await store.createSession(project.id, "Legacy session", {}, {}, { allowUnconfiguredModel: true });
  await store.updateSessionReviewerSpecialistSettings(legacy.id, {
    automaticReviewEnabled: false,
    level: "deep",
  });
  assert.deepEqual(store.getSessionReviewerSpecialistSettings(legacy.id), {
    automaticReviewEnabled: false,
    level: "deep",
  });

  const created = await store.createSession(project.id, "Fresh session", {}, {}, { allowUnconfiguredModel: true });
  assert.deepEqual(store.getSessionReviewerSpecialistSettings(created.id), {
    automaticReviewEnabled: true,
    level: "quick",
  });
  assert.deepEqual(store.getSessionReviewerSpecialistSettings(legacy.id), {
    automaticReviewEnabled: false,
    level: "deep",
  });

  const persisted = await readPersistedCatalog(tempRoot);
  const persistedLegacy = persisted.sessions.find((item) => item.id === legacy.id);
  const persistedCreated = persisted.sessions.find((item) => item.id === created.id);
  assert.equal(persistedLegacy?.reviewerAutomaticReviewEnabled, false);
  assert.equal(persistedLegacy?.reviewerSpecialistLevel, "deep");
  assert.equal(persistedCreated?.reviewerAutomaticReviewEnabled, true);
  assert.equal(persistedCreated?.reviewerSpecialistLevel, "quick");

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.deepEqual(reopened.getSessionReviewerSpecialistSettings(legacy.id), {
    automaticReviewEnabled: false,
    level: "deep",
  });
  assert.deepEqual(reopened.getSessionReviewerSpecialistSettings(created.id), {
    automaticReviewEnabled: true,
    level: "quick",
  });
  assert.equal(reopened.getReviewerSpecialistSettings().enabled, true);
});

test("SessionStore appends run events losslessly and survives reload", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `run-events-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });
  const project = await store.createProject("Run event persistence");
  const session = await store.createSession(project.id, "Replay", model.id);
  const run = await store.createSessionRun({
    prompt: "Persist the timeline",
    sessionId: session.id,
    settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
  });

  const first = await store.appendSessionRunEvent(session.id, run.id, {
    delta: "Inspect ",
    turn: 1,
    type: "assistant.thinking.delta",
  });
  const second = await store.appendSessionRunEvent(session.id, run.id, {
    delta: "the data.",
    turn: 1,
    type: "assistant.thinking.delta",
  });
  const plan = await store.appendSessionRunEvent(session.id, run.id, {
    plan: {
      agentId: "main",
      explanation: "Persist this snapshot",
      items: [{ status: "in_progress", step: "Inspect data" }],
      toolCallId: "call-plan",
      turn: 1,
      updatedAt: "2026-08-28T00:00:00.000Z",
    },
    type: "plan.updated",
  });
  assert.equal(first.sequence, 1);
  assert.equal(second.sequence, 2);
  assert.equal(plan.sequence, 3);
  assert.deepEqual((await store.listSessionRunEvents(session.id, run.id)).map((record) => record.event), [
    { delta: "Inspect ", turn: 1, type: "assistant.thinking.delta" },
    { delta: "the data.", turn: 1, type: "assistant.thinking.delta" },
    plan.event,
  ], "deltas persist exactly as they were emitted");
  assert.equal((await store.listSessionRunEvents(session.id, run.id, 1))[0]?.sequence, 2);

  const longText = "x".repeat(150_000);
  await store.appendSessionRunEvent(session.id, run.id, { delta: longText, type: "assistant.delta" });
  const answer = (await store.listSessionRunEvents(session.id, run.id)).at(-1)?.event;
  assert.equal(answer?.type === "assistant.delta" && answer.delta.length, longText.length, "no length cap applies");

  for (let turn = 0; turn < 1_200; turn += 1) {
    await store.appendSessionRunEvent(session.id, run.id, { phase: "thinking", turn, type: "agent.phase" });
  }
  const retained = await store.listSessionRunEvents(session.id, run.id);
  assert.equal(retained.length, 1_204, "no record cap drops history");
  assert.ok(retained.every((record) => record.event.type !== "run.history.truncated"));

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.deepEqual(
    await reopened.listSessionRunEvents(session.id, run.id),
    retained,
    "replay records survive a Store reload",
  );
});

test("a cursor read returns only the tail of a run stream, and a typed read only its type", async (context) => {
  // #1011: both readers used to build every record of the stream before
  // discarding what the caller did not ask for. The visible contract is
  // unchanged, so this pins the contract plus the two new read shapes.
  const tempRoot = resolve(process.cwd(), ".tmp", `run-stream-cursor-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });
  const project = await store.createProject("Cursor reads");
  const session = await store.createSession(project.id, "Cursor", model.id);
  const run = await store.createSessionRun({
    prompt: "Stream a long run",
    sessionId: session.id,
    settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
  });

  // Thirty deltas with three plan snapshots spread through them: the typed read
  // has to skip most of the stream, and the cursor read has to return exactly
  // the records after it.
  const planSequences: number[] = [];
  for (let turn = 0; turn < 30; turn += 1) {
    await store.appendSessionRunEvent(session.id, run.id, { delta: `chunk ${turn}`, type: "assistant.delta" });
    if (turn % 10 === 4) {
      const event = await store.appendSessionRunEvent(session.id, run.id, {
        plan: {
          agentId: "main",
          explanation: `step ${turn}`,
          items: [{ status: "in_progress", step: `work ${turn}` }],
          toolCallId: `call-${turn}`,
          turn,
          updatedAt: "2026-11-10T00:00:00.000Z",
        },
        type: "plan.updated",
      });
      planSequences.push(event.sequence);
    }
  }

  const all = await store.listSessionRunEvents(session.id, run.id);
  assert.equal(all.length, 33);
  assert.deepEqual(all.map((record) => record.sequence), Array.from({ length: 33 }, (_, index) => index + 1));

  const tail = await store.listSessionRunEvents(session.id, run.id, 29);
  assert.deepEqual(tail.map((record) => record.sequence), [30, 31, 32, 33], "only records after the cursor");
  assert.deepEqual(tail, all.slice(29), "the tail is identical to the matching slice of the full read");

  assert.deepEqual(await store.listSessionRunEvents(session.id, run.id, 33), [], "a cursor at the end returns nothing");

  const plans = await store.listRunStreamEventsOfType(session.id, run.id, "main", "plan.updated");
  assert.deepEqual(plans.map((record) => record.sequence), planSequences);
  assert.deepEqual(plans, all.filter((record) => record.event.type === "plan.updated"),
    "the typed read returns the same envelopes as the full read");
  assert.deepEqual(await store.listRunStreamEventsOfType(session.id, run.id, "main", "run.history.truncated"), []);

  // A non-main stream takes the same path and keeps the same envelope.
  await store.appendRunStreamEvent(session.id, run.id, "tool-call-1", { trace: { id: "call-1", name: "run_shell", status: "running" }, type: "tool.started" });
  await store.appendRunStreamEvent(session.id, run.id, "tool-call-1", { trace: { id: "call-1", name: "run_shell", status: "completed" }, type: "tool.completed" });
  const toolCompleted = await store.listRunStreamEventsOfType(session.id, run.id, "tool-call-1", "tool.completed");
  assert.equal(toolCompleted.length, 1);
  assert.equal(toolCompleted[0]?.event.type, "tool.completed");

  // The package export keeps its contract: every stream, every event, ascending.
  const exported = await store.exportRunStreams(session.id, run.id);
  const main = exported.find((stream) => stream.streamId === "main");
  assert.deepEqual(main?.events, all, "the exported main stream is the full ordered history");
  assert.ok(exported.some((stream) => stream.streamId === "tool-call-1" && stream.events.length === 2));
  // The necessary profile keeps only this count (#1365), so it must agree exactly
  // with the streams a complete export materialises.
  assert.equal(await store.countRunStreamEvents(session.id, run.id),
    exported.reduce((total, stream) => total + stream.events.length, 0));
});

test("SessionStore serializes concurrent model usage writes without losing records", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `model-usage-concurrency-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });

  const store = new SessionStore(tempRoot);
  context.after(() => store.close());
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });
  const project = await store.createProject("Usage persistence");
  const session = await store.createSession(project.id, "Concurrent usage", model.id);
  const now = new Date().toISOString();
  const records = Array.from({ length: 32 }, (_, index): ModelInvocationUsage => ({
    attemptIndex: 0,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    costUsd: null,
    finishedAt: now,
    id: `usage-${index}`,
    inputTokens: index,
    invocationId: `invocation-${index}`,
    invocationKind: index % 2 ? "session-naming" : "task",
    model: model.model,
    modelProfileId: model.id,
    modelProfileName: model.name,
    outputTokens: 1,
    projectId: project.id,
    sessionId: session.id,
    startedAt: now,
    totalTokens: index + 1,
    usageStatus: "reported",
  }));

  await Promise.all(records.map((record) => store.appendModelInvocationUsage(record)));
  assert.deepEqual(
    (await store.listModelInvocationUsage(session.id)).map((record) => record.id).toSorted(),
    records.map((record) => record.id).toSorted(),
  );

  const reopened = new SessionStore(tempRoot);
  context.after(() => reopened.close());
  await reopened.load();
  assert.equal((await reopened.listModelInvocationUsage(session.id)).length, records.length);
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
});

test("SessionStore ignores duplicate model usage attempts but keeps retries", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `model-usage-idempotent-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });

  const store = new SessionStore(tempRoot);
  context.after(() => store.close());
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });
  const project = await store.createProject("Usage idempotency");
  const session = await store.createSession(project.id, "Idempotent usage", model.id);
  const now = new Date().toISOString();
  const record: ModelInvocationUsage = {
    attemptIndex: 0,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    costUsd: null,
    finishedAt: now,
    id: "usage-0",
    inputTokens: 1,
    invocationId: "logical-call",
    invocationKind: "task",
    model: model.model,
    modelProfileId: model.id,
    modelProfileName: model.name,
    outputTokens: 2,
    projectId: project.id,
    sessionId: session.id,
    startedAt: now,
    totalTokens: 3,
    usageStatus: "reported",
  };

  await store.appendModelInvocationUsage(record);
  await store.appendModelInvocationUsage({ ...record, id: "usage-duplicate", totalTokens: 30 });
  await store.appendModelInvocationUsage({ ...record, attemptIndex: 1, id: "usage-retry", totalTokens: 4 });

  const records = await store.listModelInvocationUsage(session.id);
  assert.deepEqual(records.map((usage) => usage.id).toSorted(), ["usage-0", "usage-retry"]);
  assert.deepEqual(records.map((usage) => usage.attemptIndex).toSorted(), [0, 1]);
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
});

test("SessionStore serializes concurrent MCP invocation writes", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `mcp-invocation-concurrency-${randomUUID()}`);
  context.after(() => rm(tempRoot, { recursive: true, force: true }));
  const store = new SessionStore(tempRoot); await store.load();
  const project = await store.createProject("MCP invocation persistence");
  const session = await store.createSession(project.id, "Concurrent MCP", {}, {}, { allowUnconfiguredModel: true });
  const now = new Date().toISOString();
  const records = Array.from({ length: 32 }, (_, index) => ({
    id: `mcp-invocation-${index}`, sessionId: session.id, projectId: project.id,
    sourceId: "custom-test", toolId: "echo", mcpServerId: "custom-test", toolCallId: `call-${index}`,
    turnId: `turn-${index}`, adapterVersion: "test", attempts: [], attribution: "test",
    cache: { hit: false, key: `key-${index}`, scope: "session" }, finishedAt: now,
    license: "test", resultCount: 0, startedAt: now, status: "succeeded", transport: "mcp",
    request: { hash: `sha256:${"0".repeat(64)}`, size: 0 },
    normalizedResult: { hash: `sha256:${"1".repeat(64)}`, size: 0 },
  } satisfies McpInvocation));
  await Promise.all(records.map((record) => store.appendMcpInvocation(record)));
  assert.deepEqual((await store.listMcpInvocations(session.id)).map((record) => record.id).toSorted(), records.map((record) => record.id).toSorted());
});

test("SessionStore serializes concurrent Session run creation and updates", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `session-run-concurrency-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });
  const project = await store.createProject("Run queue persistence");
  const session = await store.createSession(project.id, "Concurrent runs", model.id);
  const settingsSnapshot = store.resolveRuntimeSettings(session.id).effective;

  const created = await Promise.all(Array.from({ length: 24 }, (_, index) => store.createSessionRun({
    prompt: `Run ${index}`,
    sessionId: session.id,
    settingsSnapshot,
  })));
  assert.deepEqual(
    (await store.listSessionRuns(session.id)).map((run) => run.queueOrder),
    Array.from({ length: created.length }, (_, index) => index + 1),
  );

  await Promise.all(created.map((run) => store.updateSessionRunStatus(
    session.id,
    run.id,
    "running",
    { startedAt: new Date().toISOString() },
  )));
  const updated = await store.listSessionRuns(session.id);
  assert.equal(updated.length, created.length);
  assert.equal(updated.every((run) => run.status === "running"), true);
});

test("SessionStore persists global web settings while keeping provider keys write-only", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `web-settings-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const defaults = store.getWebSettings();
  assert.deepEqual(defaults.paidSearchProviders, ["tavily", "exa", "brave", "deepseek"]);
  assert.deepEqual(defaults.freeSearchEngines, { bing: true, "brave-html": true, duckduckgo: true, keenable: true });
  assert.equal(defaults.fetchProvider, "jina");
  assert.equal(defaults.proxyPolicy, "inherit");

  const proxy = await store.createProxyServer({
    kind: "custom_url",
    name: "Corp proxy",
    url: "http://proxy-user:proxy-pass@proxy.example.test:7890",
  });
  const updated = await store.updateWebSettings({
    fetchProvider: "exa",
    providerApiKeys: { exa: "exa-secret", jina: "jina-secret" },
    freeSearchEngines: { bing: false, "brave-html": true, duckduckgo: true, keenable: false },
    paidSearchProviders: ["exa"],
    proxyPolicy: `proxy:${proxy.id}`,
  });
  assert.deepEqual(updated.paidSearchProviders, ["exa"]);
  assert.equal(updated.freeSearchEngines.bing, false);
  assert.equal(updated.providers.find((item) => item.provider === "exa")?.hasApiKey, true);
  assert.equal(JSON.stringify(updated).includes("exa-secret"), false);
  assert.equal(store.getWebProviderApiKey("exa"), "exa-secret");
  assert.equal(store.getWebProviderApiKey("jina"), "jina-secret");
  assert.equal(updated.proxyPolicy, `proxy:${proxy.id}`);
  assert.equal(JSON.stringify(updated).includes("proxy-pass"), false);
  assert.deepEqual(store.resolveProxy(updated.proxyPolicy), {
    mode: "url",
    url: "http://proxy-user:proxy-pass@proxy.example.test:7890/",
  });

  const database = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"), { readOnly: true });
  const secret = database.prepare("SELECT encrypted_token FROM web_provider_secrets WHERE provider = 'exa'")
    .get() as { encrypted_token: string };
  assert.notEqual(secret.encrypted_token, "exa-secret");
  assert.equal(secret.encrypted_token.includes("exa-secret"), false);

  const proxySecret = database.prepare("SELECT encrypted_url FROM proxy_server_secrets WHERE server_id = ?")
    .get(proxy.id) as { encrypted_url: string };
  database.close();
  assert.equal(proxySecret.encrypted_url.includes("proxy-pass"), false);

  await store.updateWebSettings({
    providerApiKeys: { exa: null, jina: null },
    proxyPolicy: "none",
  });
  assert.equal(store.getWebProviderApiKey("exa"), undefined);
  assert.equal(store.getWebProviderApiKey("jina"), undefined);
  assert.deepEqual(store.resolveProxy(store.getWebSettings().proxyPolicy), { mode: "direct" });
  await store.deleteProxyServer(proxy.id);
  assert.equal(store.getProxyServerUrl(proxy.id), undefined);
});

test("SessionStore manages registry defaults and independent module policies", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `proxy-registry-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const primary = await store.createProxyServer({
    kind: "custom_url",
    name: "Primary",
    url: "http://user:password@primary.example.test:7890",
  });
  const secondary = await store.createProxyServer({
    kind: "custom_url",
    name: "Secondary",
    url: "https://secondary.example.test:8443",
  });
  assert.equal(primary.url, "http://user:password@primary.example.test:7890/");
  assert.equal(secondary.url, "https://secondary.example.test:8443/");
  await store.updateProxySettings({ defaultPolicy: `proxy:${primary.id}` });
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
    proxyPolicy: `proxy:${secondary.id}`,
  });
  await store.updateWebSettings({ proxyPolicy: "none" });
  const policies = await store.updateMcpProxyPolicies({
    policies: {
      biomed: `proxy:${primary.id}`,
      uniprot: "none",
      unused: "inherit",
    },
  });

  assert.equal(model.proxyPolicy, `proxy:${secondary.id}`);
  assert.deepEqual(policies, { biomed: `proxy:${primary.id}`, uniprot: "none" });
  assert.deepEqual(store.resolveProxy("inherit"), {
    mode: "url",
    url: "http://user:password@primary.example.test:7890/",
  });
  assert.deepEqual(store.resolveProxy(store.mcpProxyPolicy("biomed")), {
    mode: "url",
    url: "http://user:password@primary.example.test:7890/",
  });
  assert.deepEqual(store.resolveProxy(store.mcpProxyPolicy("uniprot")), { mode: "direct" });
  assert.equal(store.mcpProxyPolicy("other"), "inherit");
  assert.equal(
    store.getProxySettings().servers.find((server) => server.id === primary.id)?.url,
    "http://user:password@primary.example.test:7890/",
  );

  await assert.rejects(store.deleteProxyServer(primary.id), /global default proxy/);
  await store.updateProxySettings({ defaultPolicy: "none" });
  await assert.rejects(store.deleteProxyServer(primary.id), /MCP server "biomed"/);
  await store.updateMcpProxyPolicies({ policies: { uniprot: "none" } });
  await assert.rejects(
    store.updateProxyServer(primary.id, { kind: "invalid" as "system", name: "Partial rename" }),
    /Proxy server kind/,
  );
  assert.equal(store.getProxySettings().servers.find((server) => server.id === primary.id)?.name, "Primary");
  const changed = await store.updateProxyServer(primary.id, { kind: "environment", name: "Corporate environment" });
  assert.equal(changed.kind, "environment");
  assert.equal(changed.hasUrl, false);
  assert.equal(store.getProxyServerUrl(primary.id), undefined);
  await store.deleteProxyServer(primary.id);
  await assert.rejects(
    store.updateWebSettings({ proxyPolicy: `proxy:${primary.id}` }),
    /unknown proxy server/,
  );
});

test("proxy bypass settings survive reload and reject invalid input", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `proxy-bypass-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const defaultPolicy = store.getProxySettings().defaultPolicy;
  await store.updateProxySettings({ defaultPolicy, noProxy: "internal.test,[::1]" });
  const reloaded = new SessionStore(tempRoot);
  await reloaded.load();
  assert.equal(reloaded.getProxySettings().noProxy, "internal.test,[::1]");
  assert.equal(reloaded.resolveProxy().noProxy, "internal.test,[::1]");
  await assert.rejects(reloaded.updateProxySettings({ defaultPolicy, noProxy: "host\ninvalid" }));
  assert.equal(reloaded.getProxySettings().noProxy, "internal.test,[::1]");
  // An emptied field means "nothing stored", so the process's own NO_PROXY applies
  // again — an empty string would otherwise win over it and disable every bypass.
  await reloaded.updateProxySettings({ defaultPolicy, noProxy: "   " });
  assert.equal(reloaded.getProxySettings().noProxy, undefined);
  assert.equal(reloaded.resolveProxy().noProxy, undefined);
});

test("proxy bypass edits rotate the configuration approval fingerprints", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `proxy-fingerprint-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Proxy fingerprint");
  const session = await store.createSession(project.id, "Session", {}, {}, { allowUnconfiguredModel: true });

  const before = store.configurationSnapshot(session.id, "model.select", "model");
  const beforeWeb = store.configurationSnapshot(session.id, "web.credential", "web");
  const beforePolicies = before.resourceVersions.policies;
  const beforeWebProxy = beforeWeb.resourceVersions.webProxy;

  // Editing only the bypass list changes no default policy and no server, but
  // it decides which destinations skip the proxy, so every fingerprint that
  // vouches for proxy routing must rotate with it.
  await store.updateProxySettings({ defaultPolicy: "none", noProxy: "internal.test" });
  const after = store.configurationSnapshot(session.id, "model.select", "model");
  const afterWeb = store.configurationSnapshot(session.id, "web.credential", "web");
  assert.notEqual(after.resourceVersions.policies, beforePolicies, "policies fingerprint must rotate on a noProxy edit");
  assert.notEqual(afterWeb.resourceVersions.webProxy, beforeWebProxy, "webProxy fingerprint must rotate on a noProxy edit");

  // An identical re-save keeps the fingerprints stable: only real changes rotate.
  await store.updateProxySettings({ defaultPolicy: "none", noProxy: "internal.test" });
  const again = store.configurationSnapshot(session.id, "model.select", "model");
  const againWeb = store.configurationSnapshot(session.id, "web.credential", "web");
  assert.equal(again.resourceVersions.policies, after.resourceVersions.policies);
  assert.equal(againWeb.resourceVersions.webProxy, afterWeb.resourceVersions.webProxy);
});

test("SessionStore migrates legacy web proxy modes into the authenticated settings projection", async (context) => {
  for (const mode of ["environment", "direct", "custom"] as const) {
    const tempRoot = resolve(process.cwd(), ".tmp", `proxy-migration-${mode}-${Date.now()}-${process.pid}`);
    await mkdir(tempRoot, { recursive: true });
    context.after(() => rm(tempRoot, { force: true, recursive: true }));

    const initial = new SessionStore(tempRoot);
    await initial.load();
    const database = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"));
    const row = database.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string };
    const catalog = JSON.parse(row.json) as Record<string, unknown>;
    delete catalog.proxyServers;
    delete catalog.proxyDefaultPolicy;
    delete catalog.mcpProxyPolicies;
    const webSettings = catalog.webSettings as Record<string, unknown>;
    delete webSettings.proxyPolicy;
    webSettings.proxyMode = mode;
    database.prepare("UPDATE catalog_state SET json = ? WHERE id = 1").run(JSON.stringify(catalog));
    if (mode === "custom") {
      // [W34-①] The fully-lazy key means a load with no writes leaves no
      // key file yet; resolving it here plays the write path's role (the
      // write of the legacy row below is exactly such a write).
      await initial.ensureSecretKey();
      const key = await readFile(resolve(tempRoot, "model-secrets.key"));
      database.prepare("INSERT INTO web_proxy_secret (id, encrypted_url) VALUES (1, ?)")
        .run(encryptModelApiToken(key, "web:proxy", "http://legacy-user:legacy-pass@proxy.example.test:3128"));
    }
    database.close();

    const migrated = new SessionStore(tempRoot);
    await migrated.load();
    const web = migrated.getWebSettings();
    if (mode === "direct") {
      assert.equal(web.proxyPolicy, "none");
      assert.deepEqual(migrated.resolveProxy(web.proxyPolicy), { mode: "direct" });
    } else if (mode === "environment") {
      assert.equal(web.proxyPolicy, "inherit");
      assert.deepEqual(migrated.resolveProxy(web.proxyPolicy), { mode: "environment" });
    } else {
      assert.match(web.proxyPolicy, /^proxy:/);
      assert.deepEqual(migrated.resolveProxy(web.proxyPolicy), {
        mode: "url",
        url: "http://legacy-user:legacy-pass@proxy.example.test:3128",
      });
      assert.equal(
        migrated.getProxySettings().servers.find((server) => server.id === web.proxyPolicy.slice("proxy:".length))?.url,
        "http://legacy-user:legacy-pass@proxy.example.test:3128",
      );
    }
    const migratedDatabase = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"), { readOnly: true });
    assert.equal(migratedDatabase.prepare("SELECT 1 FROM web_proxy_secret WHERE id = 1").get(), undefined);
    migratedDatabase.close();
  }
});

test("proxy settings project supported authenticated URLs while catalog and SQLite remain secret-safe", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `proxy-plaintext-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const urls = [
    "http://plain.example.test:8080",
    "https://tls.example.test:8443",
    "socks5://research%40team:p%40ss%3Aword%2Fpart%23tag%25space%20here@proxy.example.test:1080",
  ];
  const created = [];
  for (const [index, url] of urls.entries()) {
    const server = await store.createProxyServer({ kind: "custom_url", name: `Protocol ${index}`, url });
    assert.equal(server.url, new URL(url).toString());
    created.push(server);
  }

  const settings = store.getProxySettings();
  for (const server of created) {
    assert.equal(settings.servers.find((entry) => entry.id === server.id)?.url, server.url);
  }
  const updated = await store.updateProxyServer(created[0]!.id, {
    url: "socks5://new-user:new-pass@updated.example.test:1080",
  });
  assert.equal(updated.url, "socks5://new-user:new-pass@updated.example.test:1080");
  assert.equal(
    store.getProxySettings().servers.find((server) => server.id === updated.id)?.url,
    updated.url,
  );

  const database = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"), { readOnly: true });
  const catalog = database.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string };
  const secrets = database.prepare("SELECT encrypted_url FROM proxy_server_secrets").all() as Array<{ encrypted_url: string }>;
  database.close();
  assert.doesNotMatch(catalog.json, /research%40team|new-user|new-pass/);
  assert.equal(secrets.some((row) => /research%40team|new-user|new-pass/.test(row.encrypted_url)), false);

  const rejected = "http://leak-user:leak-password@proxy.example.test:8080/#fragment";
  await assert.rejects(
    store.createProxyServer({ kind: "custom_url", name: "Invalid", url: rejected }),
    (error: Error) => error.message === "The proxy URL cannot contain a fragment"
      && !error.message.includes("leak-user")
      && !error.message.includes("leak-password"),
  );
  // A path or query is never sent by any consumer, so saving one would store a
  // setting the proxy never sees.
  for (const [url, message] of [
    ["http://leak-user:leak-password@proxy.example.test:8080/path", "The proxy URL cannot contain a path"],
    ["http://leak-user:leak-password@proxy.example.test:8080/?token=private", "The proxy URL cannot contain a query"],
  ] as const) {
    await assert.rejects(
      store.createProxyServer({ kind: "custom_url", name: "Invalid", url }),
      (error: Error) => error.message === message
        && !error.message.includes("leak-user")
        && !error.message.includes("leak-password")
        && !error.message.includes("private"),
    );
  }
});

test("recovering a large run stream does not load the whole file into the heap", { timeout: 120_000 }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `run-events-large-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });
  const project = await store.createProject("Large stream");
  const session = await store.createSession(project.id, "Replay", model.id);
  const run = await store.createSessionRun({
    prompt: "Big stream",
    sessionId: session.id,
    settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
  });
  await store.appendSessionRunEvent(session.id, run.id, { phase: "thinking", turn: 1, type: "agent.phase" });

  // Grow the stream well past what a single heap-resident copy would cost.
  // Reading it whole (readFile + split) allocated the file twice, which is how
  // a 236 MB subagent stream took the API down at startup.
  const streamPath = resolve(tempRoot, "run-events", session.id, run.id, "main.jsonl");
  const filler = "x".repeat(64 * 1024);
  const lines: string[] = [];
  for (let sequence = 2; sequence <= 1_600; sequence += 1) {
    lines.push(JSON.stringify({
      createdAt: new Date().toISOString(),
      event: { content: filler, phase: "thinking", turn: sequence, type: "agent.phase" },
      sequence,
    }));
  }
  await appendFile(streamPath, `${lines.join("\n")}\n`, "utf8");
  const { size } = await stat(streamPath);
  assert.ok(size > 100 * 1024 * 1024, `stream should exceed 100 MB, saw ${size}`);

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  global.gc?.();
  const before = process.memoryUsage().heapUsed;
  // Appending forces tail recovery, the path that used to read the file whole.
  const appended = await reopened.appendSessionRunEvent(session.id, run.id, {
    phase: "thinking",
    turn: 1_601,
    type: "agent.phase",
  });
  const grew = process.memoryUsage().heapUsed - before;
  assert.equal(appended.sequence, 1_601, "recovery resumes after the highest sequence on disk");
  assert.ok(grew < size / 4, `tail recovery should not hold the file on the heap: grew ${grew} for a ${size} byte stream`);
});

test("run event streams repair a torn tail and keep sequences monotonic", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `run-events-torn-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });
  const project = await store.createProject("Torn tail");
  const session = await store.createSession(project.id, "Replay", model.id);
  const run = await store.createSessionRun({
    prompt: "Crash mid-write",
    sessionId: session.id,
    settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
  });
  await store.appendSessionRunEvent(session.id, run.id, { phase: "thinking", turn: 1, type: "agent.phase" });
  const streamPath = resolve(tempRoot, "run-events", session.id, run.id, "main.jsonl");
  await writeFile(streamPath, `${await readFile(streamPath, "utf8")}{"sequence":2,"createdAt":"20`, "utf8");

  assert.equal((await store.listSessionRunEvents(session.id, run.id)).length, 1, "a torn tail is ignored on read");

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  const appended = await reopened.appendSessionRunEvent(session.id, run.id, {
    phase: "thinking",
    turn: 2,
    type: "agent.phase",
  });
  assert.equal(appended.sequence, 2, "the repaired tail frees its sequence");
  const records = await reopened.listSessionRunEvents(session.id, run.id);
  assert.deepEqual(records.map((record) => record.sequence), [1, 2]);
});

test("run event replay skips JSON records of the wrong shape between valid events", async () => {
  const tempRoot = await mkdtemp(resolve(tmpdir(), "sd-run-record-shape-"));
  const store = new SessionStore(tempRoot);
  try {
    await store.load();
    const model = await store.createModel({ apiToken: "token", baseUrl: "https://models.example.test/v1", model: "model", name: "Model" });
    const project = await store.createProject("Run event replay");
    const session = await store.createSession(project.id, "Replay", model.id);
    const run = await store.createSessionRun({
      prompt: "Read past a bad record", sessionId: session.id,
      settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
    });
    for (const turn of [1, 2]) {
      await store.appendSessionRunEvent(session.id, run.id, { phase: "thinking", turn, type: "agent.phase" });
    }
    const path = resolve(tempRoot, "run-events", session.id, run.id, "main.jsonl");
    const [first, second] = (await readFile(path, "utf8")).trim().split("\n");
    const wrongEvent = JSON.stringify({ sequence: 100, createdAt: "2026-11-25T00:00:00.000Z", event: true });
    await writeFile(path, [first, "null", "[]", "{}", wrongEvent, second, ""].join("\n"), "utf8");
    const events = await store.listSessionRunEvents(session.id, run.id);
    assert.deepEqual(events.map((record) => record.sequence), [1, 2]);
    assert.deepEqual(events.map((record) => record.event), [1, 2].map((turn) => ({ phase: "thinking", turn, type: "agent.phase" })));
  } finally {
    store.close();
    await rm(tempRoot, { force: true, recursive: true });
  }
});

test("legacy array run event files stay readable and later appends continue their sequences", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `run-events-legacy-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });
  const project = await store.createProject("Legacy replay");
  const session = await store.createSession(project.id, "Replay", model.id);
  const run = await store.createSessionRun({
    prompt: "Recorded before the stream layout",
    sessionId: session.id,
    settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
  });
  const legacy = [
    {
      createdAt: "2026-07-01T00:00:00.000Z",
      event: { droppedEvents: 7, type: "run.history.truncated" },
      runId: run.id,
      sequence: 3,
      sessionId: session.id,
    },
    {
      createdAt: "2026-07-01T00:00:01.000Z",
      event: { content: "Persisted thought", turn: 1, type: "assistant.thinking.snapshot" },
      runId: run.id,
      sequence: 4,
      sessionId: session.id,
    },
  ];
  await mkdir(resolve(tempRoot, "run-events", session.id), { recursive: true });
  await writeFile(
    resolve(tempRoot, "run-events", session.id, `${run.id}.json`),
    JSON.stringify(legacy, null, 2),
    "utf8",
  );

  const replay = await store.listSessionRunEvents(session.id, run.id);
  assert.deepEqual(replay.map((record) => record.sequence), [3, 4], "legacy records replay untouched");

  const appended = await store.appendSessionRunEvent(session.id, run.id, {
    request: {
      action: "code",
      createdAt: "2026-07-01T00:00:02.000Z",
      decidedAt: "2026-07-01T00:00:03.000Z",
      id: "permission-legacy",
      resource: "workspace-code",
      sessionId: session.id,
      state: "cancelled",
      summary: "Recovered approval",
    },
    type: "permission.resolved",
  });
  assert.equal(appended.sequence, 5, "recovery events continue after the legacy sequence");
  const merged = await store.listSessionRunEvents(session.id, run.id);
  assert.deepEqual(merged.map((record) => record.sequence), [3, 4, 5], "legacy and stream records merge in order");
});

test("run child streams append independently of the main timeline", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `run-streams-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });
  const project = await store.createProject("Child streams");
  const session = await store.createSession(project.id, "Replay", model.id);
  const run = await store.createSessionRun({
    prompt: "Parallel tools",
    sessionId: session.id,
    settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
  });

  await store.appendSessionRunEvent(session.id, run.id, { phase: "thinking", turn: 1, type: "agent.phase" });
  const toolChunk = await store.appendRunStreamEvent(session.id, run.id, "tool-call-1", {
    delta: "stdout: partial",
    type: "assistant.delta",
  });
  assert.equal(toolChunk.sequence, 1, "child streams keep their own sequence space");
  assert.equal((await store.listRunStreamEvents(session.id, run.id, "tool-call-1")).length, 1);
  assert.equal((await store.listSessionRunEvents(session.id, run.id)).length, 1, "the main timeline is unaffected");
  await assert.rejects(store.appendRunStreamEvent(session.id, run.id, "../escape", { phase: "thinking", turn: 1, type: "agent.phase" }), /Invalid run stream id/);
});

test("SessionStore serializes concurrent artifact job updates and writes complete JSON", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `artifact-job-concurrency-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });
  const project = await store.createProject("Concurrent artifact jobs");
  const session = await store.createSession(project.id, "Downloads", model.id);
  const timestamp = new Date().toISOString();
  const jobs: ArtifactJob[] = Array.from({ length: 12 }, (_, index) => ({
    attempts: 0,
    createdAt: timestamp,
    id: `job-${index}`,
    maxAttempts: 3,
    permissionAuthorizationId: `authorization-${index}`,
    planId: `plan-${index}`,
    progress: { bytesDownloaded: 0, filesCompleted: 0, filesTotal: 1 },
    projectId: project.id,
    sessionId: session.id,
    sourceId: "pubmed",
    sourceRecordId: `record-${index}`,
    state: "queued",
    updatedAt: timestamp,
  }));
  for (const job of jobs) await store.appendArtifactJob(job);

  await Promise.all(jobs.map((job, index) => store.replaceArtifactJob({
    ...job,
    attempts: 1,
    progress: { ...job.progress, bytesDownloaded: index + 1 },
    state: "running",
    updatedAt: new Date(Date.now() + index + 1).toISOString(),
  })));

  const persisted = await store.listArtifactJobs(session.id);
  assert.equal(persisted.length, jobs.length);
  assert.deepEqual(
    persisted.map((job) => [job.id, job.attempts, job.progress.bytesDownloaded, job.state]),
    jobs.map((job, index) => [job.id, 1, index + 1, "running"]),
  );
  const artifactJobsDirectory = resolve(tempRoot, "artifact-jobs");
  const persistedJson = await readFile(resolve(artifactJobsDirectory, `${session.id}.json`), "utf8");
  assert.doesNotThrow(() => JSON.parse(persistedJson));
  assert.deepEqual((await readdir(artifactJobsDirectory)).filter((name) => name.endsWith(".tmp")), []);
});

test("SessionStore serializes concurrent session run mutations without losing updates", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `session-run-concurrency-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });
  const project = await store.createProject("Concurrent session runs");
  const session = await store.createSession(project.id, "Queue", model.id);
  const settingsSnapshot = store.resolveRuntimeSettings(session.id).effective;

  const first = await store.createSessionRun({ prompt: "first prompt", sessionId: session.id, settingsSnapshot });

  // A field update of the current run racing a follow-up creation must keep both writes.
  const [updated, second] = await Promise.all([
    store.updateSessionRun(session.id, first.id, { userMessageId: "user-message-1" }),
    store.createSessionRun({ prompt: "second prompt", sessionId: session.id, settingsSnapshot }),
  ]);
  assert.equal(updated.userMessageId, "user-message-1");
  assert.equal(second.status, "queued");
  const afterRace = await store.listSessionRuns(session.id);
  assert.deepEqual(afterRace.map((run) => run.id).toSorted(), [first.id, second.id].toSorted(), "neither writer is lost");
  assert.equal(afterRace.find((run) => run.id === first.id)?.userMessageId, "user-message-1");

  // A conditional status transition racing another creation must keep both effects.
  const [started, third] = await Promise.all([
    store.updateSessionRunStatusIfCurrent(session.id, first.id, "queued", "running", { startedAt: new Date().toISOString() }),
    store.createSessionRun({ prompt: "third prompt", sessionId: session.id, settingsSnapshot }),
  ]);
  assert.equal(started?.status, "running");
  assert.ok((await store.getSessionRun(session.id, third.id)), "the concurrently created run survives the status update");

  // The conditional update keeps its guard semantics: a stale expectation changes nothing.
  assert.equal(await store.updateSessionRunStatusIfCurrent(session.id, first.id, "queued", "cancelled"), undefined);
  assert.equal((await store.getSessionRun(session.id, first.id))?.status, "running");

  const burst = await Promise.all(Array.from({ length: 8 }, (_, index) => store.createSessionRun({
    prompt: `burst prompt ${index}`,
    sessionId: session.id,
    settingsSnapshot,
  })));
  const persisted = await store.listSessionRuns(session.id);
  assert.equal(persisted.length, 3 + burst.length, "no concurrently created run is dropped");
  const queueOrders = persisted.map((run) => run.queueOrder);
  assert.equal(new Set(queueOrders).size, queueOrders.length, "queueOrder stays unique");
  assert.deepEqual(queueOrders, queueOrders.toSorted((left, right) => left - right), "listSessionRuns returns queue order");
  const persistedJson = await readFile(resolve(tempRoot, "session-runs", `${session.id}.json`), "utf8");
  assert.doesNotThrow(() => JSON.parse(persistedJson));
});

test("SessionStore serializes concurrent execution appends without losing provenance", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `execution-run-concurrency-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({ apiToken: "token", baseUrl: "https://models.example.test/v1", model: "model", name: "Model" });
  const project = await store.createProject("Concurrent execution runs");
  const session = await store.createSession(project.id, "Executions", model.id);
  const timestamp = new Date().toISOString();
  const ref = { hash: "0".repeat(64), size: 0 };
  const runs: ExecutionRun[] = Array.from({ length: 12 }, (_, index) => ({
    cgroupMode: "none", code: ref, createdFiles: [], environmentRevisionId: "system-python3-bwrap-v1",
    envSnapshot: ref, exitCode: 0, finishedAt: timestamp, id: `execution-${index}`,
    kernelId: `ephemeral:execution-${index}`, kernelMode: "ephemeral", language: "python",
    modifiedFiles: [], networkPolicy: "none", permissionEpochId: session.permissionEpochId,
    runnerVersion: "test", sandbox: "bubblewrap", sessionId: session.id, startedAt: timestamp,
    status: "succeeded", stderr: ref, stdout: ref, tool: "run_python", toolVersion: "test",
    turnId: `turn-${index}`, workingDirectory: `/workspace/subagents/${index}`,
  }));
  await Promise.all(runs.map((run) => store.appendExecutionRun(run)));
  assert.deepEqual((await store.listExecutionRuns(session.id)).map((run) => run.id), runs.map((run) => run.id));
  await Promise.all(Array.from({ length: 20 }, () => store.appendExecutionRun(structuredClone(runs[0]!))));
  assert.equal((await store.listExecutionRuns(session.id)).length, runs.length, "recovery commits do not duplicate a run");
  await assert.rejects(store.appendExecutionRun({ ...runs[0]!, exitCode: 1 }), /EXECUTION_RESULT_CONFLICT/);
  assert.equal((await store.listExecutionRuns(session.id))[0]!.exitCode, 0, "a conflicting retry cannot replace immutable provenance");
  const unknown: ExecutionRun = { ...runs[0]!, id: "recovered", status: "unconfirmed", exitCode: null };
  await store.appendExecutionRun(unknown);
  await assert.rejects(store.appendExecutionRun({ ...unknown, status: "succeeded", runnerId: "different-runner" }), /EXECUTION_RESULT_CONFLICT/);
  const settled: ExecutionRun = { ...unknown, status: "failed", exitCode: 127, resultDigest: "a".repeat(64) };
  await Promise.all(Array.from({ length: 12 }, () => store.appendExecutionRun(settled)));
  assert.deepEqual((await store.listExecutionRuns(session.id)).filter(run => run.id === unknown.id), [unknown, settled]);
  await assert.rejects(store.appendExecutionRun({ ...settled, resultDigest: "b".repeat(64) }), /EXECUTION_RESULT_CONFLICT/);
  await assert.rejects(store.appendExecutionRun(unknown), /EXECUTION_RESULT_CONFLICT/);
  // Older append-only writers could leave a later unknown observation after
  // an already settled row. It must never hide that immutable terminal result.
  const legacyRows = await store.listExecutionRuns(session.id);
  await writeFile(resolve(tempRoot, "execution-runs", `${session.id}.json`), JSON.stringify([...legacyRows, unknown]));
  await assert.rejects(store.appendExecutionRun({ ...settled, resultDigest: "c".repeat(64) }), /EXECUTION_RESULT_CONFLICT/);
  await store.appendExecutionRun(settled);
  assert.equal((await store.listExecutionRuns(session.id)).filter(run => run.id === settled.id && run.status !== "unconfirmed").length, 1);

});

test("SessionStore recovery deduplicates derivations and does not rewind later Workspace outputs", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `execution-recovery-${Date.now()}-${process.pid}`);
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Recovery provenance");
  const session = await store.createSession(project.id, "Recovery", {}, {}, { allowUnconfiguredModel: true });
  const derivation: ArtifactDerivation = {
    id: "execution-output:stable-key", sessionId: session.id, content: { hash: "a".repeat(64), size: 4 },
    createdAt: "2026-10-20T01:00:00.000Z", executionRunIds: ["execution-original"],
    path: "output.txt", sourceType: "generated", turnId: "turn-original",
  };
  await Promise.all(Array.from({ length: 20 }, () => store.appendArtifactDerivations(session.id, [derivation])));
  assert.equal((await store.listArtifactDerivations(session.id)).length, 1);
  await assert.rejects(store.appendArtifactDerivations(session.id, [{ ...derivation,
    content: { hash: "b".repeat(64), size: 4 } }]), /EXECUTION_RESULT_CONFLICT/);
  const input = { contentHash: derivation.content.hash, executionRunId: "execution-original", mode: "write" as const,
    modifiedAt: derivation.createdAt, origin: "tool" as const, path: derivation.path, runId: derivation.turnId,
    size: 4, toolCallId: "tool-original", toolName: "run_shell" };
  // Fail after the revision was added in memory but before its durable save.
  // An immediate retry must reflush, not just return the cached revision.
  const persistence = store as unknown as { saveCatalog(): Promise<void> };
  const saveCatalog = persistence.saveCatalog.bind(store);
  let failSave = true;
  persistence.saveCatalog = async () => {
    if (failSave) { failSave = false; throw new Error("injected catalog write failure"); }
    await saveCatalog();
  };
  await assert.rejects(store.recordWorkspaceFileRevision(session.id, input), /injected catalog write failure/);
  const original = await store.recordWorkspaceFileRevision(session.id, input);
  const afterRetry = new SessionStore(tempRoot);
  await afterRetry.load();
  assert.equal(afterRetry.getWorkspaceFileProvenance(session.id, input.path)!.currentRevision.id, original.id);
  const newer = await store.recordWorkspaceFileRevision(session.id, { ...input, contentHash: "b".repeat(64),
    executionRunId: "execution-newer", modifiedAt: "2026-10-20T01:01:00.000Z" });
  const restarted = new SessionStore(tempRoot);
  await restarted.load();
  // A retry may see a different live mtime; the receipt must keep the original
  // immutable attribution and must not project an old execution as current.
  const retries = await Promise.all(Array.from({ length: 20 }, () => restarted.recordWorkspaceFileRevision(session.id,
    { ...input, modifiedAt: "2026-10-20T01:02:00.000Z" })));
  assert.ok(retries.every((entry) => entry.id === original.id));
  const provenance = restarted.getWorkspaceFileProvenance(session.id, input.path)!;
  assert.equal(provenance.revisions.length, 2);
  assert.equal(provenance.currentRevision.id, newer.id);
  await assert.rejects(restarted.recordWorkspaceFileRevision(session.id,
    { ...input, contentHash: "c".repeat(64) }), /EXECUTION_RESULT_CONFLICT/);
  await restarted.appendArtifactDerivations(session.id, [structuredClone(derivation)]);
  assert.equal((await restarted.listArtifactDerivations(session.id)).length, 1);
});

test("SessionStore encrypts model API tokens and preserves them across reloads", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-model-secrets-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "stored-provider-token",
    baseUrl: "https://models.example.test/v1",
    model: "science-model",
    name: "Science model",
  });
  assert.equal(model.hasApiToken, true);
  assert.equal(store.getModelApiToken(model.id), "stored-provider-token");
  const sqliteFiles = await Promise.all(["catalog.sqlite", "catalog.sqlite-wal"].map(async (name) => {
    try {
      return await readFile(resolve(tempRoot, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return Buffer.alloc(0);
      throw error;
    }
  }));
  assert.doesNotMatch(Buffer.concat(sqliteFiles).toString("utf8"), /stored-provider-token/);
  assert.equal((await readFile(resolve(tempRoot, "model-secrets.key"))).length, 32);
  assert.equal((await stat(resolve(tempRoot, "model-secrets.key"))).mode & 0o777, 0o600);

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  // [W34-①] The fully-lazy key is not resolved during load(); the sync
  // credential reads below play the http dispatcher's guard role.
  await reopened.ensureSecretKey();
  assert.equal(reopened.getModel(model.id)?.hasApiToken, true);
  assert.equal(reopened.getModelApiToken(model.id), "stored-provider-token");

  await reopened.updateModel(model.id, {
    baseUrl: model.baseUrl,
    model: model.model,
    name: "Renamed science model",
    vision: true,
  });
  assert.equal(reopened.getModelApiToken(model.id), "stored-provider-token");

  const cleared = await reopened.updateModel(model.id, {
    apiToken: null,
    baseUrl: model.baseUrl,
    model: model.model,
    name: model.name,
    vision: false,
  });
  assert.equal(cleared.hasApiToken, false);
  assert.equal(reopened.getModelApiToken(model.id), undefined);
});

test("SessionStore keeps a model's probe limit across edits and reloads", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-model-probe-limit-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    baseUrl: "https://models.example.test/v1",
    connectivityTimeoutMs: 12_000,
    model: "science-model",
    name: "Science model",
  });
  assert.equal(model.connectivityTimeoutMs, 12_000);

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.equal(reopened.getModel(model.id)?.connectivityTimeoutMs, 12_000);
  // The whole-record PUT omits the limit; that keeps the stored value rather
  // than resetting it to the default.
  await reopened.updateModel(model.id, {
    baseUrl: model.baseUrl,
    model: model.model,
    name: "Renamed science model",
    vision: false,
  });
  assert.equal(reopened.getModel(model.id)?.connectivityTimeoutMs, 12_000);
  // A value outside the product bounds is clamped, not rejected: the clients
  // refuse it first, and an older row must still load.
  const clamped = await reopened.updateModel(model.id, {
    baseUrl: model.baseUrl,
    connectivityTimeoutMs: 120_000,
    model: model.model,
    name: model.name,
    vision: false,
  });
  assert.equal(clamped.connectivityTimeoutMs, 60_000);
  assert.equal(reopened.getModel(model.id)?.connectivityTimeoutMs, 60_000);
});

test("SessionStore keeps the last probe result without moving the profile revision", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-model-probe-result-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    baseUrl: "https://models.example.test/v1",
    model: "science-model",
    name: "Science model",
  });
  const record = {
    category: "timeout" as const,
    destination: { apiProtocol: "openai-chat-completions" as const, apiVariant: "openai" as const, baseUrl: model.baseUrl },
    latencyMs: 300,
    message: "The probe timed out",
    ok: false,
    testedAt: "2026-12-07T00:00:00.000Z",
    timeoutMs: 300,
  };
  await store.recordModelConnectivityTest(model.id, record);
  assert.deepEqual(store.getModel(model.id)?.lastConnectivityTest, record);
  // The settings page still holds this revision; bumping it would make the
  // next click answer 409 "the destination changed".
  assert.equal(store.getModel(model.id)?.updatedAt, model.updatedAt);

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.deepEqual(reopened.getModel(model.id)?.lastConnectivityTest, record);
  await reopened.updateModel(model.id, {
    baseUrl: model.baseUrl,
    model: model.model,
    name: "Renamed science model",
    vision: false,
  });
  assert.deepEqual(reopened.getModel(model.id)?.lastConnectivityTest, record, "editing another field must keep the result");

  await reopened.clearModelConnectivityTest(model.id);
  assert.equal(reopened.getModel(model.id)?.lastConnectivityTest, undefined);
});

test("SessionStore persists model protocol settings and migrates legacy defaults", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-model-protocol-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const responses = await store.createModel({
    apiProtocol: "openai-responses",
    apiVariant: "responses",
    baseUrl: "https://models.example.test/v1",
    model: "reasoner",
    name: "Responses model",
    thinkingEffort: "max",
    thinkingMode: "enabled",
  });
  assert.equal(responses.apiProtocol, "openai-responses");
  assert.equal(responses.apiVariant, "responses");
  assert.equal(responses.thinkingMode, "enabled");
  assert.equal(responses.thinkingEffort, "max");

  const database = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"));
  const row = database.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string };
  const catalog = JSON.parse(row.json) as PersistedCatalog;
  catalog.models.push({
    baseUrl: "https://legacy.example.test/api/plan",
    createdAt: "2026-08-01T00:00:00.000Z",
    hasApiToken: false,
    id: "legacy-anthropic",
    model: "legacy",
    name: "Legacy",
    proxyPolicy: "inherit",
    updatedAt: "2026-08-01T00:00:00.000Z",
    vision: false,
  });
  database.prepare("UPDATE catalog_state SET json = ? WHERE id = 1").run(JSON.stringify(catalog));
  database.close();

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  // The legacy profile is also adopted by a migrated provider, so assert the
  // adoption separately and the rest of the shape exactly.
  const legacy = reopened.getModel("legacy-anthropic")!;
  const legacyProvider = reopened.getProvider(legacy.providerId);
  assert.equal(legacyProvider?.baseUrl, "https://legacy.example.test/api/plan");
  assert.equal(legacyProvider?.apiProtocol, "anthropic-messages");
  const { providerId: _adopted, ...legacyProfile } = legacy;
  assert.deepEqual(legacyProfile, {
    apiProtocol: "anthropic-messages",
    apiVariant: "anthropic-adaptive",
    baseUrl: "https://legacy.example.test/api/plan",
    createdAt: "2026-08-01T00:00:00.000Z",
    hasApiToken: false,
    id: "legacy-anthropic",
    model: "legacy",
    name: "Legacy",
    proxyPolicy: "inherit",
    thinkingEffort: "high",
    thinkingMode: "auto",
    updatedAt: "2026-08-01T00:00:00.000Z",
    vision: false,
  });
  await assert.rejects(reopened.createModel({
    apiProtocol: "anthropic-messages",
    apiVariant: "deepseek",
    baseUrl: "https://invalid.example.test/v1",
    model: "invalid",
    name: "Invalid",
  }), /not valid for anthropic-messages/);
});

test("SessionStore preserves provider model context across user turns", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `message-model-context-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({ apiToken: "test-token", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("Project");
  const session = await store.createSession(project.id, "Session", { modelId: model.id });
  const modelContext = [{
    role: "assistant",
    content: "answer",
    reasoning_content: "reasoning",
    tool_calls: [{ id: "call-1", type: "function", function: { name: "lookup", arguments: "{}" } }],
  }];
  await store.appendMessage(session.id, "assistant", "answer", model, undefined, undefined, "message", modelContext);

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.deepEqual((await reopened.readMessages(session.id))[0]!.modelContext, modelContext);
});

test("SessionStore removes the legacy demo profile and preserves unavailable session choices", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-demo-migration-${Date.now()}-${process.pid}`);
  await mkdir(resolve(tempRoot, "messages"), { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const now = new Date().toISOString();
  await writeFile(resolve(tempRoot, "catalog.json"), `${JSON.stringify({
    models: [
      {
        baseUrl: "",
        builtin: true,
        createdAt: "1970-01-01T00:00:00.000Z",
        demoMode: true,
        id: "builtin-demo",
        model: "deterministic-demo",
        name: "Deterministic demo",
        updatedAt: "1970-01-01T00:00:00.000Z",
        vision: false,
      },
      {
        baseUrl: "https://models.example.test/v1",
        builtin: false,
        createdAt: now,
        demoMode: false,
        id: "configured-model",
        model: "science-model",
        name: "Science model",
        updatedAt: now,
        vision: true,
      },
    ],
    projects: [{ createdAt: now, id: "project-1", name: "Legacy project" }],
    sessions: [{
      approvalMode: "always_allow",
      createdAt: now,
      id: "session-1",
      modelId: "builtin-demo",
      projectId: "project-1",
      reviewModelId: "builtin-demo",
      title: "Legacy task",
      updatedAt: now,
    }, {
      approvalMode: "never_ask",
      createdAt: now,
      id: "session-2",
      modelId: "configured-model",
      projectId: "project-1",
      reviewModelId: "configured-model",
      title: "Legacy never-ask task",
      updatedAt: now,
    }],
  }, null, 2)}\n`, "utf8");
  await writeFile(resolve(tempRoot, "messages", "session-1.json"), "[]\n", "utf8");

  const store = new SessionStore(tempRoot);
  await store.load();

  assert.deepEqual(store.listModels().map((model) => model.id), ["configured-model"]);
  // The deleted choice survives in overrides; compatibility mirrors show availability.
  assert.equal(store.getSession("session-1")?.modelId, undefined);
  assert.equal(store.getSession("session-1")?.reviewModelId, undefined);
  assert.equal(store.getSession("session-1")?.approvalMode, "always_allow");
  assert.equal(store.getSession("session-2")?.approvalMode, "always_allow");
  assert.ok(store.getSession("session-1")?.permissionEpochId);
  const migrated = await readPersistedCatalog(tempRoot);
  assert.equal(migrated.models.length, 1);
  assert.equal(migrated.models[0]?.id, "configured-model");
  assert.equal("builtin" in migrated.models[0]!, false);
  assert.equal("demoMode" in migrated.models[0]!, false);
  assert.equal(migrated.sessions[0]?.modelId, undefined);
  assert.equal(migrated.sessions[0]?.reviewModelId, undefined);
  assert.equal(migrated.sessions[0]?.approvalMode, "always_allow");
  const migratedNeverAsk = migrated.sessions.find((session) => session.id === "session-2");
  assert.equal(migratedNeverAsk?.approvalMode, "always_allow");
  assert.deepEqual(migrated.sessions[0]?.settingsOverrides, {
    enabledConnectorIds: [],
    modelId: "builtin-demo",
    reviewModelId: "builtin-demo",
    semanticReviewEnabled: true,
  });
  assert.deepEqual(migrated.projects[0]?.settingsOverrides, {});
});

test("SessionStore leaves legacy sessions unassigned when no configured model exists", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-empty-migration-${Date.now()}-${process.pid}`);
  await mkdir(resolve(tempRoot, "messages"), { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const now = new Date().toISOString();
  await writeFile(resolve(tempRoot, "catalog.json"), `${JSON.stringify({
    projects: [{ createdAt: now, id: "project-1", name: "Legacy project" }],
    sessions: [{ createdAt: now, id: "session-1", projectId: "project-1", title: "Legacy task", updatedAt: now }],
  }, null, 2)}\n`, "utf8");
  await writeFile(resolve(tempRoot, "messages", "session-1.json"), "[]\n", "utf8");

  const store = new SessionStore(tempRoot);
  await store.load();

  assert.deepEqual(store.listModels(), []);
  assert.equal(store.getSession("session-1")?.modelId, undefined);
  assert.equal(store.getSession("session-1")?.reviewModelId, undefined);
  assert.equal(store.getSessionPermissionEpoch("session-1")?.networkPolicy, "none");
  const migrated = await readPersistedCatalog(tempRoot);
  assert.deepEqual(migrated.models, []);
  assert.equal("modelId" in migrated.sessions[0]!, false);
  assert.equal(migrated.sessions[0]?.permissionEpochId, migrated.permissionEpochs[0]?.id);
});

test("SessionStore migrates legacy delegation tracks into subagent records", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-subagent-migration-${Date.now()}-${process.pid}`);
  await mkdir(resolve(tempRoot, "messages"), { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const now = new Date().toISOString();
  await writeFile(resolve(tempRoot, "catalog.json"), `${JSON.stringify({
    delegationTracks: [{
      brief: {
        allowedToolNames: ["read_file"],
        expectedOutputPaths: ["report.md"],
        intendedSteps: ["Read inputs", "Write report"],
        outputSchema: "Markdown report",
        role: "Analyst",
        title: "Legacy analysis",
      },
      createdAt: now,
      id: "legacy-track",
      outputPaths: ["report.md"],
      parentTurnId: "turn-1",
      sessionId: "session-1",
      status: "completed",
      transcript: [{ content: "Done", createdAt: now, id: "message-1", kind: "assistant" }],
    }],
    projects: [{ createdAt: now, id: "project-1", name: "Legacy project" }],
    sessions: [{ createdAt: now, id: "session-1", projectId: "project-1", title: "Legacy session", updatedAt: now }],
  })}\n`, "utf8");
  await writeFile(resolve(tempRoot, "messages", "session-1.json"), "[]\n", "utf8");

  const store = new SessionStore(tempRoot);
  await store.load();

  const [subagent] = store.listSubagents("session-1");
  assert.equal(subagent?.id, "legacy-track");
  assert.equal(subagent?.input.description, "Legacy analysis");
  assert.match(subagent?.input.prompt ?? "", /Intended steps/);
  assert.equal(subagent?.maxTurns, DEFAULT_SUBAGENT_MAX_TURNS);
  assert.equal(subagent?.timeoutSeconds, DEFAULT_SUBAGENT_TIMEOUT_SECONDS);
  assert.deepEqual(subagent?.steps.map((step) => step.content), ["Done"]);
  const persisted = await readPersistedCatalog(tempRoot) as PersistedCatalog & Record<string, unknown>;
  assert.equal("delegationTracks" in persisted, false);
  assert.equal(Array.isArray(persisted.subagents), true);
});

test("SessionStore migrates legacy runtime settings once and preserves effective values across reloads", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-settings-migration-${Date.now()}-${process.pid}`);
  await mkdir(resolve(tempRoot, "messages"), { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const now = new Date().toISOString();
  await writeFile(resolve(tempRoot, "catalog.json"), `${JSON.stringify({
    models: [{
      baseUrl: "https://models.example.test/v1",
      createdAt: now,
      id: "configured-model",
      model: "science-model",
      name: "Science model",
      updatedAt: now,
      vision: false,
    }],
    projects: [{ createdAt: now, id: "project-1", name: "Legacy project" }],
    sessions: [{
      createdAt: now,
      enabledConnectorIds: ["pubmed", "uniprot"],
      enabledSkillIds: [],
      id: "session-1",
      modelId: "configured-model",
      projectId: "project-1",
      semanticReviewEnabled: false,
      title: "Legacy task",
      updatedAt: now,
    }],
  }, null, 2)}\n`, "utf8");
  await writeFile(resolve(tempRoot, "messages", "session-1.json"), "[]\n", "utf8");

  const store = new SessionStore(tempRoot);
  store.setAvailableSkillIds(["life-science-evidence-brief", "managed-skill"]);
  await store.load();
  // The legacy session carried an empty skill whitelist; under the `all` default
  // it now resolves to the whole installed catalog instead of nothing.
  assert.deepEqual(store.getSessionSettings("session-1"), {
    effective: {
      enabledConnectorIds: ["pubmed", "uniprot"],
      enabledSkillLibraries: [],
      enabledSkillIds: ["life-science-evidence-brief", "managed-skill"],
      modelId: "configured-model",
      semanticReviewEnabled: false,
      skillSelectionMode: "all",
    },
    overrides: {
      enabledConnectorIds: ["pubmed", "uniprot"],
      modelId: "configured-model",
      semanticReviewEnabled: false,
    },
    sources: {
      defaultApprovalMode: "unset",
      plugins: "unset",
      enabledConnectorIds: "session",
      enabledSkillLibraries: "unset",
      externalEnvironmentId: "unset",
      enabledSkillIds: "unset",
      ideaTreeOverride: "unset",
      modelId: "session",
      reviewModelId: "unset",
      reviewThinkingEffort: "unset",
      semanticReviewEnabled: "session",
      skillSelectionMode: "unset",
      thinkingEffort: "unset",
      thinkingMode: "unset",
    },
  });
  const firstPersisted = await readPersistedCatalog(tempRoot);

  const reopened = new SessionStore(tempRoot);
  reopened.setAvailableSkillIds(["life-science-evidence-brief", "managed-skill"]);
  await reopened.load();
  assert.deepEqual(reopened.getSessionSettings("session-1"), store.getSessionSettings("session-1"));
  assert.deepEqual(await readPersistedCatalog(tempRoot), firstPersisted);
});

test("SessionStore defaults new projects to every installed skill, with no mounted libraries", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-default-skills-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  store.setAvailableSkillIds(["life-science-evidence-brief", "managed-skill"]);
  await store.load();
  await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });

  const project = await store.createProject("Default skill project");
  assert.deepEqual(project.settingsOverrides, {
    enabledSkillIds: [],
    enabledSkillLibraries: [],
    skillSelectionMode: "all",
  });

  const session = await store.createSession(project.id, "Default skill session");
  const settings = store.getSessionSettings(session.id);
  assert.deepEqual(settings.effective.enabledSkillIds, ["life-science-evidence-brief", "managed-skill"]);
  assert.deepEqual(settings.effective.enabledSkillLibraries, []);
  assert.equal(settings.effective.skillSelectionMode, "all");
  assert.equal(settings.sources.enabledSkillIds, "project");
  assert.equal(settings.sources.enabledSkillLibraries, "project");
  assert.equal(settings.sources.skillSelectionMode, "project");
});

test("SessionStore refuses a second project with the same name", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-project-names-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const notes = await store.createProject("Notes");

  // Case and stray whitespace are the same name to a reader, so they are the
  // same name here.
  await assert.rejects(store.createProject("  notes "), (error: unknown) => {
    assert.ok(error instanceof SessionStoreHttpError);
    assert.equal(error.statusCode, 409);
    return true;
  });
  assert.deepEqual(store.listProjects().map((project) => project.name), ["Notes"]);

  // A rename collides the same way; re-saving a Project's own name does not.
  const other = await store.createProject("Other");
  await store.updateProject(other.id, { name: "OTHER" });
  await assert.rejects(store.updateProject(other.id, { name: "Notes" }), /already exists/);
  assert.equal(store.getProject(other.id)?.name, "OTHER");
  assert.equal(store.getProject(notes.id)?.name, "Notes");
});

test("SessionStore resolves and persists hierarchical runtime settings", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-settings-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  store.setAvailableSkillIds(["life-science-evidence-brief", "managed-skill"]);
  await store.load();
  const modelA = await store.createModel({
    apiToken: "token-a",
    baseUrl: "https://models.example.test/a",
    model: "model-a",
    name: "Model A",
  });
  const modelB = await store.createModel({
    apiToken: "token-b",
    baseUrl: "https://models.example.test/b",
    model: "model-b",
    name: "Model B",
  });
  await store.replaceGlobalSettings({
    enabledConnectorIds: ["pubmed"],
    modelId: modelA.id,
    reviewModelId: modelA.id,
    semanticReviewEnabled: true,
  });
  const project = await store.createProject("Hierarchical project", {
    enabledConnectorIds: [],
    enabledSkillIds: ["life-science-evidence-brief"],
    modelId: modelB.id,
    skillSelectionMode: "selected",
  });
  const session = await store.createSession(project.id, "Inherited session", {
    reviewModelId: modelB.id,
  });

  assert.deepEqual(store.getSessionSettings(session.id), {
    effective: {
      enabledConnectorIds: [],
      enabledSkillLibraries: [],
      enabledSkillIds: ["life-science-evidence-brief"],
      modelId: modelB.id,
      reviewModelId: modelB.id,
      semanticReviewEnabled: true,
      skillSelectionMode: "selected",
    },
    overrides: { reviewModelId: modelB.id },
    sources: {
      defaultApprovalMode: "unset",
      plugins: "unset",
      enabledConnectorIds: "project",
      enabledSkillLibraries: "unset",
      externalEnvironmentId: "unset",
      enabledSkillIds: "project",
      ideaTreeOverride: "unset",
      modelId: "project",
      reviewModelId: "session",
      reviewThinkingEffort: "unset",
      semanticReviewEnabled: "global",
      skillSelectionMode: "project",
      thinkingEffort: "unset",
      thinkingMode: "unset",
    },
  });

  await store.replaceProjectSettings(project.id, { modelId: modelA.id });
  assert.equal(store.resolveRuntimeSettings(session.id).effective.modelId, modelA.id);
  assert.equal(store.getSession(session.id)?.modelId, modelA.id);

  await store.replaceSessionSettings(session.id, {
    enabledConnectorIds: [],
    modelId: modelB.id,
  });
  await store.replaceProjectSettings(project.id, { modelId: modelA.id, semanticReviewEnabled: false });
  const overridden = store.getSessionSettings(session.id);
  assert.equal(overridden.effective.modelId, modelB.id);
  assert.equal(overridden.sources.modelId, "session");
  assert.deepEqual(overridden.effective.enabledConnectorIds, []);
  assert.equal(overridden.effective.semanticReviewEnabled, false);
  assert.equal(overridden.sources.semanticReviewEnabled, "project");

  const reopened = new SessionStore(tempRoot);
  reopened.setAvailableSkillIds(["life-science-evidence-brief", "managed-skill"]);
  await reopened.load();
  assert.deepEqual(reopened.getSessionSettings(session.id), overridden);
});

test("SessionStore seeds, validates, and persists product timeout settings", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-timeouts-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const seeded = new SessionStore(tempRoot, {
    gatewayIdleTimeoutMs: 12_000,
    gatewayTurnTimeoutMs: 0,
    kernelIdleTimeoutMs: 0,
    permissionWaitTimeoutMs: 0,
    runnerExecTimeoutMs: 0,
  });
  await seeded.load();
  assert.deepEqual(seeded.getTimeoutSettings(), {
    gatewayIdleTimeoutMs: 12_000,
    gatewayTurnTimeoutMs: 0,
    kernelIdleTimeoutMs: 0,
    permissionWaitTimeoutMs: 0,
    runnerExecTimeoutMs: 0,
  });
  assert.deepEqual(seeded.getQuotaSettings(), {
    runnerMaxOutputBytes: 1_073_741_824,
    runnerMaxWorkspaceBytes: 10_737_418_240,
    uploadMaxFileBytes: 1_073_741_824,
    uploadMaxRequestBytes: 10_737_418_240,
  });

  const saved = await seeded.replaceTimeoutSettings({
    gatewayIdleTimeoutMs: 240_000,
    gatewayTurnTimeoutMs: 1_200_000,
    kernelIdleTimeoutMs: 90_000,
    permissionWaitTimeoutMs: 30_000,
    runnerExecTimeoutMs: 120_000,
  });
  await assert.rejects(
    seeded.replaceTimeoutSettings({ ...saved, runnerExecTimeoutMs: -1 }),
    /non-negative integer/,
  );
  await assert.rejects(
    seeded.replaceTimeoutSettings({
      ...saved,
      gatewayIdleTimeoutMs: 240_000,
      gatewayTurnTimeoutMs: 120_000,
    }),
    /gatewayTurnTimeoutMs must be greater than or equal to gatewayIdleTimeoutMs when both timeouts are finite/,
  );
  assert.deepEqual(seeded.getTimeoutSettings(), saved);
  const quotas = await seeded.replaceQuotaSettings({
    runnerMaxOutputBytes: 0,
    runnerMaxWorkspaceBytes: 0,
    uploadMaxFileBytes: 0,
    uploadMaxRequestBytes: 0,
  });
  assert.deepEqual(quotas, {
    runnerMaxOutputBytes: 0,
    runnerMaxWorkspaceBytes: 0,
    uploadMaxFileBytes: 0,
    uploadMaxRequestBytes: 0,
  });
  await assert.rejects(
    seeded.replaceQuotaSettings({
      runnerMaxOutputBytes: -1,
      runnerMaxWorkspaceBytes: 0,
      uploadMaxFileBytes: 0,
      uploadMaxRequestBytes: 0,
    }),
    /non-negative integer number of bytes/,
  );

  const reopened = new SessionStore(tempRoot, {
    gatewayIdleTimeoutMs: 1,
    gatewayTurnTimeoutMs: 1,
    kernelIdleTimeoutMs: 1,
    permissionWaitTimeoutMs: 1,
    runnerExecTimeoutMs: 1,
  });
  await reopened.load();
  assert.deepEqual(reopened.getTimeoutSettings(), saved);
  assert.deepEqual(reopened.getQuotaSettings(), quotas);
});

test("a new data directory reports the shipped gateway idle timeout; one that saved a value keeps it", async (context) => {
  // #1821: the raised default reaches a directory that never saved a setting.
  // A saved value is the user's and is not rewritten by the upgrade.
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-timeouts-default-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const fresh = new SessionStore(tempRoot);
  await fresh.load();
  assert.equal(fresh.getTimeoutSettings().gatewayIdleTimeoutMs, 900_000);

  const saved = await fresh.replaceTimeoutSettings({ ...fresh.getTimeoutSettings(), gatewayIdleTimeoutMs: 240_000 });
  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.equal(reopened.getTimeoutSettings().gatewayIdleTimeoutMs, 240_000);
  assert.deepEqual(reopened.getTimeoutSettings(), saved);
});

test("a new data directory starts with the memory graph on, or off where no sidecar runs; an existing choice stays", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-memory-graph-seed-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const local = new SessionStore(resolve(tempRoot, "local"));
  await local.load();
  assert.equal(local.getMemoryGraphSettings().enabled, true);

  const docker = new SessionStore(resolve(tempRoot, "docker"), undefined, undefined, undefined, false);
  await docker.load();
  assert.equal(docker.getMemoryGraphSettings().enabled, false);
  // Switched on by the user, it stays on across restarts even where no sidecar runs.
  await docker.updateMemoryGraphSettings({ enabled: true });
  const reopened = new SessionStore(resolve(tempRoot, "docker"), undefined, undefined, undefined, false);
  await reopened.load();
  assert.equal(reopened.getMemoryGraphSettings().enabled, true);

  // A directory that already chose off keeps it under the new default.
  await local.updateMemoryGraphSettings({ enabled: false });
  const localAgain = new SessionStore(resolve(tempRoot, "local"));
  await localAgain.load();
  assert.equal(localAgain.getMemoryGraphSettings().enabled, false);
});

test("SessionStore seeds, validates, and persists memory-graph settings + password", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-memory-graph-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  // Default state: enabled on the local backend, no password, defaults for Bolt/User.
  const store = new SessionStore(tempRoot);
  await store.load();
  assert.deepEqual(store.getMemoryGraphSettings(), {
    enabled: true,
    backend: "local",
    neo4jHttp: "http://127.0.0.1:7474",
    neo4jUser: "neo4j",
    hasNeo4jPassword: false,
  });
  assert.equal(store.getMemoryGraphNeo4jPassword(), undefined);

  // The backend defaults to the local store and only moves when asked to.
  assert.equal((await store.updateMemoryGraphSettings({ backend: "neo4j" })).backend, "neo4j");
  assert.equal((await store.updateMemoryGraphSettings({ neo4jUser: "neo4j" })).backend, "neo4j");
  assert.equal((await store.updateMemoryGraphSettings({ backend: "local" })).backend, "local");
  await assert.rejects(
    store.updateMemoryGraphSettings({ backend: "sqlite" } as never),
    /backend must be/,
  );

  // 2B: saving the password alone does NOT flip enabled.
  assert.equal((await store.updateMemoryGraphSettings({ enabled: false })).enabled, false);
  const initialPassword = `pw-${randomUUID()}`;
  await store.updateMemoryGraphSettings({ neo4jPassword: initialPassword });
  assert.equal(store.getMemoryGraphSettings().enabled, false);
  assert.equal(store.getMemoryGraphSettings().hasNeo4jPassword, true);
  assert.equal(store.getMemoryGraphNeo4jPassword(), initialPassword);

  // Toggling enabled + changing HTTP/User in the same PUT.
  const updated = await store.updateMemoryGraphSettings({
    enabled: true,
    neo4jHttp: "http://neo4j.local:7474",
    neo4jUser: "graph",
  });
  assert.deepEqual(updated, {
    enabled: true,
    backend: "local",
    neo4jHttp: "http://neo4j.local:7474",
    neo4jUser: "graph",
    hasNeo4jPassword: true,
  });

  // Replacing the password (non-null overwrites).
  const replacementPassword = `pw-${randomUUID()}`;
  // Preserve the legacy writer normalization; MCP exact drafts do not change this endpoint.
  await store.updateMemoryGraphSettings({ neo4jPassword: ` \t${replacementPassword}\n ` });
  assert.equal(store.getMemoryGraphNeo4jPassword(), replacementPassword);

  // Removing the password (null clears it; hasNeo4jPassword flips back).
  const cleared = await store.updateMemoryGraphSettings({ neo4jPassword: null });
  assert.equal(cleared.hasNeo4jPassword, false);
  assert.equal(store.getMemoryGraphNeo4jPassword(), undefined);

  // Validation: unknown keys are dropped silently (a leftover pre-HTTP
  // `neo4jBolt` key in an old catalog row must not wedge boot). Keep enabled
  // at its current value (true) so the reopen assertion below still holds.
  const withUnknown = await store.updateMemoryGraphSettings({ bogus: true, enabled: true } as never);
  assert.equal(withUnknown.enabled, true);
  assert.equal("bogus" in withUnknown, false);
  // Validation: empty password rejected.
  await assert.rejects(store.updateMemoryGraphSettings({ neo4jPassword: "   " }), /cannot be empty/);

  // Persistence across reopen (settings survive; password survives encryption).
  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.deepEqual(reopened.getMemoryGraphSettings(), {
    enabled: true,
    backend: "local",
    neo4jHttp: "http://neo4j.local:7474",
    neo4jUser: "graph",
    hasNeo4jPassword: false,
  });
});

test("SessionStore tolerates a legacy neo4jBolt key without wedging boot", () => {
  // Regression: a catalog row written before the Bolt→HTTP rename carries a
  // `neo4jBolt` key (and no `neo4jHttp`). normalizeMemoryGraphSettings must
  // drop the unknown key silently (not throw "Unknown memory-graph setting")
  // so the API still boots; the current `neo4jHttp` field falls back to its
  // default until re-configured in the UI. The stale bolt value is NOT used.
  const settings = normalizeMemoryGraphSettings({
    enabled: true,
    neo4jBolt: "bolt://127.0.0.1:7687",  // legacy key — must be ignored
    neo4jUser: "graph",
  });
  assert.equal(settings.enabled, true);
  assert.equal(settings.neo4jHttp, "http://127.0.0.1:7474"); // default fallback
  assert.equal(settings.neo4jUser, "graph");
});

test("SessionStore seeds the memory-graph password from env on first load only", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-memory-graph-seed-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  // First load with an env password seed → store picks it up.
  const seeded = new SessionStore(tempRoot, undefined, undefined, "env-seed-password");
  await seeded.load();
  assert.equal(seeded.getMemoryGraphSettings().hasNeo4jPassword, true);
  assert.equal(seeded.getMemoryGraphNeo4jPassword(), "env-seed-password");
  // Someone who already had a Neo4j password was using Neo4j: the upgrade keeps
  // them on it instead of dropping them onto the empty local store.
  assert.equal(seeded.getMemoryGraphSettings().backend, "neo4j");

  // Second load, env seed removed (simulating the user migrating to the UI):
  // the store retains the previously-seeded password — env is one-time only.
  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  // [W34-①] The fully-lazy key is not resolved during load(); reading the
  // stored Neo4j password below plays the http dispatcher's guard role.
  await reopened.ensureSecretKey();
  assert.equal(reopened.getMemoryGraphSettings().hasNeo4jPassword, true);
  assert.equal(reopened.getMemoryGraphNeo4jPassword(), "env-seed-password");
  assert.equal(reopened.getMemoryGraphSettings().backend, "neo4j");
});

test("SessionStore keeps an explicit local backend even when a Neo4j password is saved", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-memory-graph-local-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  await store.updateMemoryGraphSettings({ backend: "local", neo4jPassword: "kept-for-later" });
  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.equal(reopened.getMemoryGraphSettings().backend, "local");
  assert.equal(reopened.getMemoryGraphSettings().hasNeo4jPassword, true);
});

test("SessionStore preserves managed skill selections when the catalog is restored before settings migration", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-managed-skills-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const availableSkills = ["life-science-evidence-brief", "managed-skill"];

  const store = new SessionStore(tempRoot);
  store.setAvailableSkillIds(availableSkills);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });
  await store.replaceGlobalSettings({ modelId: model.id });
  const project = await store.createProject("Managed skill project", {
    enabledSkillIds: ["managed-skill"],
    skillSelectionMode: "selected",
  });
  const session = await store.createSession(project.id, "Managed skill session");
  assert.deepEqual(store.resolveRuntimeSettings(session.id).effective.enabledSkillIds, ["managed-skill"]);
  assert.deepEqual(store.getSkillDeletionImpact("managed-skill").references, [{
    id: project.id,
    label: "Managed skill project",
    scope: "project",
  }]);

  const reopened = new SessionStore(tempRoot);
  reopened.setAvailableSkillIds(availableSkills);
  await reopened.load();
  assert.deepEqual(reopened.resolveRuntimeSettings(session.id).effective.enabledSkillIds, ["managed-skill"]);
});

test("skill selection defaults to all, is configured from Project down, and ignores Global", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-skill-modes-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const availableSkills = ["docking", "evidence-brief", "report-writer"];

  const store = new SessionStore(tempRoot);
  store.setAvailableSkillIds(availableSkills);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });

  // Global accepts the write but never contributes to skill resolution.
  await store.replaceGlobalSettings({ enabledSkillIds: ["docking"], modelId: model.id, skillSelectionMode: "selected" });
  assert.deepEqual(store.getGlobalSettings().overrides, { modelId: model.id });

  const project = await store.createProject("Skill mode project", { skillSelectionMode: "all" });
  const session = await store.createSession(project.id, "Skill mode session");
  const effective = store.resolveRuntimeSettings(session.id).effective;
  assert.equal(effective.skillSelectionMode, "all");
  assert.deepEqual(effective.enabledSkillIds, availableSkills);
  assert.deepEqual(store.getSession(session.id)?.enabledSkillIds, availableSkills);

  // Project narrows the set; the Session inherits mode and whitelist.
  await store.replaceProjectSettings(project.id, {
    enabledSkillIds: ["docking", "report-writer"],
    skillSelectionMode: "selected",
  });
  assert.deepEqual(store.resolveRuntimeSettings(session.id).effective.enabledSkillIds, ["docking", "report-writer"]);
  assert.deepEqual(store.getSession(session.id)?.enabledSkillIds, ["docking", "report-writer"]);

  // A Session may override back to all, or to its own narrower whitelist.
  await store.replaceSessionSettings(session.id, { skillSelectionMode: "all" });
  assert.deepEqual(store.resolveRuntimeSettings(session.id).effective.enabledSkillIds, availableSkills);
  await store.replaceSessionSettings(session.id, {
    enabledSkillIds: ["evidence-brief"],
    skillSelectionMode: "selected",
  });
  const overridden = store.getSessionSettings(session.id);
  assert.deepEqual(overridden.effective.enabledSkillIds, ["evidence-brief"]);
  assert.equal(overridden.sources.skillSelectionMode, "session");

  // Installing a skill immediately widens every `all`-mode Session.
  await store.replaceSessionSettings(session.id, {});
  store.setAvailableSkillIds([...availableSkills, "late-skill"]);
  assert.deepEqual(store.getSession(session.id)?.enabledSkillIds, ["docking", "report-writer"]);
  await store.replaceProjectSettings(project.id, {});
  assert.deepEqual(store.getSession(session.id)?.enabledSkillIds, [...availableSkills, "late-skill"]);
});

test("SessionStore rejects invalid settings atomically and retains deleted session choices", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-settings-validation-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });
  const projectCount = store.listProjects().length;
  await assert.rejects(store.createProject("Invalid project", { modelId: "missing" }), /existing model profile/);
  assert.equal(store.listProjects().length, projectCount);
  await store.replaceGlobalSettings({ modelId: model.id });
  const project = await store.createProject("Validation project");
  const before = store.getGlobalSettings();

  await assert.rejects(store.replaceGlobalSettings({ unknown: true }), /Unknown runtime setting/);
  await assert.rejects(store.replaceGlobalSettings({ enabledConnectorIds: ["unknown"] }), /unknown value/);
  await assert.rejects(store.replaceGlobalSettings({ enabledSkillIds: ["unknown"] }), /unknown value/);
  await assert.rejects(store.replaceGlobalSettings({ modelId: "missing" }), /existing model profile/);
  await assert.rejects(store.replaceGlobalSettings({ semanticReviewEnabled: "yes" }), /must be a boolean/);
  assert.deepEqual(store.getGlobalSettings(), before);

  // Deleting a model clears global and project overrides, but preserves the
  // historical reference on sessions.
  await store.deleteModel(model.id);
  assert.equal(store.getGlobalSettings().overrides.modelId, undefined);
  assert.equal(store.getModel(model.id), undefined);

  const model2 = await store.createModel({
    apiToken: "token-2",
    baseUrl: "https://models.example.test/v1",
    model: "model-2",
    name: "Model 2",
  });
  await store.replaceProjectSettings(project.id, { reviewModelId: model2.id });
  await store.deleteModel(model2.id);
  assert.equal(store.getProjectSettings(project.id).overrides.reviewModelId, undefined);
  assert.equal(store.getModel(model2.id), undefined);

  const model3 = await store.createModel({
    apiToken: "token-3",
    baseUrl: "https://models.example.test/v1",
    model: "model-3",
    name: "Model 3",
  });
  const session = await store.createSession(project.id, "Explicit model", { modelId: model3.id });
  await store.deleteModel(model3.id);
  assert.equal(store.getSession(session.id)?.modelId, undefined);
  assert.equal(store.getSession(session.id)?.settingsOverrides.modelId, model3.id);
  assert.equal(store.getModel(model3.id), undefined);
});

test("SessionStore validates the effective task model before creating Session data", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-session-validation-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("No model project");
  await assert.rejects(store.createSession(project.id, "Missing model"), /task model is required/);
  assert.deepEqual(store.listSessions(project.id), []);

  const model = await store.createModel({
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Tokenless model",
  });
  await assert.rejects(
    store.createSession(project.id, "Tokenless model", { modelId: model.id }),
    /must have a saved API token/,
  );
  assert.deepEqual(store.listSessions(project.id), []);
});

test("SessionStore reports an unavailable model with a structured code", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-session-model-code-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("No model project");
  try {
    await store.createSession(project.id, "Missing model");
    assert.fail("expected rejection");
  } catch (error) {
    assert.ok(error instanceof SessionStoreHttpError);
    assert.equal(error.code, "SESSION_MODEL_UNAVAILABLE");
  }
});

test("SessionStore deletes a referenced model and preserves its explicit session choice", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-delete-referenced-model-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });
  const other = await store.createModel({
    apiToken: "token-other",
    baseUrl: "https://models.example.test/v1",
    model: "model-other",
    name: "Other model",
  });

  await store.replaceGlobalSettings({ modelId: model.id });
  const project = await store.createProject("Project");
  const session = await store.createSession(project.id, "Session", { modelId: model.id });

  await store.deleteModel(model.id);

  // Defaults are cleared; the explicit session choice remains unavailable.
  assert.equal(store.getGlobalSettings().overrides.modelId, undefined);
  assert.equal(store.getProjectSettings(project.id).overrides.modelId, undefined);
  assert.equal(store.getSession(session.id)?.modelId, undefined);
  assert.equal(store.getSession(session.id)?.settingsOverrides.modelId, model.id);
  assert.equal(store.getModel(model.id), undefined);

  // The session can no longer resolve an effective model because the saved
  // reference points at a deleted profile.
  assert.equal(store.resolveRuntimeSettings(session.id).effective.modelId, undefined);

  // A newly created session, with no historical reference, can inherit the
  // remaining valid global/project default.
  await store.replaceGlobalSettings({ modelId: other.id });
  const newSession = await store.createSession(project.id, "New session", { modelId: other.id });
  assert.equal(store.resolveRuntimeSettings(newSession.id).effective.modelId, other.id);
});

test("SessionStore deletes a provider and clears references to its child models", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-delete-provider-references-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const provider = await store.createProvider({ apiToken: "token", presetId: "openai" });
  const first = await store.materializeProviderModel(provider.id, "gpt-5.5");
  const second = await store.materializeProviderModel(provider.id, "gpt-5.5");
  await store.replaceGlobalSettings({ modelId: first.id, reviewModelId: second.id });
  const project = await store.createProject("Project");
  await store.replaceProjectSettings(project.id, { modelId: second.id });
  const session = await store.createSession(project.id, "Session", { modelId: first.id });

  await store.deleteProvider(provider.id);

  assert.equal(store.getGlobalSettings().overrides.modelId, undefined);
  assert.equal(store.getGlobalSettings().overrides.reviewModelId, undefined);
  assert.equal(store.getProjectSettings(project.id).overrides.modelId, undefined);
  assert.equal(store.getSession(session.id)?.modelId, undefined);
  assert.equal(store.getSession(session.id)?.settingsOverrides.modelId, first.id);
  assert.equal(store.listModels().length, 0);
  assert.equal(store.listProviders().length, 0);
});

test("SessionStore defaults the global task model to the first configured model", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-model-default-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();

  // The first model claims the unset global slot, so adding a model is enough
  // to create sessions without a separate selection step.
  const first = await store.createModel({
    apiToken: "token-1",
    baseUrl: "https://models.example.test/v1",
    model: "model-1",
    name: "First model",
  });
  assert.equal(store.getGlobalSettings().overrides.modelId, first.id);
  const project = await store.createProject("Defaulted model project");
  const session = await store.createSession(project.id, "Works with defaults");
  assert.equal(session.modelId, first.id);

  // A later model never overrides the earlier choice.
  const second = await store.createModel({
    apiToken: "token-2",
    baseUrl: "https://models.example.test/v1",
    model: "model-2",
    name: "Second model",
  });
  assert.equal(store.getGlobalSettings().overrides.modelId, first.id);

  // Editing a profile must not undo an explicitly cleared default.
  await store.replaceGlobalSettings({});
  assert.equal(store.getGlobalSettings().overrides.modelId, undefined);
  await store.updateModel(second.id, {
    apiToken: "token-2-rotated",
    baseUrl: "https://models.example.test/v1",
    model: "model-2",
    name: "Second model",
  });
  assert.equal(store.getGlobalSettings().overrides.modelId, undefined);
});

test("SessionStore clears an auto-default only while the attempted model still owns it", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-conditional-model-clear-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const attempted = await store.createModel({
    apiToken: "token-attempted", baseUrl: "https://models.example.test/v1", model: "attempted", name: "Attempted model",
  });
  // A second writer commits a replacement between this attempt's model
  // creation and its cleanup. The cleanup must not erase that newer choice.
  const replacement = await store.createModel({
    apiToken: "token-replacement", baseUrl: "https://models.example.test/v1", model: "replacement", name: "Replacement model",
  });
  await store.replaceGlobalSettings({ enabledConnectorIds: [], modelId: replacement.id, thinkingEffort: "high" });
  const notOwner = await store.clearGlobalModelIfCurrent(attempted.id);
  assert.equal(notOwner.cleared, false);
  assert.deepEqual(store.getGlobalSettings().overrides, {
    enabledConnectorIds: [], modelId: replacement.id, thinkingEffort: "high",
  });

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.deepEqual(reopened.getGlobalSettings().overrides, store.getGlobalSettings().overrides);

  const cleared = await reopened.clearGlobalModelIfCurrent(replacement.id);
  assert.equal(cleared.cleared, true);
  assert.deepEqual(reopened.getGlobalSettings().overrides, {
    enabledConnectorIds: [], thinkingEffort: "high",
  });
});

test("SessionStore persists project description edits and clears without changing other fields or projects", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `project-description-${Date.now()}-${process.pid}`);
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Project A", { enabledConnectorIds: [] }, [], undefined, "  Original research  ");
  const other = structuredClone(await store.createProject("Project B"));
  const original = structuredClone(project);
  assert.equal(project.description, "Original research");

  const updated = await store.updateProject(project.id, { description: "  Updated RNA-seq note\n肿瘤与正常样本  " });
  assert.deepEqual(updated, { ...original, description: "Updated RNA-seq note\n肿瘤与正常样本" });
  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.deepEqual(reopened.getProject(project.id), updated);
  assert.deepEqual(reopened.getProject(other.id), other);
  assert.equal((await reopened.updateProject(project.id, { name: "Project A renamed" })).description, updated.description);

  for (const blank of ["", "  \n\t "]) {
    await reopened.updateProject(project.id, { description: "Temporary description" });
    const cleared = await reopened.updateProject(project.id, { description: blank });
    assert.equal(Object.hasOwn(cleared, "description"), false);
    const reloaded = new SessionStore(tempRoot);
    await reloaded.load();
    assert.equal(Object.hasOwn(reloaded.getProject(project.id)!, "description"), false);
    assert.deepEqual(reloaded.getProject(other.id), other);
    const { description: _description, ...expected } = original;
    assert.deepEqual(cleared, { ...expected, name: "Project A renamed" });
  }
});

test("SessionStore validates project description before mutation and shares creation limits", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `project-description-limit-${Date.now()}-${process.pid}`);
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const maxDescription = "研".repeat(2000);
  const project = await store.createProject("Limit project", {}, [], undefined, `  ${maxDescription}  `);
  assert.equal(project.description, maxDescription);
  assert.equal((await store.updateProject(project.id, { description: `  ${maxDescription}  ` })).description, maxDescription);
  const before = structuredClone(project);
  for (const description of ["x".repeat(2001), null, 42, {}, []]) {
    await assert.rejects(store.updateProject(project.id, {
      description: description as string, name: "Must not rename", runnerIds: [],
    }), /Project description must/);
    assert.deepEqual(store.getProject(project.id), before);
    await assert.rejects(store.createProject("Rejected project", {}, [], undefined, description as string), /Project description must/);
  }
  assert.equal(Object.hasOwn(await store.createProject("Blank project", {}, [], undefined, "  \n "), "description"), false);
});

test("SessionStore persists validated Project and Session renames", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-rename-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });
  await store.replaceGlobalSettings({ modelId: model.id });
  const project = await store.createProject("Original project");
  const session = await store.createSession(project.id, "Original session");

  assert.equal((await store.updateProject(project.id, { name: "  Renamed   project  " })).name, "Renamed project");
  assert.equal((await store.updateSession(session.id, { title: "  Renamed   session  " })).title, "Renamed session");
  await assert.rejects(store.updateProject(project.id, { name: "   " }), /Project name is required/);
  await assert.rejects(store.updateSession(session.id, { title: "   " }), /Session title is required/);
  assert.equal(store.getProject(project.id)?.name, "Renamed project");
  assert.equal(store.getSession(session.id)?.title, "Renamed session");

  const generatedTitle = "Detailed cross-cohort single-cell expression and treatment response analysis ".repeat(3).trim();
  assert.ok(generatedTitle.length > 120);
  assert.equal(
    (await store.compareAndSetSessionTitle(session.id, "Renamed session", generatedTitle))?.title,
    generatedTitle,
  );

  const persisted = await readPersistedCatalog(tempRoot);
  assert.equal(persisted.projects.find((item) => item.id === project.id)?.name, "Renamed project");
  assert.equal(persisted.sessions.find((item) => item.id === session.id)?.title, generatedTitle);

  await store.archiveSession(session.id);
  await assert.rejects(store.updateSession(session.id, { title: "Blocked rename" }), /archived and read-only/);
});

test("SessionStore archives Sessions as read-only and restores all historical data", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-archive-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });
  const project = await store.createProject("Archive project");
  const session = await store.createSession(project.id, "Archive session", model.id);
  await store.appendMessage(session.id, "user", "Historical message");
  await writeFile(resolve(store.workspacePath(session.id), "historical.txt"), "preserved", "utf8");

  const archived = await store.archiveSession(session.id);
  assert.ok(archived.archivedAt);
  assert.deepEqual(store.listSessions(project.id), []);
  assert.deepEqual(store.listSessions(project.id, "archived").map((item) => item.id), [session.id]);
  assert.deepEqual(store.listSessions(project.id, "all").map((item) => item.id), [session.id]);
  assert.equal((await store.readMessages(session.id))[0]?.content, "Historical message");
  assert.equal(await readFile(resolve(store.workspacePath(session.id), "historical.txt"), "utf8"), "preserved");
  await assert.rejects(store.replaceSessionSettings(session.id, {}), /archived and read-only/);
  await assert.rejects(store.rotatePermissionEpoch(session.id, "blocked"), /archived and read-only/);
  await assert.rejects(store.appendMessage(session.id, "user", "blocked"), /archived and read-only/);
  // The refusal is a typed write-policy answer, so every caller (the publish
  // route included) returns 409 rather than a generic 500.
  assert.throws(() => store.assertSessionWritable(session.id), (error: unknown) => {
    assert.ok(error instanceof SessionStoreHttpError);
    assert.equal(error.statusCode, 409);
    return true;
  });

  const restored = await store.restoreSession(session.id);
  assert.equal(restored.archivedAt, undefined);
  assert.deepEqual(store.listSessions(project.id).map((item) => item.id), [session.id]);
  await store.appendMessage(session.id, "user", "After restore");
  assert.equal((await store.readMessages(session.id)).length, 2);
});

test("SessionStore permanently deletes Session and Project cascades from catalog and disk", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-delete-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });
  const project = await store.createProject("Delete project");
  const first = await store.createSession(project.id, "First", model.id);
  const second = await store.createSession(project.id, "Second", model.id);
  await store.archiveSession(second.id);
  const firstEpochId = first.permissionEpochId;

  const populatePaths = async (sessionId: string) => {
    for (const path of store.sessionDataPaths(sessionId)) {
      if (path.endsWith(".json")) {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, "[]\n", "utf8");
      } else {
        await mkdir(path, { recursive: true });
        await writeFile(resolve(path, "marker.txt"), "data", "utf8");
      }
    }
  };
  await populatePaths(first.id);
  await populatePaths(second.id);
  const firstPaths = store.sessionDataPaths(first.id);
  const secondPaths = store.sessionDataPaths(second.id);
  const artifact = await store.createArtifactVersion({
    content: { hash: "a".repeat(64), size: 1 },
    kind: "other",
    logicalName: "extensionless-result",
    mediaType: "application/octet-stream",
    origin: "llm_declared",
    sessionId: first.id,
    sourcePath: "extensionless-result",
  });

  assert.equal(store.getProjectDeletionImpact(project.id).totalSessionCount, 2);
  assert.equal(store.getProjectDeletionImpact(project.id).archivedSessionCount, 1);
  await assert.rejects(store.deleteSession(first.id, "wrong"), /confirmation does not match/);
  assert.ok(store.getSession(first.id));
  await store.deleteSession(first.id, first.id);
  assert.equal(store.getSession(first.id), undefined);
  assert.equal(store.getPermissionEpoch(firstEpochId), undefined);
  assert.equal(store.listProjectArtifacts(project.id)[0]?.id, artifact.artifact.id);
  assert.equal(store.listProjectArtifactVersions(project.id, artifact.artifact.id)[0]?.id, artifact.version.id);
  await store.whenDeletionsSettle();
  for (const path of firstPaths) await assert.rejects(stat(path), { code: "ENOENT" });

  await assert.rejects(store.deleteProject(project.id, "wrong"), /confirmation does not match/);
  assert.ok(store.getProject(project.id));
  await store.deleteProject(project.id, project.id);
  assert.equal(store.getProject(project.id), undefined);
  assert.equal(store.getSession(second.id), undefined);
  await store.whenDeletionsSettle();
  for (const path of secondPaths) await assert.rejects(stat(path), { code: "ENOENT" });
});

test("listSessionArtifactOutputs returns only declared, live Artifact versions from the requested Session", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `artifact-outputs-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(async () => {
    await rm(tempRoot, { force: true, recursive: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EBUSY") throw error;
    });
  });
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Artifact outputs");
  const first = await store.createSession(project.id, "First", {}, {}, { allowUnconfiguredModel: true });
  const second = await store.createSession(project.id, "Second", {}, {}, { allowUnconfiguredModel: true });
  const firstOutput = await store.createArtifactVersion({
    content: { hash: "a".repeat(64), size: 1 }, kind: "dataset", logicalName: "result.csv", mediaType: "text/csv",
    sessionId: first.id, turnId: "run-first",
  });
  await store.createArtifactVersion({
    content: { hash: "b".repeat(64), size: 1 }, kind: "dataset", logicalName: "legacy.csv", mediaType: "text/csv",
    sessionId: first.id,
  });
  // The same file name in another Session is a separate product, not a silent
  // version of the first Session's Artifact (see ARTIFACT_SESSION_CONFLICT).
  const secondOutput = await store.createArtifactVersion({
    content: { hash: "c".repeat(64), size: 1 }, forceNewArtifact: true, kind: "dataset", logicalName: "result.csv",
    mediaType: "text/csv", sessionId: second.id, turnId: "run-second",
  });
  assert.notEqual(secondOutput.artifact.id, firstOutput.artifact.id);
  assert.equal(secondOutput.artifact.createdInSessionId, second.id);
  assert.equal(secondOutput.version.version, 1);
  const removed = await store.createArtifactVersion({
    content: { hash: "d".repeat(64), size: 1 }, kind: "dataset", logicalName: "removed.csv", mediaType: "text/csv",
    sessionId: first.id, turnId: "run-first",
  });
  await store.deleteArtifact(project.id, removed.artifact.id);

  assert.deepEqual(store.listSessionArtifactOutputs(first.id).map((item) => ({
    artifactId: item.artifact.id,
    name: item.artifact.name,
    sessionId: item.version.sessionId,
    turnId: item.version.turnId,
    version: item.version.version,
  })), [{
    artifactId: firstOutput.artifact.id,
    name: "result.csv",
    sessionId: first.id,
    turnId: "run-first",
    version: 1,
  }]);
  assert.deepEqual(store.listSessionArtifactOutputs(second.id).map((item) => item.version.id), [secondOutput.version.id]);
  assert.throws(() => store.listSessionArtifactOutputs("missing"), /Session not found/);
});

test("listSessionArtifactDirectory returns all live Artifact versions including uploads in one pass", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `artifact-directory-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(async () => {
    await rm(tempRoot, { force: true, recursive: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EBUSY") throw error;
    });
  });
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Artifact directory");
  const first = await store.createSession(project.id, "First", {}, {}, { allowUnconfiguredModel: true });
  const second = await store.createSession(project.id, "Second", {}, {}, { allowUnconfiguredModel: true });
  const runOutput = await store.createArtifactVersion({
    content: { hash: "a".repeat(64), size: 1 }, kind: "dataset", logicalName: "result.csv", mediaType: "text/csv",
    sessionId: first.id, turnId: "run-first",
  });
  const uploadV1 = await store.createArtifactVersion({
    content: { hash: "b".repeat(64), size: 1 }, kind: "dataset", logicalName: "upload.csv", mediaType: "text/csv",
    origin: "user_upload", sessionId: first.id,
  });
  const uploadV2 = await store.createArtifactVersion({
    artifactId: uploadV1.artifact.id,
    baseVersionId: uploadV1.version.id,
    content: { hash: "c".repeat(64), size: 1 }, kind: "dataset", logicalName: "upload.csv", mediaType: "text/csv",
    origin: "user_upload", sessionId: first.id,
  });
  await store.createArtifactVersion({
    content: { hash: "d".repeat(64), size: 1 }, forceNewArtifact: true, kind: "dataset", logicalName: "other.csv",
    mediaType: "text/csv", sessionId: second.id, turnId: "run-second",
  });
  const removed = await store.createArtifactVersion({
    content: { hash: "e".repeat(64), size: 1 }, kind: "dataset", logicalName: "removed.csv", mediaType: "text/csv",
    origin: "user_upload", sessionId: first.id,
  });
  await store.deleteArtifact(project.id, removed.artifact.id);

  assert.deepEqual(
    store.listSessionArtifactDirectory(first.id).map((item) => item.version.id).sort(),
    [runOutput.version.id, uploadV1.version.id, uploadV2.version.id].sort(),
  );
  assert.throws(() => store.listSessionArtifactDirectory("missing"), /Session not found/);
});

test("a new Session cannot silently continue another Session's Artifact chain by path", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `artifact-session-conflict-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Artifact session gate");
  const reportWriter = await store.createSession(project.id, "Report writer", {}, {}, { allowUnconfiguredModel: true });
  const runLog = await store.createSession(project.id, "Run log", {}, {}, { allowUnconfiguredModel: true });
  const bystander = await store.createSession(project.id, "Bystander", {}, {}, { allowUnconfiguredModel: true });
  const write = (sessionId: string, hash: string, extra: { artifactId?: string; baseVersionId?: string; forceNewArtifact?: boolean } = {}) =>
    store.createArtifactVersion({
      ...extra,
      content: { hash: hash.repeat(64), size: 4 },
      kind: "markdown",
      logicalName: "report.md",
      mediaType: "text/markdown",
      origin: "llm_declared",
      sessionId,
      sourcePath: "report.md",
    });

  const v1 = await write(reportWriter.id, "1");
  const v2 = await write(reportWriter.id, "2", { artifactId: v1.artifact.id, baseVersionId: v1.version.id });
  const v3 = await write(reportWriter.id, "3", { artifactId: v1.artifact.id, baseVersionId: v2.version.id });
  assert.equal(v3.version.version, 3);

  // A fresh Session only knows the path; before the gate this became v4 of the
  // other Session's chain without telling anyone.
  await assert.rejects(
    write(runLog.id, "4"),
    (error: unknown) => {
      assert.ok(error instanceof SessionStoreHttpError);
      assert.equal(error.statusCode, 409);
      assert.equal(error.code, "ARTIFACT_SESSION_CONFLICT");
      assert.match(error.message, new RegExp(v1.artifact.id));
      assert.match(error.message, /v3/);
      assert.match(error.message, /Report writer/);
      assert.match(error.message, /base_version_id/);
      assert.doesNotMatch(error.message, /base_version_id=""/, "an empty base cannot satisfy the tool schema");
      assert.match(error.message, /new_artifact=true/);
      // #2406 D5: the two documents come from different Sessions and are not
      // necessarily the same source, so publishing a new Artifact comes FIRST
      // and continuing the other Session's chain is only the deliberate
      // revision answer.
      assert.match(error.message, /different Sessions?/i, "names the Session boundary");
      assert.match(error.message, /(?:not necessarily|may not be) the same (?:source|work)|different source/i, "says the documents may come from different sources");
      const newArtifactIndex = error.message.indexOf("new_artifact=true");
      const baseIndex = error.message.indexOf("base_version_id=");
      assert.ok(newArtifactIndex > -1 && baseIndex > newArtifactIndex, "new_artifact=true is recommended before base_version_id");
      return true;
    },
  );
  assert.deepEqual(store.listProjectArtifactVersions(project.id, v1.artifact.id).map((version) => version.version), [1, 2, 3]);
  assert.equal(store.getProjectArtifact(project.id, v1.artifact.id)?.currentVersion, 3, "the refused write changed nothing");

  // Continuing deliberately carries the base version, so CAS applies.
  const continued = await write(runLog.id, "4", { artifactId: v1.artifact.id, baseVersionId: v3.version.id });
  assert.equal(continued.version.version, 4);
  assert.equal(continued.version.sessionId, runLog.id);
  assert.equal(continued.version.baseVersionId, v3.version.id);
  assert.equal(continued.artifact.createdInSessionId, reportWriter.id);
  await assert.rejects(
    write(runLog.id, "5", { artifactId: v1.artifact.id, baseVersionId: v1.version.id }),
    /ARTIFACT_VERSION_CONFLICT/,
  );

  // The other answer to the conflict: publish a separate Artifact.
  const separate = await write(runLog.id, "6", { forceNewArtifact: true });
  assert.notEqual(separate.artifact.id, v1.artifact.id);
  assert.equal(separate.artifact.createdInSessionId, runLog.id);
  assert.equal(separate.version.version, 1);

  // Once new_artifact gave this Session its own product, a later path-only
  // declaration must extend that product. Resolving to the Project's first
  // same-named Artifact would refuse work the Session had just published.
  const ownSeparate = await write(runLog.id, "8");
  assert.equal(ownSeparate.artifact.id, separate.artifact.id);
  assert.equal(ownSeparate.artifact.createdInSessionId, runLog.id);
  assert.equal(ownSeparate.version.version, 2);

  // A Session with no same-named Artifact of its own still falls back to the
  // cross-Session candidate, where the gate keeps applying.
  await assert.rejects(
    write(bystander.id, "9"),
    (error: unknown) => {
      assert.ok(error instanceof SessionStoreHttpError);
      assert.equal(error.code, "ARTIFACT_SESSION_CONFLICT");
      return true;
    },
  );

  // The chain's own Session still appends, and now records the newest stored
  // version as its parent (#1660). The Project-level chain is intended; only
  // the cross-Session join became a decision. The parent is lineage, not an
  // input: this declaration never read v4, so branch copies must not gain a
  // fabricated `input` edge for it.
  const own = await write(reportWriter.id, "7");
  assert.equal(own.artifact.id, v1.artifact.id);
  assert.equal(own.version.version, 5);
  assert.equal(own.version.baseVersionId, continued.version.id);
  assert.equal(own.version.inputArtifactVersionIds.includes(continued.version.id), false);

  // The no-op comparison must not cross the Session boundary: a re-declaration
  // whose bytes equal the newest version is still refused from another Session
  // instead of being answered with this chain's newest version.
  await assert.rejects(
    write(bystander.id, "7"),
    (error: unknown) => {
      assert.ok(error instanceof SessionStoreHttpError);
      assert.equal(error.code, "ARTIFACT_SESSION_CONFLICT");
      return true;
    },
  );
  assert.deepEqual(store.listProjectArtifactVersions(project.id, v1.artifact.id).map((version) => version.version), [1, 2, 3, 4, 5]);
});

test("a case-only Artifact name is refused instead of aliasing one workspace path", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `artifact-name-collision-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Artifact name collision");
  const session = await store.createSession(project.id, "Report writer", {}, {}, { allowUnconfiguredModel: true });
  const write = (logicalName: string, hash: string, extra: { artifactId?: string; baseVersionId?: string; forceNewArtifact?: boolean } = {}) =>
    store.createArtifactVersion({
      ...extra,
      content: { hash: hash.repeat(64), size: 4 },
      kind: "markdown",
      logicalName,
      mediaType: "text/markdown",
      origin: "llm_declared",
      sessionId: session.id,
      sourcePath: logicalName,
    });

  const original = await write("report.md", "a");
  assert.equal(original.version.version, 1);

  const expectCollision = async (logicalName: string, existing: { id: string; name: string }, extra: { forceNewArtifact?: boolean } = {}) => {
    await assert.rejects(write(logicalName, "b", extra), (error: unknown) => {
      assert.ok(error instanceof SessionStoreHttpError);
      assert.equal(error.statusCode, 409);
      assert.equal(error.code, "ARTIFACT_NAME_COLLISION");
      assert.match(error.message, new RegExp(existing.id));
      assert.match(error.message, new RegExp(existing.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.match(error.message, /artifact_id/);
      assert.match(error.message, /base_version_id/);
      // #2406 D5: the usable spelling (or a rename) is the primary answer;
      // continuing the existing Artifact is only the deliberate revision path.
      const spellingIndex = error.message.indexOf(`Use the existing spelling ${JSON.stringify(existing.name)}`);
      const continueIndex = error.message.indexOf("artifact_id");
      assert.ok(spellingIndex > -1, "names the existing spelling to use");
      assert.ok(continueIndex > spellingIndex, "continue advice follows the existing-spelling advice");
      assert.match(error.message, /only (?:when|for|if)[^.]*revis/i, "continue is framed as the deliberate revision choice");
      return true;
    });
  };

  // The obvious guard location (the implicit-name lookup) is bypassed by
  // new_artifact, so a case variant must be refused even there: both names are
  // one physical workspace path on the Windows/macOS desktop.
  await expectCollision("REPORT.md", original.artifact);
  await expectCollision("REPORT.md", original.artifact, { forceNewArtifact: true });

  // Directory components are part of the same path identity.
  const reports = await write("Reports/report.md", "c");
  await expectCollision("reports/REPORT.md", reports.artifact, { forceNewArtifact: true });
  assert.equal(store.listProjectArtifacts(project.id).filter((artifact) => !artifact.deletedAt).length, 2);
  assert.deepEqual(store.listProjectArtifactVersions(project.id, original.artifact.id).map((version) => version.version), [1]);
  assert.equal(store.getProjectArtifact(project.id, original.artifact.id)?.currentVersion, 1);
  assert.equal(store.getProjectArtifactVersion(project.id, original.version.id)?.content.hash, "a".repeat(64),
    "a refused variant leaves the original version bytes untouched");

  // Case folding must cover the non-ASCII pairs the desktop filesystems fold
  // (Greek final sigma, Turkish dotless i), not only ASCII letters.
  const greek = await write("ΟΔΟΣ.md", "f");
  await expectCollision("οδοσ.md", greek.artifact);
  const dotless = await write("ı.md", "0");
  await expectCollision("I.md", dotless.artifact);

  // Rows written before this guard existed may already differ only by case.
  // They must stay readable through the case-insensitive name lookup.
  const legacy = (store as unknown as { catalog: { artifacts: Array<{ name: string; logicalName: string }> } })
    .catalog.artifacts.find((artifact) => artifact.name === "Reports/report.md")!;
  legacy.name = "REPORTS/REPORT.md";
  legacy.logicalName = "REPORTS/REPORT.md";
  assert.equal(store.getArtifactByName(session.id, "reports/report.md")?.id, reports.artifact.id);

  // Exact-name publishing is unchanged: a path-only declaration appends a
  // version, an explicit unchanged republish returns the newest one, and an
  // explicit revision appends the next number with its base recorded.
  const appended = await write("report.md", "d");
  assert.equal(appended.artifact.id, original.artifact.id);
  assert.equal(appended.version.version, 2);
  const unchanged = await write("report.md", "d", { artifactId: original.artifact.id, baseVersionId: appended.version.id });
  assert.equal(unchanged.version.id, appended.version.id);
  assert.equal(unchanged.version.version, 2);
  const revised = await write("report.md", "e", { artifactId: original.artifact.id, baseVersionId: appended.version.id });
  assert.equal(revised.version.version, 3);
  assert.equal(revised.version.baseVersionId, appended.version.id);
  assert.deepEqual(store.listProjectArtifactVersions(project.id, original.artifact.id).map((version) => version.version), [1, 2, 3]);
});

test("exact Artifact spelling wins over another Session's legacy case variant", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `artifact-legacy-name-order-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Legacy artifact name order");
  const first = await store.createSession(project.id, "First writer", {}, {}, { allowUnconfiguredModel: true });
  const second = await store.createSession(project.id, "Second writer", {}, {}, { allowUnconfiguredModel: true });
  const write = (sessionId: string, logicalName: string, hash: string) => store.createArtifactVersion({
    content: { hash: hash.repeat(64), size: 4 }, kind: "markdown", logicalName, mediaType: "text/markdown",
    forceNewArtifact: true, origin: "llm_declared", sessionId, sourcePath: logicalName,
  });
  const firstRow = await write(first.id, "report.md", "a");
  const secondRow = await write(second.id, "report.md", "b");
  // Simulate a catalog written before the guard: the second row now differs
  // only by case from the first.
  const catalog = (store as unknown as { catalog: { artifacts: Array<{ id: string; name: string; logicalName: string }> } }).catalog;
  const legacy = catalog.artifacts.find((artifact) => artifact.id === secondRow.artifact.id)!;
  legacy.name = "REPORT.md";
  legacy.logicalName = "REPORT.md";
  assert.equal(store.getArtifactByName(first.id, "REPORT.md")?.id, secondRow.artifact.id,
    "the exact spelling requested wins over this Session's case-only row");
  assert.equal(store.getArtifactByName(first.id, "report.md")?.id, firstRow.artifact.id);
  // read_artifact and resolveComposerReferences both go through this lookup.
  assert.equal(store.getArtifactByName(second.id, "REPORT.md")?.id, secondRow.artifact.id);
});

test("Artifact name folding is idempotent for sharp s", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `artifact-sharp-s-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const write = (sessionId: string, logicalName: string, hash: string) => store.createArtifactVersion({
    content: { hash: hash.repeat(64), size: 4 }, kind: "markdown", logicalName, mediaType: "text/markdown",
    origin: "llm_declared", sessionId, sourcePath: logicalName,
  });
  const expectCollision = async (sessionId: string, logicalName: string, existingId: string) => {
    await assert.rejects(write(sessionId, logicalName, "e"), (error: unknown) => {
      assert.ok(error instanceof SessionStoreHttpError);
      assert.equal(error.statusCode, 409);
      assert.equal(error.code, "ARTIFACT_NAME_COLLISION");
      assert.match(error.message, new RegExp(existingId));
      return true;
    });
  };

  const firstProject = await store.createProject("Sharp s first");
  const first = await store.createSession(firstProject.id, "Sharp s first", {}, {}, { allowUnconfiguredModel: true });
  const lower = await write(first.id, "ß.md", "a");
  await expectCollision(first.id, "ẞ.md", lower.artifact.id);
  assert.equal(store.getArtifactByName(first.id, "ẞ.md")?.id, lower.artifact.id,
    "a legacy lower sharp-s row remains readable through the folded key");

  // Fold the other direction with a fresh Project: ẞ must also collide with SS.
  const secondProject = await store.createProject("Sharp s second");
  const second = await store.createSession(secondProject.id, "Sharp s second", {}, {}, { allowUnconfiguredModel: true });
  const upper = await write(second.id, "ẞ.md", "b");
  await expectCollision(second.id, "SS.md", upper.artifact.id);
  assert.equal(store.getArtifactByName(second.id, "ß.md")?.id, upper.artifact.id);
  assert.equal(store.getArtifactByName(second.id, "SS.md")?.id, upper.artifact.id,
    "a legacy capital sharp-s row remains readable through the folded key");
  assert.equal(store.listProjectArtifacts(secondProject.id).filter((artifact) => !artifact.deletedAt).length, 1);
});

test("a case-only Artifact name in another research scope stays a separate product", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `artifact-name-collision-scope-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Artifact name collision scope");
  const first = await store.createSession(project.id, "First research", {}, {}, { allowUnconfiguredModel: true });
  const second = await store.createSession(project.id, "Second research", {}, {}, { allowUnconfiguredModel: true });
  const operationA = "operation-a";
  const operationB = "operation-b";
  await store.setResearchSnapshots([
    { sessionId: first.id, snapshot: { operationId: operationA, packageChecksum: "a".repeat(64), role: "research_copy", state: "ready", createdAt: new Date().toISOString(), sessionIds: [first.id] } },
    { sessionId: second.id, snapshot: { operationId: operationB, packageChecksum: "b".repeat(64), role: "research_copy", state: "ready", createdAt: new Date().toISOString(), sessionIds: [second.id] } },
  ]);
  const write = (sessionId: string, logicalName: string, hash: string) => store.createArtifactVersion({
    content: { hash: hash.repeat(64), size: 4 }, kind: "markdown", logicalName, mediaType: "text/markdown",
    origin: "llm_declared", sessionId, sourcePath: logicalName,
  });
  const firstArtifact = await write(first.id, "report.md", "a");
  const secondArtifact = await write(second.id, "REPORT.md", "b");
  assert.notEqual(secondArtifact.artifact.id, firstArtifact.artifact.id, "different research scopes own separate Artifacts");
  assert.equal(store.listProjectArtifacts(project.id).filter((artifact) => !artifact.deletedAt).length, 2);
});

test("deleting a Session removes the stored tool output its history still references", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-delete-tool-output-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });
  const project = await store.createProject("Tool output project");
  const session = await store.createSession(project.id, "Session", model.id);

  // Write through the real store, at the same path production resolves, so a
  // renamed or differently sanitized directory cannot slip past deletion.
  const root = toolOutputStoreRoot(store.dataDir, session.id);
  const saved = await new ToolOutputStore({ root }).save("run_python", "kept\nlines\n");
  assert.ok(store.sessionDataPaths(session.id).includes(root), "the tool output root is Session data");
  assert.equal((await new ToolOutputStore({ root }).read(saved.ref)).text, "kept\nlines\n");

  await store.deleteSession(session.id, session.id);
  await store.whenDeletionsSettle();
  await assert.rejects(stat(root), { code: "ENOENT" });
  await assert.rejects(new ToolOutputStore({ root }).read(saved.ref), /no longer available/);
});

test("SessionStore preserves data when deletion staging cannot start", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-delete-rollback-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });
  const project = await store.createProject("Rollback project");
  const session = await store.createSession(project.id, "Rollback session", model.id);
  const messagePath = store.sessionDataPaths(session.id)[0]!;
  await writeFile(resolve(tempRoot, ".trash"), "not a directory", "utf8");

  await assert.rejects(store.deleteSession(session.id, session.id));
  assert.ok(store.getSession(session.id));
  assert.equal(await readFile(messagePath, "utf8"), "[]\n");
});

test("SessionStore recovers uncommitted trash and removes committed orphan trash on startup", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-trash-recovery-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });
  const project = await store.createProject("Recovery project");
  const session = await store.createSession(project.id, "Recovery session", model.id);
  await store.appendMessage(session.id, "user", "Recover me");
  const messagePath = store.sessionDataPaths(session.id)[0]!;

  const activeRoot = resolve(tempRoot, ".trash", "active-operation");
  const activeStaged = resolve(activeRoot, "data", "messages", `${session.id}.json`);
  await mkdir(dirname(activeStaged), { recursive: true });
  await rename(messagePath, activeStaged);
  await writeFile(resolve(activeRoot, "operation.json"), `${JSON.stringify({
    entries: [{ source: messagePath, staged: activeStaged }],
    root: activeRoot,
    sessionIds: [session.id],
  })}\n`, "utf8");

  const orphanRoot = resolve(tempRoot, ".trash", "orphan-operation");
  const orphanStaged = resolve(orphanRoot, "data", "messages", "missing.json");
  await mkdir(dirname(orphanStaged), { recursive: true });
  await writeFile(orphanStaged, "[]\n", "utf8");
  await writeFile(resolve(orphanRoot, "operation.json"), `${JSON.stringify({
    entries: [{ source: resolve(tempRoot, "messages", "missing.json"), staged: orphanStaged }],
    root: orphanRoot,
    sessionIds: ["missing-session"],
  })}\n`, "utf8");

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.equal((await reopened.readMessages(session.id))[0]?.content, "Recover me");
  await assert.rejects(stat(activeRoot), { code: "ENOENT" });
  await assert.rejects(stat(orphanRoot), { code: "ENOENT" });
  assert.equal(reopened.getSession("missing-session"), undefined);
});

test("SessionStore persists specialists and isolated subagents", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-specialists-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "specialist-test-token",
    baseUrl: "https://models.example.test/v1",
    model: "science-model",
    name: "Specialist test model",
  });
  const specialist = await store.createSpecialist({
    connectorIds: ["arxiv"],
    description: "Reviews statistical claims, assumptions, and limitations.",
    enabledSkillIds: [],
    instructions: "Review statistical claims and report limitations.",
    name: "Statistical reviewer",
  });
  const project = await store.createProject("Subagents", { modelId: model.id, reviewModelId: model.id });
  const session = await store.createSession(project.id, "Subagent session", {}, {
    approvalMode: "always_allow",
    specialistId: specialist.id,
  });
  const subagent = await store.createSubagent(session.id, "turn-1", {
    brief: {
      collaborationRules: ["Work independently", "Return one final JSON object"],
      constraints: ["Use only provided inputs"],
      goal: "Review statistical claims and identify limitations",
      outputJsonSchema: {
        properties: { findings: { type: "array" }, limitations: { type: "array" } },
        required: ["findings"],
        type: "object",
      },
      outputRequirements: ["Return findings and limitations"],
      version: 1,
    },
    description: "Statistical review",
    prompt: "Read the results, check estimates, and report findings and limitations.",
    specialistId: specialist.id,
    subagentType: "general-purpose",
  });
  assert.equal(subagent.input.brief?.goal, "Review statistical claims and identify limitations");
  assert.equal(subagent.input.brief?.version, 1);
  subagent.handoff = {
    inputPaths: ["inputs/results.csv"],
    manifestPath: `subagents/${subagent.id}/handoff.json`,
    privateWorkspacePath: `subagents/${subagent.id}`,
    skippedInputPaths: [{ path: "large.csv", reason: "handoff single file size limit exceeded", size: 10_000_001 }],
  };
  subagent.status = "completed";
  subagent.rawStructuredResult = "{\"findings\":[],\"limitations\":[\"No raw sample sheet\"]}";
  subagent.structuredResult = { findings: [], limitations: ["No raw sample sheet"] };
  subagent.resultValidation = {
    errors: [],
    schema: subagent.input.brief.outputJsonSchema,
    status: "passed",
    validatedAt: new Date().toISOString(),
  };
  subagent.steps.push({
    content: "Completed independent review",
    createdAt: new Date().toISOString(),
    id: "subagent-message",
    kind: "assistant",
  });
  await store.updateSubagent(subagent);
  await assert.rejects(store.deleteSpecialist(specialist.id), /referenced by a Session or subagent/);
  await assert.rejects(
    store.createSubagent(session.id, "turn-2", {
      description: "Invalid subagent",
      prompt: "",
    }),
    /prompt is required/,
  );

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.equal(reopened.getSession(session.id)?.specialistId, specialist.id);
  assert.equal(reopened.getSpecialist(specialist.id)?.description, "Reviews statistical claims, assumptions, and limitations.");
  assert.equal(reopened.getSpecialist(specialist.id)?.instructions, "Review statistical claims and report limitations.");
  assert.deepEqual(reopened.listSubagents(session.id).map((item) => ({
    briefGoal: item.input.brief?.goal,
    description: item.input.description,
    handoff: item.handoff?.manifestPath,
    skippedInputPaths: item.handoff?.skippedInputPaths,
    rawStructuredResult: item.rawStructuredResult,
    resultValidation: item.resultValidation?.status,
    status: item.status,
    structuredResult: item.structuredResult,
    stepKinds: item.steps.map((entry) => entry.kind),
  })), [{
    briefGoal: "Review statistical claims and identify limitations",
    description: "Statistical review",
    handoff: `subagents/${subagent.id}/handoff.json`,
    skippedInputPaths: [{ path: "large.csv", reason: "handoff single file size limit exceeded", size: 10_000_001 }],
    rawStructuredResult: "{\"findings\":[],\"limitations\":[\"No raw sample sheet\"]}",
    resultValidation: "passed",
    status: "completed",
    structuredResult: { findings: [], limitations: ["No raw sample sheet"] },
    stepKinds: ["system", "assistant"],
  }]);
});

test("SessionStore falls back to an ordinary subagent when a specialist id is missing", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-missing-specialist-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "missing-specialist-test-token",
    baseUrl: "https://models.example.test/v1",
    model: "science-model",
    name: "Missing specialist test model",
  });
  const project = await store.createProject("Missing specialist fallback", { modelId: model.id, reviewModelId: model.id });
  const session = await store.createSession(project.id, "Missing specialist session", {}, { approvalMode: "always_allow" });

  const subagent = await store.createSubagent(session.id, "turn-1", {
    description: "Fallback subagent",
    prompt: "Run without specialist.",
    specialistId: "missing-specialist",
  });
  assert.equal(subagent.specialistId, undefined);
  assert.equal(subagent.input.specialistId, undefined);

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  const [persisted] = reopened.listSubagents(session.id);
  assert.equal(persisted?.specialistId, undefined);
  assert.equal(persisted?.input.specialistId, undefined);
});

test("SessionStore updates a non-running subagent brief with auto-incrementing version", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-brief-update-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "brief-update-token",
    baseUrl: "https://models.example.test/v1",
    model: "science-model",
    name: "Brief update model",
  });
  const project = await store.createProject("Brief updates", { modelId: model.id, reviewModelId: model.id });
  const session = await store.createSession(project.id, "Brief update session", {}, { approvalMode: "always_allow" });
  const subagent = await store.createSubagent(session.id, "turn-1", {
    brief: {
      collaborationRules: ["Work independently"],
      constraints: ["Use only provided inputs"],
      goal: "Initial statistical review",
      outputRequirements: ["Return findings"],
      version: 1,
    },
    description: "Statistical review",
    prompt: "Read the results and report findings.",
    subagentType: "general-purpose",
  });
  assert.equal(subagent.input.brief?.version, 1);
  assert.equal(subagent.status, "running");

  // running subagent rejects brief updates
  await assert.rejects(
    store.updateSubagentBrief(session.id, subagent.id, {
      brief: {
        collaborationRules: ["Work independently"],
        constraints: ["Use only provided inputs"],
        goal: "Revised review",
        outputRequirements: ["Return findings"],
      },
    }),
    /is running/,
  );

  // mark completed, then update succeeds and auto-increments version
  subagent.status = "completed";
  await store.updateSubagent(subagent);
  const updated = await store.updateSubagentBrief(session.id, subagent.id, {
    brief: {
      collaborationRules: ["Work independently", "Surface limitations"],
      constraints: ["Use only provided inputs", "Cite file paths"],
      goal: "Revised statistical review",
      outputJsonSchema: {
        properties: { findings: { type: "array" } },
        required: ["findings"],
        type: "object",
      },
      outputRequirements: ["Return findings and limitations"],
      version: 99, // ignored; server forces auto-increment
    },
  });
  assert.equal(updated.input.brief?.version, 2);
  assert.equal(updated.input.brief?.goal, "Revised statistical review");
  assert.deepEqual(updated.input.brief?.constraints, ["Use only provided inputs", "Cite file paths"]);
  assert.ok(updated.steps.some((step) => step.kind === "system" && /Brief updated to v2/.test(step.content)));

  // invalid brief (empty goal) is rejected
  await assert.rejects(
    store.updateSubagentBrief(session.id, subagent.id, {
      brief: {
        collaborationRules: ["x"],
        constraints: ["x"],
        goal: "   ",
        outputRequirements: ["x"],
      },
    }),
    /goal/,
  );

  // unknown subagent id is rejected
  await assert.rejects(
    store.updateSubagentBrief(session.id, "missing-id", {
      brief: {
        collaborationRules: ["x"],
        constraints: ["x"],
        goal: "Revised review",
        outputRequirements: ["x"],
      },
    }),
    /not found/,
  );

  // version persists across reload
  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  const restored = reopened.listSubagents(session.id).find((item) => item.id === subagent.id);
  assert.equal(restored?.input.brief?.version, 2);
  assert.equal(restored?.input.brief?.goal, "Revised statistical review");
});

test("SessionStore owns subagent brief versions and serializes concurrent PATCH responses", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-brief-concurrency-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "brief-concurrency-token",
    baseUrl: "https://models.example.test/v1",
    model: "science-model",
    name: "Brief concurrency model",
  });
  const project = await store.createProject("Brief concurrency", { modelId: model.id, reviewModelId: model.id });
  const session = await store.createSession(project.id, "Brief concurrency session", {}, { approvalMode: "always_allow" });
  const subagent = await store.createSubagent(session.id, "turn-1", {
    brief: {
      collaborationRules: ["Work independently"],
      constraints: ["Use only provided inputs"],
      goal: "Initial review without trusted client version",
      outputRequirements: ["Return findings"],
    },
    description: "Statistical review",
    prompt: "Read the results and report findings.",
    subagentType: "general-purpose",
  });
  assert.equal(subagent.input.brief?.version, 1);
  subagent.status = "completed";
  await store.updateSubagent(subagent);

  const updates = await Promise.all([
    store.updateSubagentBrief(session.id, subagent.id, {
      brief: {
        collaborationRules: ["Work independently"],
        constraints: ["Use only provided inputs"],
        goal: "First concurrent update",
        outputRequirements: ["Return findings"],
        version: 1001,
      },
    }),
    store.updateSubagentBrief(session.id, subagent.id, {
      brief: {
        collaborationRules: ["Work independently"],
        constraints: ["Use only provided inputs"],
        goal: "Second concurrent update",
        outputRequirements: ["Return findings"],
      },
    }),
  ]);

  assert.deepEqual(updates.map((item) => item.input.brief?.version), [2, 3]);
  assert.deepEqual(updates.map((item) => item.input.brief?.goal), ["First concurrent update", "Second concurrent update"]);
  const persisted = store.listSubagents(session.id).find((item): item is Subagent => item.id === subagent.id);
  assert.equal(persisted?.input.brief?.version, 3);
  assert.equal(persisted?.input.brief?.goal, "Second concurrent update");
});

test("SessionStore recovers flushed running subagents as failed after restart", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-running-subagent-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "running-subagent-token",
    baseUrl: "https://models.example.test/v1",
    model: "science-model",
    name: "Running subagent model",
  });
  const project = await store.createProject("Interrupted subagent", { modelId: model.id, reviewModelId: model.id });
  const session = await store.createSession(project.id, "Interrupted subagent session", {}, { approvalMode: "always_allow" });
  const running = await store.createSubagent(session.id, "turn-1", {
    description: "Long analysis",
    prompt: "Analyze the workspace and report progress.",
  });
  running.turnCount = 2;
  running.steps.push({
    content: "Partial analysis survived the last progress flush.",
    createdAt: new Date().toISOString(),
    id: "partial-progress",
    kind: "assistant",
    status: "completed",
  });
  await store.updateSubagent(running);

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  const [recovered] = reopened.listSubagents(session.id);
  assert.equal(recovered?.status, "failed");
  assert.match(recovered?.error ?? "", /interrupted by API restart/i);
  assert.equal(recovered?.interruptedByRestart, true, "the task was cut off, so this status is a placeholder");
  assert.ok(recovered?.finishedAt);
  assert.equal(recovered?.turnCount, 2);
  assert.ok(recovered?.steps.some((step) => step.content.includes("Partial analysis survived")));

  const persisted = await readPersistedCatalog(tempRoot) as PersistedCatalog & {
    subagents: Array<{ status: string }>;
  };
  assert.equal(persisted.subagents[0]?.status, "failed");

  // The next restart must still see a placeholder rather than a reported failure.
  const reloaded = new SessionStore(tempRoot);
  await reloaded.load();
  assert.equal(reloaded.listSubagents(session.id)[0]?.interruptedByRestart, true);
});

test("a saved catalog keeps subagents and file provenance out of its JSON row and deletes them with their Project", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-side-tables-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "side-tables-token",
    baseUrl: "https://models.example.test/v1",
    model: "science-model",
    name: "Side tables model",
  });
  const project = await store.createProject("Side tables", { modelId: model.id, reviewModelId: model.id });
  const session = await store.createSession(project.id, "Session");
  await store.createSubagent(session.id, "turn-1", { description: "Inside", prompt: "Do the work." });
  await store.recordWorkspaceFileRevision(session.id, {
    mode: "write",
    modifiedAt: new Date().toISOString(),
    origin: "agent",
    path: "report.md",
    size: 4,
  });

  const catalog = await readPersistedCatalog(tempRoot);
  const database = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"), { readOnly: true });
  const row = JSON.parse((database.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string }).json) as Record<string, unknown>;
  const subagentRows = (database.prepare("SELECT count(*) AS total FROM subagents").get() as { total: number }).total;
  const fileRows = (database.prepare("SELECT count(*) AS total FROM workspace_files").get() as { total: number }).total;
  database.close();
  // The row's size is what every save pays for, so the two collections that
  // grow without bound must not be in it.
  assert.equal("subagents" in row, false);
  assert.equal("workspaceFileRecords" in row, false);
  assert.equal("workspaceFileRevisions" in row, false);
  assert.equal(row.sideTablesSeeded, true);
  assert.equal(subagentRows, 1);
  assert.equal(fileRows, 1);
  assert.equal(catalog.subagents.length, 1);
  assert.deepEqual(catalog.workspaceFileRecords.map((record) => record.path), ["report.md"]);

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.equal(reopened.listSubagents(session.id).length, 1, "subagents come back from their table");
  assert.equal(reopened.getWorkspaceFileProvenance(session.id, "report.md")?.file.path, "report.md");

  await reopened.deleteProject(project.id, project.id);
  await reopened.whenDeletionsSettle();
  const afterDelete = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"), { readOnly: true });
  const remaining = {
    files: (afterDelete.prepare("SELECT count(*) AS total FROM workspace_files").get() as { total: number }).total,
    revisions: (afterDelete.prepare("SELECT count(*) AS total FROM workspace_file_revisions").get() as { total: number }).total,
    subagents: (afterDelete.prepare("SELECT count(*) AS total FROM subagents").get() as { total: number }).total,
  };
  afterDelete.close();
  assert.deepEqual(remaining, { files: 0, revisions: 0, subagents: 0 }, "the Project's rows go with it");
});

test("a catalog written by an older build is merged into the side tables, not trusted to replace them", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-downgrade-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "downgrade-token",
    baseUrl: "https://models.example.test/v1",
    model: "science-model",
    name: "Downgrade model",
  });
  const project = await store.createProject("Downgrade", { modelId: model.id, reviewModelId: model.id });
  const session = await store.createSession(project.id, "Session");
  await store.recordWorkspaceFileRevision(session.id, {
    mode: "write",
    modifiedAt: new Date().toISOString(),
    origin: "agent",
    path: "kept.md",
    size: 4,
  });
  store.close();

  // A build from before the tables knows neither them nor the flag, so the row
  // it writes carries only its own view: the collections inline, no flag, and
  // nothing of what the newer build had already moved out of the row.
  const database = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"));
  const row = JSON.parse((database.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string }).json) as Record<string, unknown>;
  const record = JSON.parse((database.prepare("SELECT record_json FROM workspace_files").get() as { record_json: string }).record_json) as Record<string, unknown>;
  const revision = JSON.parse((database.prepare("SELECT revision_json FROM workspace_file_revisions").get() as { revision_json: string }).revision_json) as Record<string, unknown>;
  delete row.sideTablesSeeded;
  row.workspaceFileRecords = [{ ...record, currentRevisionId: "older-revision", id: "older-record", path: "older.md" }];
  row.workspaceFileRevisions = [{ ...revision, fileId: "older-record", id: "older-revision" }];
  row.subagents = [];
  database.prepare("UPDATE catalog_state SET json = ? WHERE id = 1").run(JSON.stringify(row));
  database.close();

  const loaded = new SessionStore(tempRoot);
  await loaded.load();
  assert.equal(loaded.getWorkspaceFileProvenance(session.id, "kept.md")?.file.path, "kept.md",
    "a row the older build never loaded survives the migration");
  assert.equal(loaded.getWorkspaceFileProvenance(session.id, "older.md")?.file.path, "older.md",
    "and what it did write is imported");
});

test("a permission request persists its structured description beside the canonical summary", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `permission-description-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "permission-test-token", baseUrl: "https://models.example.test/v1",
    model: "science-model", name: "Permission test model",
  });
  const project = await store.createProject("Permission project", { modelId: model.id, reviewModelId: model.id });
  const session = await store.createSession(project.id, "Permission Session");

  const description = {
    account: "user:1000:1000", command: "printf hello", cwd: "", kind: "direct-host" as const,
    runnerId: "local", target: "machine:instance", workspaceRoot: "/workspace",
  };
  const pending = await store.requestPermission(
    session.id, "direct_code", "direct:scope-a", "DIRECT HOST EXECUTION: Runner local", { description },
  );
  if (pending.allowed) throw new Error("Expected a permission request");
  assert.deepEqual(pending.request.description, description,
    "the client composes the card from these fields instead of the English summary");
  assert.equal(pending.request.summary, "DIRECT HOST EXECUTION: Runner local", "the canonical sentence is still stored");

  // A description is replayed from the catalog, so it must survive a restart.
  const reloaded = new SessionStore(tempRoot);
  await reloaded.load();
  assert.deepEqual(reloaded.listPermissionRequests(session.id).find((request) => request.id === pending.request.id)?.description,
    description);

  // Anything a client could send that this build cannot render is dropped
  // whole: a half-valid card would be worse than the stored summary.
  const unstructured = await reloaded.requestPermission(
    session.id, "code", "workspace-code", "Run Python code in the Session workspace",
    { description: { kind: "from-the-future", text: "hello" } as never },
  );
  if (unstructured.allowed) throw new Error("Expected a permission request");
  assert.equal(unstructured.request.description, undefined);
  assert.equal(unstructured.request.summary, "Run Python code in the Session workspace");
});

test("SessionStore gates privileged actions with Session-scoped matching grants and per-action authorizations", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-permissions-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "permission-test-token",
    baseUrl: "https://models.example.test/v1",
    model: "science-model",
    name: "Permission test model",
  });
  const project = await store.createProject("Permission project", { modelId: model.id, reviewModelId: model.id });
  const first = await store.createSession(project.id, "First Session");
  const second = await store.createSession(project.id, "Second Session");

  const pending = await store.requestPermission(first.id, "code", "workspace-code", "Run Python code");
  assert.equal(pending.allowed, false);
  if (pending.allowed) throw new Error("Expected a permission request");
  const sameKeyPending = await store.requestPermission(first.id, "code", "workspace-code", "Run shell code");
  assert.equal(sameKeyPending.allowed, false);
  if (sameKeyPending.allowed) throw new Error("Expected an independent pending request");
  // Two asks for one capability are two records, and each is decided on its own.
  // A refusal still stays in force for the rest of the turn; that is the governance
  // runtime’s rule (#1599, packages/governance/src/permission-runtime.ts), not
  // this store rewriting the request it was not asked about.
  assert.notEqual(sameKeyPending.request.id, pending.request.id);
  const differentKeyPending = await store.requestPermission(first.id, "connector", "pubmed", "Query PubMed");
  assert.equal(differentKeyPending.allowed, false);
  if (differentKeyPending.allowed) throw new Error("Expected an independent connector request");
  assert.notEqual(differentKeyPending.request.id, pending.request.id);
  const decision = await store.decidePermissionRequest(pending.request.id, "allow_matching");
  assert.equal(decision.grant?.scope, "session");
  assert.equal(decision.authorization.source, "user_grant");
  assert.equal(decision.resolvedRequests.length, 2);
  assert.equal(decision.authorizations.length, 2);
  assert.equal(
    decision.resolvedRequests.find((request) => request.id === sameKeyPending.request.id)?.state,
    "allowed",
    "a matching pending action is covered immediately by the new grant",
  );
  assert.notEqual(
    decision.resolvedRequests[0]?.permissionAuthorizationId,
    decision.resolvedRequests[1]?.permissionAuthorizationId,
    "every covered action has an independent authorization record",
  );
  assert.equal((await store.requestPermission(second.id, "code", "workspace-code", "Run R code")).allowed, false);
  const covered = await store.requestPermission(first.id, "code", "workspace-code", "Run R code");
  assert.equal(covered.allowed, true);
  if (!covered.allowed) throw new Error("Expected a standing grant authorization");
  assert.equal(covered.authorization.source, "existing_grant");
  const connectorDecision = await store.decidePermissionRequest(differentKeyPending.request.id, "allow_once");
  assert.equal(connectorDecision.authorization.source, "user_once");
  assert.equal(connectorDecision.grant, undefined);
  assert.equal(store.listPermissionGrants().length, 1);
  assert.equal(store.listPermissionAuthorizations(first.id).length, 4);
  await store.revokePermissionGrant(decision.grant!.id);
  assert.equal((await store.requestPermission(first.id, "code", "workspace-code", "Run shell code")).allowed, false);
  assert.equal(store.listPermissionGrants().length, 0);
  const lookup = await store.requestPermission(first.id, "connector", "uniprot:lookup:P04637", "Look up TP53");
  if (lookup.allowed) throw new Error("Expected a lookup permission request");
  await store.decidePermissionRequest(lookup.request.id, "allow_matching");
  const relatedLookup = await store.requestPermission(
    first.id,
    "connector",
    "uniprot:lookup:Q9Y6K9",
    "Look up another accession",
  );
  assert.equal(relatedLookup.allowed, true, "matching grants use connector and tool identity, not one accession");
});

test("an allow-once decision covers only the request it was made for", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-once-siblings-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Once sibling project");
  const session = await store.createSession(
    project.id,
    "Once sibling Session",
    {},
    {},
    { allowUnconfiguredModel: true },
  );
  const otherSession = await store.createSession(
    project.id,
    "Other Session",
    {},
    {},
    { allowUnconfiguredModel: true },
  );
  const selected = await store.requestPermission(
    session.id,
    "connector",
    "uniprot:lookup:P04637",
    "Look up TP53",
  );
  const sibling = await store.requestPermission(
    session.id,
    "connector",
    "uniprot:lookup:Q9Y6K9",
    "Look up another accession",
  );
  const differentKey = await store.requestPermission(
    session.id,
    "connector",
    "pubmed:search:cancer",
    "Search PubMed",
  );
  const differentSession = await store.requestPermission(
    otherSession.id,
    "connector",
    "uniprot:lookup:P04637",
    "Look up TP53 elsewhere",
  );
  if (selected.allowed || sibling.allowed || differentKey.allowed || differentSession.allowed) {
    throw new Error("Expected independent pending permission requests");
  }

  const decision = await store.decidePermissionRequest(selected.request.id, "allow_once");
  assert.equal(decision.authorization.source, "user_once");
  assert.equal(decision.grant, undefined);
  assert.equal(decision.authorizations.length, 1, "only the selected request receives an authorization");
  assert.equal(decision.resolvedRequests.length, 1);
  assert.equal(decision.request.state, "allowed");
  const stillPending = store.getPermissionRequest(sibling.request.id);
  assert.equal(stillPending?.state, "pending", "Allow once answers one ask, not the sibling asking the same capability");
  assert.equal(stillPending?.decidedAt, undefined);
  assert.equal(stillPending?.permissionAuthorizationId, undefined);
  const siblingDecision = await store.decidePermissionRequest(sibling.request.id, "allow_once");
  assert.equal(siblingDecision.request.state, "allowed");
  assert.equal(siblingDecision.authorizations.length, 1);
  assert.notEqual(siblingDecision.authorization.id, decision.authorization.id);
  assert.equal(store.listPermissionGrants().length, 0);
  assert.equal(store.getPermissionRequest(differentKey.request.id)?.state, "pending");
  assert.equal(store.getPermissionRequest(differentSession.request.id)?.state, "pending");
  // Refusing is recorded here as this request's own answer, and the record it
  // leaves is a `user_deny` authorization, not a grant: nothing becomes reusable
  // by saying no. The part that reads as "for the rest of the turn" is not this
  // layer's — `packages/governance/src/permission-runtime.ts` refuses later asks
  // for the same capability without emitting another request, and
  // `permission-runtime.test.ts` pins that. This case pins what a refusal does to
  // the store: one record, no sibling rewritten, no grant.
  const refused = await store.requestPermission(session.id, "code", "workspace-code", "Write the notes file");
  if (refused.allowed) throw new Error("Expected a pending request to refuse");
  const refusal = await store.decidePermissionRequest(refused.request.id, "deny");
  assert.equal(refusal.request.state, "denied");
  assert.equal(refusal.request.decision, "denied");
  assert.equal(refusal.authorization.source, "user_deny");
  assert.equal(refusal.grant, undefined);
  assert.equal(refusal.authorizations.length, 1, "a refusal authorizes only the ask it answers");
  assert.equal(store.listPermissionGrants().length, 0, "a refusal creates no grant");
});

test("SessionStore always-allow bypasses permission cards without leaving reusable grants", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-auto-permissions-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "auto-permission-test-token",
    baseUrl: "https://models.example.test/v1",
    model: "science-model",
    name: "Auto permission test model",
  });
  const project = await store.createProject("Automatic permissions", {
    modelId: model.id,
    reviewModelId: model.id,
  });
  const session = await store.createSession(project.id, "Automatic Session", {}, { approvalMode: "always_allow" });
  const catalogBeforeAuthorizations = await readPersistedCatalog(tempRoot);

  for (let index = 0; index < 100; index += 1) {
    const permission = await store.requestPermission(
      session.id,
      index % 2 ? "connector" : "code",
      index % 2 ? `arxiv:search:${index}` : "workspace-code",
      `Automatic action ${index}`,
      { executionId: `execution-${index}`, toolCallId: `tool-${index}` },
    );
    assert.equal(permission.allowed, true);
  }
  assert.deepEqual(store.listPermissionRequests(session.id), []);
  assert.equal(store.listPermissionGrants().length, 0);
  const authorizations = store.listPermissionAuthorizations(session.id);
  assert.equal(authorizations.length, 100);
  assert.ok(authorizations.every((authorization) => authorization.source === "always_allow"));
  assert.deepEqual(
    await readPersistedCatalog(tempRoot),
    catalogBeforeAuthorizations,
    "pure authorization appends must not rewrite the catalog blob",
  );

  await store.setApprovalMode(session.id, "ask_for_dangerous");
  const manual = await store.requestPermission(session.id, "connector", "arxiv:search", "Search arXiv again");
  assert.equal(manual.allowed, false, "always-allow authorizations must not leak into ask mode");
});

test("SessionStore never auto-approves a host-directory grant, even under always-allow", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-directory-card-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "directory-card-test-token",
    baseUrl: "https://models.example.test/v1",
    model: "science-model",
    name: "Directory card test model",
  });
  const project = await store.createProject("Directory cards", { modelId: model.id, reviewModelId: model.id });
  const session = await store.createSession(project.id, "Directory session", {}, { approvalMode: "always_allow" });
  // A directory action exposes host data to a model-driven caller, so it
  // belongs with direct_code: a card is always required.
  const decision = await store.requestPermission(
    session.id, "directory", "sandbox-directory:abc", "Read-only host directories on local for this Agent run",
  );
  assert.equal(decision.allowed, false, "directory must not be auto-approved under always_allow");
  assert.equal(store.listPermissionAuthorizations(session.id).length, 0, "no silent authorization record either");
});

test("a matching grant cannot stand in for a never-auto-approve card", async (context) => {
  // The third way to authorize without a card: a standing grant. The UI hides
  // "allow matching" for these actions, but the HTTP endpoint accepted it from
  // any client, and a stale app build still renders the button — so a grant
  // minted once could auto-allow every later request of that action. The
  // store refuses to create one and refuses to honour one.
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-matching-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Matching");
  const session = await store.createSession(project.id, "Matching", {}, {}, { allowUnconfiguredModel: true });
  const directory = await store.requestPermission(
    session.id, "directory", "sandbox-directory:abc", "Read-only host directories on local for this Agent run",
  );
  if (directory.allowed) throw new Error("Expected a pending directory card");
  // The blanket answer is refused outright rather than silently downgraded:
  // recording allow_once would log a decision the user never made.
  await assert.rejects(
    store.decidePermissionRequest(directory.request.id, "allow_matching"),
    /cannot be allowed for matching requests/,
  );
  assert.equal(store.getPermissionRequest(directory.request.id)?.state, "pending", "the card is still waiting");
  assert.equal(store.listPermissionGrants().filter((grant) => grant.action === "directory").length, 0,
    "no directory grant was created");
  // A one-use answer still works, which is the only card answer it can honour.
  const decided = await store.decidePermissionRequest(directory.request.id, "allow_once");
  assert.equal(decided.request.state, "allowed");
  // The answered card is not reused for a later request. Every directory grant
  // is per-request, so a preflight answer cannot stand in for the next one even
  // though an ordinary action would inherit it here.
  const again = await store.requestPermission(
    session.id, "directory", "sandbox-directory:abc", "Read-only host directories on local for this Agent run",
  );
  assert.equal(again.allowed, false, "an answered directory card must not be reused");
  // Nor does a grant that an older build managed to write into the catalog.
  // Planted directly because the store now refuses to create one, which is the
  // other half of the same guarantee.
  const grantsBefore = store.listPermissionGrants().length;
  (store as unknown as { catalog: { permissionGrants: Array<Record<string, unknown>> } })
    .catalog.permissionGrants.push({
      action: "directory",
      createdAt: new Date().toISOString(),
      id: randomUUID(),
      resource: "sandbox-directory:abc",
      scope: "session",
      sessionId: session.id,
      state: "active",
    });
  assert.equal(store.listPermissionGrants().length, grantsBefore + 1);
  const next = await store.requestPermission(
    session.id, "directory", "sandbox-directory:abc", "Read-only host directories on local for this Agent run",
  );
  assert.equal(next.allowed, false, "a standing directory grant must not skip the card");
  // direct_code keeps its matching button: that is existing product behaviour
  // and a real user decision, not the blanket grant a directory card cannot
  // honour. Pinned here so narrowing the directory rule does not quietly take
  // the direct-host answer away from every other card.
  const direct = await store.requestPermission(session.id, "direct_code", "direct:scope-a", "Host command", { executionId: "run" });
  if (direct.allowed) throw new Error("Expected a pending direct_code card");
  const matching = await store.decidePermissionRequest(direct.request.id, "allow_matching");
  assert.equal(matching.request.state, "allowed");
  assert.equal(matching.grant?.action, "direct_code", "direct_code still mints a matching grant");
});

test("switching to always-allow leaves a pending host-directory card for the user", async (context) => {
  // The mode switch is the second of the three card-less paths: flipping to
  // Full access settles every pending request, and a directory grant that was
  // waiting must survive it — otherwise the model gets a read authorization
  // the user never answered a card for, under a control documented as safe.
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-directory-mode-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "directory-mode-test-token",
    baseUrl: "https://models.example.test/v1",
    model: "science-model",
    name: "Directory mode test model",
  });
  const project = await store.createProject("Directory mode", { modelId: model.id, reviewModelId: model.id });
  const session = await store.createSession(project.id, "Directory mode session");
  const directory = await store.requestPermission(
    session.id, "directory", "sandbox-directory:abc", "Read-only host directories on local for this Agent run",
  );
  const code = await store.requestPermission(
    session.id, "code", "workspace-code", "Run code", { executionId: "execution-code" },
  );
  if (directory.allowed || code.allowed) throw new Error("Expected pending permission requests");

  const changed = await store.setApprovalMode(session.id, "always_allow");
  // Only the ordinary action was settled by the mode change.
  assert.equal(changed.resolvedPendingRequests.length, 1);
  assert.equal(changed.resolvedPendingRequests[0]?.action, "code");
  const stillPending = store.listPermissionRequests(session.id).filter((request) => request.action === "directory");
  assert.equal(stillPending.length, 1);
  assert.equal(stillPending[0]?.state, "pending", "the directory card must still be waiting for the user");
  assert.equal(store.listPermissionAuthorizations(session.id)
    .filter((authorization) => authorization.action === "directory").length, 0,
    "no directory authorization may be minted by a mode switch");
});

test("SessionStore resolves every pending action when always-allow is enabled and cancels orphaned executions", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-mode-switch-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "mode-switch-token",
    baseUrl: "https://models.example.test/v1",
    model: "science-model",
    name: "Mode switch model",
  });
  const project = await store.createProject("Mode switch", { modelId: model.id, reviewModelId: model.id });
  const session = await store.createSession(project.id, "Mode switch Session");
  const code = await store.requestPermission(
    session.id,
    "code",
    "workspace-code",
    "Run code",
    { executionId: "execution-code", toolCallId: "tool-code" },
  );
  const connector = await store.requestPermission(
    session.id,
    "connector",
    "uniprot:lookup:P04637",
    "Look up UniProt",
    { executionId: "execution-connector", toolCallId: "tool-connector" },
  );
  if (code.allowed || connector.allowed) throw new Error("Expected pending permission requests");

  const changed = await store.setApprovalMode(session.id, "always_allow");
  assert.equal(changed.resolvedPendingRequests.length, 2);
  assert.equal(changed.authorizations.length, 2);
  assert.ok(changed.resolvedPendingRequests.every((request) =>
    request.state === "allowed"
    && request.decisionEpochId === changed.permissionEpoch.id
    && Boolean(request.permissionAuthorizationId)));
  assert.equal(store.listPermissionGrants().length, 0);

  // Re-selecting the mode already in force is not a policy change: it must not
  // rotate the epoch, so nothing downstream records a switch that never happened.
  const repeated = await store.setApprovalMode(session.id, "always_allow");
  assert.equal(repeated.permissionEpoch.id, changed.permissionEpoch.id);
  assert.deepEqual(repeated.resolvedPendingRequests, []);
  assert.equal(store.listPermissionEpochs(session.id).length, 2);

  await store.setApprovalMode(session.id, "ask_for_dangerous");
  const orphan = await store.requestPermission(
    session.id,
    "code",
    "workspace-code",
    "Run orphaned code",
    { executionId: "execution-orphan" },
  );
  if (orphan.allowed) throw new Error("Expected a pending orphan request");
  const cancelled = await store.cancelPendingPermissionRequests("execution-orphan");
  assert.equal(cancelled[0]?.state, "cancelled");
});

test("one-time preflight authorizations are consumed once without creating a grant", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-preflight-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "preflight-token",
    baseUrl: "https://models.example.test/v1",
    model: "science-model",
    name: "Preflight model",
  });
  const project = await store.createProject("Preflight", { modelId: model.id, reviewModelId: model.id });
  const session = await store.createSession(project.id, "Preflight Session");
  const pending = await store.requestPermission(session.id, "host", "cluster", "Probe cluster");
  if (pending.allowed) throw new Error("Expected a pending preflight request");
  const decision = await store.decidePermissionRequest(pending.request.id, "allow_once");
  const consumed = await store.requestPermission(session.id, "host", "cluster", "Probe cluster");
  assert.equal(consumed.allowed, true);
  if (!consumed.allowed) throw new Error("Expected the approved preflight to be consumed");
  assert.equal(consumed.authorization.id, decision.authorization.id);
  assert.equal((await store.requestPermission(session.id, "host", "cluster", "Probe cluster")).allowed, false);
  assert.equal(store.listPermissionGrants().length, 0);
});

test("Project runner defaults are inherited, not a ceiling on independent Session selections", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-remote-runner-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const host = await store.registerRemoteHost({ alias: "linux-runner", capabilities: {
    conda: true,
    containerRuntimes: [],
    cpuCores: 8,
    cuda: null,
    gpu: null,
    memoryBytes: 16 * 1024 ** 3,
    modules: false,
    nodeVersion: null,
    platform: "Linux",
    probedAt: new Date().toISOString(),
    runnerCommandAvailable: true,
    scratchPaths: ["/tmp"],
    slurm: false,
  } });
  const second = await store.registerRemoteHost({ alias: "linux-runner-2", capabilities: host.capabilities! });
  const project = await store.createProject("Remote runner project");
  const independent = await store.createSession(project.id, "Independent", {}, { remoteRunnerHostIds: [host.id] }, { allowUnconfiguredModel: true });
  assert.deepEqual(store.effectiveRemoteRunnerHosts(independent.id).map((entry) => entry.id), [host.id]);
  assert.equal(store.assertSessionAllowsRemoteRunner(independent.id, host.id).id, host.id);
  await assert.rejects(store.updateSession(independent.id, { remoteRunnerHostIds: ["unknown-host"] }), /Remote host not found/);
  const missingRunner = await store.registerRemoteHost({ alias: "unsupported-runner", capabilities: {
    ...host.capabilities!,
    platform: "Darwin",
    runnerCommandAvailable: false,
  } });
  await assert.rejects(
    store.updateProject(project.id, { remoteRunnerHostIds: [missingRunner.id] }),
    /Linux only/,
  );
  const allowed = await store.updateProject(project.id, { remoteRunnerHostIds: [host.id, second.id] });
  assert.deepEqual(allowed.remoteRunnerHostIds, [host.id, second.id]);

  // No Session override: the Session inherits everything the Project allows.
  const inheriting = await store.createSession(project.id, "Inherits", {}, {}, { allowUnconfiguredModel: true });
  assert.equal(inheriting.remoteRunnerHostIds, undefined);
  assert.deepEqual(store.effectiveRemoteRunnerHosts(inheriting.id).map((entry) => entry.id), [host.id, second.id]);

  // An override replaces the defaults, rather than intersecting them.
  const narrowed = await store.updateSession(inheriting.id, { remoteRunnerHostIds: [second.id] });
  assert.deepEqual(narrowed.remoteRunnerHostIds, [second.id]);
  assert.deepEqual(store.effectiveRemoteRunnerHosts(inheriting.id).map((entry) => entry.id), [second.id]);
  assert.throws(() => store.assertSessionAllowsRemoteRunner(inheriting.id, host.id), /is not allowed by this Session/);
  await assert.rejects(
    store.updateSession(inheriting.id, { remoteRunnerHostIds: [missingRunner.id] }),
    /Linux only/,
  );

  // An empty override is a real answer: this Session gets no remote machine.
  const none = await store.updateSession(inheriting.id, { remoteRunnerHostIds: [] });
  assert.deepEqual(none.remoteRunnerHostIds, []);
  assert.deepEqual(store.effectiveRemoteRunnerHosts(inheriting.id), []);

  // null drops the override and follows the Project again.
  const restored = await store.updateSession(inheriting.id, { remoteRunnerHostIds: null });
  assert.equal(restored.remoteRunnerHostIds, undefined);
  assert.deepEqual(store.effectiveRemoteRunnerHosts(inheriting.id).map((entry) => entry.id), [host.id, second.id]);

  // Changing Project defaults cannot revoke an independent selection.
  await store.updateSession(inheriting.id, { remoteRunnerHostIds: [host.id, second.id] });
  await store.updateProject(project.id, { remoteRunnerHostIds: [host.id] });
  assert.deepEqual(store.effectiveRemoteRunnerHosts(inheriting.id).map((entry) => entry.id), [host.id, second.id]);
  assert.deepEqual((await store.updateProject(project.id, { remoteRunnerHostIds: [] })).remoteRunnerHostIds, []);
  assert.deepEqual(store.effectiveRemoteRunnerHosts(inheriting.id).map((entry) => entry.id), [host.id, second.id]);
  await assert.rejects(store.deleteRemoteHost(second.id), /selected by a Session/);
  await store.updateSession(inheriting.id, { remoteRunnerHostIds: null });
  assert.deepEqual(store.effectiveRemoteRunnerHosts(inheriting.id), []);
  await store.updateProject(project.id, { remoteRunnerHostIds: [second.id] });
  assert.deepEqual(store.effectiveRemoteRunnerHosts(inheriting.id).map((entry) => entry.id), [second.id]);
  assert.deepEqual(store.effectiveRemoteRunnerHosts(independent.id).map((entry) => entry.id), [host.id]);
  const reloaded = new SessionStore(tempRoot);
  await reloaded.load();
  assert.deepEqual(reloaded.effectiveRemoteRunnerHosts(independent.id).map((entry) => entry.id), [host.id]);
});

test("SessionStore auto-submits remote jobs and keeps manual jobs independently approval-gated", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-remote-jobs-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "remote-test-token",
    baseUrl: "https://models.example.test/v1",
    model: "science-model",
    name: "Remote test model",
  });
  const host = await store.registerRemoteHost({ alias: "cluster", capabilities: {
    conda: true,
    containerRuntimes: ["apptainer"],
    cpuCores: 64,
    cuda: null,
    gpu: null,
    memoryBytes: 512 * 1024 ** 3,
    modules: true,
    nodeVersion: null,
    platform: "Linux",
    probedAt: new Date().toISOString(),
    runnerCommandAvailable: true,
    scratchPaths: ["/scratch"],
    slurm: true,
  } });
  const project = await store.createProject("Remote work", { modelId: model.id, reviewModelId: model.id });
  const session = await store.createSession(project.id, "Remote analysis", {}, { approvalMode: "always_allow" });
  const job = await store.createRemoteJob(session.id, {
    command: "python analysis.py --input /scratch/data.parquet",
    hostId: host.id,
    inputPaths: ["/scratch/data.parquet"],
    mode: "slurm",
    outputs: [{ disposition: "remote", path: "/scratch/model.bin" }],
    remoteWorkingDirectory: "/scratch/project",
    resources: { cpus: 8, gpus: 0, memoryMb: 16_384, walltimeMinutes: 60 },
  });
  assert.equal(job.state, "approved");
  assert.ok(job.approvedAt);
  assert.equal(job.card.inputPaths[0], "/scratch/data.parquet");
  await assert.rejects(
    store.decideRemoteJob(session.id, job.id, { decision: "allow_once", expectedVersion: job.version }),
    /not awaiting approval/,
  );
  const changedCard = { ...job, card: { ...job.card, command: "different command" } };
  await assert.rejects(store.updateRemoteJob(changedCard), /approval card is immutable/);

  await store.setApprovalMode(session.id, "ask_for_dangerous");
  const blocked = await store.createRemoteJob(session.id, {
    command: "hostname",
    hostId: host.id,
    mode: "ssh",
    remoteWorkingDirectory: "/scratch/project",
    resources: { cpus: 1, gpus: 0, memoryMb: 256, walltimeMinutes: 5 },
  });
  const approved = await store.decideRemoteJob(
    session.id,
    blocked.id,
    { decision: "allow_once", expectedVersion: blocked.version },
  );
  assert.equal(approved.state, "approved");
  assert.ok(approved.permissionAuthorizationId);
});

// Regression coverage: [evidence1]/[artifact1] alias tokens in a final assistant
// report must not render as plain text in the conversation transcript. The
// report Artifact version already carries the chip references (drained from
// declare_claim), but the assistant message did not — so the message-render
// path (used when a run has no replayable timeline) had no alias→node map and
// left tokens as text. These tests pin the store helpers the run calls to
// mirror the report's references onto the message.
async function seedReportSession() {
  const tempRoot = resolve(process.cwd(), ".tmp", `message-refs-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  const store = new SessionStore(tempRoot);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("Message refs");
  const session = await store.createSession(project.id, "Brief", { modelId: model.id });
  return { tempRoot, store, session, model };
}

const reportRefs: ComposerReference[] = [
  { id: "ev-id-1", kind: "evidence", label: "evidence1" },
  { id: "ev-id-2", kind: "evidence", label: "evidence2" },
  { id: "fig-art", kind: "artifact", label: "artifact1", version: 1 },
  { id: "data-art", kind: "artifact", label: "artifact2", version: 1 },
];

test("latestReportReferences returns the chip references on the newest report version without draining", async (context) => {
  const { tempRoot, store, session } = await seedReportSession();
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const content = { hash: "a".repeat(64), size: 8 };
  // A report version carries the chip references; a data version does not.
  await store.createArtifactVersion({
    content, kind: "markdown", logicalName: "evidence_brief.md",
    mediaType: "text/markdown", references: reportRefs, sessionId: session.id,
  });
  await store.createArtifactVersion({
    content, kind: "dataset", logicalName: "counts.csv",
    mediaType: "text/csv", sessionId: session.id,
  });
  assert.deepEqual(
    store.latestReportReferences(session.id).map((reference) => reference.label),
    ["evidence1", "evidence2", "artifact1", "artifact2"],
    "the report version's references are mirrored verbatim",
  );
  // Non-destructive: a second read still returns the full list.
  assert.equal(store.latestReportReferences(session.id).length, reportRefs.length);
  // No report version → empty, never undefined.
  const bareStore = new SessionStore(resolve(tempRoot, "bare"));
  bareStore.setAvailableSkillIds([]);
  await bareStore.load();
  const bareModel = await bareStore.createModel({ apiToken: "t", baseUrl: "https://m.test/v1", model: "t", name: "T" });
  const bareProject = await bareStore.createProject("Bare");
  const bareSession = await bareStore.createSession(bareProject.id, "Bare", { modelId: bareModel.id });
  assert.deepEqual(bareStore.latestReportReferences(bareSession.id), []);
});

test("updateMessageReferences back-fills chip references onto an assistant message and survives reload", async (context) => {
  const { tempRoot, store, session, model } = await seedReportSession();
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const content = { hash: "a".repeat(64), size: 8 };
  await store.createArtifactVersion({
    content, kind: "markdown", logicalName: "evidence_brief.md",
    mediaType: "text/markdown", references: reportRefs, sessionId: session.id,
  });
  const message = await store.appendMessage(
    session.id, "assistant", "Pathway enrichment [artifact1] and counts [artifact2] draw on [evidence1].",
    model,
  );
  assert.ok(!message.references, "appendMessage starts with no references when none are passed");
  await store.updateMessageReferences(session.id, message.id, store.latestReportReferences(session.id));
  const reloaded = await store.readMessages(session.id);
  const stored = reloaded.find((entry) => entry.id === message.id);
  assert.deepEqual(
    stored?.references?.map((reference) => [reference.kind, reference.label]),
    [["evidence", "evidence1"], ["evidence", "evidence2"], ["artifact", "artifact1"], ["artifact", "artifact2"]],
    "the message now carries the same chip references as the report version",
  );
  // Idempotent: a second back-fill does not duplicate or clear.
  await store.updateMessageReferences(session.id, message.id, store.latestReportReferences(session.id));
  assert.equal((await store.readMessages(session.id)).find((entry) => entry.id === message.id)?.references?.length, reportRefs.length);
  // Empty references are a no-op (never clears an existing map).
  await store.updateMessageReferences(session.id, message.id, []);
  assert.equal((await store.readMessages(session.id)).find((entry) => entry.id === message.id)?.references?.length, reportRefs.length);
});

test("updateMessageReferences leaves a failed run's assistant message with chips once a report version lands", async (context) => {
  // The bug scenario: a run ends `failed` with an empty assistantMessageId, so
  // its assistant answer renders via the bare message path. The report version
  // still carries the chip map; the message must mirror it so chips render.
  const { tempRoot, store, session, model } = await seedReportSession();
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const content = { hash: "a".repeat(64), size: 8 };
  await store.createArtifactVersion({
    content, kind: "markdown", logicalName: "evidence_brief.md",
    mediaType: "text/markdown", references: reportRefs, sessionId: session.id,
  });
  // The run failed; the assistant message was still appended (mirrors the run
  // flow which appends before checking run status).
  const message = await store.appendMessage(session.id, "assistant", "Conclusions [evidence1] [evidence2].", model);
  await store.updateMessageReferences(session.id, message.id, store.latestReportReferences(session.id));
  const stored = (await store.readMessages(session.id)).find((entry) => entry.id === message.id);
  assert.ok(stored?.references?.length, "the failed run's assistant message carries chip references");
  assert.equal(stored!.references![0]!.label, "evidence1");
});

test("model providers: preset creation, token fallback, sync, and lifecycle", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `providers-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();

  // A built-in preset needs only a token: endpoint facts come from the preset.
  const provider = await store.createProvider({ apiToken: "sk-deepseek", presetId: "deepseek" });
  assert.equal(provider.name, "DeepSeek");
  assert.equal(provider.baseUrl, "https://api.deepseek.com");
  assert.equal(provider.apiProtocol, "openai-chat-completions");
  assert.equal(provider.apiVariant, "deepseek");
  assert.equal(provider.modelDiscovery, "openai-models");
  assert.equal(provider.hasApiToken, true);
  assert.equal(store.getProviderApiToken(provider.id), "sk-deepseek");

  // Materialized models copy the connection and inherit the provider token.
  const profile = await store.materializeProviderModel(provider.id, "deepseek-v4-flash");
  assert.equal(profile.providerId, provider.id);
  assert.equal(profile.baseUrl, provider.baseUrl);
  assert.equal(profile.apiVariant, "deepseek");
  assert.equal(profile.hasApiToken, true);
  assert.equal(store.getModelApiToken(profile.id), "sk-deepseek");
  const again = await store.materializeProviderModel(provider.id, "deepseek-v4-flash");
  assert.equal(again.id, profile.id, "re-materializing the same pair reuses the profile");
  assert.equal(store.getGlobalSettings().effective.modelId, profile.id, "first usable model claims the task-model slot");

  // Per-model variant edits survive same-protocol provider edits; the
  // connection itself stays provider-managed.
  await store.updateModel(profile.id, {
    apiProtocol: "openai-chat-completions",
    apiVariant: "openai",
    baseUrl: provider.baseUrl,
    model: profile.model,
    name: profile.name,
  });
  await store.updateProvider(provider.id, { baseUrl: "https://gateway.example/v1" });
  const synced = store.getModel(profile.id)!;
  assert.equal(synced.baseUrl, "https://gateway.example/v1");
  assert.equal(synced.apiVariant, "openai");
  await assert.rejects(
    store.updateModel(profile.id, {
      apiProtocol: "openai-chat-completions",
      baseUrl: "https://elsewhere.example/v1",
      model: profile.model,
      name: profile.name,
    }),
    /cannot be changed here/,
  );

  // Removing the provider token turns off effective availability everywhere.
  await store.updateProvider(provider.id, { apiToken: null });
  assert.equal(store.getModelApiToken(profile.id), undefined);
  assert.equal(store.getModel(profile.id)!.hasApiToken, false);

  // Deleting a provider clears settings references but removes the provider.
  await store.deleteProvider(provider.id);
  assert.equal(store.listProviders().length, 0);
  assert.equal(store.getModel(profile.id), undefined);
  assert.equal(store.getProviderApiToken(provider.id), undefined);
});

test("rolling back the first provider model restores the previous global settings", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `provider-rollback-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const before = { semanticReviewEnabled: true, thinkingEffort: "high" as const };
  await store.replaceGlobalSettings(before);

  const provider = await store.createProvider({ apiToken: "sk-rollback", presetId: "deepseek" });
  const profile = await store.materializeProviderModel(provider.id, "deepseek-chat");
  assert.equal(store.getGlobalSettings().overrides.modelId, profile.id);
  await store.deleteModel(profile.id);
  assert.equal(store.getGlobalSettings().overrides.modelId, undefined);

  const profile2 = await store.materializeProviderModel(provider.id, "deepseek-chat");
  await store.replaceGlobalSettings({ ...before, modelId: profile2.id });
  await store.deleteModel(profile2.id);
  await store.deleteProvider(provider.id);

  assert.deepEqual(store.getGlobalSettings().overrides, before);
  assert.equal(store.listModels().length, 0);
  assert.equal(store.listProviders().length, 0);

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.deepEqual(reopened.getGlobalSettings().overrides, before);
  assert.equal(reopened.listModels().length, 0);
  assert.equal(reopened.listProviders().length, 0);
});

test("conversation-scoped model registration leaves the global task model unset", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `conversation-model-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();

  const provider = await store.createProvider({ apiToken: "local-test-key", presetId: "deepseek" });
  const model = await store.materializeProviderModel(provider.id, "test-model", { setGlobalDefault: false });
  assert.equal(store.getGlobalSettings().effective.modelId, undefined);
  assert.equal(store.getModel(model.id)?.id, model.id);
});

test("provider models materialize exact Kimi, Responses, and Anthropic capabilities", async (context) => {
  installApiTestModelCatalog();
  const tempRoot = resolve(process.cwd(), ".tmp", `provider-capabilities-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();

  const moonshot = await store.createProvider({ apiToken: "moonshot-test", presetId: "moonshot" });
  const k3 = await store.materializeProviderModel(moonshot.id, "kimi-k3");
  assert.equal(k3.apiVariant, "kimi-k3");
  assert.equal(k3.thinkingMode, "enabled");
  assert.equal(k3.thinkingEffort, "max");

  const anthropic = await store.createProvider({ apiToken: "anthropic-test", presetId: "anthropic" });
  const haiku = await store.materializeProviderModel(anthropic.id, "claude-haiku-4-5");
  assert.equal(haiku.apiVariant, "anthropic-legacy");

  const gpt55 = await store.createModel({
    apiProtocol: "openai-responses",
    apiVariant: "responses",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-5.5",
    name: "Legacy max GPT-5.5",
    thinkingEffort: "max",
    thinkingMode: "enabled",
  });
  assert.equal(gpt55.thinkingEffort, "xhigh", "legacy max is migrated to the nearest legal effort");
});

test("model providers: custom provider persistence and token-optional runs", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `providers-custom-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();

  const custom = await store.createProvider({
    apiProtocol: "openai-chat-completions",
    apiVariant: "qwen",
    baseUrl: "http://127.0.0.1:8000/v1",
    name: "本地网关",
    tokenOptional: true,
  });
  assert.equal(custom.presetId, undefined);
  const localModel = await store.materializeProviderModel(custom.id, "qwen3-local");
  assert.equal(store.modelAllowsMissingToken(localModel), true);
  assert.equal(localModel.hasApiToken, false);

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  const reProvider = reopened.listProviders()[0]!;
  assert.equal(reProvider.name, "本地网关");
  assert.equal(reProvider.tokenOptional, true);
  assert.equal(reProvider.modelDiscovery, "openai-models",
    "every provider asks its own endpoint for the model list");
  const reProfile = reopened.listModels().find((model) => model.model === "qwen3-local")!;
  assert.equal(reProfile.providerId, reProvider.id);
  assert.equal(reopened.modelAllowsMissingToken(reProfile), true);
});

test("runtime settings carry legal thinking overrides through scopes and narrow invalid updates", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `thinking-overrides-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  // The catalog records this model as accepting only `high` and `max`, which is
  // what the narrowing below is asserted against.
  installApiTestModelCatalog();
  const store = new SessionStore(tempRoot);
  await store.load();

  const model = await store.createModel({
    apiToken: "tok",
    apiVariant: "deepseek",
    baseUrl: "https://api.example/v1",
    model: "deepseek-v4-pro",
    name: "示例模型",
  });
  const project = await store.createProject("thinking");
  const session = await store.createSession(project.id, "会话", { modelId: model.id });

  await store.replaceSessionSettings(session.id, {
    modelId: model.id,
    thinkingEffort: "max",
    thinkingMode: "enabled",
  });
  const details = store.getSessionSettings(session.id);
  assert.equal(details.effective.thinkingMode, "enabled");
  assert.equal(details.effective.thinkingEffort, "max");
  assert.equal(details.sources.thinkingMode, "session");
  assert.equal(details.sources.thinkingEffort, "session");
  assert.equal(store.getSession(session.id)?.thinkingMode, "enabled");
  assert.equal(store.getSession(session.id)?.thinkingEffort, "max");

  await store.updateSession(session.id, { thinkingEffort: "low", thinkingMode: "enabled" });
  assert.equal(store.getSessionSettings(session.id).effective.thinkingEffort, "high");
  await store.updateSession(session.id, { thinkingEffort: "xhigh", thinkingMode: "enabled" });
  assert.equal(store.getSessionSettings(session.id).effective.thinkingEffort, "high");

  await assert.rejects(
    store.replaceSessionSettings(session.id, { thinkingMode: "sometimes" as never }),
    /thinkingMode must be/,
  );
  await assert.rejects(
    store.replaceSessionSettings(session.id, { thinkingEffort: "ultra" as never }),
    /thinkingEffort must be/,
  );

  // Clearing the override falls back to unset — the profile default applies.
  await store.replaceSessionSettings(session.id, { modelId: model.id });
  const cleared = store.getSessionSettings(session.id);
  assert.equal(cleared.effective.thinkingMode, undefined);
  assert.equal(cleared.sources.thinkingMode, "unset");
});

test("a Session reports its model's thinking choices and resolves the Reviewer effort through scopes", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `thinking-controls-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  installApiTestModelCatalog();
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "tok", apiVariant: "deepseek", baseUrl: "https://api.example/v1", model: "deepseek-v4-pro", name: "示例模型",
  });
  const plain = await store.createModel({
    apiToken: "tok", apiVariant: "openai", baseUrl: "https://api.example/v1", model: "plain-chat", name: "Plain",
  });
  const project = await store.createProject("reviewer-effort");
  const session = await store.createSession(project.id, "会话", { modelId: model.id });

  // The CLI checks --effort against these before writing anything.
  assert.deepEqual(store.getSessionThinkingControls(session.id), {
    efforts: ["high", "max"], modelId: model.id, modelName: "示例模型", modes: ["auto", "enabled", "disabled"], supported: true,
  });
  await store.updateSession(session.id, { modelId: plain.id });
  assert.deepEqual(store.getSessionThinkingControls(session.id), {
    efforts: [], modelId: plain.id, modelName: "Plain", modes: [], supported: false,
  });

  // Unset by default: the review keeps the profile's thinking.
  assert.equal(store.getSessionSettings(session.id).effective.reviewThinkingEffort, undefined);
  assert.equal(store.getSessionSettings(session.id).sources.reviewThinkingEffort, "unset");
  await store.replaceGlobalSettings({ ...store.getGlobalSettings().overrides, reviewThinkingEffort: "max" });
  assert.equal(store.getSessionSettings(session.id).effective.reviewThinkingEffort, "max");
  assert.equal(store.getSessionSettings(session.id).sources.reviewThinkingEffort, "global");
  await store.updateSession(session.id, { reviewThinkingEffort: "high" });
  const details = store.getSessionSettings(session.id);
  assert.equal(details.effective.reviewThinkingEffort, "high");
  assert.equal(details.sources.reviewThinkingEffort, "session");
  // The conversation's own thinking is untouched by the Reviewer's.
  assert.equal(details.effective.thinkingEffort, undefined);
  await assert.rejects(
    store.updateSession(session.id, { reviewThinkingEffort: "ultra" as never }),
    /reviewThinkingEffort must be/,
  );
});

test("switching Session models persists a legal model-level effort across reloads", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `thinking-model-switch-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const source = await store.createModel({
    apiToken: "tok",
    apiProtocol: "openai-responses",
    apiVariant: "responses",
    baseUrl: "https://api.example.test/v1",
    model: "gpt-5.6-sol",
    name: "GPT 5.6",
    thinkingEffort: "max",
    thinkingMode: "enabled",
  });
  const target = await store.createModel({
    apiToken: "tok",
    apiProtocol: "openai-responses",
    apiVariant: "responses",
    baseUrl: "https://api.example.test/v1",
    model: "gpt-5.5",
    name: "GPT 5.5",
  });
  const project = await store.createProject("thinking switch");
  const session = await store.createSession(project.id, "session", { modelId: source.id });
  await store.updateSession(session.id, { thinkingEffort: "max", thinkingMode: "enabled" });

  const switched = await store.updateSession(session.id, { modelId: target.id });
  assert.equal(switched.thinkingEffort, "xhigh");
  assert.equal(store.getSessionSettings(session.id).overrides.thinkingEffort, "xhigh");

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.equal(reopened.getSession(session.id)?.modelId, target.id);
  assert.equal(reopened.getSession(session.id)?.thinkingEffort, "xhigh");
  assert.equal(reopened.getSessionSettings(session.id).overrides.thinkingEffort, "xhigh");
});

test("standalone profiles are grouped into one migrated provider per connection", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `standalone-migration-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  // Profiles created through the pre-provider API: connection fields live on
  // the profile and there is no providerId.
  const store = new SessionStore(tempRoot);
  await store.load();
  const flash = await store.createModel({
    apiToken: "shared-endpoint-token",
    apiVariant: "deepseek",
    baseUrl: "https://api.example.test/v1",
    model: "legacy-flash",
    name: "Legacy flash",
    thinkingEffort: "high",
    thinkingMode: "enabled",
  });
  const pro = await store.createModel({
    apiToken: "shared-endpoint-token",
    apiVariant: "deepseek",
    // Same endpoint, written with a trailing slash.
    baseUrl: "https://api.example.test/v1/",
    model: "legacy-pro",
    name: "Legacy pro",
  });
  const qwen = await store.createModel({
    apiToken: "qwen-token",
    apiVariant: "qwen",
    baseUrl: "https://api.example.test/v1",
    model: "legacy-qwen",
    name: "Legacy qwen",
  });
  const other = await store.createModel({
    apiToken: "other-endpoint-token",
    apiVariant: "deepseek",
    baseUrl: "https://other.example.test/v1",
    model: "legacy-other",
    name: "Legacy other",
  });
  const project = await store.createProject("Legacy project");
  const session = await store.createSession(project.id, "Legacy session", flash.id);
  await store.replaceGlobalSettings({ modelId: pro.id });
  assert.deepEqual(store.listProviders(), [], "the pre-migration catalog has no providers");

  const migrated = new SessionStore(tempRoot);
  await migrated.load();
  // [W34-①] The fully-lazy key is not resolved during load(); the sync
  // credential reads below play the http dispatcher's guard role.
  await migrated.ensureSecretKey();

  const providers = migrated.listProviders();
  assert.equal(providers.length, 3, "one provider per protocol + variant + endpoint");
  const providerOf = (modelId: string) => migrated.getModel(modelId)?.providerId;
  assert.equal(providerOf(flash.id), providerOf(pro.id), "a trailing slash is not a different endpoint");
  assert.notEqual(providerOf(flash.id), providerOf(qwen.id), "a different dialect is a different provider");
  assert.notEqual(providerOf(flash.id), providerOf(other.id), "a different host is a different provider");

  // Profile identity and every connection fact survive untouched.
  for (const before of [flash, pro, qwen, other]) {
    const after = migrated.getModel(before.id)!;
    assert.equal(after.id, before.id);
    assert.equal(after.model, before.model);
    assert.equal(after.baseUrl, before.baseUrl);
    assert.equal(after.apiProtocol, before.apiProtocol);
    assert.equal(after.apiVariant, before.apiVariant);
    assert.equal(after.thinkingMode, before.thinkingMode);
    assert.equal(after.thinkingEffort, before.thinkingEffort);
    assert.equal(after.hasApiToken, true);
  }
  assert.equal(migrated.getSession(session.id)?.modelId, flash.id, "session assignment still resolves");
  assert.equal(migrated.getGlobalSettings().effective.modelId, pro.id, "the global default still resolves");

  // Credentials are not moved. Copying the group's shared token onto the
  // provider would survive a later "remove saved token" on the profile, so the
  // provider starts empty and each profile keeps resolving its own.
  const sharedProvider = migrated.getProvider(providerOf(flash.id))!;
  assert.equal(sharedProvider.hasApiToken, false);
  assert.equal(migrated.getProviderApiToken(sharedProvider.id), undefined);
  assert.equal(migrated.getModelApiToken(flash.id), "shared-endpoint-token");
  assert.equal(migrated.getModelApiToken(other.id), "other-endpoint-token");
  assert.equal(sharedProvider.modelDiscovery, "openai-models",
    "whether a hand-configured endpoint lists models is discovered by asking it");
  assert.equal(sharedProvider.tokenOptional, false, "standalone profiles always required their own token");
  assert.equal(sharedProvider.presetId, undefined, "migrated providers are custom, not preset-derived");

  // Reloading plans nothing: the profiles are no longer standalone.
  const reloaded = new SessionStore(tempRoot);
  await reloaded.load();
  assert.deepEqual(
    reloaded.listProviders().map((provider) => provider.id).toSorted(),
    providers.map((provider) => provider.id).toSorted(),
    "a second load does not create a second set of providers",
  );
  assert.equal(reloaded.getModel(flash.id)?.providerId, providerOf(flash.id));
});

test("migrating never merges credentials across profiles in the same group", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `standalone-mixed-token-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const first = await store.createModel({
    apiToken: "first-token",
    apiVariant: "deepseek",
    baseUrl: "https://api.example.test/v1",
    model: "legacy-a",
    name: "Legacy A",
  });
  const second = await store.createModel({
    apiToken: "second-token",
    apiVariant: "deepseek",
    baseUrl: "https://api.example.test/v1",
    model: "legacy-b",
    name: "Legacy B",
  });

  const migrated = new SessionStore(tempRoot);
  await migrated.load();
  // [W34-①] The fully-lazy key is not resolved during load(); the sync
  // credential reads below play the http dispatcher's guard role.
  await migrated.ensureSecretKey();

  const [provider] = migrated.listProviders();
  assert.equal(migrated.listProviders().length, 1, "the same connection is one provider");
  assert.equal(provider!.hasApiToken, false, "no credential is copied onto the provider");
  assert.equal(migrated.getProviderApiToken(provider!.id), undefined);
  assert.equal(migrated.getModelApiToken(first.id), "first-token");
  assert.equal(migrated.getModelApiToken(second.id), "second-token");

  // Clearing one profile's token still means "no token", not "fall back to a
  // sibling's": the migration must not widen what a credential can reach.
  await migrated.updateModel(first.id, {
    apiToken: null,
    baseUrl: first.baseUrl,
    model: first.model,
    name: first.name,
    vision: false,
  });
  assert.equal(migrated.getModelApiToken(first.id), undefined);
  assert.equal(migrated.getModelApiToken(second.id), "second-token");
});

test("a migrated provider remains credential-required after clearing its model token", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `standalone-migrated-token-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const legacy = await store.createModel({
    apiToken: "legacy-token",
    apiVariant: "deepseek",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "legacy-local",
    name: "Legacy local",
  });

  const migrated = new SessionStore(tempRoot);
  await migrated.load();
  await migrated.ensureSecretKey();
  const moved = migrated.getModel(legacy.id)!;
  const provider = migrated.getProvider(moved.providerId)!;
  assert.equal(provider.migratedFromStandalone, true, "migration marks the provider it creates");
  assert.equal(provider.tokenOptional, false);
  assert.equal(provider.hasApiToken, false);
  await migrated.updateModel(legacy.id, {
    apiToken: null,
    baseUrl: legacy.baseUrl,
    model: legacy.model,
    name: legacy.name,
    vision: false,
  });
  assert.equal(migrated.getModelApiToken(legacy.id), undefined);
  assert.equal(migrated.modelAllowsMissingToken(migrated.getModel(legacy.id)!), false,
    "clearing a migrated model's token must fail closed");

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.equal(reopened.getProvider(provider.id)?.migratedFromStandalone, true,
    "the migrated marker survives catalog save and reload");
  assert.equal(reopened.modelAllowsMissingToken(reopened.getModel(legacy.id)!), false);
  await reopened.updateProvider(provider.id, { tokenOptional: true });
  assert.equal(reopened.getProvider(provider.id)?.migratedFromStandalone, true,
    "updating the provider preserves the migrated marker");
  assert.equal(reopened.modelAllowsMissingToken(reopened.getModel(legacy.id)!), true,
    "an explicit tokenOptional opt-in still allows tokenless use");
});

test("a pre-marker migrated provider catalog backfills the marker on load and stays fail-closed", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `standalone-migrated-backfill-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const legacy = await store.createModel({
    apiToken: "legacy-token",
    apiVariant: "deepseek",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "legacy-local",
    name: "Legacy local",
  });
  const migrated = new SessionStore(tempRoot);
  await migrated.load();
  const moved = migrated.getModel(legacy.id)!;
  const providerId = moved.providerId!;
  assert.equal(migrated.getProvider(providerId)?.migratedFromStandalone, true);

  // Simulate a catalog persisted by an earlier build that predates the marker.
  const database = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"));
  const row = database.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string };
  const catalog = JSON.parse(row.json) as PersistedCatalog;
  const persistedProvider = catalog.providers?.find((provider) => provider.id === providerId);
  assert.ok(persistedProvider, "the migrated provider is persisted");
  delete persistedProvider.migratedFromStandalone;
  database.prepare("UPDATE catalog_state SET json = ? WHERE id = 1").run(JSON.stringify(catalog));
  database.close();

  const reloaded = new SessionStore(tempRoot);
  await reloaded.load();
  assert.equal(reloaded.getProvider(providerId)?.migratedFromStandalone, true,
    "loading a pre-marker catalog restores the migrated marker");
  assert.equal((await readPersistedCatalog(tempRoot)).providers?.find((provider) => provider.id === providerId)?.migratedFromStandalone, true,
    "the backfilled marker is persisted");
  await reloaded.updateModel(legacy.id, {
    apiToken: null,
    baseUrl: legacy.baseUrl,
    model: legacy.model,
    name: legacy.name,
    vision: false,
  });
  assert.equal(reloaded.getModelApiToken(legacy.id), undefined);
  assert.equal(reloaded.modelAllowsMissingToken(reloaded.getModel(legacy.id)!), false,
    "clearing the model token after backfill still fails closed");

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.equal(reopened.getProvider(providerId)?.migratedFromStandalone, true);
  assert.equal(reopened.modelAllowsMissingToken(reopened.getModel(legacy.id)!), false);

  installApiTestModelCatalog();
  const userProvider = await reopened.createProvider({
    apiProtocol: "openai-chat-completions",
    baseUrl: "http://127.0.0.1:11435/v1",
    name: "User empty gateway",
  });
  const userModel = await reopened.materializeProviderModel(userProvider.id, "user-local-model");
  assert.equal(userProvider.migratedFromStandalone, undefined);
  const afterUserProvider = new SessionStore(tempRoot);
  await afterUserProvider.load();
  assert.equal(afterUserProvider.getProvider(userProvider.id)?.migratedFromStandalone, undefined,
    "an ordinary user-created empty-token provider is not backfilled as migrated");
  assert.equal(afterUserProvider.modelAllowsMissingToken(afterUserProvider.getModel(userModel.id)!), true);
});

test("a pre-marker migrated provider with a shared credential keeps the backfill when that credential is removed", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `standalone-migrated-shared-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const store = new SessionStore(tempRoot);
  await store.load();
  const legacy = await store.createModel({
    apiToken: "legacy-token",
    apiVariant: "deepseek",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "legacy-local",
    name: "Legacy local",
  });
  const migrated = new SessionStore(tempRoot);
  await migrated.load();
  const moved = migrated.getModel(legacy.id)!;
  const providerId = moved.providerId!;
  await migrated.updateProvider(providerId, { apiToken: "shared-provider-token" });
  await migrated.updateModel(legacy.id, {
    apiToken: null,
    baseUrl: legacy.baseUrl,
    model: legacy.model,
    name: legacy.name,
    vision: false,
  });

  // Simulate a pre-marker migrated catalog that has since acquired a shared
  // provider credential, while its model-level token is gone.
  const database = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"));
  const row = database.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string };
  const catalog = JSON.parse(row.json) as PersistedCatalog;
  const persistedProvider = catalog.providers?.find((provider) => provider.id === providerId);
  assert.ok(persistedProvider, "the migrated provider is persisted");
  delete persistedProvider.migratedFromStandalone;
  database.prepare("UPDATE catalog_state SET json = ? WHERE id = 1").run(JSON.stringify(catalog));
  database.close();

  const reloaded = new SessionStore(tempRoot);
  await reloaded.load();
  assert.equal(reloaded.getProvider(providerId)?.hasApiToken, true, "the shared provider credential is present");
  assert.equal(reloaded.getProvider(providerId)?.migratedFromStandalone, true,
    "loading restores the migrated marker even while a shared provider credential exists");
  assert.equal((await readPersistedCatalog(tempRoot)).providers?.find((provider) => provider.id === providerId)?.migratedFromStandalone, true,
    "the backfilled marker is persisted");

  const removed = await reloaded.updateProvider(providerId, { apiToken: null });
  assert.equal(removed.hasApiToken, false);
  assert.equal(removed.migratedFromStandalone, true);
  assert.equal(removed.tokenOptional, false);
  assert.equal(reloaded.getModelApiToken(legacy.id), undefined);
  assert.equal(reloaded.modelAllowsMissingToken(reloaded.getModel(legacy.id)!), false,
    "removing the shared credential without restarting must stay fail-closed");
});

test("a legacy catalog with standalone profiles migrates on load without any user step", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `standalone-legacy-catalog-${Date.now()}-${process.pid}`);
  await mkdir(resolve(tempRoot, "messages"), { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  const now = new Date().toISOString();
  await writeFile(resolve(tempRoot, "catalog.json"), `${JSON.stringify({
    models: [{
      baseUrl: "https://legacy.example.test/v1",
      createdAt: now,
      hasApiToken: false,
      id: "legacy-model-1",
      model: "legacy-model",
      name: "Legacy model",
      updatedAt: now,
      vision: false,
    }],
    projects: [{ createdAt: now, id: "project-1", name: "Legacy project" }],
    sessions: [{ createdAt: now, id: "session-1", modelId: "legacy-model-1", projectId: "project-1", title: "Legacy task", updatedAt: now }],
  }, null, 2)}\n`, "utf8");
  await writeFile(resolve(tempRoot, "messages", "session-1.json"), "[]\n", "utf8");

  const store = new SessionStore(tempRoot);
  await store.load();

  const [provider] = store.listProviders();
  assert.equal(store.listProviders().length, 1);
  assert.equal(store.getModel("legacy-model-1")?.providerId, provider!.id,
    "the profile is now reachable through the provider list");
  assert.equal(store.getModel("legacy-model-1")?.baseUrl, "https://legacy.example.test/v1");
  assert.equal(store.getModel("legacy-model-1")?.hasApiToken, false, "a profile without a token stays without one");
  assert.equal(store.getSession("session-1")?.modelId, "legacy-model-1");

  // The migration is persisted, so the next process sees the same shape.
  const persisted = await readPersistedCatalog(tempRoot);
  assert.equal(persisted.providers?.length, 1);
  assert.equal(persisted.models[0]?.providerId, provider!.id);
});

test("manually added provider models accept a name, vision and legal thinking defaults", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `manual-provider-model-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  installApiTestModelCatalog();

  const store = new SessionStore(tempRoot);
  await store.load();
  const provider = await store.createProvider({ apiToken: "provider-token", presetId: "openai" });

  const added = await store.materializeProviderModel(provider.id, "gpt-5.5", {
    label: "Hand entered",
    vision: true,
  });
  assert.match(added.name, /Hand entered$/);
  assert.equal(added.vision, true);
  // Adding never states a thinking default: the new profile starts at the mode
  // that omits the control field, and per-model defaults stay an edit.
  assert.equal(added.thinkingMode, "auto");
  assert.equal(added.hasApiToken, true, "the model inherits the provider credential");

  const again = await store.materializeProviderModel(provider.id, "gpt-5.5", {});
  assert.equal(again.id, added.id, "re-adding the same model stays idempotent");
  assert.equal(again.vision, true, "a field the caller did not state is left alone");
  assert.equal(store.listModels().filter((model) => model.model === "gpt-5.5").length, 1);
});

test("facts the user states for a model are persisted and survive a reopen", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `model-facts-persist-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  installApiTestModelCatalog();

  const store = new SessionStore(tempRoot);
  await store.load();
  const provider = await store.createProvider({ apiToken: "provider-token", presetId: "openai" });
  const added = await store.materializeProviderModel(provider.id, "self-hosted-mystery-7b", {
    facts: {
      contextWindow: 262_144,
      maxOutputTokens: 32_768,
      pricing: { cachedInput: 0.1, currency: "CNY", input: 2, output: 8 },
      thinkingSupported: false,
    },
    label: "Self hosted",
    vision: true,
  });
  assert.deepEqual(added.facts, {
    contextWindow: 262_144,
    maxOutputTokens: 32_768,
    pricing: { cachedInput: 0.1, currency: "CNY", input: 2, output: 8 },
    thinkingSupported: false,
  });
  assert.equal(added.vision, true);

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  const saved = reopened.getModel(added.id)!;
  assert.deepEqual(saved.facts, added.facts, "the overrides are still there after a restart");
  assert.equal(saved.vision, true);
  assert.equal(resolveModelFacts({ user: saved.facts }).contextWindow, 262_144);
});

test("endpoint-listed window facts are persisted with the model until its endpoint changes", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `model-endpoint-facts-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  installApiTestModelCatalog();

  const store = new SessionStore(tempRoot);
  await store.load();
  const provider = await store.createProvider({ apiToken: "provider-token", presetId: "openai" });
  const added = await store.materializeProviderModel(provider.id, "gpt-5.5", {
    endpointFacts: { contextWindow: 65_536, maxOutputTokens: 4_096, vision: true } as never,
  });
  assert.deepEqual(added.endpointFacts, { contextWindow: 65_536, maxOutputTokens: 4_096 },
    "only the endpoint limits are kept, not unrelated listing flags");
  const resolved = resolveRunModelFacts(added, "openai");
  assert.equal(resolved.contextWindow, 65_536);
  assert.equal(resolved.origins.contextWindow, "remote");
  assert.equal(resolved.maxOutputTokens, 4_096);

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.deepEqual(reopened.getModel(added.id)?.endpointFacts, added.endpointFacts,
    "a restart keeps the endpoint listing snapshot");

  // Re-adding without endpointFacts leaves the saved snapshot alone; stating
  // invalid limits replaces it with a clean normalised value.
  const untouched = await reopened.materializeProviderModel(provider.id, "gpt-5.5", {});
  assert.deepEqual(untouched.endpointFacts, added.endpointFacts);
  const cleaned = await reopened.materializeProviderModel(provider.id, "gpt-5.5", {
    endpointFacts: { contextWindow: 0, maxOutputTokens: 8_192 } as never,
  });
  assert.deepEqual(cleaned.endpointFacts, { maxOutputTokens: 8_192 });

  // A different endpoint must not inherit the old server's window.
  await reopened.updateProvider(provider.id, { baseUrl: "https://another.example/v1" });
  assert.equal(reopened.getModel(added.id)?.endpointFacts, undefined,
    "changing the provider base URL clears endpoint-listed facts");
});

test("changing a model id clears endpoint-listed window facts while other edits keep them", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `model-endpoint-facts-model-switch-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  installApiTestModelCatalog();

  const store = new SessionStore(tempRoot);
  await store.load();
  const provider = await store.createProvider({ apiToken: "provider-token", presetId: "openai" });
  const added = await store.materializeProviderModel(provider.id, "gpt-5.5", {
    endpointFacts: { contextWindow: 65_536, maxOutputTokens: 4_096 },
  });
  const relabelled = await store.updateModel(added.id, {
    apiProtocol: added.apiProtocol,
    baseUrl: added.baseUrl,
    model: added.model,
    name: "Relabelled model",
    vision: false,
  });
  assert.deepEqual(relabelled.endpointFacts, { contextWindow: 65_536, maxOutputTokens: 4_096 },
    "editing metadata keeps the endpoint listing snapshot");

  const switched = await store.updateModel(added.id, {
    apiProtocol: added.apiProtocol,
    baseUrl: added.baseUrl,
    model: "gpt-5.5-switched",
    name: "Relabelled model",
    vision: false,
  });
  assert.equal(switched.model, "gpt-5.5-switched");
  assert.equal(switched.endpointFacts, undefined,
    "a different model id must not inherit the previous model's endpoint limits");
  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.equal(reopened.getModel(added.id)?.endpointFacts, undefined);
  reopened.close();
  store.close();
});

test("refreshing the model catalog does not overwrite what the user stated", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `model-facts-refresh-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  installApiTestModelCatalog();

  const store = new SessionStore(tempRoot);
  await store.load();
  const provider = await store.createProvider({ apiToken: "provider-token", presetId: "openai" });
  const added = await store.materializeProviderModel(provider.id, "gpt-5.5", {
    facts: { contextWindow: 2_000_000, pricing: { currency: "USD", input: 0.5, output: 1.5 } },
  });

  // A later catalog refresh publishes different numbers for the same model.
  setModelCatalogSnapshot({
    fetchedAt: "2026-09-01T00:00:00.000Z",
    origin: "downloaded",
    records: API_TEST_CATALOG_RECORDS.map((record) => record.key === "gpt-5.5"
      ? {
        ...record,
        contextWindow: 128_000,
        pricing: {
          openai: {
            currency: "USD" as const,
            input: 9,
            output: 45,
            source: { retrievedAt: "2026-09-01", url: "https://example.test/pricing" },
            unit: "per-1m-tokens" as const,
          },
        },
      }
      : record),
    sourceUrl: "https://models.dev/api.json",
  });

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  const saved = reopened.getModel(added.id)!;
  assert.equal(saved.facts?.contextWindow, 2_000_000, "the refresh cannot reach into a saved profile");
  assert.equal(saved.facts?.pricing?.input, 0.5);

  // And the override still wins when the row is assembled.
  const resolved = resolveModelFacts({
    catalog: lookupModelCatalog("gpt-5.5", "openai"),
    user: saved.facts,
  });
  assert.equal(resolved.contextWindow, 2_000_000);
  assert.equal(resolved.origins.contextWindow, "user");
  assert.equal(resolved.pricing?.input, 0.5);
  assert.equal(resolved.origins.pricing, "user");
  // A fact the user did not state still follows the refreshed catalog.
  assert.equal(resolved.maxOutputTokens, 128_000);
  assert.equal(resolved.origins.maxOutputTokens, "catalog");
  installApiTestModelCatalog();
});

test("re-adding a model replaces only the facts the caller states again", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `model-facts-restate-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  installApiTestModelCatalog();

  const store = new SessionStore(tempRoot);
  await store.load();
  const provider = await store.createProvider({ apiToken: "provider-token", presetId: "openai" });
  const added = await store.materializeProviderModel(provider.id, "gpt-5.5", {
    facts: { contextWindow: 900_000 },
  });

  const untouched = await store.materializeProviderModel(provider.id, "gpt-5.5", { vision: true });
  assert.equal(untouched.id, added.id);
  assert.equal(untouched.facts?.contextWindow, 900_000, "saying nothing about facts keeps them");
  assert.equal(untouched.vision, true);

  const restated = await store.materializeProviderModel(provider.id, "gpt-5.5", {
    facts: { maxOutputTokens: 4_096 },
  });
  assert.deepEqual(restated.facts, { maxOutputTokens: 4_096 }, "a stated overrides object replaces the saved one");

  // Editing the profile can drop the overrides entirely.
  const cleared = await store.updateModel(restated.id, {
    apiProtocol: restated.apiProtocol,
    apiVariant: restated.apiVariant,
    baseUrl: restated.baseUrl,
    facts: null,
    model: restated.model,
    name: restated.name,
  });
  assert.equal(cleared.facts, undefined, "null lets the listing and catalog answer again");
});

test("stated facts that cannot be true are rejected instead of stored", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `model-facts-invalid-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  installApiTestModelCatalog();

  const store = new SessionStore(tempRoot);
  await store.load();
  const provider = await store.createProvider({ apiToken: "provider-token", presetId: "openai" });
  const add = (facts: unknown) =>
    store.materializeProviderModel(provider.id, "gpt-5.5", { facts: facts as never });

  await assert.rejects(add({ contextWindow: 1.5 }), /positive whole number of tokens/);
  await assert.rejects(add({ contextWindow: 0 }), /positive whole number of tokens/);
  await assert.rejects(add({ maxOutputTokens: -1 }), /positive whole number of tokens/);
  await assert.rejects(add({ pricing: { currency: "EUR", input: 1, output: 2 } }), /must be CNY or USD/);
  await assert.rejects(add({ pricing: { currency: "USD", input: 1 } }), /must state both an input and an output rate/);
  await assert.rejects(add({ pricing: { currency: "USD", input: -1, output: 2 } }), /zero or greater/);
  await assert.rejects(add({ thinkingSupported: "yes" }), /must be true or false/);
  assert.deepEqual(store.listModels(), [], "nothing was persisted from a rejected request");
});

test("declared effort stops are normalized, narrowed against, and survive a reopen", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `model-facts-efforts-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  installApiTestModelCatalog();

  const store = new SessionStore(tempRoot);
  await store.load();
  const provider = await store.createProvider({ apiToken: "provider-token", presetId: "openai" });
  // Typed in whatever order the user happened to write them, with a repeat.
  const added = await store.materializeProviderModel(provider.id, "gpt-5.5", {
    facts: { thinkingEfforts: ["high", "low", "high"] },
  });
  assert.deepEqual(added.facts?.thinkingEfforts, ["low", "high"],
    "stops are de-duplicated and ordered weakest first, so every display shows one ascending scale");

  // The session narrows against the declared stops, not the catalog's wider set.
  const project = await store.createProject("Efforts");
  const session = await store.createSession(project.id, "Efforts", added.id);
  await store.updateSession(session.id, { thinkingEffort: "xhigh", thinkingMode: "enabled" });
  assert.equal(store.getSessionSettings(session.id).effective.thinkingEffort, "high",
    "xhigh is not a stop this endpoint accepts");
  await store.updateSession(session.id, { thinkingEffort: "low", thinkingMode: "enabled" });
  assert.equal(store.getSessionSettings(session.id).effective.thinkingEffort, "low");

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.deepEqual(reopened.getModel(added.id)?.facts?.thinkingEfforts, ["low", "high"]);
});

test("an effort name outside the product's own scale is rejected", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `model-facts-effort-invalid-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  installApiTestModelCatalog();

  const store = new SessionStore(tempRoot);
  await store.load();
  const provider = await store.createProvider({ apiToken: "provider-token", presetId: "openai" });
  const add = (thinkingEfforts: unknown) =>
    store.materializeProviderModel(provider.id, "gpt-5.5", { facts: { thinkingEfforts } as never });
  await assert.rejects(add(["low", "extreme"]), /must each be one of low, medium, high, xhigh, max/);
  await assert.rejects(add("low,high"), /must be a list/);
  assert.deepEqual(store.listModels(), [], "nothing was persisted from a rejected request");
});

test("a provider saved without a token lets its models run tokenless", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `provider-empty-token-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  installApiTestModelCatalog();

  const store = new SessionStore(tempRoot);
  await store.load();
  // No apiToken and no separate switch: the empty credential is the statement.
  const provider = await store.createProvider({
    apiProtocol: "openai-chat-completions",
    baseUrl: "http://127.0.0.1:11434/v1",
    name: "Local gateway",
  });
  assert.equal(provider.hasApiToken, false, "the list can tell an empty token from a hidden one");
  assert.equal(store.getProviderApiToken(provider.id), undefined);

  const model = await store.materializeProviderModel(provider.id, "local-model");
  assert.equal(model.hasApiToken, false);
  assert.equal(store.modelAllowsMissingToken(model), true);

  // A run starts: the guard that demands a saved token does not fire.
  const project = await store.createProject("Local");
  const session = await store.createSession(project.id, "Local", model.id);
  assert.equal(store.getSession(session.id)?.modelId, model.id);

  // Saving a token later flips both signals back.
  const secured = await store.updateProvider(provider.id, { apiToken: "now-required" });
  assert.equal(secured.hasApiToken, true);
  assert.equal(store.modelAllowsMissingToken(store.getModel(model.id)!), false,
    "an endpoint that has a credential must use it");
  assert.equal(store.getModelApiToken(model.id), "now-required");

  // Removing it again returns to the tokenless contract.
  const cleared = await store.updateProvider(provider.id, { apiToken: null });
  assert.equal(cleared.hasApiToken, false);
  assert.equal(store.modelAllowsMissingToken(store.getModel(model.id)!), true);
  assert.equal(store.getProvider(provider.id)?.migratedFromStandalone, undefined,
    "an ordinary empty-token provider is not marked as migrated");

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.equal(reopened.getProvider(provider.id)?.migratedFromStandalone, undefined,
    "reloading keeps an ordinary empty-token provider unmarked");
  assert.equal(reopened.modelAllowsMissingToken(reopened.getModel(model.id)!), true);
});

test("a standalone profile still needs its own token", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `standalone-needs-token-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  installApiTestModelCatalog();

  const store = new SessionStore(tempRoot);
  await store.load();
  const profile = await store.createModel({
    baseUrl: "https://standalone.example.test/v1",
    model: "standalone-model",
    name: "Standalone",
  });
  // Nothing vouches for this endpoint, so an absent credential is not a
  // statement that none is needed.
  assert.equal(store.modelAllowsMissingToken(profile), false);
});

test("a catalog that stored the removed catalog-only mode is migrated to asking the provider", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `discovery-migration-${Date.now()}-${process.pid}`);
  await mkdir(resolve(tempRoot, "messages"), { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));

  // Written before the model list always came from the provider: `manual` meant
  // "do not ask the provider, show whatever the catalog knows".
  const now = new Date().toISOString();
  await writeFile(resolve(tempRoot, "catalog.json"), `${JSON.stringify({
    providers: [
      {
        apiProtocol: "openai-chat-completions",
        apiVariant: "deepseek",
        baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
        createdAt: now,
        id: "provider-zhipu",
        modelDiscovery: "manual",
        name: "智谱 GLM",
        presetId: "zhipu",
        proxyPolicy: "inherit",
        updatedAt: now,
      },
      {
        apiProtocol: "anthropic-messages",
        apiVariant: "anthropic-adaptive",
        baseUrl: "https://api.anthropic.com",
        createdAt: now,
        id: "provider-anthropic",
        modelDiscovery: "manual",
        name: "Anthropic",
        presetId: "anthropic",
        proxyPolicy: "inherit",
        updatedAt: now,
      },
    ],
  }, null, 2)}\n`, "utf8");

  const store = new SessionStore(tempRoot);
  await store.load();

  const zhipu = store.listProviders().find((provider) => provider.id === "provider-zhipu")!;
  assert.equal(zhipu.modelDiscovery, "openai-models", "an existing provider starts asking its own endpoint");
  assert.equal(zhipu.baseUrl, "https://open.bigmodel.cn/api/coding/paas/v4", "the endpoint the user typed is untouched");
  // The listing shape follows the protocol, so an Anthropic provider migrates
  // to the Anthropic route rather than the OpenAI one.
  assert.equal(
    store.listProviders().find((provider) => provider.id === "provider-anthropic")!.modelDiscovery,
    "anthropic-models",
  );

  // Persisted, so the next process does not have to migrate again.
  const persisted = await readPersistedCatalog(tempRoot);
  assert.equal(persisted.providers?.[0]?.modelDiscovery, "openai-models");

  // And an explicit write of the removed value is normalized rather than stored.
  const updated = await store.updateProvider("provider-zhipu", {
    modelDiscovery: "manual" as never,
  });
  assert.equal(updated.modelDiscovery, "openai-models");
});

test("a self-deployed runner keeps its token out of the catalog and loses it with the host", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-direct-runner-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();

  const host = await store.registerRemoteHost({
    alias: "lab-workstation",
    capabilities: {
      conda: false, containerRuntimes: [], cpuCores: null, cuda: null, gpu: null, memoryBytes: null,
      modules: false, nodeVersion: null, platform: "Linux", probedAt: new Date().toISOString(),
      runnerCommandAvailable: true, scratchPaths: [], slurm: false,
    },
    connectionKind: "direct",
    endpoint: { host: "192.168.1.20", port: 4311, protocol: "http" },
    token: "runner-connection-token",
  });
  assert.equal(host.connectionKind, "direct");
  assert.equal(host.endpoint?.port, 4311);
  assert.equal(host.hasToken, true);
  assert.equal(JSON.stringify(host).includes("runner-connection-token"), false);
  assert.equal(store.remoteHostToken(host.id), "runner-connection-token");

  const database = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"), { readOnly: true });
  const catalogJson = (database.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string }).json;
  assert.equal(catalogJson.includes("runner-connection-token"), false);
  const secret = database.prepare("SELECT encrypted_value FROM remote_host_credentials WHERE host_id = ? AND kind = 'token'")
    .get(host.id) as { encrypted_value: string };
  assert.equal(secret.encrypted_value.includes("runner-connection-token"), false);
  database.close();

  // Re-registering without a token keeps the stored one rather than clearing it.
  const reprobed = await store.registerRemoteHost({
    alias: "lab-workstation",
    capabilities: host.capabilities!,
    connectionKind: "direct",
    endpoint: host.endpoint!,
  });
  assert.equal(reprobed.id, host.id);
  assert.equal(store.remoteHostToken(host.id), "runner-connection-token");

  await assert.rejects(
    store.registerRemoteHost({ alias: "lab-workstation", connectionKind: "ssh" }),
    /already exists/,
  );
  await assert.rejects(
    store.registerRemoteHost({ alias: "broken", connectionKind: "direct", endpoint: { host: "192.168.1.20", port: 0, protocol: "http" }, token: "t" }),
    /between 1 and 65535/,
  );

  await store.deleteRemoteHost(host.id);
  assert.equal(store.remoteHostToken(host.id), undefined);
});

test("hosts saved before self-deployed runners existed load as SSH targets", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-legacy-remote-host-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  await store.registerRemoteHost({ alias: "cluster", error: "probe failed" });

  const database = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"));
  const saved = JSON.parse((database.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string }).json) as {
    remoteHosts: Array<Record<string, unknown>>;
  };
  for (const host of saved.remoteHosts) delete host.connectionKind;
  database.prepare("UPDATE catalog_state SET json = ? WHERE id = 1").run(JSON.stringify(saved));
  database.close();

  const reloaded = new SessionStore(tempRoot);
  await reloaded.load();
  assert.equal(reloaded.listRemoteHosts()[0]?.connectionKind, "ssh");
});

test("an SSH machine keeps its optional port, and a Session pinned under the old model keeps that machine allowed", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-ssh-port-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const capabilities = {
    conda: false, containerRuntimes: [], cpuCores: 4, cuda: null, gpu: null, memoryBytes: null,
    modules: false, nodeVersion: "v22.19.0", platform: "Linux", probedAt: new Date().toISOString(),
    runnerCommandAvailable: true, scratchPaths: [], slurm: false,
  };

  // No port means "resolve this name through the user's SSH configuration".
  const byAlias = await store.registerRemoteHost({ alias: "institution-hpc", capabilities });
  assert.equal(byAlias.port, undefined);
  const byAddress = await store.registerRemoteHost({ alias: "10.0.0.8", capabilities, port: 2222 });
  assert.equal(byAddress.port, 2222);
  assert.equal((await store.registerRemoteHost({ alias: "10.0.0.8", capabilities })).port, 2222);
  assert.equal((await store.registerRemoteHost({ alias: "10.0.0.8", capabilities, port: null })).port, undefined);
  await assert.rejects(
    store.registerRemoteHost({ alias: "10.0.0.9", capabilities, port: 70_000 }),
    /between 1 and 65535/,
  );
  for (const nodeVersion of [null, "v20.19.0", "invalid", "v22.19.0"]) {
    const candidate = await store.registerRemoteHost({ alias: "node-check", capabilities: {
      ...capabilities, nodeVersion, runnerCommandAvailable: false,
    } });
    // One Project per candidate: Project names are unique now, and each of
    // these is a different machine under the same rule.
    const accepted = await store.createProject(`SEA does not require remote Node ${nodeVersion ?? "unset"}`, {}, [candidate.id]);
    assert.deepEqual(accepted.remoteRunnerHostIds, [candidate.id]);
  }

  const project = await store.createProject("Legacy project", undefined, [byAlias.id]);
  const session = await store.createSession(project.id, "Legacy", {}, {}, { allowUnconfiguredModel: true });
  const database = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"));
  const saved = JSON.parse((database.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string }).json) as {
    sessions: Array<Record<string, unknown>>;
  };
  for (const entry of saved.sessions) {
    if (entry.id === session.id) entry.remoteRunnerHostId = byAlias.id;
  }
  database.prepare("UPDATE catalog_state SET json = ? WHERE id = 1").run(JSON.stringify(saved));
  database.close();

  const reloaded = new SessionStore(tempRoot);
  await reloaded.load();
  // The machine it was pinned to stays allowed; nothing is pinned any more.
  assert.deepEqual(reloaded.getSession(session.id)?.remoteRunnerHostIds, [byAlias.id]);
  assert.deepEqual(reloaded.effectiveRemoteRunnerHosts(session.id).map((host) => host.id), [byAlias.id]);
});

test("SSH credentials and a trusted host key are stored encrypted and never returned", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-ssh-credentials-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();

  const generated = generateSshKeyPair("sciencediscovery@192.168.100.236");
  const host = await store.registerRemoteHost({
    alias: "192.168.100.236",
    connectionKind: "ssh",
    error: "Not probed yet",
    password: "s3cret-password",
    privateKey: generated.privateKey,
    username: "scientist",
  });
  assert.equal(host.username, "scientist");
  assert.equal(host.hasPassword, true);
  assert.equal(host.hasPrivateKey, true);
  // The public half is described so the user can install it on the machine;
  // the private half never appears on the record the API hands out.
  assert.equal(host.publicKey, generated.publicKey);
  assert.equal(JSON.stringify(host).includes("s3cret-password"), false);
  assert.equal(JSON.stringify(host).includes("PRIVATE KEY"), false);

  const database = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"), { readOnly: true });
  const catalogJson = (database.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string }).json;
  assert.equal(catalogJson.includes("s3cret-password"), false);
  assert.equal(catalogJson.includes("key-material"), false);
  const rows = database.prepare("SELECT kind, encrypted_value FROM remote_host_credentials WHERE host_id = ?")
    .all(host.id) as Array<{ encrypted_value: string; kind: string }>;
  assert.deepEqual(rows.map((row) => row.kind).toSorted(), ["password", "privateKey"]);
  assert.equal(rows.some((row) => row.encrypted_value.includes("s3cret-password")), false);
  assert.equal(catalogJson.includes("PRIVATE KEY"), false);
  database.close();

  // Replacing the key replaces the public half that is shown with it.
  const replaced = generateSshKeyPair("sciencediscovery@192.168.100.236");
  const rekeyed = await store.setRemoteHostPrivateKey(host.id, replaced.privateKey);
  assert.equal(rekeyed.publicKey, replaced.publicKey);
  assert.notEqual(rekeyed.publicKey, generated.publicKey);
  assert.equal(store.remoteHostSshAccess(host.id).credentials.privateKey, replaced.privateKey);

  // Only the outbound connection reads them back, all in one place.
  const access = store.remoteHostSshAccess(host.id);
  assert.equal(access.destination, "192.168.100.236");
  assert.equal(access.credentials.username, "scientist");
  assert.equal(access.credentials.password, "s3cret-password");
  assert.equal(access.credentials.privateKey, replaced.privateKey);
  assert.equal(access.trustedHostKey, undefined, "nothing is trusted until the user says so");

  // Trusting a key is a settings action, and it replaces whatever came before.
  const fingerprint = `SHA256:${"a".repeat(43)}`;
  const trusted = await store.trustRemoteHostKey(host.id, { algorithm: "ssh-ed25519", fingerprint });
  assert.deepEqual(trusted.hostKey, { algorithm: "ssh-ed25519", fingerprint, trusted: true });
  assert.deepEqual(store.remoteHostSshAccess(host.id).trustedHostKey, { algorithm: "ssh-ed25519", fingerprint });
  await assert.rejects(
    store.trustRemoteHostKey(host.id, { algorithm: "ssh-ed25519", fingerprint: "not-a-fingerprint" }),
    /fingerprint is invalid/,
  );

  // A secret can be forgotten without touching the rest of the record.
  const cleared = await store.registerRemoteHost({
    alias: host.alias,
    connectionKind: "ssh",
    error: "Not probed yet",
    password: null,
  });
  assert.equal(cleared.hasPassword, false);
  assert.equal(cleared.hasPrivateKey, true);
  assert.equal(store.remoteHostSshAccess(host.id).credentials.password, undefined);

  await store.deleteRemoteHost(host.id);
  assert.equal(store.remoteHostSecret(host.id, "privateKey"), undefined);
});

test("a runner token stored before SSH credentials existed keeps working", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `catalog-token-migration-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const host = await store.registerRemoteHost({
    alias: "lab-workstation",
    connectionKind: "direct",
    endpoint: { host: "192.168.1.20", port: 4311, protocol: "http" },
    error: "Not probed yet",
    token: "runner-connection-token",
  });

  // Put the token back where the earlier schema kept it, then reload.
  const database = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"));
  const encrypted = (database.prepare("SELECT encrypted_value FROM remote_host_credentials WHERE host_id = ? AND kind = 'token'")
    .get(host.id) as { encrypted_value: string }).encrypted_value;
  assert.ok(encrypted);
  database.prepare("DELETE FROM remote_host_credentials WHERE host_id = ?").run(host.id);
  database.close();

  const legacy = new SessionStore(tempRoot);
  await legacy.load();
  // The old row was written under the old context, so this store re-encrypts
  // whatever it can read and drops what it cannot, rather than failing reads.
  assert.equal(legacy.getRemoteHost(host.id)?.hasToken, false);
  const restored = await legacy.registerRemoteHost({
    alias: "lab-workstation",
    connectionKind: "direct",
    endpoint: { host: "192.168.1.20", port: 4311, protocol: "http" },
    error: "Not probed yet",
    token: "runner-connection-token",
  });
  assert.equal(restored.hasToken, true);
  assert.equal(legacy.remoteHostToken(host.id), "runner-connection-token");
});


test("Runner selections treat local and remote alike and preserve legacy defaults across reload", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `runner-selection-${Date.now()}-${process.pid}`);
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionStore(root);
  await store.load();
  const host = await store.registerRemoteHost({ alias: "selection-runner", connectionKind: "direct",
    endpoint: { host: "127.0.0.1", port: 44444, protocol: "http" }, token: "test-only",
    capabilities: { conda: false, containerRuntimes: [], cpuCores: 1, cuda: null, gpu: null,
      memoryBytes: 1024, modules: false, nodeVersion: null, platform: "Linux", probedAt: new Date().toISOString(),
      runnerCommandAvailable: true, scratchPaths: [], slurm: false } });
  const project = await store.createProject("Runner contract", undefined, [host.id]);
  const session = await store.createSession(project.id, "Selection", {}, {}, { allowUnconfiguredModel: true });
  assert.deepEqual(store.effectiveRunnerIds(session.id), ["local", host.id]);
  for (const id of ["local", host.id]) {
    await store.updateProject(project.id, { runnerIds: [id] });
    assert.deepEqual(store.effectiveRunnerIds(session.id), [id]);
    assert.doesNotThrow(() => store.assertSessionAllowsRunner(session.id, id));
    assert.throws(() => store.assertSessionAllowsRunner(session.id, id === "local" ? host.id : "local"), /not allowed/);
  }
  await store.updateSession(session.id, { runnerIds: ["local"] });
  assert.deepEqual(store.effectiveRunnerIds(session.id), ["local"], "Session override is independent of Project default");
  await store.updateSession(session.id, { runnerIds: [] });
  assert.deepEqual(store.effectiveRunnerIds(session.id), []);
  assert.throws(() => store.assertSessionAllowsRunner(session.id, "local"), /not allowed/);
  const reloaded = new SessionStore(root);
  await reloaded.load();
  assert.deepEqual(reloaded.effectiveRunnerIds(session.id), [], "empty override survives persistence");
  await reloaded.updateSession(session.id, { runnerIds: null });
  assert.deepEqual(reloaded.effectiveRunnerIds(session.id), [host.id]);
  await assert.rejects(reloaded.updateProject(project.id, { remoteRunnerHostIds: ["missing"] }), /not found/);
  assert.deepEqual(reloaded.effectiveRunnerIds(session.id), [host.id], "invalid legacy write cannot discard current selection");
  await reloaded.updateSession(session.id, { remoteRunnerHostIds: [] });
  assert.deepEqual(reloaded.effectiveRunnerIds(session.id), ["local"], "legacy empty array still means local only");
  await assert.rejects(reloaded.updateSession(session.id, { runnerIds: [" "] }), /must not be empty/);
  await assert.rejects(reloaded.registerRemoteHost({ id: "local", alias: "reserved" }), /reserved/);
});

test("new installed skills do not widen a Session's explicit selection", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `every-skill-${randomUUID()}`);
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionStore(root); await store.load();
  store.setAvailableSkillIds(["evolve-design", "code-engineer"]);
  const project = await store.createProject("Skills");
  const session = await store.createSession(project.id, "Skills", {}, {}, { allowUnconfiguredModel: true });
  await store.replaceSessionSettings(session.id, { enabledSkillIds: ["code-engineer"], skillSelectionMode: "selected" });
  assert.deepEqual(store.getSessionSettings(session.id).effective.enabledSkillIds, ["code-engineer"]);
  store.setAvailableSkillIds(["evolve-design", "code-engineer", "new-skill"]);
  const effective = store.getSessionSettings(session.id).effective;
  assert.equal(effective.skillSelectionMode, "selected");
  assert.deepEqual(effective.enabledSkillIds, ["code-engineer"]);
});

test("an action JiuwenSwarm's permission engine let through is allowed and recorded as its decision", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `jw-authorize-${randomUUID()}`);
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionStore(root); await store.load();
  const project = await store.createProject("Approvals");
  const session = await store.createSession(project.id, "Approvals", {}, {}, { allowUnconfiguredModel: true });
  const { allowed, authorization } = await store.authorizeByJiuwenSwarm(session.id, "code", "run_shell: ls", { toolCallId: "c1" });
  assert.equal(allowed, true);
  assert.equal(authorization.source, "jiuwenswarm");
  assert.equal(authorization.outcome, "allowed");
  assert.equal(store.getPermissionAuthorization(authorization.id)?.toolCallId, "c1");
});


test("Always Allow covers host commands, and a matching grant covers the command class", async context => {
  const root = resolve(process.cwd(), ".tmp", `direct-permissions-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionStore(root); await store.load();
  const project = await store.createProject("Direct permissions");
  const session = await store.createSession(project.id, "Direct", {}, {}, { allowUnconfiguredModel: true });
  const host = { account: "user:1000:1000", cwd: "", runnerId: "local", target: "machine:instance", workspaceRoot: "/workspace" };
  const ask = (command: string, resource: string, scope: Partial<typeof host> = {}) => store.requestPermission(
    session.id, "direct_code", resource, "Host command",
    { description: { ...host, ...scope, command, kind: "direct-host" }, executionId: "run" },
  );

  // ask_for_dangerous: the host command asks, and its answer names a class.
  const first = await ask("gh issue edit 2136", "direct:edit");
  assert.equal(first.allowed, false);
  if (first.allowed) throw new Error("Expected consent");
  const decision = await store.decidePermissionRequest(first.request.id, "allow_matching");
  assert.match(decision.grant?.resource ?? "", /^direct-class:gh issue edit@[0-9a-f]{16}$/,
    "the grant covers the command class on the host it was made for, not the exact string #2136 rejected");

  // The same subcommand runs without a second card, and a flag after it does
  // not cancel the class; a sibling subcommand, another program, or the same
  // words on another Runner or workspace asks.
  assert.equal((await ask("gh issue edit 2", "direct:edit-2")).allowed, true);
  assert.equal((await ask("gh issue edit 3 --title y", "direct:edit-flag")).allowed, true);
  const sibling = await ask("gh issue close 1", "direct:close");
  assert.equal(sibling.allowed, false, "gh issue close is its own class, not gh issue edit");
  if (sibling.allowed) throw new Error("Expected consent");
  const moved = await ask("gh issue edit 2136", "direct:moved", {
    account: "root:0:0", runnerId: "build-01", target: "machine:builder-07", workspaceRoot: "/srv/other",
  });
  assert.equal(moved.allowed, false, "a class grant does not travel to another host");
  if (moved.allowed) throw new Error("Expected consent");

  // A program with no declared subcommand is matched by its exact line: a
  // grant for `rm -rf build` does not answer `rm -rf build /etc`.
  const other = await ask("rm -rf build", "direct:rm");
  assert.equal(other.allowed, false);
  if (other.allowed) throw new Error("Expected consent");
  const rmDecision = await store.decidePermissionRequest(other.request.id, "allow_matching");
  assert.match(rmDecision.grant?.resource ?? "", /^direct-class:rm -rf build@[0-9a-f]{16}$/,
    "an undeclared program keeps the whole line as its class");
  assert.equal((await ask("rm -rf build", "direct:rm-same")).allowed, true);
  const wider = await ask("rm -rf build /etc", "direct:rm-wider");
  assert.equal(wider.allowed, false, "an appended operand is another exact line");
  if (wider.allowed) throw new Error("Expected consent");

  // A chained line never inherits the class of its first command, and a
  // newline-separated line is a chain even though horizontal whitespace is
  // collapsed.
  const chained = await ask("gh issue edit 1; rm -rf /", "direct:chained");
  assert.equal(chained.allowed, false);
  if (chained.allowed) throw new Error("Expected consent");
  const newlineChain = await ask("gh issue edit 1\nbash /tmp/payload.sh", "direct:newline");
  assert.equal(newlineChain.allowed, false, "a newline-separated line never inherits");
  if (newlineChain.allowed) throw new Error("Expected consent");

  // Revoking the grant puts the class back behind a card.
  await store.revokePermissionGrant(decision.grant!.id);
  const revoked = await ask("gh issue edit 3", "direct:revoked");
  assert.equal(revoked.allowed, false);
  if (revoked.allowed) throw new Error("Expected consent");

  // Switching to Always Allow settles every still-pending host command — the
  // revoked one and the different-class ones — and the next host command is
  // authorized by the mode itself: no card, no exception.
  const settled = await store.setApprovalMode(session.id, "always_allow");
  assert.deepEqual(
    settled.resolvedPendingRequests.map((request) => request.id).sort(),
    [revoked.request.id, sibling.request.id, wider.request.id, chained.request.id, newlineChain.request.id, moved.request.id].sort(),
  );
  const always = await ask("curl https://example.org", "direct:curl");
  assert.equal(always.allowed, true);
  assert.equal(always.authorization.source, "always_allow");
});

test("the recent-sessions Project is created once, hidden from user listings, and cannot be renamed or deleted", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `inbox-project-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionStore(root);
  store.setAvailableSkillIds([]);
  await store.load();

  const inbox = await store.ensureInboxProject();
  assert.equal(inbox.kind, "inbox");
  assert.equal(inbox.name, INBOX_PROJECT_NAME);
  assert.equal((await store.ensureInboxProject()).id, inbox.id);
  assert.equal(store.listProjects().filter((project) => project.kind === "inbox").length, 1);

  const project = await store.createProject("Bench");
  assert.deepEqual(store.listUserProjects().map((entry) => entry.id), [project.id]);
  assert.ok(store.listProjects().some((entry) => entry.id === inbox.id));

  const conflict = (reason: unknown) => reason instanceof SessionStoreHttpError && reason.statusCode === 409;
  await assert.rejects(store.updateProject(inbox.id, { name: "Renamed" }), conflict);
  await assert.rejects(store.updateProject(inbox.id, { description: "Standalone" }), conflict);
  assert.throws(() => store.getProjectDeletionImpact(inbox.id), conflict);
  await assert.rejects(store.deleteProject(inbox.id, inbox.id), conflict);
  assert.ok(store.getProject(inbox.id));

  // 设置 › 远程 configures whichever Project the open Session belongs to, so
  // the inbox's runner allowlist has to stay writable.
  assert.deepEqual((await store.updateProject(inbox.id, { runnerIds: ["local"] })).runnerIds, ["local"]);

  const session = await store.createSession(inbox.id, "Standalone", {}, {}, { allowUnconfiguredModel: true });
  assert.equal(store.listSessions(inbox.id, "all")[0]?.id, session.id);

  const reopened = new SessionStore(root);
  await reopened.load();
  assert.equal(reopened.listProjects().find((entry) => entry.id === inbox.id)?.kind, "inbox");
  assert.equal(reopened.listSessions(inbox.id, "all")[0]?.id, session.id);
});

test("the first user message names an untitled Session, whoever wrote the message", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `session-naming-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Naming project");
  const session = await store.createSession(project.id, "", {}, {}, { allowUnconfiguredModel: true });
  assert.equal(session.title, UNTITLED_SESSION_TITLE);

  // An Idea Tree research writes both sides of its first exchange without
  // creating a run. Before the name is written, that Session holds messages
  // the sidebar will not list, because the sentinel is how it tells a draft
  // from a conversation.
  await store.appendMessage(session.id, "user", "Compare the two arms");
  assert.equal(store.getSession(session.id)?.title, "Compare the two arms");
});

test("an assistant message does not name an untitled Session", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `session-naming-assistant-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Naming project");
  const session = await store.createSession(project.id, "", {}, {}, { allowUnconfiguredModel: true });

  await store.appendMessage(session.id, "assistant", "已启动 Idea Tree 研究。");
  assert.equal(store.getSession(session.id)?.title, UNTITLED_SESSION_TITLE);
  // A rename is not undone by the next message either.
  await store.updateSession(session.id, { title: "My own name" });
  await store.appendMessage(session.id, "assistant", "Still mine");
  assert.equal(store.getSession(session.id)?.title, "My own name");
});

test("reorderSessionRunQueue rewrites the queue's order and refuses lists that lie about it (F20)", async (context) => {
  // The queue card's drag writes one contract: the list must name every
  // queued run and only queued runs, the rewrite is visible to the next
  // list read, runs outside the queue keep their place, and a concurrent
  // enqueue is not lost. These are the branches the desktop's fake client
  // could never prove — it answers the PUT itself.
  const root = resolve(process.cwd(), ".tmp", `queue-reorder-${randomUUID()}`);
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionStore(root);
  await store.load();
  const project = await store.createProject("Reorder proof");
  const session = await store.createSession(project.id, "Reorder", {}, {}, { allowUnconfiguredModel: true });
  const settingsSnapshot = store.resolveRuntimeSettings(session.id).effective;

  const one = await store.createSessionRun({ prompt: "one", sessionId: session.id, settingsSnapshot });
  const two = await store.createSessionRun({ prompt: "two", sessionId: session.id, settingsSnapshot });
  const three = await store.createSessionRun({ prompt: "three", sessionId: session.id, settingsSnapshot });
  // The first run is taken by the scheduler: the queue is the other two.
  await store.updateSessionRunStatus(session.id, one.id, "running", { startedAt: new Date().toISOString() });

  // The drag's answer: the two queued rows in the reader's order.
  const answered = await store.reorderSessionRunQueue(session.id, [three.id, two.id]);
  assert.deepEqual(
    answered.map((run) => [run.id as string, run.queueOrder as number]),
    [[three.id, 2], [two.id, 3]],
    "the answer is the queue in the dragged order",
  );
  // The rewrite is what the next list read sees. The running run keeps its
  // own queueOrder (1), and the queue's rows take the order values the
  // queue itself held — redistributed to match the drag — because
  // queueOrder is global: renumbering from 1 would collide with the run
  // the scheduler already took, and uniqueness is what the list read and
  // the scheduler's "first queued" both lean on.
  const listed = await store.listSessionRuns(session.id);
  assert.deepEqual(
    listed.map((run) => [run.id as string, run.queueOrder as number]),
    [[one.id, 1], [three.id, 2], [two.id, 3]],
    "the persisted order is the dragged one; the running run kept its place",
  );
  assert.equal(
    new Set(listed.map((run) => run.queueOrder)).size,
    listed.length,
    "queueOrder stays globally unique across the reorder",
  );

  // A list that misses a queued run — the drag raced the scheduler — is
  // refused as a typed conflict, not a bare error the route has to guess at.
  await assert.rejects(
    store.reorderSessionRunQueue(session.id, [two.id]),
    (reason: unknown) => reason instanceof SessionStoreHttpError && reason.statusCode === 409,
    "a partial list is a typed 409",
  );
  // A list naming a run the queue does not hold — foreign or taken — is the
  // same refusal.
  await assert.rejects(
    store.reorderSessionRunQueue(session.id, [two.id, three.id, one.id]),
    (reason: unknown) => reason instanceof SessionStoreHttpError && reason.statusCode === 409,
    "a list naming the running run is a typed 409",
  );
  await assert.rejects(
    store.reorderSessionRunQueue(session.id, [two.id, "not-a-run"]),
    (reason: unknown) => reason instanceof SessionStoreHttpError && reason.statusCode === 409,
    "a list naming a foreign id is a typed 409",
  );
  // The session itself must exist.
  await assert.rejects(
    store.reorderSessionRunQueue("no-such-session", [two.id]),
    (reason: unknown) => reason instanceof SessionStoreHttpError && reason.statusCode === 404,
    "an unknown session is a typed 404",
  );

  // A concurrent enqueue survives: the barrier assigns the new row the next
  // queueOrder beyond the reordered ones, and nothing is lost.
  const late = await store.createSessionRun({ prompt: "late", sessionId: session.id, settingsSnapshot });
  const afterEnqueue = await store.listSessionRuns(session.id);
  const queuedOrders = afterEnqueue.filter((run) => run.status === "queued").map((run) => run.queueOrder as number);
  assert.deepEqual(queuedOrders.toSorted((left, right) => left - right), [2, 3, 4], "the late enqueue took the next slot");
  void late;

  // And the reorder after that enqueue still writes only the queue it was
  // handed — the queued rows, their own values redistributed to the dragged
  // order, with the running run untouched.
  const reorderedAgain = await store.reorderSessionRunQueue(session.id, [two.id, three.id, late.id]);
  assert.deepEqual(
    reorderedAgain.map((run) => [run.id as string, run.queueOrder as number]),
    [[two.id, 2], [three.id, 3], [late.id, 4]],
    "the reorder after the enqueue wrote the full queue",
  );
  const finalList = await store.listSessionRuns(session.id);
  assert.equal(finalList.find((run) => run.id === one.id)?.queueOrder, 1, "the running run's order survived every rewrite");
  assert.equal(
    new Set(finalList.map((run) => run.queueOrder)).size,
    finalList.length,
    "queueOrder stayed unique through every rewrite",
  );
});

test("a managed credits model follows the provider rotation instead of a per-model token", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `managed-credits-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  installApiTestModelCatalog();
  const accounts = "https://accounts.example.test";

  // A catalog written before the gateway URL was known: the profile owns a
  // token that used to shadow the provider and never follow the rotation.
  const legacy = new SessionStore(tempRoot);
  await legacy.load();
  const provider = await legacy.createProvider({
    apiProtocol: "openai-chat-completions",
    baseUrl: `${accounts}/v1`,
    name: "Renamed credits",
    apiToken: "account-1",
  });
  const model = await legacy.materializeProviderModel(provider.id, "provider-model");
  await legacy.updateModel(model.id, {
    apiProtocol: model.apiProtocol,
    baseUrl: model.baseUrl,
    model: model.model,
    name: model.name,
    apiToken: "stale-model-key",
  });
  assert.equal(legacy.getModelApiToken(model.id), "stale-model-key", "the legacy catalog really held a profile copy");
  assert.equal(legacy.isManagedCreditsModel(model.id), false, "without the gateway URL the model is not managed");
  await legacy.whenWritesSettle();
  legacy.close();

  // The managed store is recognized by its base URL, not its display name:
  // renaming the provider must not stop the token rotation.
  const store = new SessionStore(tempRoot, undefined, undefined, undefined, true, accounts);
  await store.load();
  await store.ensureSecretKey();
  assert.equal(store.getModelApiToken(model.id), "account-1",
    "a legacy profile copy is ignored; the rotating provider token wins");
  assert.equal(store.isManagedCreditsModel(model.id), true, "the base URL identifies the managed credits model");

  // A managed model's credential edit is written to the provider, because a
  // profile copy could never follow the rotation.
  await store.updateModel(model.id, {
    apiProtocol: model.apiProtocol,
    baseUrl: model.baseUrl,
    model: model.model,
    name: model.name,
    apiToken: "account-2",
  });
  assert.equal(store.getProviderApiToken(provider.id), "account-2");
  assert.equal(store.getModelApiToken(model.id), "account-2");

  // A later rotation removes the legacy row too: reopening without the managed
  // URL still reads the provider, so it cannot resurrect the stale value.
  await store.updateProvider(provider.id, { apiToken: "account-3" });
  assert.equal(store.getModelApiToken(model.id), "account-3");
  await store.whenWritesSettle();
  store.close();
  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  await reopened.ensureSecretKey();
  assert.equal(reopened.getModelApiToken(model.id), "account-3");
  assert.equal(reopened.isManagedCreditsModel(model.id), false, "a store without the gateway URL does not manage it");
  await reopened.whenWritesSettle();
  reopened.close();

  // A normal provider keeps per-model overrides: nothing about its models is
  // rewritten by a provider rotation.
  const custom = new SessionStore(resolve(process.cwd(), ".tmp", `managed-custom-${Date.now()}-${process.pid}`));
  await custom.load();
  await custom.ensureSecretKey();
  context.after(async () => { await custom.whenWritesSettle(); custom.close(); await rm(custom.dataDir, { force: true, recursive: true }); });
  const customProvider = await custom.createProvider({
    apiProtocol: "openai-chat-completions",
    baseUrl: "https://custom.example.test/v1",
    name: "Custom",
    apiToken: "provider-key",
  });
  const customModel = await custom.materializeProviderModel(customProvider.id, "custom-model");
  assert.equal(custom.isManagedCreditsModel(customModel.id), false, "a custom provider is not a managed credits model");
  await custom.updateModel(customModel.id, {
    apiProtocol: customModel.apiProtocol,
    baseUrl: customModel.baseUrl,
    model: customModel.model,
    name: customModel.name,
    apiToken: "model-key",
  });
  assert.equal(custom.getModelApiToken(customModel.id), "model-key");
  await custom.updateProvider(customProvider.id, { apiToken: "provider-key-2" });
  assert.equal(custom.getModelApiToken(customModel.id), "model-key",
    "a custom provider's explicit model credential is not overwritten");
});

test("a session can inherit, force managed, or pin an external environment", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `session-environment-${Date.now()}-${process.pid}`);
  context.after(() => rm(tempRoot, { force: true, recursive: true }));
  const store = new SessionStore(tempRoot);
  await store.load();
  const now = new Date().toISOString();
  const external = { createdAt: now, currentRevisionId: "external-rev-1", id: "external-1", kind: "external", language: "python", name: "sci", status: "ready", updatedAt: now } as Environment;
  await store.replaceScientificEnvironmentCatalog([external], []);
  const project = await store.createProject("Environment session");
  const session = await store.createSession(project.id, "Environment session", {}, {}, { allowUnconfiguredModel: true });

  const inherited = await store.setSessionEnvironment(session.id, { mode: "inherit" });
  assert.equal(inherited.effective.externalEnvironmentId, undefined);
  assert.equal(inherited.overrides.externalEnvironmentId, undefined);

  const managed = await store.setSessionEnvironment(session.id, { mode: "managed" });
  assert.equal(managed.effective.externalEnvironmentId, null);
  assert.equal(managed.overrides.externalEnvironmentId, null);

  const pinned = await store.setSessionEnvironment(session.id, { environmentId: "external-1", mode: "external" });
  assert.equal(pinned.effective.externalEnvironmentId, "external-1");
  await assert.rejects(
    () => store.setSessionEnvironment(session.id, { environmentId: "missing", mode: "external" }),
    /not an external environment/,
  );

  const reopened = new SessionStore(tempRoot);
  await reopened.load();
  assert.equal(reopened.getSessionSettings(session.id).effective.externalEnvironmentId, "external-1");

  const unchanged = reopened.getSession(session.id)!.updatedAt;
  await reopened.setSessionEnvironment(session.id, { environmentId: "external-1", mode: "external" });
  assert.equal(reopened.getSession(session.id)!.updatedAt, unchanged, "re-selecting the same value is not a write");

  // Only the dedicated route may write the pin. The generic session write and
  // the global/project layers must not store an unvalidated id.
  await reopened.replaceSessionSettings(session.id, { externalEnvironmentId: "missing" });
  assert.equal(reopened.getSessionSettings(session.id).effective.externalEnvironmentId, "external-1");
  await reopened.replaceGlobalSettings({ externalEnvironmentId: "external-1" });
  assert.equal(reopened.getGlobalSettings().overrides.externalEnvironmentId, undefined);
  await reopened.replaceProjectSettings(project.id, { externalEnvironmentId: "external-1" });
  assert.equal(reopened.getProjectSettings(project.id).overrides.externalEnvironmentId, undefined);

  // Removing the environment must not leave the Session pointing at an id no
  // Runner can resolve.
  await reopened.replaceScientificEnvironmentCatalog([], []);
  assert.equal(reopened.getSessionSettings(session.id).effective.externalEnvironmentId, undefined);
});

/** A queued run in a fresh store, which is what every delivery case starts from. */
async function queuedDeliveryFixture(context: import("node:test").TestContext, label: string) {
  const root = resolve(process.cwd(), ".tmp", `delivery-${label}-${randomUUID()}`);
  // The cleanup is best-effort: it runs after the assertions, and a sandbox that
  // refuses the delete must not turn a passing case into a hook failure.
  context.after(() => rm(root, { force: true, recursive: true }).catch(() => undefined));
  const store = new SessionStore(root); await store.load();
  const project = await store.createProject("Delivery");
  const session = await store.createSession(project.id, "Task", {}, {}, { allowUnconfiguredModel: true });
  const run = await store.createSessionRun({
    sessionId: session.id,
    prompt: "send me now",
    settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
  });
  return { root, run, session, store };
}

test("a run that has started is not a delivered run, whatever message it carries", async (context) => {
  // `userMessageId` is not the delivery's own mark: every ordinary run is given
  // one when it starts, to name the question it is answering. Read on its own
  // that field would call every run in flight delivered, and the callers that
  // ask this in order to refuse a workspace change, an export or a reviewer
  // audit while work is going would let all three through.
  const { run, session, store } = await queuedDeliveryFixture(context, "started-is-not-delivered");

  const running = await store.updateSessionRun(session.id, run.id, { status: "running", userMessageId: "message-1" });
  assert.equal(isDeliveredRun(running), false, "a running run is work in flight, not a queue row");
  assert.equal(isAwaitingQueueSlot(running), false, "and it is not waiting for a slot either");

  const blocked = await store.updateSessionRun(session.id, run.id, { status: "blocked", userMessageId: "message-1" });
  assert.equal(isDeliveredRun(blocked), false, "a blocked run is still work the reader is waiting on");

  const completed = await store.updateSessionRun(session.id, run.id, { status: "completed", userMessageId: "message-1" });
  assert.equal(isDeliveredRun(completed), false, "and a finished run has nothing left to hand over");

  // The one shape that is delivered is a run that never started: still queued,
  // carrying the message the running answer wrote for it.
  const queued = await store.updateSessionRun(session.id, run.id, { status: "queued", userMessageId: "message-1" });
  assert.equal(isDeliveredRun(queued), true, "a queued run whose message was written is the delivered one");
});

test("a delivery request marks a queued run and never moves it", async (context) => {
  const { run, session, store } = await queuedDeliveryFixture(context, "mark");

  const asked = await store.requestSessionRunDelivery(session.id, run.id);
  assert.ok(asked.sendNowRequestedAt, "the press is recorded");
  assert.equal(asked.status, "queued", "the run is still queued: the press asks, it does not move");
  assert.equal(asked.queueOrder, run.queueOrder, "and its place is untouched");

  // The second press keeps the first timestamp: the order the reader pressed in
  // is what the runtime delivers by, and a repeat must not reorder the queue.
  const again = await store.requestSessionRunDelivery(session.id, run.id);
  assert.equal(again.sendNowRequestedAt, asked.sendNowRequestedAt, "a second press is idempotent");
});

test("a delivery request on an unknown run or session is a 404", async (context) => {
  const { run, session, store } = await queuedDeliveryFixture(context, "not-found");

  await assert.rejects(
    () => store.requestSessionRunDelivery(session.id, "no-such-run"),
    (error: unknown) => error instanceof SessionStoreHttpError && error.statusCode === 404,
    "an unknown run is not found",
  );
  await assert.rejects(
    () => store.requestSessionRunDelivery("no-such-session", run.id),
    (error: unknown) => error instanceof SessionStoreHttpError && error.statusCode === 404,
    "an unknown session is not found",
  );
});

test("a delivery request on a run that already left the queue answers with the run as it is", async (context) => {
  // Not a 409: the reader can do nothing about it, because the press was
  // already answered — the message either went in or the turn is already
  // running. Reporting the current state is what lets the client stop waiting.
  const { run, session, store } = await queuedDeliveryFixture(context, "already-running");
  await store.updateSessionRunStatus(session.id, run.id, "running");

  const answered = await store.requestSessionRunDelivery(session.id, run.id);
  assert.equal(answered.status, "running", "the answer is the run's real state");
  assert.equal(answered.sendNowRequestedAt, undefined, "and nothing was written onto it");
});

test("a run that left the queue after being marked keeps its mark until it is delivered", async (context) => {
  // The scheduler can take a marked run before the boundary that would consume
  // the mark. Nothing clears it at that point: `queued` is half the waiting
  // list's condition, so a running run is never delivered twice, and the mark
  // only goes when `markSessionRunDelivered` spends it. Racing the scheduler
  // therefore cannot produce a second delivery.
  const { run, session, store } = await queuedDeliveryFixture(context, "mark-then-running");
  await store.requestSessionRunDelivery(session.id, run.id);
  await store.updateSessionRunStatus(session.id, run.id, "running");

  assert.deepEqual(await store.listSessionRunsAwaitingDelivery(session.id), [], "a running run is not waiting");
  await store.markSessionRunDelivered(session.id, run.id, "message-2");
  assert.equal((await store.listSessionRuns(session.id)).find((entry) => entry.id === run.id)?.sendNowRequestedAt, undefined);
});

test("a claimed press whose message was never named is picked up again, under the same id", async (context) => {
  // The claim spends the press, so a collector that fails between the claim and
  // the write used to leave the row out of the waiting list for good: nothing
  // would ever look at it again and the reader's sentence was lost. The id is
  // decided at claim time precisely so this retry writes the same row rather
  // than a second copy of the same sentence.
  const { run, session, store } = await queuedDeliveryFixture(context, "claim-then-fail");

  await store.requestSessionRunDelivery(session.id, run.id);
  const claimed = await store.claimSessionRunDelivery(session.id, run.id);
  assert.ok(claimed, "the press is claimable");
  assert.ok(claimed.deliveryMessageId, "and the claim decides the id the message will carry");
  assert.equal(claimed.sendNowRequestedAt, undefined, "the press itself is spent");
  assert.equal(claimed.userMessageId, undefined, "but the message is not named yet — it has not been written");

  const waiting = await store.listSessionRunsAwaitingDelivery(session.id);
  assert.deepEqual(waiting.map((entry) => entry.id), [run.id], "the row is still waiting to be written");

  const retried = await store.claimSessionRunDelivery(session.id, run.id);
  assert.equal(retried?.deliveryMessageId, claimed.deliveryMessageId, "a retry reuses the id rather than deciding a new one");

  const first = await store.appendDeliveredMessage(session.id, claimed.deliveryMessageId!, run.prompt, run.references);
  const second = await store.appendDeliveredMessage(session.id, claimed.deliveryMessageId!, run.prompt, run.references);
  assert.equal(second!.id, first!.id, "writing the same id twice is the same row, not a second sentence");
  assert.equal(
    (await store.readMessages(session.id)).filter((message) => message.content === run.prompt).length,
    1,
    "one press, one sentence in the transcript",
  );
});

test("a withdrawal after the claim stops the collector writing the sentence", async (context) => {
  // The collector polls every 250 ms and claims long before the next turn
  // boundary, so a 撤回 that only worked on a press nobody had claimed yet
  // would answer "unchanged" and then deliver the sentence anyway.
  const { run, session, store } = await queuedDeliveryFixture(context, "withdraw-after-claim");

  await store.requestSessionRunDelivery(session.id, run.id);
  const claimed = await store.claimSessionRunDelivery(session.id, run.id);
  assert.ok(claimed?.deliveryMessageId, "the press is claimed and its message id decided");

  const back = await store.withdrawSessionRunDelivery(session.id, run.id);
  assert.equal(back.sendNowRequestedAt, undefined, "the request is gone");
  assert.equal(back.deliveryMessageId, undefined, "and so is the id the claim decided");
  assert.equal(back.status, "queued", "the run is still a row in the queue");
  assert.equal(back.queueOrder, run.queueOrder, "in the place it always had");

  // The collector that claimed it and is still mid-write must not write.
  assert.equal(
    await store.appendDeliveredMessage(session.id, claimed!.deliveryMessageId!, run.prompt, run.references),
    undefined,
    "nothing is written for a press the reader took back",
  );
  assert.equal(await store.claimSessionRunDelivery(session.id, run.id), undefined, "and it is not claimable again");
  assert.deepEqual(await store.listSessionRunsAwaitingDelivery(session.id), [], "nothing is waiting to be delivered");
  assert.equal(
    (await store.readMessages(session.id)).filter((message) => message.content === run.prompt).length,
    0,
    "the transcript holds no copy of a sentence that was withdrawn",
  );
});

test("a withdrawal after the write takes the message back out of the transcript", async (context) => {
  // The collector writes the message while the running answer is still inside a
  // long turn. A 撤回 that arrives in that window is before the boundary, so the
  // sentence has not been read yet and can still be taken back.
  const { run, session, store } = await queuedDeliveryFixture(context, "withdraw-after-write");

  await store.requestSessionRunDelivery(session.id, run.id);
  const claimed = await store.claimSessionRunDelivery(session.id, run.id);
  const message = await store.appendDeliveredMessage(session.id, claimed!.deliveryMessageId!, run.prompt, run.references);
  const delivered = await store.markSessionRunDelivered(session.id, run.id, message!.id);
  assert.equal(delivered.userMessageId, message!.id, "the message is written and named");
  assert.equal(
    (await store.readMessages(session.id)).filter((entry) => entry.content === run.prompt).length,
    1,
    "and it is in the transcript",
  );

  const back = await store.withdrawSessionRunDelivery(session.id, run.id);
  assert.equal(back.userMessageId, undefined, "the run no longer names a message");
  assert.equal(back.deliveryMessageId, undefined, "and no id is decided for one");
  assert.equal(back.sendNowRequestedAt, undefined, "the press is gone");
  assert.equal(back.status, "queued", "the run is back to being a row in the queue");
  assert.equal(back.queueOrder, run.queueOrder, "in the place it always had");
  assert.equal(
    (await store.readMessages(session.id)).filter((entry) => entry.content === run.prompt).length,
    0,
    "the sentence is out of the transcript",
  );

  // The boundary must not hand it over either, even though the collector had
  // already queued it for the next pull.
  assert.equal(
    store.takeDeliveredMessageForBoundary(session.id, message!.id),
    false,
    "a boundary refuses a message the reader took back",
  );
});

test("a boundary that read the message makes the withdrawal too late", async (context) => {
  // The boundary is the point after which a press cannot be taken back. The
  // pull is synchronous and the write that ends the run is not, so the
  // hand-over is recorded in the same step the boundary takes the message:
  // without that, a 撤回 landing between the two would take back a sentence the
  // model has already read.
  const { run, session, store } = await queuedDeliveryFixture(context, "withdraw-after-boundary");

  await store.requestSessionRunDelivery(session.id, run.id);
  const claimed = await store.claimSessionRunDelivery(session.id, run.id);
  const message = await store.appendDeliveredMessage(session.id, claimed!.deliveryMessageId!, run.prompt, run.references);
  await store.markSessionRunDelivered(session.id, run.id, message!.id);

  assert.equal(store.takeDeliveredMessageForBoundary(session.id, message!.id), true, "the boundary takes the message");

  const late = await store.withdrawSessionRunDelivery(session.id, run.id);
  assert.equal(late.userMessageId, message!.id, "the message the model read is still named");
  assert.equal(
    (await store.readMessages(session.id)).filter((entry) => entry.content === run.prompt).length,
    1,
    "and it is still in the transcript",
  );
  assert.equal(
    store.takeDeliveredMessageForBoundary(session.id, message!.id),
    false,
    "a second boundary does not hand the same message over twice",
  );
});

test("a run pressed again after a withdrawal is deliverable under a new id", async (context) => {
  // The withdrawn id stays refused for ever — a collector mid-write for it must
  // never land — so a fresh press has to decide a new one.
  const { run, session, store } = await queuedDeliveryFixture(context, "withdraw-then-press");

  await store.requestSessionRunDelivery(session.id, run.id);
  const first = await store.claimSessionRunDelivery(session.id, run.id);
  await store.withdrawSessionRunDelivery(session.id, run.id);

  await store.requestSessionRunDelivery(session.id, run.id);
  const second = await store.claimSessionRunDelivery(session.id, run.id);
  assert.ok(second?.deliveryMessageId, "the new press is claimable");
  assert.notEqual(second!.deliveryMessageId, first!.deliveryMessageId, "and it decides a new id");

  const message = await store.appendDeliveredMessage(session.id, second!.deliveryMessageId!, run.prompt, run.references);
  assert.equal(message?.content, run.prompt, "which is deliverable");
});

test("a withdrawal landing while the collector's write is in flight leaves no sentence behind", async (context) => {
  // The collector checks the withdrawal, then awaits its array write. A
  // withdrawal that lands in that gap records the id and looks for the row to
  // remove it — and finds nothing, because the row has not been pushed yet.
  // Without a re-check inside the write, the row would be pushed afterwards
  // and the next run would answer a sentence the reader took back.
  const { run, session, store } = await queuedDeliveryFixture(context, "withdraw-mid-append");

  await store.requestSessionRunDelivery(session.id, run.id);
  const claimed = await store.claimSessionRunDelivery(session.id, run.id);
  const messageId = claimed!.deliveryMessageId!;

  // Held at the read the write's mutation does, which is exactly the window the
  // case is about: the pre-check has already passed and the push has not
  // happened yet. Starting both calls at once would not do — the withdrawal's
  // own read finishes first and the push lands after its removal, so the
  // re-check would never be reached and the case would pass either way.
  const store$ = store as unknown as {
    readArray<T>(path: string): Promise<T[]>;
    messagesPath(sessionId: string): string;
  };
  const readArray = store$.readArray.bind(store);
  const messagesPath = store$.messagesPath(session.id);
  let entered!: () => void;
  const inRead = new Promise<void>((resolveEntered) => { entered = resolveEntered; });
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  let held = false;
  store$.readArray = async <T>(path: string): Promise<T[]> => {
    if (path !== messagesPath) return readArray<T>(path);
    if (!held) { held = true; entered(); await gate; }
    return readArray<T>(path);
  };

  const writing = store.appendDeliveredMessage(session.id, messageId, run.prompt, run.references);
  await inRead;
  // The withdrawal is started, not awaited: its removal queues behind the
  // parked write, so awaiting it here would deadlock. What has to happen first
  // is the record it writes in its own mutation — that is what the re-check
  // inside the write reads.
  const withdrawing = store.withdrawSessionRunDelivery(session.id, run.id);
  for (let attempt = 0; attempt < 200 && !store.isDeliveredMessageWithdrawn(session.id, messageId); attempt += 1) {
    await new Promise((done) => setTimeout(done, 5));
  }
  assert.ok(store.isDeliveredMessageWithdrawn(session.id, messageId), "the withdrawal recorded the id before the write resumed");
  release();
  assert.equal(await writing, undefined, "the write reports that nothing was written");
  await withdrawing;
  assert.equal(
    (await store.readMessages(session.id)).filter((entry) => entry.content === run.prompt).length,
    0,
    "no sentence survives a withdrawal that landed while the write was in flight",
  );
  const row = (await store.listSessionRuns(session.id)).find((entry) => entry.id === run.id)!;
  assert.equal(row.status, "queued", "and the run is still a row in the queue");
  assert.equal(row.userMessageId, undefined, "naming nothing");
  assert.equal(row.sendNowRequestedAt, undefined, "with its press gone");
});

test("a withdrawal landing while the collector's naming is in flight cannot consume a fresh press", async (context) => {
  // The stale naming is for a message the reader has already withdrawn. If it
  // spent the press before refusing, a reader who withdrew and pressed the row
  // again would watch the new press disappear: the mark the naming cleared
  // belongs to that new press, not to the one being named.
  const { run, session, store } = await queuedDeliveryFixture(context, "withdraw-mid-mark");

  await store.requestSessionRunDelivery(session.id, run.id);
  const claimed = await store.claimSessionRunDelivery(session.id, run.id);
  const messageId = claimed!.deliveryMessageId!;
  const message = await store.appendDeliveredMessage(session.id, messageId, run.prompt, run.references);
  assert.ok(message, "the collector wrote the message");

  // Withdraw, then press again: the row is waiting with a brand new press, and
  // the collector is still on its way to naming the withdrawn message.
  await store.withdrawSessionRunDelivery(session.id, run.id);
  const pressedAgain = await store.requestSessionRunDelivery(session.id, run.id);
  assert.ok(pressedAgain.sendNowRequestedAt, "the reader pressed the row again");

  const stale = await store.markSessionRunDelivered(session.id, run.id, messageId);
  assert.equal(stale.userMessageId, undefined, "the stale naming names nothing");
  assert.ok(stale.sendNowRequestedAt, "and it did not consume the fresh press");
  assert.deepEqual(
    (await store.listSessionRunsAwaitingDelivery(session.id)).map((entry) => entry.id),
    [run.id],
    "so the new press is still collectable",
  );
});

test("a withdrawal clears the request and leaves the run in place", async (context) => {
  const { run, session, store } = await queuedDeliveryFixture(context, "withdraw");
  await store.requestSessionRunDelivery(session.id, run.id);

  const back = await store.withdrawSessionRunDelivery(session.id, run.id);
  assert.equal(back.sendNowRequestedAt, undefined, "the request is gone");
  assert.equal(back.status, "queued", "the run never left the queue, so there is nothing to re-add");
  assert.equal(back.queueOrder, run.queueOrder, "and its place is still its own");
  assert.deepEqual(await store.listSessionRunsAwaitingDelivery(session.id), [], "nothing is waiting to be delivered");
});

test("a withdrawal on an unknown run is a 404", async (context) => {
  const { session, store } = await queuedDeliveryFixture(context, "withdraw-not-found");
  await assert.rejects(
    () => store.withdrawSessionRunDelivery(session.id, "no-such-run"),
    (error: unknown) => error instanceof SessionStoreHttpError && error.statusCode === 404,
  );
});

test("withdrawing a run that was already delivered changes nothing", async (context) => {
  // The 撤回 raced the hand-off and lost. There is nothing to take back, and the
  // answer is the run as it stands — the client uses exactly that to decide the
  // bubble goes without the row coming back.
  const { run, session, store } = await queuedDeliveryFixture(context, "withdraw-too-late");
  await store.requestSessionRunDelivery(session.id, run.id);
  await store.markSessionRunDelivered(session.id, run.id, "message-1");
  await store.updateSessionRunStatus(session.id, run.id, "running");

  const late = await store.withdrawSessionRunDelivery(session.id, run.id);
  assert.equal(late.status, "running", "still running");
  assert.equal(late.userMessageId, "message-1", "and the message it became is still named");
});

test("the waiting list is queued runs only, oldest press first", async (context) => {
  const { run: first, session, store } = await queuedDeliveryFixture(context, "order");
  const second = await store.createSessionRun({
    sessionId: session.id, prompt: "and me", settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
  });
  // Pressed in the opposite order to the queue, so the answer cannot be the
  // queue order by accident.
  await store.requestSessionRunDelivery(session.id, second.id);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 5));
  await store.requestSessionRunDelivery(session.id, first.id);

  assert.deepEqual(
    (await store.listSessionRunsAwaitingDelivery(session.id)).map((run) => run.id),
    [second.id, first.id],
    "delivered in the order the presses were made, not the order the rows were added",
  );

  // A run the scheduler already took is not waiting any more, even if the mark
  // was never cleared: `queued` is half the condition.
  await store.updateSessionRunStatus(session.id, second.id, "running");
  assert.deepEqual(
    (await store.listSessionRunsAwaitingDelivery(session.id)).map((run) => run.id),
    [first.id],
  );
});

test("a delivered run keeps its queue order and names the message it became", async (context) => {
  const { run, session, store } = await queuedDeliveryFixture(context, "mark-delivered");
  await store.requestSessionRunDelivery(session.id, run.id);

  const delivered = await store.markSessionRunDelivered(session.id, run.id, "message-7");
  assert.equal(delivered.sendNowRequestedAt, undefined, "the request is spent");
  assert.equal(delivered.userMessageId, "message-7", "the message the bubble became is named");
  assert.equal(delivered.queueOrder, run.queueOrder, "and the row's order is exactly as it was");
  // The status does NOT move here, and must not: the run has not started, and
  // `queued` is how the scheduler finds the run it is meant to execute. The
  // message is no longer waiting because it is named, which is what both the
  // card and the start-up write read. Anything that "delivers" a run by
  // starting it instead would leave the message unwritten and the model
  // without the question it was handed.
  assert.equal(delivered.status, "queued", "the run is delivered, not started");
  assert.deepEqual(await store.listSessionRunsAwaitingDelivery(session.id), [], "nothing is left waiting");
});

test("a queued run has three shapes, and only the first two are rows in the queue", async (context) => {
  // The status says `queued` for all three, so anything that asks "is this a
  // row the reader can still see, drag or delete" has to ask the predicate
  // instead. Reading the status is what made a delivered run look like a row
  // that had not gone anywhere.
  const { run, session, store } = await queuedDeliveryFixture(context, "three-shapes");

  // Shape one: waiting for a slot. Nothing has been asked of it.
  assert.equal(isAwaitingQueueSlot(run), true, "an untouched queued run is a row");
  assert.equal(isDeliveredRun(run), false, "and nothing has been handed over");

  // Shape two: pressed, not yet handed over. Still a row — the reader can
  // withdraw it, and the card still draws it.
  const pressed = await store.requestSessionRunDelivery(session.id, run.id);
  assert.equal(isAwaitingQueueSlot(pressed), false, "a pressed run is no longer waiting for a slot");
  assert.equal(isDeliveredRun(pressed), false, "but it has not been handed over either");

  // Shape three: handed over. The message is in the conversation and the
  // scheduler owns the run; its work as a queue row is over even though the
  // status has not moved.
  const delivered = await store.markSessionRunDelivered(session.id, run.id, "message-9");
  assert.equal(delivered.status, "queued", "the status still reads queued");
  assert.equal(isAwaitingQueueSlot(delivered), false, "so the card must not draw it");
  assert.equal(isDeliveredRun(delivered), true, "and the scheduler is what answers it now");

  // The scheduler is the deliberate exception and keeps reading the status:
  // a delivered run is exactly what it must still start, or the message the
  // running answer wrote would never be answered. It stops taking one only
  // when a running answer has read that message — see the consumed test.
  assert.equal(
    (await store.listSessionRuns(session.id)).some(isSchedulableRun),
    true,
    "the scheduler's own condition still finds it",
  );
});

test("a run whose message a running answer read ends there and is not work the scheduler still owns", async (context) => {
  // A delivered run stays `queued` so the scheduler can answer a message
  // nothing else took. Once a running answer's turn boundary has read it, that
  // answer owns the sentence, and starting this run would ask the model the same
  // thing a second time. Reading it also ends the run: it has nothing left to
  // do, and `queued` is a claim that something still does.
  const { run, session, store } = await queuedDeliveryFixture(context, "consumed");
  await store.requestSessionRunDelivery(session.id, run.id);
  await store.markSessionRunDelivered(session.id, run.id, "message-1");

  const delivered = (await store.listSessionRuns(session.id)).find((entry) => entry.id === run.id)!;
  assert.equal(isSchedulableRun(delivered), true, "written but not yet read: the scheduler must still answer it");
  assert.equal(isConsumedRun(delivered), false);

  const consumed = await store.markSessionRunConsumed(session.id, run.id, "running-run");
  assert.equal(consumed.consumedByRunId, "running-run", "the run that read the message is named");
  assert.equal(consumed.status, "cancelled", "the run never began, so there is no execution to report");
  assert.equal(consumed.startedAt, undefined, "and it never started");
  assert.ok(consumed.finishedAt, "a terminal run says when it ended");
  assert.equal(isSchedulableRun(consumed), false, "so the scheduler leaves it alone");
  assert.equal(isConsumedRun(consumed), true);
  assert.equal(isDeliveredRun(consumed), false, "it is no longer a queue row in any of its three shapes: the run is over");

  // A boundary that pulls the same delivery twice cannot turn into a refusal,
  // and cannot move the end it already wrote.
  const again = await store.markSessionRunConsumed(session.id, run.id, "another-run");
  assert.equal(again.consumedByRunId, "running-run", "the first reader keeps the answer");
  assert.equal(again.finishedAt, consumed.finishedAt, "and the first end stands");
});

test("a consumed run no longer counts as work in flight for anything that reads the status", async (context) => {
  // The reason the status has to move: the code asks "is this Session still
  // busy" by reading the status in more places than the scheduler. A run left
  // `queued` after its sentence was answered would answer yes forever — the SSE
  // its own submit holds open is closed on a terminal event and would never
  // close, and notification delivery and branching would stay refused.
  const { run, session, store } = await queuedDeliveryFixture(context, "consumed-terminal");
  await store.requestSessionRunDelivery(session.id, run.id);
  await store.markSessionRunDelivered(session.id, run.id, "message-1");
  await store.markSessionRunConsumed(session.id, run.id, "running-run");

  const consumed = (await store.listSessionRuns(session.id)).find((entry) => entry.id === run.id)!;
  assert.equal(["queued", "running", "blocked"].includes(consumed.status), false, "the busy check the rest of the code writes");
  assert.deepEqual(await store.listSessionRunsAwaitingDelivery(session.id), [], "so nothing hands it over a second time");
});

test("consuming a run that was never delivered ends it rather than stranding its sentence", async (context) => {
  // Nothing reaches this in practice — the pull only ever carries delivered
  // runs — but a mark written by a mistaken caller must not leave the row in a
  // state no reader understands: `queued` would strand the sentence forever,
  // and a terminal status at least says plainly that this run is over.
  const { run, session, store } = await queuedDeliveryFixture(context, "consume-undelivered");
  await store.markSessionRunConsumed(session.id, run.id, "running-run");

  const marked = (await store.listSessionRuns(session.id)).find((entry) => entry.id === run.id)!;
  assert.equal(isDeliveredRun(marked), false, "nothing was handed over");
  assert.equal(isSchedulableRun(marked), false, "and the mark is what the scheduler reads, so the row is skipped");
  assert.equal(marked.status, "cancelled", "which is only honest if the record says the run is over");
});

test("consuming a boundary write cannot overwrite a row the scheduler already started", async (context) => {
  const { run, session, store } = await queuedDeliveryFixture(context, "consume-started");
  await store.updateSessionRun(session.id, run.id, { startedAt: new Date().toISOString(), status: "running" });

  const kept = await store.markSessionRunConsumed(session.id, run.id, "running-run");
  assert.equal(kept.status, "running", "the running row keeps its status");
  assert.equal(kept.consumedByRunId, undefined, "a late boundary write does not claim it");
  assert.equal(kept.finishedAt, undefined, "nor end it");
});

test("a steer-delivery claim hides the row from the scheduler and releases it as a fresh queue row", async (context) => {
  const { run, session, store } = await queuedDeliveryFixture(context, "steer-claim");
  const claimed = await store.claimSessionRunForSteerDelivery(session.id, run.id, "active-run", "steer-message-1");
  assert.equal(claimed?.status, "cancelled", "the claimed row is not a queued candidate any more");
  assert.equal(claimed?.consumedByRunId, "active-run");
  assert.equal(claimed?.userMessageId, "steer-message-1", "the steer message id is decided before the write");
  assert.equal(claimed && isSchedulableRun(claimed), false, "the scheduler cannot start a duplicate run while the steer is written");
  assert.equal(await store.claimSessionRunForSteerDelivery(session.id, run.id, "another-run", "steer-message-2"),
    undefined, "a second claim on the same row is refused");

  const released = await store.releaseSessionRunSteerDeliveryClaim(session.id, run.id, "active-run", "steer-message-1");
  assert.equal(released?.status, "queued", "a refused steer returns the row to the queue");
  assert.equal(released?.consumedByRunId, undefined);
  assert.equal(released?.userMessageId, undefined, "the next execution writes its own ordinary user message");
  assert.equal(released?.finishedAt, undefined);
});

test("a delivered run is not a row the queue card can reorder", async (context) => {
  // The drag names every row it sees. A delivered run is not drawn, so a list
  // that named it would be naming something the reader cannot see — and one
  // that omitted it would be refused as a partial list. Neither is right: the
  // delivered run is simply not part of the queue any more.
  const { run: first, session, store } = await queuedDeliveryFixture(context, "reorder-delivered");
  const second = await store.createSessionRun({
    sessionId: session.id, prompt: "and me", settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
  });
  await store.requestSessionRunDelivery(session.id, first.id);
  await store.markSessionRunDelivered(session.id, first.id, "message-1");

  const answered = await store.reorderSessionRunQueue(session.id, [second.id]);
  assert.deepEqual(answered.map((run) => run.id), [second.id], "the queue is the one row that is still waiting");
  assert.equal(
    (await store.listSessionRuns(session.id)).find((entry) => entry.id === first.id)?.queueOrder,
    first.queueOrder,
    "and the delivered run's own order is untouched",
  );

  // Naming the delivered run is the refusal the card cannot produce, since it
  // never draws that row.
  await assert.rejects(
    store.reorderSessionRunQueue(session.id, [second.id, first.id]),
    (reason: unknown) => reason instanceof SessionStoreHttpError && reason.statusCode === 409,
    "a list naming a delivered run is a typed 409",
  );
});

test("only a direct-send, delivered or system row runs while the queue is held", async (context) => {
  // The predicate the scheduler, the restart sweep and the outer loop share.
  // An untouched waiting row is exactly what Stop holds back; every other
  // shape is a message the reader sent or a system row with its own check.
  const { run, session, store } = await queuedDeliveryFixture(context, "runnable-predicate");
  const settingsSnapshot = store.resolveRuntimeSettings(session.id).effective;
  const second = await store.createSessionRun({ sessionId: session.id, prompt: "and me", settingsSnapshot });

  assert.equal(isRunnableQueuedRun(run, false), false, "a waiting row is held while the gate is closed");
  assert.equal(isRunnableQueuedRun(run, true), true, "and starts once the gate is open");

  // directSend: a message sent while the queue was held, or a row whose immediate
  // send was pressed. It runs on its own without reopening the gate, and it is
  // still a queue row until the scheduler takes it.
  const direct = await store.markSessionRunDirectSend(session.id, second.id);
  assert.equal(direct.directSend, true);
  assert.equal(isAwaitingQueueSlot(direct), true, "directSend is not a delivery mark: the row is still waiting");
  assert.equal(isRunnableQueuedRun(direct, false), true, "a direct-send row runs while the queue is held");

  // Delivered shapes: pressed (sendNowRequestedAt), claimed (deliveryMessageId)
  // or written (userMessageId). Stop never withdraws them, so the scheduler
  // must still answer them exactly once.
  const pressed = await store.requestSessionRunDelivery(session.id, run.id);
  assert.equal(isRunnableQueuedRun(pressed, false), true, "a pressed row runs while the queue is held");
  const delivered = await store.markSessionRunDelivered(session.id, run.id, "message-1");
  assert.equal(isRunnableQueuedRun(delivered, false), true, "a written row runs while the queue is held");
  const claimed = await store.updateSessionRun(session.id, run.id, { deliveryMessageId: "message-2" });
  assert.equal(isRunnableQueuedRun(claimed, false), true, "a claimed row runs while the queue is held");

  // System rows carry their own gate checks inside the drain loop.
  const wake = await store.createSessionRun({
    sessionId: session.id, prompt: "wake", settingsSnapshot, automaticWake: true,
  });
  assert.equal(isRunnableQueuedRun(wake, false), true, "an automatic wake row keeps its own decision");
  const continuation = await store.updateSessionRun(session.id, run.id, { configurationContinuation: { requestId: "req-1" } as never });
  assert.equal(isRunnableQueuedRun(continuation, false), true, "a configuration continuation keeps its own decision");

  // A run that is no longer schedulable is never runnable, whatever it carries.
  const started = await store.updateSessionRun(session.id, second.id, { status: "running" });
  assert.equal(isRunnableQueuedRun(started, true), false, "a running run is not a queued run");
  const finished = await store.updateSessionRun(session.id, run.id, { status: "completed" });
  assert.equal(isRunnableQueuedRun(finished, true), false, "a finished run is never runnable");
});

test("marking a waiting row direct-send touches only that row and is idempotent", async (context) => {
  const { run, session, store } = await queuedDeliveryFixture(context, "direct-send-mark");
  const second = await store.createSessionRun({
    sessionId: session.id, prompt: "second", settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
  });

  const marked = await store.markSessionRunDirectSend(session.id, run.id);
  assert.equal(marked.directSend, true);
  assert.equal(marked.status, "queued", "it stays queued until the scheduler picks it");
  assert.equal(marked.queueOrder, run.queueOrder, "and its place is untouched");
  assert.equal(marked.sendNowRequestedAt, undefined, "it is not the running-state press");
  assert.equal(marked.userMessageId, undefined, "and nothing was written to the conversation");

  const again = await store.markSessionRunDirectSend(session.id, run.id);
  assert.deepEqual(again, marked, "a second press is idempotent");
  const runs = await store.listSessionRuns(session.id);
  assert.equal(runs.find((entry) => entry.id === second.id)?.directSend, undefined, "no other row was touched");

  // Rows that already left the waiting shape keep answering as they are.
  await store.requestSessionRunDelivery(session.id, second.id);
  const pressed = await store.listSessionRuns(session.id);
  const pressedBefore = pressed.find((entry) => entry.id === second.id)!;
  const pressedAgain = await store.markSessionRunDirectSend(session.id, second.id);
  assert.deepEqual(pressedAgain, pressedBefore, "a pressed row is returned as it is");
  assert.equal(pressedAgain.directSend, undefined, "and gains no direct-send mark");

  await store.updateSessionRunStatus(session.id, second.id, "running");
  const running = await store.markSessionRunDirectSend(session.id, second.id);
  assert.equal(running.status, "running");
  assert.equal(running.directSend, undefined, "a running row is returned as it is");
});

test("marking an unknown run or session direct-send is a 404", async (context) => {
  const { run, session, store } = await queuedDeliveryFixture(context, "direct-send-not-found");
  await assert.rejects(
    () => store.markSessionRunDirectSend(session.id, "no-such-run"),
    (error: unknown) => error instanceof SessionStoreHttpError && error.statusCode === 404,
  );
  await assert.rejects(
    () => store.markSessionRunDirectSend("no-such-session", run.id),
    (error: unknown) => error instanceof SessionStoreHttpError && error.statusCode === 404,
  );
});
