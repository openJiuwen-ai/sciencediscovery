// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { importResearchPackage, sha256, type ExportInput } from "@sciencediscovery/research-package";
import type { MemoryGraphSnapshot } from "@sciencediscovery/memory";
import { researchTrajectoryFixture } from "../../../test/support/research-package.fixture.js";
import { buildConversationBranch } from "./conversation-branches.js";
import { rejoinTrajectoryMembers, splitTrajectoryMembers, trajectoryMemberPath } from "./research-package-members.js";
import { countExport, IDEA_RESEARCH_ACTIVE_OMISSION, type ExportArtifact, type ExportSessionRecord } from "./research-snapshots.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
type Records = { sessions: ExportSessionRecord[]; artifacts: ExportArtifact[]; memoryGraph: MemoryGraphSnapshot };

function branchFixture() {
  const fixture = researchTrajectoryFixture();
  const imported = importResearchPackage(fixture.bytes);
  const records = structuredClone(imported.records) as Records;
  const source = records.sessions[0]!;
  source.artifactAnnotations = [];
  source.validations = { artifactReviews: [], reviews: [], reviewerAuditTasks: [], reviewFeedback: [] };
  source.messages[1]!.modelContext = [{ role: "assistant", content: "Canonical model response with tool history" }];
  const later = "2026-10-20T11:00:00.000Z";
  source.messages.push({ id: "later-question", role: "user", content: "Later research", createdAt: later },
    { id: "later-answer", role: "assistant", content: "Later conclusion", createdAt: later });
  source.runs.push({ ...source.runs[0]!, id: "later-run", createdAt: later, finishedAt: later,
    userMessageId: "later-question", assistantMessageId: "later-answer", queueOrder: 2 });
  source.runEvents!.push({ ...structuredClone(source.runEvents![0]!), runId: "later-run" });
  source.runEvents![0]!.streams[0]!.events.push({ ...source.runEvents![0]!.streams[0]!.events[0]!, sequence: 99, createdAt: later });
  // A search that finished before the selected reply travels with the branch; one
  // that finished after it must not (#1176 review F2). Their candidate sources are
  // package objects, so a kept entry needs its object and a dropped one must not
  // bring its own (#1176 review F4).
  const answerAt = Date.parse(source.messages[1]!.createdAt);
  const evolveBefore = new Date(answerAt - 3_600_000).toISOString();
  const evolveAfter = new Date(answerAt + 3_600_000).toISOString();
  const candidateBytes = Buffer.from("print('candidate source kept by the branch')\n");
  const candidateHash = sha256(candidateBytes);
  const droppedCandidateBytes = Buffer.from("print('candidate source of a search past the reply')\n");
  const droppedCandidateHash = sha256(droppedCandidateBytes);
  (records as Records & { evolve?: unknown }).evolve = {
    runs: [
      { events: [], run: { createdAt: evolveBefore, finishedAt: evolveBefore, id: "evolve-before", sessionId: source.session.id } },
      { events: [], run: { createdAt: evolveAfter, finishedAt: evolveAfter, id: "evolve-after", sessionId: source.session.id } },
    ],
    candidates: [
      { hash: "sha256:before", objectPath: candidateHash, runId: "evolve-before" },
      { hash: "sha256:after", objectPath: droppedCandidateHash, runId: "evolve-after" },
    ],
  };
  (records as Records & { ideaResearch?: unknown }).ideaResearch = { sessions: [{
    sessionId: source.session.id,
    items: [{ research: { id: "research-future", status: "completed", objective: "Later research", createdAt: later },
      graph: { treeId: "research-future", nodes: [], edges: [] } }],
  }] };
  const detail = structuredClone(source.trajectory.details[0]!);
  detail.entry = { ...detail.entry, id: "later-input", runId: "later-run", timestamp: later };
  source.trajectory.index.entries.push(detail.entry);
  source.trajectory.details.push(detail);
  const futureBytes = Buffer.from("Future data must not leak into earlier research\n");
  const futureHash = sha256(futureBytes);
  const artifact = records.artifacts[0]!;
  artifact.versions.push({ ...artifact.versions[0]!, id: "later-version", version: 5, createdAt: later,
    turnId: "later-run", content: { hash: futureHash, size: futureBytes.length }, objectPath: futureHash });
  artifact.currentVersion = 5;
  const file = source.workspaceProvenance[0]!;
  const oldHash = file.currentRevision.contentHash!;
  file.revisions.push({ ...file.currentRevision, id: "later-revision", createdAt: later, modifiedAt: later,
    runId: "later-run", executionRunId: undefined, contentHash: futureHash, size: futureBytes.length,
    parentRevisionId: file.currentRevision.id, artifactVersionIds: ["later-version"] });
  file.currentRevision = file.revisions.at(-1)!;
  file.file.currentRevisionId = file.currentRevision.id;
  source.workspace[0] = { path: file.file.path, objectPath: futureHash, size: futureBytes.length, modifiedAt: later };
  records.memoryGraph.nodes.push({ id: "future-node", labels: ["Artifact"], properties: {
    artifact_id: artifact.id, version: 5, content_hash: futureHash, session_id: source.session.id,
  } });
  const input: ExportInput = { source: imported.manifest.source, records,
    objects: [...imported.objects].map(([path, bytes]) => ({ path, bytes })).concat([
      { path: futureHash, bytes: Uint8Array.from(futureBytes) },
      { path: candidateHash, bytes: Uint8Array.from(candidateBytes) },
      { path: droppedCandidateHash, bytes: Uint8Array.from(droppedCandidateBytes) },
    ]) };
  return { input, records, source, oldHash, futureHash, candidateHash, droppedCandidateHash };
}

test("fork selects the message prefix, exact old file bytes and matching evidence without mutating the source", async () => {
  const { input, source, oldHash, futureHash } = branchFixture();
  const original = structuredClone(input);
  const output = await buildConversationBranch(input, source.session.id, "fixture-answer", async () => { throw new Error("missing"); }, countExport);
  const branch = output.records as Records;
  const copy = branch.sessions[0]!;
  assert.deepEqual(copy.messages.map((row) => row.id), ["fixture-prompt", "fixture-answer"]);
  assert.deepEqual(copy.messages[1]!.modelContext, source.messages[1]!.modelContext);
  assert.deepEqual(copy.runs.map((row) => row.id), ["run-source"]);
  assert.deepEqual(copy.runEvents?.map((row) => row.runId), ["run-source"]);
  assert.ok(copy.runEvents![0]!.streams[0]!.events.every((event) => event.sequence !== 99));
  assert.deepEqual(copy.trajectory.details.map((row) => row.entry.id), ["input-source", "thinking-source"]);
  assert.equal(copy.workspace[0]!.objectPath, oldHash);
  assert.equal(copy.workspaceProvenance[0]!.currentRevision.id, "revision-current");
  assert.deepEqual(branch.artifacts[0]!.versions.map((row) => row.version), [4]);
  assert.equal(branch.artifacts[0]!.currentVersion, 4);
  assert.deepEqual(branch.memoryGraph.nodes.map((node) => node.id), ["code", "artifact"]);
  assert.deepEqual(branch.memoryGraph.edges.map((edge) => [edge.source, edge.target]), [["code", "artifact"]]);
  assert.ok(!output.objects?.some((object) => object.path.replace(/^objects\//, "") === futureHash));
  assert.deepEqual(input, original);
});

test("a branch drops the Session's research items and keeps the empty read marker", async () => {
  // #1542 review F3: the complete export that feeds a branch carries research as
  // it exists now, including nodes created after the selected reply. A branch must
  // not leak them; the empty entry still tells the import that the exporter read
  // the engine, so an ideaTreeEnabled run is not mistaken for a pre-fix loss.
  const { input, source } = branchFixture();
  const output = await buildConversationBranch(input, source.session.id, "fixture-answer", async () => { throw new Error("missing"); }, countExport);
  const section = (output.records as { ideaResearch?: { sessions: Array<{ sessionId: string; items: unknown[] }> } }).ideaResearch!;
  assert.equal(section.sessions.length, 1);
  assert.equal(section.sessions[0]!.sessionId, source.session.id);
  assert.deepEqual(section.sessions[0]!.items, [], "later research does not cross the branch boundary");
  assert.ok(output.omissions?.some((item) => item.includes("Idea Tree research") && item.includes("原会话")),
    "the branch says it did not copy the research");
});

test("a branch from a running-research export still declares that it dropped research", async () => {
  // The source complete export of an active research has a present-but-empty
  // entry plus the "pause it and export again" omission. That entry is not proof
  // that the source had no research, so the branch must add its own drop line.
  const { input, source } = branchFixture();
  const records = input.records as { ideaResearch?: { sessions: Array<{ sessionId: string; items: unknown[] }> } };
  records.ideaResearch = { sessions: [{ sessionId: source.session.id, items: [] }] };
  input.omissions = [IDEA_RESEARCH_ACTIVE_OMISSION];
  const output = await buildConversationBranch(input, source.session.id, "fixture-answer", async () => { throw new Error("missing"); }, countExport);
  const section = (output.records as { ideaResearch?: { sessions: Array<{ sessionId: string; items: unknown[] }> } }).ideaResearch!;
  assert.deepEqual(section.sessions[0]!.items, [], "the active research is not copied into the branch");
  assert.ok(output.omissions?.some((item) => item.includes("会话分支不复制 Idea Tree research")),
    "the branch adds its own drop line instead of relying only on the source's pause message");
});

test("a branch carries only the searches that finished at or before its reply", async () => {
  // #1176 review F2: the evolve payload is part of the history the branch trims.
  // A run started after the branch point, and the candidate source of a run the
  // branch did not keep, must not reach the branch package.
  const { input, source, candidateHash, droppedCandidateHash } = branchFixture();
  const original = structuredClone(input);
  const output = await buildConversationBranch(input, source.session.id, "fixture-answer", async () => { throw new Error("missing"); }, countExport);
  const evolve = (output.records as Records & {
    evolve?: { candidates: Array<{ runId: string }>; runs: Array<{ run: { id: string } }> };
  }).evolve!;
  assert.deepEqual(evolve.runs.map((entry) => entry.run.id), ["evolve-before"]);
  assert.deepEqual(evolve.candidates.map((entry) => entry.runId), ["evolve-before"]);
  // #1176 review F4: the kept entry is only usable with its source object, and the
  // dropped search must not smuggle its own object into the branch.
  assert.ok(output.objects!.some((object) => object.path === candidateHash),
    "the kept search keeps its candidate source object");
  assert.ok(!output.objects!.some((object) => object.path === droppedCandidateHash),
    "a search the branch drops must not carry its candidate source object");
  assert.deepEqual(input, original);
});

test("fork recovers a historical file by its exact CAS hash", async () => {
  const { input, source, oldHash } = branchFixture();
  // A branch is built from a resident package, so every object here has its bytes;
  // the streamed form belongs to the background export (#1152 stage 2).
  const bytesOf = (object: unknown): Uint8Array => {
    const bytes = (object as { bytes?: Uint8Array } | undefined)?.bytes;
    assert.ok(bytes, "a resident package object carries its bytes");
    return bytes;
  };
  const original = input.objects!.find((object) => object.path.replace(/^objects\//, "") === oldHash)!;
  const originalBytes = bytesOf(original);
  input.objects = input.objects!.filter((object) => object !== original);
  const reads: string[] = [];
  const output = await buildConversationBranch(input, source.session.id, "fixture-answer", async (hash) => {
    reads.push(hash); assert.equal(hash, oldHash); return originalBytes;
  }, countExport);
  assert.deepEqual(reads, [oldHash]);
  assert.equal((output.records as Records).sessions[0]!.workspace[0]!.objectPath, oldHash);
  assert.deepEqual(bytesOf(output.objects!.find((object) => object.path === oldHash)!), originalBytes);
});

test("missing historical file payload is disclosed instead of substituting the latest file", async () => {
  const { input, source, oldHash, futureHash } = branchFixture();
  input.objects = input.objects!.filter((object) => object.path.replace(/^objects\//, "") !== oldHash);
  const output = await buildConversationBranch(input, source.session.id, "fixture-answer", async () => { throw new Error("expired"); }, countExport);
  assert.deepEqual((output.records as Records).sessions[0]!.workspace, []);
  assert.ok(output.omissions?.some((item) => item.includes("results/verified.csv") && item.includes("原始内容已不可用")));
  assert.ok(!output.objects!.some((object) => object.path === futureHash));
});

test("only completed formal assistant replies can be forked", async () => {
  const { input, source } = branchFixture();
  const read = async () => { throw new Error("not read"); };
  await assert.rejects(buildConversationBranch(input, source.session.id, "fixture-prompt", read, countExport), /已完成的正式回复/);
  source.runs[0]!.status = "failed";
  await assert.rejects(buildConversationBranch(input, source.session.id, "fixture-answer", read, countExport), /已完成的正式回复/);
});

test("trajectory ownership resolves request IDs and exact contexts instead of treating agent runs as session runs", async () => {
  const { input, source } = branchFixture();
  const template = structuredClone(source.trajectory.details[0]!);
  const oldTime = source.messages[1]!.createdAt;
  const add = (id: string, fields: Partial<typeof template.entry>) => {
    const entry = { ...template.entry, id, timestamp: oldTime, runId: undefined,
      requestExecutionId: undefined, contextId: undefined, ...fields };
    (entry.timestamp ? source.trajectory.index.entries : source.trajectory.index.untimedEntries!).push(entry);
    source.trajectory.details.push({ ...structuredClone(template), entry });
  };
  source.trajectory.index.untimedEntries = [];
  add("old-journal", { runId: "shared-agent-run", requestExecutionId: "run-source", contextId: "old-context" });
  // Even if an old producer lacks reliable event times, ownership must exclude later work.
  add("later-journal", { runId: "shared-agent-run", requestExecutionId: "later-run", contextId: "later-context" });
  add("old-input", { runId: "shared-agent-run", contextId: "old-context", timestamp: null });
  add("later-input", { runId: "shared-agent-run", contextId: "later-context", timestamp: null });
  add("old-segment", { contextId: "old-context" });
  add("ambiguous-state", { runId: "shared-agent-run", timestamp: null });
  add("unlinked-segment", {});
  add("unique-journal", { runId: "unique-agent-run", requestExecutionId: "run-source" });
  add("unique-context", { runId: "unique-agent-run", contextId: "unique-context", timestamp: null });
  add("unique-segment", { contextId: "unique-context" });
  const original = structuredClone(input);
  const output = await buildConversationBranch(input, source.session.id, "fixture-answer", async () => { throw new Error("missing"); }, countExport);
  const copy = (output.records as Records).sessions[0]!;
  assert.deepEqual(copy.trajectory.details.map((row) => row.entry.id), ["input-source", "thinking-source",
    "old-journal", "old-input", "old-segment", "unique-journal", "unique-context", "unique-segment"]);
  assert.deepEqual(copy.trajectory.details.find((row) => row.entry.id === "old-input")!.context, template.context);
  assert.ok(output.omissions?.some((item) => item.includes("轨迹") && item.includes("请求归属")));
  assert.deepEqual(input, original);
});
test("a branch resolves subagent trajectories through their parent Session run", async () => {
  const { input, source } = branchFixture();
  const oldTime = source.messages[1]!.createdAt;
  const template = structuredClone(source.trajectory.details[0]!);
  const agentId = "subagent:child-source";
  source.subagents = [{
    id: "child-source", sessionId: source.session.id, parentTurnId: "run-source", finishedAt: oldTime,
    status: "completed",
  } as never];
  source.trajectory.index.agents.push({
    id: agentId, label: "Delegated child", parentId: `main:${source.session.id}`, parentRunId: "run-source",
  });
  const add = (id: string, fields: Partial<typeof template.entry>) => {
    const entry = { ...template.entry, id, agentId, timestamp: oldTime, runId: undefined,
      requestExecutionId: undefined, contextId: undefined, ...fields };
    (entry.timestamp ? source.trajectory.index.entries : source.trajectory.index.untimedEntries!).push(entry);
    source.trajectory.details.push({ ...structuredClone(template), entry });
  };
  source.trajectory.index.untimedEntries = [];
  add("child-journal", { runId: "child-agent-run", requestExecutionId: "child-source", contextId: "child-context" });
  add("child-input", { runId: "child-agent-run", contextId: "child-context", timestamp: null });
  add("child-after", { runId: "child-agent-run", requestExecutionId: "child-source", contextId: "child-context",
    timestamp: new Date(Date.parse(oldTime) + 3_600_000).toISOString() });
  const original = structuredClone(input);
  const output = await buildConversationBranch(input, source.session.id, "fixture-answer", async () => { throw new Error("missing"); }, countExport);
  const copy = (output.records as Records).sessions[0]!;
  assert.deepEqual(copy.trajectory.details.map((row) => row.entry.id), ["input-source", "thinking-source",
    "child-journal", "child-input"]);
  assert.ok(!output.omissions?.some((item) => item.includes("请求归属")),
    "a resolvable subagent parent does not report an ownership omission");
  assert.deepEqual(input, original);
});

test("a branch discloses an unresolved subagent parent instead of dropping its trajectory silently", async () => {
  const { input, source } = branchFixture();
  const oldTime = source.messages[1]!.createdAt;
  const template = structuredClone(source.trajectory.details[0]!);
  const agentId = "subagent:orphan";
  // The agent is part of this branch's source set, but its trajectory index
  // parent edge names no Session Run in the package, so ownership is unresolved.
  source.subagents = [{ id: "orphan", sessionId: source.session.id, parentTurnId: "run-source",
    finishedAt: oldTime, status: "completed" } as never];
  source.trajectory.index.agents.push({
    id: agentId, label: "Orphaned child", parentId: `main:${source.session.id}`, parentRunId: "missing-parent-run",
  });
  const entry = { ...template.entry, id: "unknown-parent", agentId, timestamp: oldTime, runId: undefined,
    requestExecutionId: "orphan-execution", contextId: undefined };
  source.trajectory.index.entries.push(entry);
  source.trajectory.details.push({ ...structuredClone(template), entry });
  const output = await buildConversationBranch(input, source.session.id, "fixture-answer", async () => { throw new Error("missing"); }, countExport);
  const copy = (output.records as Records).sessions[0]!;
  assert.deepEqual(copy.trajectory.details.map((row) => row.entry.id), ["input-source", "thinking-source"]);
  assert.ok(output.omissions?.some((item) => item.includes("轨迹") && item.includes("请求归属")));
});

test("a branch of a split package carries its own details, not the source's members", async () => {
  // #1539 F1: `buildResearchPackageInput` returns split records (details: [], pointers)
  // plus the members. The branch prunes `trajectory.details`, so on a split input that
  // filter was a no-op and the package shipped the source's full members against a
  // pruned index — a package the import then refuses.
  const { input, source } = branchFixture();
  const records = input.records as Records;
  const split = splitTrajectoryMembers(records.sessions);
  const sourceDetails = split.records[0]!.trajectory.details.length;
  assert.equal(sourceDetails, 0, "the split layout leaves the pruning filter nothing to read");
  const splitInput: ExportInput = { ...input, records: { ...(input.records as object), sessions: split.records }, trajectoryMembers: split.members };

  const output = await buildConversationBranch(splitInput, source.session.id, "fixture-answer", async () => { throw new Error("missing"); }, countExport);
  const branch = output.records as Records;
  const copy = branch.sessions[0]!;
  const ids = new Set([...copy.trajectory.index.entries, ...(copy.trajectory.index.untimedEntries ?? [])].map((entry) => entry.id));
  assert.ok(ids.size > 0, "the branch keeps the selected prefix");
  assert.equal(copy.trajectory.details.length, 0, "the branch returns the split layout too");

  const members = output.trajectoryMembers ?? [];
  const rejoined = rejoinTrajectoryMembers(output.records, new Map(members.map((member) => [trajectoryMemberPath(member), member]))) as Records;
  const kept = rejoined.sessions[0]!.trajectory;
  assert.deepEqual(kept.details.map((detail) => detail.entry.id), ["input-source", "thinking-source"],
    "the members carry the branch's details, not the source's");
  assert.equal(kept.details.length, ids.size, "index and details agree, so the import validates");
  assert.ok(kept.details.every((detail) => ids.has(detail.entry.id)));
});