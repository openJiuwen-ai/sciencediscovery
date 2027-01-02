// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { BUILT_IN_SKILL_LIBRARY_ID } from "../../packages/schema/src/index.js";
import type {
  CommitSkillLibraryVersionRequest, CommitSkillLibraryVersionResult, PromptSkillLibraryRef, SessionRun,
  SkillLibrary, SkillLibraryUpdateProposal, SkillLibraryVersion,
} from "../../packages/schema/src/index.js";
import { discoverOwnedModelTool } from "../../services/api/src/http.fixture.js";
import { waitFor } from "../../services/api/src/native-artifact.fixture.js";
import { modelToolText } from "../helpers/swarm-model-result.fixture.js";
import { createTest } from "../support/tagged/compat.mjs";
import { swarmArtifactFixture } from "./swarm-runtime.fixture.js";
import { agentArtifactFixture } from "../helpers/agent-artifact-fixture.js";

import { currentTest } from "../support/tagged/context.mjs";
import { verifySwarmRuntime } from "../support/tagged/swarm.mjs";

const { test } = createTest(import.meta.url, { runtimeCaseTags: true,
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "status:external"],
});

const libraries = "/api/skill-libraries";
const proposals = "/api/skill-library-proposals";
const author = { kind: "user", name: "Laboratory reviewer" } as const;
type Operation = CommitSkillLibraryVersionRequest["operations"][number];
type Proposed = {
  id: string; libraryId: string; status: "pending"; nextTool?: string;
  conflicts: Array<{ code: string; message: string }>;
};
type Published = {
  conflicts: Array<{ code: string; message: string }>;
  publishedVersionId?: string;
  proposals: Array<Pick<SkillLibraryUpdateProposal, "id" | "publishedVersionId" | "status">>;
};
type ModelMessage = { role: string; tool_call_id?: string; content: string };
type ModelInvocation = { id: string; name: string; args: Record<string, unknown>; sent: boolean };

function procedure(prefix: string, instructions: string) {
  return { name: `${prefix}-${randomUUID().slice(0, 8)}`, description: "Calibration procedure for paired instrument readings.", instructions };
}

function packageOperation(skill: ReturnType<typeof procedure>, resource?: string): Operation {
  return {
    type: "upsert", package: { files: [
      { path: "SKILL.md", content: `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n${skill.instructions}\n` },
      ...(resource === undefined ? [] : [{ path: "references/readings.txt", content: resource }]),
    ] },
  };
}

const ref = (version: SkillLibraryVersion): PromptSkillLibraryRef => ({
  libraryId: version.libraryId, versionId: version.id, contentHash: version.contentHash,
});

async function json<T>(response: Response, status: number): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: TestContext) {
  const planned = new Map<string, ModelInvocation>();
  const receipts = new Map<string, ModelMessage>();
  const discovered = new WeakSet<object>();
  const selectedAgent = currentTest()?.entry.backend;
  if (!selectedAgent) await verifySwarmRuntime();
  const makeFixture = selectedAgent ? agentArtifactFixture : swarmArtifactFixture;
  const f = await makeFixture(t, {}, (request, response) => {
    if (!request.stream || !Array.isArray(request.messages)) return false;
    const messages = request.messages as ModelMessage[];
    const userMessage = messages.findLast(message => message.role === "user")?.content;
    const pending = [...planned].find(([prompt]) => typeof userMessage === "string" && userMessage.includes(prompt));
    if (!pending) return false;
    const [, invocation] = pending;
    const receipt = messages.findLast(message => message.role === "tool" && message.tool_call_id === invocation.id);
    if (receipt) receipts.set(invocation.id, receipt);
    if (invocation.sent) return false;
    const reply = (id: string, name: string, arguments_: Record<string, unknown>) => {
      const call = { id, index: 0, type: "function", function: { name, arguments: JSON.stringify(arguments_) } };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: null }] })}\n\n`
        + `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
      return true;
    };
    // `propose_skill_library_update` and `publish_skill_library_update` stay
    // deferred: one `tool_search select:<name>` turn promotes the planned tool,
    // and only the promoted call marks the invocation sent.
    const discovery = discoverOwnedModelTool(request, { name: invocation.name }, discovered);
    if (discovery) return reply(`${invocation.id}-discovery`, discovery.name, discovery.arguments);
    const offered = request.tools as Array<{ function?: { name?: string } }> | undefined;
    if (!offered?.some(tool => tool.function?.name === invocation.name)) return false;
    invocation.sent = true;
    return reply(invocation.id, invocation.name, invocation.args);
  });
  const configureSession = async (id: string) => {
    const session = `/api/sessions/${id}`;
    await json(await f.api.json(session, { approvalMode: "always_allow" }, "PATCH"), 200);
    await json(await f.api.json(session, { enabledSkillIds: [], skillSelectionMode: "selected" }, "PATCH"), 200);
  };
  await configureSession(f.sessionId);
  const sibling = async () => {
    const created = await json<{ id: string }>(await f.api.json(`/api/projects/${f.project.id}/sessions`, {
      title: "Independent laboratory reviewer",
    }, "POST"), 201);
    await configureSession(created.id);
    return created.id;
  };
  const create = async (id: string) => json<SkillLibrary>(await f.api.json(libraries, { id, name: id }, "POST"), 201);
  const commit = async (id: string, operations: Operation[], baseVersionId?: string) => {
    const result = await json<CommitSkillLibraryVersionResult>(await f.api.json(`${libraries}/${id}/versions`, {
      author, operations, baseVersionId,
    }, "POST"), 201);
    assert.ok(result.version);
    return result.version;
  };
  const versions = async (id: string) => json<SkillLibraryVersion[]>(await f.api.request(`${libraries}/${id}/versions`), 200);
  const pending = async (libraryId: string) => json<SkillLibraryUpdateProposal[]>(
    await f.api.request(`${proposals}?${new URLSearchParams({ libraryId })}`), 200,
  );
  const runTool = async (tool: string, args: Record<string, unknown>, refs?: PromptSkillLibraryRef[], sessionId = f.sessionId) => {
    const session = `/api/sessions/${sessionId}`;
    const id = `library-call-${randomUUID()}`;
    const prompt = `Check the calibration procedure for paired instrument readings. Trial ${id}.`;
    const invocation = { id, name: tool, args, sent: false };
    planned.set(prompt, invocation);
    const run = await json<SessionRun>(await f.api.json(`${session}/runs`, {
      content: prompt,
      ...(refs ? { skillLibraryRefs: refs } : {}),
    }, "POST"), 201);
    const finalized = await waitFor(() => f.api.request(`${session}/runs/${run.id}`).then(response => json<SessionRun>(response, 200)),
      row => !["queued", "running", "blocked"].includes(row.status), 30_000);
    assert.equal(finalized.status, "completed", JSON.stringify(finalized));
    const feedback = receipts.get(id);
    planned.delete(prompt);
    receipts.delete(id);
    assert.ok(feedback, `No SDK model receipt for ${tool} (${id}); tool dispatched: ${invocation.sent}`);
    return { run: finalized, text: await modelToolText(feedback.content) };
  };
  const proposeRaw = (libraryId: string, operations: unknown[], more: Record<string, unknown> = {}) => runTool("propose_skill_library_update", {
    libraryId, operations, rationale: "Retain the reproducible calibration procedure", ...more,
  });
  const propose = async (...params: Parameters<typeof proposeRaw>) => JSON.parse((await proposeRaw(...params)).text) as Proposed;
  const publishRaw = (proposalIds: string[], sessionId?: string) => runTool("publish_skill_library_update", { proposalIds }, undefined, sessionId);
  const publish = async (proposalIds: string[], sessionId?: string) => JSON.parse((await publishRaw(proposalIds, sessionId)).text) as Published;
  return { ...f, create, commit, versions, pending, sibling, runTool, proposeRaw, propose, publishRaw, publish };
}

test("an SDK-authored structured skill stays a dry-run draft with durable session and run origins", { tags: ["agent:required"] }, async t => {
  const f = await setup(t);
  const library = await f.create("draft-lab");
  const skill = procedure("draft", "Record the paired reading β before adjusting the instrument.");
  const authored = await f.proposeRaw(library.id, [{ type: "upsert_skill", skill }], { sourceRefs: [{ kind: "session", id: f.sessionId }] });
  const receipt = JSON.parse(authored.text) as Proposed;
  assert.equal(receipt.status, "pending");
  assert.equal(receipt.nextTool, "publish_skill_library_update");
  assert.deepEqual(await f.versions(library.id), []);
  await f.api.stop();
  await f.api.start();
  const draft = (await f.pending(library.id)).find(row => row.id === receipt.id);
  assert.ok(draft);
  assert.equal(draft.request.dryRun, true);
  assert.equal(draft.request.author.kind, "self-evolution");
  assert.deepEqual(draft.sourceRefs.filter(row => row.kind === "session"), [{ kind: "session", id: f.sessionId }]);
  assert.ok(draft.sourceRefs.some(row => row.kind === "run" && row.id === authored.run.id));
  assert.ok(draft.sourceRefs.some(row => row.kind === "tool-call" && row.id.length > 0));
});

test("a Swarm proposal against a stale library base returns a conflict without suggesting publication", { tags: ["agent:required"] }, async t => {
  const f = await setup(t);
  const library = await f.create("moving-lab");
  const first = await f.commit(library.id, [packageOperation(procedure("initial", "Read before warming."))]);
  const second = await f.commit(library.id, [packageOperation(procedure("current", "Record the warmed reading."))], first.id);
  const attempted = await f.propose(library.id, [{ type: "upsert_skill", skill: procedure("stale", "Use the stale draft.") }], { baseVersionId: first.id });
  assert.equal(attempted.status, "pending");
  assert.match(attempted.conflicts[0]?.message ?? "", /does not match head/u);
  assert.equal(attempted.nextTool, undefined);
  const versions = await f.versions(library.id);
  assert.equal(versions.length, 2);
  assert.ok(versions.some(version => version.id === second.id));
});

test("a real Swarm tool cannot create a proposal in the built-in skill library", { tags: ["agent:required"] }, async t => {
  const f = await setup(t);
  const before = await f.pending(BUILT_IN_SKILL_LIBRARY_ID);
  const skill = procedure("builtin-rejection", "Unpublished notebook entry.");
  const result = await f.proposeRaw(BUILT_IN_SKILL_LIBRARY_ID, [{ type: "upsert_skill", skill }]);
  assert.match(result.text, /Built-in skill libraries are read-only/u);
  assert.deepEqual(await f.pending(BUILT_IN_SKILL_LIBRARY_ID), before);
});

test("replaying a Swarm Skill Library publication after restart reuses its receipt without adding a version", { tags: ["agent:required"] }, async t => {
  const f = await setup(t);
  const library = await f.create("replay-lab");
  const proposal = await f.propose(library.id, [{ type: "upsert_skill", skill: procedure("replay", "Keep the successful zero check.") }]);
  const first = await f.publish([proposal.id]);
  assert.ok(first.publishedVersionId);
  await f.api.stop();
  await f.api.start();
  const retried = await f.publish([proposal.id, proposal.id]);
  assert.equal(retried.publishedVersionId, undefined);
  assert.deepEqual(retried.proposals, first.proposals);
  assert.deepEqual((await f.versions(library.id)).map(version => version.id), [first.publishedVersionId]);
});

test("a mixed Swarm publication preserves the older published receipt and records only the new proposal in the next version", { tags: ["agent:required"] }, async t => {
  const f = await setup(t);
  const library = await f.create("incremental-lab");
  const a = await f.propose(library.id, [{ type: "upsert_skill", skill: procedure("accepted", "First pass verified.") }]);
  const first = await f.publish([a.id]);
  const b = await f.propose(library.id, [{ type: "upsert_skill", skill: procedure("incremental", "Second pass verified.") }]);
  const mixed = await f.publish([a.id, b.id]);
  assert.ok(mixed.publishedVersionId);
  assert.notEqual(mixed.publishedVersionId, first.publishedVersionId);
  assert.deepEqual(mixed.proposals.map(row => row.publishedVersionId), [first.publishedVersionId, mixed.publishedVersionId]);
  const versions = await f.versions(library.id);
  assert.equal(versions.length, 2);
  const newest = versions.find(row => row.id === mixed.publishedVersionId);
  assert.equal(newest?.parentVersionId, first.publishedVersionId);
  assert.deepEqual(newest?.evaluation?.proposalIds, [b.id]);
});

test("Swarm rejects cross-library batch publication while leaving each proposal pending for its own library", { tags: ["agent:required"] }, async t => {
  const f = await setup(t);
  const first = await f.create("mixed-left-lab");
  const second = await f.create("mixed-right-lab");
  const a = await f.propose(first.id, [{ type: "upsert_skill", skill: procedure("first-team", "Use the first reference.") }]);
  const b = await f.propose(second.id, [{ type: "upsert_skill", skill: procedure("second-team", "Use the second reference.") }]);
  assert.match((await f.publishRaw([a.id, b.id])).text, /must belong to the same library/u);
  assert.deepEqual(await f.versions(first.id), []);
  assert.deepEqual(await f.versions(second.id), []);
  assert.equal((await f.pending(first.id))[0]?.status, "pending");
  assert.equal((await f.pending(second.id))[0]?.status, "pending");
});

test("an explicitly rejected Skill Library draft blocks the whole Swarm publication while its pending peer remains publishable", { tags: ["agent:required"] }, async t => {
  const f = await setup(t);
  const library = await f.create("review-lab");
  const a = await f.propose(library.id, [{ type: "upsert_skill", skill: procedure("rejected", "Unconfirmed curve.") }]);
  const b = await f.propose(library.id, [{ type: "upsert_skill", skill: procedure("retained", "Confirmed curve.") }]);
  const rejected = await json<SkillLibraryUpdateProposal>(await f.api.json(`${proposals}/${a.id}/reject`, {}, "POST"), 200);
  assert.equal(rejected.status, "rejected");
  const attempted = await f.publishRaw([b.id, a.id]);
  assert.ok(attempted.text.includes(a.id), attempted.text);
  assert.match(attempted.text, /is rejected/u);
  assert.deepEqual(await f.versions(library.id), []);
  const corrected = await f.publish([b.id]);
  assert.equal(corrected.proposals[0]?.status, "published");
  assert.equal((await f.pending(library.id)).find(row => row.id === a.id)?.status, "rejected");
});

test("two Swarm reviewers publishing the same pending proposal converge on one immutable version", { tags: ["agent:required"] }, async t => {
  const f = await setup(t);
  const library = await f.create("simultaneous-review-lab");
  const other = await f.sibling();
  const proposal = await f.propose(library.id, [{ type: "upsert_skill", skill: procedure("shared-review", "Reproduce the check.") }]);
  const results = await Promise.all([f.publish([proposal.id]), f.publish([proposal.id], other)]);
  const versions = await f.versions(library.id);
  assert.equal(versions.length, 1);
  const version = versions[0]!;
  assert.deepEqual(results.flatMap(row => row.publishedVersionId ? [row.publishedVersionId] : []), [version.id]);
  assert.ok(results.every(row => row.proposals.length === 1 && row.proposals[0]?.publishedVersionId === version.id));
  assert.deepEqual(version.evaluation?.proposalIds, [proposal.id]);
});

test("concurrent Swarm reviewers publishing different proposals retain both edits in one linear Skill Library history", { tags: ["agent:required"] }, async t => {
  const f = await setup(t);
  const library = await f.create("independent-review-lab");
  const other = await f.sibling();
  const first = procedure("left-review", "Verify the left control.");
  const second = procedure("right-review", "Verify the right control.");
  const a = await f.propose(library.id, [{ type: "upsert_skill", skill: first }]);
  const b = await f.propose(library.id, [{ type: "upsert_skill", skill: second }]);
  const receipts = await Promise.all([f.publish([a.id]), f.publish([b.id], other)]);
  assert.notEqual(receipts[0]?.publishedVersionId, receipts[1]?.publishedVersionId);
  const versions = await f.versions(library.id);
  assert.equal(versions.length, 2);
  const parent = versions.find(row => row.parentVersionId === undefined);
  const child = versions.find(row => row.parentVersionId === parent?.id);
  assert.ok(parent && child);
  assert.equal(parent.skills.length, 1);
  assert.deepEqual(child.skills.map(row => row.id).sort(), [first.name, second.name].sort());
  assert.deepEqual(new Set(versions.flatMap(row => (row.evaluation?.proposalIds ?? []) as string[])), new Set([a.id, b.id]));
});

test("Swarm detects two pending edits to one skill during a combined publish and keeps both proposals uncommitted", { tags: ["agent:required"] }, async t => {
  const f = await setup(t);
  const library = await f.create("conflicting-revisions-lab");
  const first = procedure("conflicting-edit", "Use the original marked reference.");
  const second = { ...first, instructions: "Use the corrected marked reference." };
  const a = await f.propose(library.id, [{ type: "upsert_skill", skill: first }]);
  const b = await f.propose(library.id, [{ type: "upsert_skill", skill: second }]);
  const combined = await f.publish([a.id, b.id]);
  assert.deepEqual(combined.conflicts.map(row => row.code), ["DUPLICATE_OPERATION"]);
  assert.equal(combined.publishedVersionId, undefined);
  assert.deepEqual(await f.versions(library.id), []);
  assert.deepEqual(new Set((await f.pending(library.id)).map(row => row.status)), new Set(["pending"]));
  const corrected = await f.publish([b.id]);
  assert.equal(corrected.proposals[0]?.status, "published");
  assert.equal((await f.versions(library.id)).length, 1);
});

test("a Swarm draft reports deletion of an absent skill and leaves the existing version intact", { tags: ["agent:required"] }, async t => {
  const f = await setup(t);
  const library = await f.create("missing-deletion-lab");
  const retained = procedure("retained-observation", "Read the paired observation.");
  const existing = await f.commit(library.id, [packageOperation(retained)]);
  const removed = "absent-observation";
  const draft = await f.propose(library.id, [{ type: "delete", skillId: removed }], { baseVersionId: existing.id });
  assert.deepEqual(draft.conflicts.map(row => row.code), ["DELETE_MISSING_SKILL"]);
  assert.equal(draft.nextTool, undefined);
  assert.deepEqual((await f.versions(library.id)).map(row => row.id), [existing.id]);
  assert.equal((await f.pending(library.id)).find(row => row.id === draft.id)?.result.conflicts[0]?.skillId, removed);
});

test("a Swarm publish request containing an unknown draft ID leaves its valid peer pending and can be corrected", { tags: ["agent:required"] }, async t => {
  const f = await setup(t);
  const library = await f.create("unknown-draft-lab");
  const draft = await f.propose(library.id, [{ type: "upsert_skill", skill: procedure("valid-draft", "Record the baseline.") }]);
  const unknown = randomUUID();
  const rejected = await f.publishRaw([draft.id, unknown]);
  assert.ok(rejected.text.includes(`proposal not found: ${unknown}`), rejected.text);
  assert.deepEqual(await f.versions(library.id), []);
  assert.equal((await f.pending(library.id)).find(row => row.id === draft.id)?.status, "pending");
  const corrected = await f.publish([draft.id]);
  assert.equal(corrected.proposals[0]?.status, "published");
  assert.deepEqual((await f.versions(library.id)).map(row => row.id), [corrected.publishedVersionId]);
});

test("a Swarm publish request containing only blank identifiers is refused without moving the pending draft", { tags: ["agent:required"] }, async t => {
  const f = await setup(t);
  const library = await f.create("blank-draft-lab");
  const draft = await f.propose(library.id, [{ type: "upsert_skill", skill: procedure("awaiting-review", "Confirm the zero reading.") }]);
  const rejected = await f.publishRaw(["  ", "\t"]);
  assert.match(rejected.text, /At least one skill library update proposal is required/u);
  assert.deepEqual(await f.versions(library.id), []);
  assert.equal((await f.pending(library.id)).find(row => row.id === draft.id)?.status, "pending");
});

test("a published Swarm proposal cannot be rejected through the user review route", { tags: ["agent:required"] }, async t => {
  const f = await setup(t);
  const library = await f.create("published-review-lab");
  const draft = await f.propose(library.id, [{ type: "upsert_skill", skill: procedure("reviewed-reference", "Use the approved reference.") }]);
  const published = await f.publish([draft.id]);
  const rejected = await f.api.json(`${proposals}/${draft.id}/reject`, {}, "POST");
  assert.equal(rejected.status, 400);
  assert.match(await rejected.text(), /Published skill library update proposals cannot be rejected/u);
  await f.api.stop();
  await f.api.start();
  const durable = (await f.pending(library.id)).find(row => row.id === draft.id);
  assert.equal(durable?.status, "published");
  assert.equal(durable?.publishedVersionId, published.publishedVersionId);
  assert.deepEqual((await f.versions(library.id)).map(row => row.id), [published.publishedVersionId]);
});

test("Swarm can propose an update with additional reference kinds without duplicating identical evidence links", { tags: ["agent:required"] }, async t => {
  const f = await setup(t);
  const library = await f.create("evidence-draft-lab");
  const artifact = { kind: "artifact", id: "owned-reference-measurement" };
  const authored = await f.proposeRaw(library.id, [{ type: "upsert_skill", skill: procedure("evidence-linked", "Compare the reference measurement.") }], {
    sourceRefs: [artifact, artifact, { kind: "session", id: f.sessionId }],
  });
  const returned = JSON.parse(authored.text) as Proposed;
  const stored = (await f.pending(library.id)).find(row => row.id === returned.id);
  assert.ok(stored);
  assert.deepEqual(stored.sourceRefs.filter(row => row.kind === "artifact"), [artifact]);
  assert.deepEqual(stored.sourceRefs.filter(row => row.kind === "session"), [{ kind: "session", id: f.sessionId }]);
  assert.deepEqual(stored.sourceRefs.filter(row => row.kind === "run"), [{ kind: "run", id: authored.run.id }]);
  assert.deepEqual(await f.versions(library.id), []);
});

test("blank Swarm proposal rationale is refused before a draft is stored, and the corrected rationale is trimmed", { tags: ["agent:required"] }, async t => {
  const f = await setup(t);
  const library = await f.create("draft-rationale-lab");
  const operations = [{ type: "upsert_skill", skill: procedure("rationale-reference", "Record the provenance.") }];
  const rejected = await f.proposeRaw(library.id, operations, { rationale: " \t " });
  assert.match(rejected.text, /requires rationale/u);
  assert.deepEqual(await f.pending(library.id), []);
  const corrected = await f.propose(library.id, operations, { rationale: "  Confirm the paired calibration.  " });
  const saved = (await f.pending(library.id)).find(row => row.id === corrected.id);
  assert.equal(saved?.rationale, "Confirm the paired calibration.");
  assert.deepEqual(await f.versions(library.id), []);
});

test("Swarm publishes a draft on top of an intervening version while retaining the independently added skill", { tags: ["agent:required"] }, async t => {
  const f = await setup(t);
  const library = await f.create("draft-on-new-head-lab");
  const primary = procedure("primary-reading", "Record the initial measurement.");
  const independent = procedure("independent-reading", "Measure the blank independently.");
  const proposed = procedure("proposed-reading", "Compare the instrument at its lower limit.");
  const first = await f.commit(library.id, [packageOperation(primary)]);
  const draft = await f.propose(library.id, [{ type: "upsert_skill", skill: proposed }], { baseVersionId: first.id });
  const second = await f.commit(library.id, [packageOperation(independent)], first.id);
  const receipt = await f.publish([draft.id]);
  const committed = (await f.versions(library.id)).find(row => row.id === receipt.publishedVersionId);
  assert.equal(committed?.parentVersionId, second.id);
  assert.deepEqual(committed?.skills.map(row => row.id).sort(), [primary.name, independent.name, proposed.name].sort());
  assert.equal((await f.pending(library.id)).find(row => row.id === draft.id)?.baseVersionId, first.id);
});

test("Swarm publishes two pending Skill Library proposals into one immutable version and loads the accepted bytes", { tags: ["swarm:required"] }, async t => {
  const f = await setup(t);
  const library = await f.create("batch-lab");
  const first = procedure("calibration-alpha", "Readings approved independently.");
  const second = procedure("calibration-beta", "Use the reference to report instrumental drift.");
  const note = "Beta calibration result: 0.45 mV.";
  const a = await f.propose(library.id, [{ type: "upsert_skill", skill: first }]);
  const b = await f.propose(library.id, [packageOperation(second, note)]);
  const result = await f.publish([a.id, b.id]);
  assert.deepEqual(result.conflicts, []);
  const [version] = await f.versions(library.id);
  assert.ok(version);
  assert.equal(version.id, result.publishedVersionId);
  assert.equal((await f.versions(library.id)).length, 1);
  assert.deepEqual(result.proposals, [a, b].map(row => ({ id: row.id, status: "published", publishedVersionId: version.id })));
  const fetched = await f.runTool("skill_tool", { skill_name: second.name, relative_file_path: "references/readings.txt" }, [ref(version)]);
  assert.match(fetched.text, /Beta calibration result: 0\.45 mV\./u);
  assert.deepEqual(fetched.run.skillLibraryRefs, [ref(version)]);
});

test("a pinned Skill Library reference loads historical resource bytes through Swarm after the head advances", { tags: ["swarm:required"] }, async t => {
  const f = await setup(t);
  const library = await f.create("history-lab");
  const skill = procedure("historical", "Read the reference for paired instrument readings.");
  const first = await f.commit(library.id, [packageOperation(skill, "Historical measurement: 0.25 V.")]);
  const second = await f.commit(library.id, [packageOperation(skill, "Current measurement: 0.80 V.")], first.id);
  const args = { skill_name: skill.name, relative_file_path: "references/readings.txt" };
  const original = await f.runTool("skill_tool", args, [ref(first)]);
  assert.match(original.text, /Historical measurement: 0\.25 V\./u);
  assert.deepEqual(original.run.skillLibraryRefs, [ref(first)]);
  const latest = await f.runTool("skill_tool", args, [ref(second)]);
  assert.match(latest.text, /Current measurement: 0\.80 V\./u);
  assert.deepEqual(latest.run.skillLibraryRefs, [ref(second)]);
});

test("a Swarm-published skill deletion removes the current listing while a pinned historical resource remains readable", { tags: ["swarm:required"] }, async t => {
  const f = await setup(t);
  const library = await f.create("retired-procedures-lab");
  const skill = procedure("retired-control", "Read the paired instrument reference.");
  const retired = "Archived zero reference: 0.12 V.";
  const prior = await f.commit(library.id, [packageOperation(skill, retired)]);
  const draft = await f.propose(library.id, [{ type: "delete", skillId: skill.name }]);
  const receipt = await f.publish([draft.id]);
  const current = (await f.versions(library.id)).find(version => version.id === receipt.publishedVersionId);
  assert.equal(current?.parentVersionId, prior.id);
  assert.deepEqual(current?.skills, []);
  const response = await f.runTool("skill_tool", { skill_name: skill.name, relative_file_path: "references/readings.txt" }, [ref(prior)]);
  assert.ok(response.text.includes(retired), response.text);
  assert.deepEqual(response.run.skillLibraryRefs, [ref(prior)]);
});
