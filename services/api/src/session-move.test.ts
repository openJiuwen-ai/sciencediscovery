// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import type { TestContext } from "node:test";

import { configurationFramework } from "./configuration/framework.js";
import { SessionStore, SessionStoreHttpError, type MoveCommittedEvent } from "./store.js";

async function fixture(t: TestContext) {
  const data = await mkdtemp(join(tmpdir(), "store-session-move-"));
  const store = new SessionStore(data);
  await store.load();
  t.after(async () => {
    try { store.close(); } catch { /* already closed by a recovery test */ }
    await rm(data, { recursive: true, force: true });
  });
  return { data, store };
}

function artifactInput(sessionId: string, logicalName: string, hash: string, extra: Record<string, unknown> = {}) {
  return {
    ...extra,
    content: { hash: hash.repeat(64), size: 4 },
    kind: "markdown" as const,
    logicalName,
    mediaType: "text/markdown",
    origin: "llm_declared" as const,
    sessionId,
    sourcePath: logicalName,
    turnId: "turn-1",
  };
}

test("an inbox Session moves into a Project with its artifacts, workspace provenance and permissions", async (t) => {
  const { data, store } = await fixture(t);
  const inbox = await store.ensureInboxProject();
  const target = await store.createProject("Target Project");
  const session = await store.createSession(inbox.id, "Inbox work", {}, {}, { allowUnconfiguredModel: true });
  const workspace = store.workspacePath(session.id);
  await writeFile(join(workspace, "result.txt"), "v1", "utf8");

  const first = await store.createArtifactVersion(artifactInput(session.id, "report.md", "a"));
  const second = await store.createArtifactVersion(artifactInput(session.id, "report.md", "b", {
    artifactId: first.artifact.id,
    baseVersionId: first.version.id,
  }));
  const revision = await store.recordWorkspaceFileRevision(session.id, {
    artifactVersionId: second.version.id,
    contentHash: "c".repeat(64),
    modifiedAt: new Date().toISOString(),
    mode: "write",
    origin: "agent",
    path: "result.txt",
    size: 2,
  });
  const pending = await store.requestPermission(session.id, "code", "workspace-code", "Run Python code");
  assert.equal(pending.allowed, false);
  if (pending.allowed) throw new Error("expected a permission request");
  const decision = await store.decidePermissionRequest(pending.request.id, "allow_matching");
  assert.ok(decision.grant);
  const scheduleOwner = { agentId: "main", sessionId: session.id };
  const schedule = store.schedules.create(scheduleOwner, {
    projectId: inbox.id, prompt: "Check later", target: "this_session",
    timing: { kind: "after", seconds: 600 }, title: "Later check",
  });

  // Research and Idea Tree trees on the shared data directory follow the move too.
  const researchDir = join(data, "idea-research", inbox.id, session.id);
  await mkdir(join(researchDir, ".summaries"), { recursive: true });
  const researchId = "research-one";
  await writeFile(join(researchDir, `${researchId}.json`), JSON.stringify({
    id: researchId, projectId: inbox.id, sessionId: session.id, nodes: [], materials: "", revision: 1,
  }), "utf8");
  await writeFile(join(researchDir, ".summaries", `${researchId}.json`), "{}", "utf8");
  const treeDir = join(data, "idea-trees", inbox.id, session.id);
  await mkdir(treeDir, { recursive: true });
  await writeFile(join(treeDir, "state.json"), "{\"version\":1,\"trees\":{},\"creates\":{}}", "utf8");

  const moved = await store.moveSession(session.id, target.id);
  assert.equal(moved.session.projectId, target.id);
  assert.deepEqual(moved.movedArtifactIds, [first.artifact.id]);
  assert.equal(store.getSession(session.id)?.projectId, target.id);
  assert.deepEqual(store.listSessions(target.id, "active").map((item) => item.id), [session.id]);
  assert.deepEqual(store.listSessions(inbox.id, "active"), []);

  const artifact = store.getProjectArtifact(target.id, first.artifact.id);
  assert.equal(artifact?.projectId, target.id);
  assert.equal(artifact?.createdInProjectId, inbox.id);
  assert.deepEqual(
    store.listProjectArtifactVersions(target.id, first.artifact.id).map((version) => [version.version, version.projectId]),
    [[1, target.id], [2, target.id]],
  );
  assert.equal(store.getProjectArtifact(inbox.id, first.artifact.id), undefined);
  assert.deepEqual(store.listSessionArtifactOutputs(session.id).map((output) => output.version.id), [first.version.id, second.version.id]);
  assert.equal(store.getArtifactByName(session.id, "report.md")?.id, first.artifact.id);

  assert.equal(await readFile(join(store.workspacePath(session.id), "result.txt"), "utf8"), "v1");
  await assert.rejects(stat(join(data, "projects", inbox.id, "sessions", session.id)), { code: "ENOENT" });
  await store.mutateWorkspace(store.workspacePath(session.id), "after-move", async () => {});
  const provenance = store.getWorkspaceFileProvenance(session.id, "result.txt");
  assert.equal(provenance?.currentRevision.projectId, target.id);
  assert.equal(provenance?.currentRevision.id, revision.id);
  assert.equal(provenance?.artifacts[0]?.artifactId, first.artifact.id);

  const nextRevision = await store.recordWorkspaceFileRevision(session.id, {
    artifactVersionId: second.version.id,
    contentHash: "d".repeat(64),
    mode: "write",
    modifiedAt: new Date().toISOString(),
    origin: "agent",
    parentRevisionId: revision.id,
    path: "result.txt",
    size: 3,
  });
  assert.equal(nextRevision.projectId, target.id);

  assert.equal(store.listPermissionGrants().find((grant) => grant.id === decision.grant!.id)?.projectId, target.id);
  assert.equal(store.listPermissionAuthorizations(session.id)[0]?.projectId, target.id);
  assert.equal(store.schedules.get(scheduleOwner, schedule.id).projectId, target.id);

  const movedResearch = JSON.parse(await readFile(join(data, "idea-research", target.id, session.id, `${researchId}.json`), "utf8")) as { projectId: string };
  assert.equal(movedResearch.projectId, target.id);
  await assert.rejects(readFile(join(data, "idea-research", target.id, session.id, ".summaries", `${researchId}.json`)), { code: "ENOENT" });
  assert.equal(await readFile(join(data, "idea-trees", target.id, session.id, "state.json"), "utf8"),
    "{\"version\":1,\"trees\":{},\"creates\":{}}");
  await assert.rejects(stat(join(data, "idea-research", inbox.id, session.id)), { code: "ENOENT" });
  await assert.rejects(stat(join(data, "idea-trees", inbox.id, session.id)), { code: "ENOENT" });
});

test("moving between Projects lets the old Project be deleted without touching the moved Session", async (t) => {
  const { data, store } = await fixture(t);
  const source = await store.createProject("Source");
  const target = await store.createProject("Target");
  const session = await store.createSession(source.id, "Keep me", {}, {}, { allowUnconfiguredModel: true });
  await writeFile(join(store.workspacePath(session.id), "result.txt"), "kept", "utf8");
  const first = await store.createArtifactVersion(artifactInput(session.id, "report.md", "e"));
  const second = await store.createArtifactVersion(artifactInput(session.id, "report.md", "f", {
    artifactId: first.artifact.id,
    baseVersionId: first.version.id,
  }));
  const revision = await store.recordWorkspaceFileRevision(session.id, {
    artifactVersionId: second.version.id,
    contentHash: "1".repeat(64),
    mode: "write",
    modifiedAt: new Date().toISOString(),
    origin: "agent",
    path: "result.txt",
    size: 4,
  });
  const pending = await store.requestPermission(session.id, "code", "workspace-code", "Run Python code");
  if (pending.allowed) throw new Error("expected a permission request");
  const decision = await store.decidePermissionRequest(pending.request.id, "allow_matching");

  await store.moveSession(session.id, target.id);
  await store.deleteProject(source.id, source.id);
  await store.whenDeletionsSettle();

  assert.equal(store.getProject(source.id), undefined);
  assert.equal(store.getSession(session.id)?.projectId, target.id);
  assert.ok(store.listSessions(target.id, "active").some((item) => item.id === session.id));
  assert.equal(store.getProjectArtifact(target.id, first.artifact.id)?.createdInProjectId, source.id);
  assert.deepEqual(
    store.listProjectArtifactVersions(target.id, first.artifact.id).map((version) => version.version),
    [1, 2],
  );
  assert.equal(store.getWorkspaceFileProvenance(session.id, "result.txt")?.currentRevision.id, revision.id);
  assert.ok(store.listPermissionGrants().some((grant) => grant.id === decision.grant!.id && grant.projectId === target.id));
  assert.equal(await readFile(join(store.workspacePath(session.id), "result.txt"), "utf8"), "kept");

  // The moved rows survive a reload: the loader must not prune provenance that
  // now names the target Project while the Session already does too.
  store.close();
  const reopened = new SessionStore(data);
  await reopened.load();
  try {
    assert.equal(reopened.getSession(session.id)?.projectId, target.id);
    const persisted = reopened.getProjectArtifact(target.id, first.artifact.id);
    assert.equal(persisted?.projectId, target.id);
    assert.equal(persisted?.createdInProjectId, source.id);
    assert.deepEqual(
      reopened.listProjectArtifactVersions(target.id, first.artifact.id).map((version) => version.projectId),
      [target.id, target.id],
    );
    assert.equal(reopened.getWorkspaceFileProvenance(session.id, "result.txt")?.currentRevision.id, revision.id);
    assert.ok(reopened.listPermissionGrants().some((grant) => grant.id === decision.grant!.id && grant.projectId === target.id));
    assert.equal(reopened.listPermissionAuthorizations(session.id)[0]?.projectId, target.id);
  } finally {
    reopened.close();
  }
});

test("a Session can move back to 会话 (the inbox Project)", async (t) => {
  const { store } = await fixture(t);
  const inbox = await store.ensureInboxProject();
  const project = await store.createProject("Project");
  const session = await store.createSession(project.id, "Back to inbox", {}, {}, { allowUnconfiguredModel: true });
  const artifact = await store.createArtifactVersion(artifactInput(session.id, "report.md", "2"));

  await store.moveSession(session.id, inbox.id);
  assert.equal(store.getSession(session.id)?.projectId, inbox.id);
  assert.ok(store.listSessions(inbox.id, "active").some((item) => item.id === session.id));
  assert.equal(store.getProjectArtifact(inbox.id, artifact.artifact.id)?.createdInProjectId, project.id);
  assert.equal(store.listSessions(project.id, "active").length, 0);
});

test("a moved-in Session with the same Artifact name stays distinct and readable", async (t) => {
  const { data, store } = await fixture(t);
  const inbox = await store.ensureInboxProject();
  const target = await store.createProject("Target");
  const resident = await store.createSession(target.id, "Resident", {}, {}, { allowUnconfiguredModel: true });
  const incoming = await store.createSession(inbox.id, "Incoming", {}, {}, { allowUnconfiguredModel: true });
  const residentArtifact = await store.createArtifactVersion(artifactInput(resident.id, "report.md", "3"));
  const incomingArtifact = await store.createArtifactVersion(artifactInput(incoming.id, "report.md", "4"));

  await store.moveSession(incoming.id, target.id);
  assert.equal(store.getArtifactByName(incoming.id, "report.md")?.id, incomingArtifact.artifact.id);
  assert.equal(store.getArtifactByName(resident.id, "report.md")?.id, residentArtifact.artifact.id);
  assert.equal(store.listProjectArtifacts(target.id).filter((artifact) => artifact.name === "report.md").length, 2);

  store.close();
  const reopened = new SessionStore(data);
  await reopened.load();
  try {
    assert.equal(reopened.getArtifactByName(incoming.id, "report.md")?.name, "report.md");
    assert.equal(reopened.getArtifactByName(resident.id, "report.md")?.name, "report.md");
  } finally {
    reopened.close();
  }
});

test("shared Artifacts block a move with a readable 409 instead of splitting the chain", async (t) => {
  const { store } = await fixture(t);
  const source = await store.createProject("Source");
  const target = await store.createProject("Target");
  const owner = await store.createSession(source.id, "Owner", {}, {}, { allowUnconfiguredModel: true });
  const editor = await store.createSession(source.id, "Editor", {}, {}, { allowUnconfiguredModel: true });
  const first = await store.createArtifactVersion(artifactInput(owner.id, "report.md", "5"));
  await store.createArtifactVersion(artifactInput(editor.id, "report.md", "6", {
    artifactId: first.artifact.id,
    baseVersionId: first.version.id,
  }));

  await assert.rejects(store.moveSession(owner.id, target.id), (error: unknown) => {
    assert.ok(error instanceof SessionStoreHttpError);
    assert.equal(error.statusCode, 409);
    assert.equal(error.code, "SESSION_MOVE_SHARED_ARTIFACTS");
    assert.match(error.message, /Editor/);
    return true;
  });
  assert.equal(store.getSession(owner.id)?.projectId, source.id);
  assert.equal(store.getProjectArtifact(source.id, first.artifact.id)?.projectId, source.id);
});

test("a move cancels project-scoped pending configuration requests and retargets session-scoped ones", async (t) => {
  const { store } = await fixture(t);
  store.setAvailableSkillIds(["literature", "statistics"]);
  store.setConfigurationSkillLibrarySource(() => []);
  const source = await store.createProject("Source");
  const target = await store.createProject("Target");
  await store.replaceProjectSettings(source.id, { skillSelectionMode: "all" });
  await store.replaceProjectSettings(target.id, { skillSelectionMode: "all" });
  const session = await store.createSession(source.id, "Configuration", {}, {}, { allowUnconfiguredModel: true });
  const framework = configurationFramework(store, { checkpointContinuation: true, connector: () => ({ name: "Installed", ready: true }) });
  const projectRequest = await framework.propose(session.id, {
    protocolVersion: 3, capabilityId: "skill.select",
    values: { skillSelectionMode: "selected", enabledSkillIds: ["literature"] },
    scope: { kind: "project", id: source.id },
  });
  const sessionRequest = await framework.propose(session.id, {
    protocolVersion: 3, capabilityId: "skill.select",
    values: { skillSelectionMode: "selected", enabledSkillIds: ["statistics"] },
  });

  await store.moveSession(session.id, target.id);
  const views = framework.service.list(session.id);
  const projectView = views.find((view) => view.id === projectRequest.id);
  assert.equal(projectView?.state, "cancelled");
  assert.equal(projectView?.error?.code, "SESSION_PROJECT_CHANGED");
  assert.equal(projectView?.projectId, source.id, "the retired request still names the Project it targeted");
  assert.deepEqual(projectView?.scope, { kind: "project", id: source.id });
  assert.equal(projectView?.activation.state, "suppressed");
  assert.equal(projectView?.resumption.state, "suppressed");
  const sessionView = views.find((view) => view.id === sessionRequest.id);
  assert.equal(sessionView?.projectId, target.id);
  assert.notEqual(sessionView?.state, "cancelled");
  await assert.rejects(
    framework.preview(session.id, projectRequest.id, {
      expectedRevision: projectView!.revision,
      values: { skillSelectionMode: "selected", enabledSkillIds: ["literature"] },
    }),
    (error: unknown) => (error as { code?: string }).code === "CONTINUATION_STOPPED",
  );
});

test("a committed move reports side effects before file placement and again on recovery", async (t) => {
  const { data, store } = await fixture(t);
  const source = await store.createProject("Source");
  const target = await store.createProject("Target");
  const session = await store.createSession(source.id, "Side effects", {}, {}, { allowUnconfiguredModel: true });
  await writeFile(join(store.workspacePath(session.id), "input"), "data", "utf8");
  const artifact = await store.createArtifactVersion(artifactInput(session.id, "report.md", "7"));
  const events: MoveCommittedEvent[] = [];
  store.addMoveListener((event) => events.push(event));
  const originalMoveFile = store.moveFile;
  store.moveFile = async (from, to) => {
    if (from.includes(`${join(".moves")}`) && to.includes(join("projects", target.id, "sessions", session.id))) {
      throw new Error("injected placement failure");
    }
    return await originalMoveFile(from, to);
  };
  await assert.rejects(store.moveSession(session.id, target.id), (error: unknown) =>
    error instanceof SessionStoreHttpError && error.code === "SESSION_MOVE_RECOVERY_PENDING");
  assert.deepEqual(events, [{
    artifactIds: [artifact.artifact.id],
    fromProjectId: source.id,
    sessionId: session.id,
    toProjectId: target.id,
  }]);
  store.moveFile = originalMoveFile;
  store.close();

  const reopened = new SessionStore(data);
  const recovered: MoveCommittedEvent[] = [];
  reopened.addMoveListener((event) => recovered.push(event));
  await reopened.load();
  try {
    assert.deepEqual(recovered, [{
      artifactIds: [artifact.artifact.id],
      fromProjectId: source.id,
      sessionId: session.id,
      toProjectId: target.id,
    }]);
    assert.equal(await readFile(join(reopened.workspacePath(session.id), "input"), "utf8"), "data");
  } finally {
    reopened.close();
  }
});

test("a failing move transaction restores workspace provenance and pending side-table rows", async (t) => {
  const { data, store } = await fixture(t);
  const source = await store.createProject("Source");
  const target = await store.createProject("Target");
  const session = await store.createSession(source.id, "Rollback", {}, {}, { allowUnconfiguredModel: true });
  await writeFile(join(store.workspacePath(session.id), "result.txt"), "keep", "utf8");
  const artifact = await store.createArtifactVersion(artifactInput(session.id, "report.md", "8"));
  const revision = await store.recordWorkspaceFileRevision(session.id, {
    artifactVersionId: artifact.version.id,
    contentHash: "9".repeat(64),
    mode: "write",
    modifiedAt: new Date().toISOString(),
    origin: "agent",
    path: "result.txt",
    size: 4,
  });
  const schedules = store.schedules;
  const reassign = schedules.reassignSessionProject;
  schedules.reassignSessionProject = () => { throw new Error("injected transaction failure"); };
  try {
    await assert.rejects(store.moveSession(session.id, target.id), (error: unknown) =>
      error instanceof SessionStoreHttpError && error.statusCode === 503 && /injected transaction failure/.test(error.message));
  } finally {
    schedules.reassignSessionProject = reassign;
  }
  assert.equal(store.getSession(session.id)?.projectId, source.id);
  assert.equal(store.getWorkspaceFileProvenance(session.id, "result.txt")?.currentRevision.projectId, source.id);
  assert.equal(store.getProjectArtifact(source.id, artifact.artifact.id)?.projectId, source.id);

  // A later save must not flush the rolled-back target rows into the side tables.
  await store.updateSession(session.id, { title: "After rollback" });
  store.close();
  const reopened = new SessionStore(data);
  await reopened.load();
  try {
    assert.equal(reopened.getSession(session.id)?.projectId, source.id);
    const provenance = reopened.getWorkspaceFileProvenance(session.id, "result.txt");
    assert.equal(provenance?.currentRevision.id, revision.id);
    assert.equal(provenance?.currentRevision.projectId, source.id);
    assert.equal(await readFile(join(reopened.workspacePath(session.id), "result.txt"), "utf8"), "keep");
  } finally {
    reopened.close();
  }
});

test("a delivered queued run still refuses a move before teardown", async (t) => {
  const { store } = await fixture(t);
  const source = await store.createProject("Source");
  const target = await store.createProject("Target");
  const session = await store.createSession(source.id, "Delivered", {}, {}, { allowUnconfiguredModel: true });
  const run = await store.createSessionRun({
    prompt: "Waiting",
    sessionId: session.id,
    settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
  });
  await store.updateSessionRun(session.id, run.id, { userMessageId: "message-1" });
  let teardown = false;
  await assert.rejects(store.moveSession(session.id, target.id, {
    beforeStage: async () => { teardown = true; },
  }), (error: unknown) =>
    error instanceof SessionStoreHttpError && error.statusCode === 409 && error.code === "SESSION_MOVE_ACTIVE_RUN");
  assert.equal(teardown, false);
  assert.equal(store.getSession(session.id)?.projectId, source.id);
});

test("a refusal at the final admission check leaves persistent kernels untouched", async (t) => {
  const { store } = await fixture(t);
  const source = await store.createProject("Source");
  const target = await store.createProject("Target");
  const session = await store.createSession(source.id, "Final check", {}, {}, { allowUnconfiguredModel: true });
  const internal = store as unknown as { assertMoveStillAdmitted: (...args: unknown[]) => Promise<void> };
  const original = internal.assertMoveStillAdmitted;
  internal.assertMoveStillAdmitted = async () => {
    throw new SessionStoreHttpError("injected race refusal", 409, "SESSION_MOVE_ACTIVE_RUN");
  };
  let teardown = false;
  try {
    await assert.rejects(store.moveSession(session.id, target.id, {
      beforeStage: async () => { teardown = true; },
    }), (error: unknown) =>
      error instanceof SessionStoreHttpError && error.statusCode === 409 && error.code === "SESSION_MOVE_ACTIVE_RUN");
  } finally {
    internal.assertMoveStillAdmitted = original;
  }
  assert.equal(teardown, false);
  assert.equal(store.getSession(session.id)?.projectId, source.id);
});

test("active work and starts admitted while a move is in flight are fenced", async (t) => {
  const { data, store } = await fixture(t);
  const source = await store.createProject("Source");
  const target = await store.createProject("Target");
  const session = await store.createSession(source.id, "Race", {}, {}, { allowUnconfiguredModel: true });
  const workspace = store.workspacePath(session.id);
  await writeFile(join(workspace, "input"), "keep", "utf8");
  const runsPath = join(data, "session-runs", `${session.id}.json`);
  // Escape the retirement's AsyncLocalStorage context to act as an external
  // workspace writer would.
  const outside = AsyncLocalStorage.snapshot();

  let hookRan = false;
  const moved = await store.moveSession(session.id, target.id, {
    beforeStage: async () => {
      hookRan = true;
      await assert.rejects(store.createSessionRun({
        prompt: "Race",
        sessionId: session.id,
        settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
      }), (error: unknown) => error instanceof SessionStoreHttpError && error.code === "SESSION_MOVE_IN_PROGRESS");
      await assert.rejects(store.recordWorkspaceFileRevision(session.id, {
        mode: "write", modifiedAt: new Date().toISOString(), origin: "agent", path: "input", size: 4,
      }), (error: unknown) => error instanceof SessionStoreHttpError && error.code === "SESSION_MOVE_IN_PROGRESS");
      await assert.rejects(outside(() => store.mutateWorkspace(workspace, "race", async () => {})),
        /deleted|admitted/i);
      assert.throws(() => store.recordIdeaBackgroundTarget(session.id, "research-race"),
        (error: unknown) => error instanceof SessionStoreHttpError && error.code === "SESSION_MOVE_IN_PROGRESS");
      // A delivered queued run that was present at the directory write level
      // cannot be started while the move holds the fence.
      await writeFile(runsPath, JSON.stringify([{
        createdAt: new Date().toISOString(),
        id: "race-run",
        prompt: "Race",
        queueOrder: 1,
        sessionId: session.id,
        settingsSnapshot: {},
        status: "queued",
        userMessageId: "already-delivered",
      }]), "utf8");
      const started = await store.updateSessionRunStatusIfCurrent(session.id, "race-run", "queued", "running");
      assert.equal(started, undefined, "a delivered queued run must not start during a move");
    },
  });
  assert.equal(hookRan, true);
  assert.equal(moved.session.projectId, target.id);
  assert.equal(await readFile(join(store.workspacePath(session.id), "input"), "utf8"), "keep");
  await store.mutateWorkspace(store.workspacePath(session.id), "after-move", async () => {});
});


test("a connector continuation already awaiting getSessionRun cannot insert a run during a move", async (t) => {
  const { store } = await fixture(t);
  const source = await store.createProject("Source");
  const target = await store.createProject("Target");
  const session = await store.createSession(source.id, "Continuation race", {}, {}, { allowUnconfiguredModel: true });
  const sourceRun = await store.createSessionRun({
    prompt: "Finished",
    sessionId: session.id,
    settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
  });
  await store.updateSessionRunStatus(session.id, sourceRun.id, "completed");
  const connectorId = store.resolveRuntimeSettings(session.id).effective.enabledConnectorIds[0] ?? "web";
  const proposalId = "legacy-config-race";
  const now = new Date().toISOString();
  const database = (store as unknown as { database: import("node:sqlite").DatabaseSync }).database;
  const proposal = {
    baselineConnectorIds: [], connectorId, connectorName: "Installed", createdAt: now,
    id: proposalId, projectId: source.id, reason: "Race", runId: sourceRun.id, sessionId: session.id,
    state: "applied", stopGeneration: store.notifications.generation(session.id), updatedAt: now,
  };
  database.prepare("INSERT INTO connector_configuration_requests(id,session_id,run_id,connector_id,state,record_json) VALUES (?,?,?,?,?,?)")
    .run(proposalId, session.id, sourceRun.id, connectorId, "applied", JSON.stringify(proposal));

  const originalGetSessionRun = store.getSessionRun;
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let held = false;
  store.getSessionRun = async (sessionId, runId) => {
    if (!held && sessionId === session.id && runId === sourceRun.id) {
      held = true;
      reached.resolve();
      await release.promise;
    }
    return await originalGetSessionRun.call(store, sessionId, runId);
  };
  const continuation = store.ensureConnectorContinuationRun({ sessionId: session.id, requestId: proposalId });
  await reached.promise;
  const move = store.moveSession(session.id, target.id, {
    beforeStage: async () => { release.resolve(); },
  });
  await assert.rejects(continuation, (error: unknown) =>
    error instanceof SessionStoreHttpError && error.code === "SESSION_MOVE_IN_PROGRESS");
  const moved = await move;
  assert.equal(moved.session.projectId, target.id);
  const runs = await store.listSessionRuns(session.id);
  assert.deepEqual(runs.map((run) => run.id), [sourceRun.id]);
});

test("unreadable Idea Tree research refuses the move before anything is staged", async (t) => {
  const { data, store } = await fixture(t);
  const source = await store.createProject("Source");
  const target = await store.createProject("Target");
  const session = await store.createSession(source.id, "Bad research", {}, {}, { allowUnconfiguredModel: true });
  await writeFile(join(store.workspacePath(session.id), "input"), "keep", "utf8");
  const researchDir = join(data, "idea-research", source.id, session.id);
  await mkdir(researchDir, { recursive: true });
  await writeFile(join(researchDir, "broken.json"), "{not json", "utf8");
  await assert.rejects(store.moveSession(session.id, target.id), (error: unknown) =>
    error instanceof SessionStoreHttpError && error.statusCode === 409 && error.code === "SESSION_MOVE_UNREADABLE_RESEARCH");
  assert.equal(store.getSession(session.id)?.projectId, source.id);
  assert.equal(await readFile(join(store.workspacePath(session.id), "input"), "utf8"), "keep");
  await assert.rejects(stat(join(data, ".moves")), { code: "ENOENT" });
});

test("archived, read-only snapshot, active-run and external-workspace Sessions refuse a move", async (t) => {
  const { store } = await fixture(t);
  const source = await store.createProject("Source");
  const inbox = await store.ensureInboxProject();
  const target = await store.createProject("Target");
  const archived = await store.createSession(source.id, "Archived", {}, {}, { allowUnconfiguredModel: true });
  await store.archiveSession(archived.id);
  await assert.rejects(store.moveSession(archived.id, target.id), (error: unknown) =>
    error instanceof SessionStoreHttpError && error.statusCode === 409 && /archived/u.test(error.message));

  const snapshot = await store.createSession(source.id, "Snapshot", {}, {}, { allowUnconfiguredModel: true });
  await store.setResearchSnapshots([{
    sessionId: snapshot.id,
    snapshot: {
      createdAt: new Date().toISOString(),
      operationId: "operation-one",
      packageChecksum: "checksum",
      role: "imported_snapshot",
      sessionIds: [snapshot.id],
      state: "ready",
    },
  }]);
  await assert.rejects(store.moveSession(snapshot.id, target.id), (error: unknown) =>
    error instanceof SessionStoreHttpError && error.statusCode === 409 && error.code === "SESSION_EVIDENCE_LOCKED");

  const running = await store.createSession(source.id, "Running", {}, {}, { allowUnconfiguredModel: true });
  await store.createSessionRun({
    prompt: "Work",
    sessionId: running.id,
    settingsSnapshot: store.resolveRuntimeSettings(running.id).effective,
  });
  await assert.rejects(store.moveSession(running.id, target.id), (error: unknown) =>
    error instanceof SessionStoreHttpError && error.statusCode === 409 && error.code === "SESSION_MOVE_ACTIVE_RUN");

  const folder = await mkdtemp(join(tmpdir(), "session-move-external-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const external = await store.createProject("External", {}, undefined, undefined, undefined, folder);
  await assert.rejects(store.moveSession((await store.createSession(inbox.id, "To external", {}, {}, { allowUnconfiguredModel: true })).id, external.id),
    (error: unknown) => error instanceof SessionStoreHttpError && error.statusCode === 409 && error.code === "SESSION_MOVE_EXTERNAL_PROJECT");
});

test("startup rolls back a move that died before its catalog commit", async (t) => {
  const { data, store } = await fixture(t);
  const source = await store.createProject("Source");
  const target = await store.createProject("Target");
  const session = await store.createSession(source.id, "Interrupted", {}, {}, { allowUnconfiguredModel: true });
  await writeFile(join(store.workspacePath(session.id), "input"), "keep", "utf8");

  const root = join(data, ".moves", "interrupted-before-commit");
  const sourcePath = join(data, "projects", source.id, "sessions", session.id);
  const staged = join(root, "data", relative(data, sourcePath));
  const targetPath = join(data, "projects", target.id, "sessions", session.id);
  await mkdir(dirname(staged), { recursive: true });
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "operation.json"), JSON.stringify({
    entries: [{ kind: "session", source: sourcePath, staged, target: targetPath }],
    fromProjectId: source.id,
    root,
    sessionId: session.id,
    toProjectId: target.id,
  }), "utf8");
  await rename(sourcePath, staged);

  store.close();
  const reopened = new SessionStore(data);
  await reopened.load();
  try {
    assert.equal(reopened.getSession(session.id)?.projectId, source.id);
    assert.equal(await readFile(join(reopened.workspacePath(session.id), "input"), "utf8"), "keep");
    await assert.rejects(stat(root), { code: "ENOENT" });
    await assert.rejects(stat(targetPath), { code: "ENOENT" });
  } finally {
    reopened.close();
  }
});

test("startup finishes a move whose catalog committed before the workspace reached the target", async (t) => {
  const { data, store } = await fixture(t);
  const source = await store.createProject("Source");
  const target = await store.createProject("Target");
  const session = await store.createSession(source.id, "Committed", {}, {}, { allowUnconfiguredModel: true });
  await writeFile(join(store.workspacePath(session.id), "input"), "data", "utf8");
  const originalMoveFile = store.moveFile;
  store.moveFile = async (from, to) => {
    if (from.includes(`${join(".moves")}`) && to.includes(join("projects", target.id, "sessions", session.id))) {
      throw new Error("injected crash before target rename");
    }
    return await originalMoveFile(from, to);
  };
  await assert.rejects(store.moveSession(session.id, target.id), (error: unknown) =>
    error instanceof SessionStoreHttpError && error.statusCode === 503 && error.code === "SESSION_MOVE_RECOVERY_PENDING");
  assert.equal(store.getSession(session.id)?.projectId, target.id);
  store.moveFile = originalMoveFile;

  store.close();
  const reopened = new SessionStore(data);
  await reopened.load();
  try {
    assert.equal(reopened.getSession(session.id)?.projectId, target.id);
    assert.equal(await readFile(join(reopened.workspacePath(session.id), "input"), "utf8"), "data");
    assert.deepEqual(await readdir(join(data, ".moves")), []);
  } finally {
    reopened.close();
  }
});

test("a failed catalog write restores the staged workspace and removes the journal", async (t) => {
  const { data, store } = await fixture(t);
  const source = await store.createProject("Source");
  const target = await store.createProject("Target");
  const session = await store.createSession(source.id, "Catalog failure", {}, {}, { allowUnconfiguredModel: true });
  await writeFile(join(store.workspacePath(session.id), "input"), "keep", "utf8");
  const internal = store as unknown as { saveCatalog(mutate?: () => void, inTransaction?: (database: unknown) => void): Promise<void> };
  const save = internal.saveCatalog.bind(store);
  internal.saveCatalog = async () => { throw new Error("injected catalog failure"); };
  await assert.rejects(store.moveSession(session.id, target.id), (error: unknown) =>
    error instanceof SessionStoreHttpError && error.statusCode === 503 && /injected catalog failure/.test(error.message));
  internal.saveCatalog = save;
  assert.equal(store.getSession(session.id)?.projectId, source.id);
  assert.equal(await readFile(join(store.workspacePath(session.id), "input"), "utf8"), "keep");
  assert.deepEqual(await readdir(join(data, ".moves")), []);
});
