// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Subagent, SessionRun, ScientificArtifactVersion } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { ownedHttp } from "./http.fixture.js";
import { agentApiFixture } from "../../../test/helpers/agent-api-fixture.js";
import { runnerReviewFixture, waitRunnerReview } from "./runner-review.fixture.js";
const createAgentApi = (ctx: Parameters<typeof agentApiFixture>[0], overrides?: Parameters<typeof agentApiFixture>[2]) =>
  agentApiFixture(ctx, { model: "owned-review-model", token: "owned-review-token" }, overrides);
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "model:mock", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap"] });

test("R2-REV-004 two formal Native source runs retain independent child Brief requirements and a cancelled owner cannot borrow the Session fallback", { timeout: 180_000 }, async context => {
  const f = await runnerReviewFixture(context, { createApi: createAgentApi }); await f.configure(f.sessionId, "quick");
  const turns = new Map<string, number>(); let heldCancelledChild = false, abortedCancelledChild = false;
  const modelRoles: string[] = [];
  const discoveryAttempted = new Set<string>();
  const model = await ownedHttp(async (request, response) => {
    assert.equal(request.headers.authorization, "Bearer owned-source-brief-token");
    let input = ""; for await (const chunk of request) input += chunk;
    const body = JSON.parse(input) as { stream?: boolean; messages: Array<{ role: string; content?: unknown }>; tools?: Array<{ function?: { name?: string } }> };
    if (body.stream === false) { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: '{"title":"Owned Brief scope"}' }, finish_reason: "stop" }] })); return; }
    const offeredTools = new Set((body.tools ?? []).flatMap(tool => tool.function?.name ? [tool.function.name] : []));
    const prompt = body.messages.filter(message => message.role === "user").map(message => typeof message.content === "string" ? message.content : JSON.stringify(message.content))
      .findLast(text => /OWNED_(?:CHILD_SCOPE|SOURCE_RUN)_[AB]/u.test(text) && !text.trim().startsWith("<runtime_context_data")) ?? "No owned task marker";
    const role = prompt.includes("OWNED_CHILD_SCOPE_A") ? "child-a" : prompt.includes("OWNED_CHILD_SCOPE_B") ? "child-b"
      : prompt.includes("OWNED_SOURCE_RUN_A") ? "parent-a" : prompt.includes("OWNED_SOURCE_RUN_B") ? "parent-b" : "unknown";
    assert.notEqual(role, "unknown", prompt); modelRoles.push(role);
    const turn = turns.get(role) ?? 0;
    const brief = (goal: string, outputRequirements: string[]) => ({ goal, outputRequirements, constraints: ["Use only the owned Runner and existing files"], collaborationRules: ["Publish the report Artifact before returning"], version: 1 });
    let tool: { name: string; arguments: Record<string, unknown> } | undefined;
    let discoveryTurn = false;
    if (role === "parent-a" && turn === 0) tool = { name: "task", arguments: { description: "owned live Brief A", prompt: "OWNED_CHILD_SCOPE_A generate the owned report", brief: brief("OWNED_CHILD_SCOPE_A", ["report-a.md", "missing-a.csv"]), max_turns: 8, timeout_seconds: 60 } };
    if (role === "parent-b" && turn === 0) tool = { name: "task", arguments: { description: "owned cancelled Brief B", prompt: "OWNED_CHILD_SCOPE_B generate the owned report before waiting", brief: brief("OWNED_CHILD_SCOPE_B", ["cancelled-only.csv"]), max_turns: 8, timeout_seconds: 60 } };
    if (role === "child-a" || role === "child-b") {
      const suffix = role === "child-a" ? "a" : "b", name = `report-${suffix}.md`;
      if (turn === 0) tool = { name: "run_shell", arguments: { command: `printf '%s' '# Owned child report\nA preliminary observation for the owning source Run.\n' > ${name}; printf '%s' 'owned-child-${suffix}-executed'` } };
      if (turn === 1) {
        if (!offeredTools.has("declare_artifact")) {
          assert.ok(!discoveryAttempted.has(role), `${role} still has no declare_artifact after discovery`);
          assert.ok(offeredTools.has("tool_search"), `${role} needs tool_search to discover declare_artifact`);
          discoveryAttempted.add(role);
          tool = { name: "tool_search", arguments: { query: "select:declare_artifact" } };
          discoveryTurn = true;
        } else {
          tool = { name: "declare_artifact", arguments: { path: name, name } };
        }
      }
      if (role === "child-b" && turn === 2) {
        heldCancelledChild = true;
        response.on("close", () => { if (!response.writableEnded) abortedCancelledChild = true; });
        return;
      }
    }
    if (!discoveryTurn) turns.set(role, turn + 1);
    const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: randomUUID(), type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] }
      : { role: "assistant", content: "The owned child report is declared; this source Run has no further work." };
    response.setHeader("content-type", "text/event-stream");
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  }); context.after(model.close);
  const graph = await ownedHttp(async (request, response) => {
    let input = ""; for await (const chunk of request) input += chunk;
    const body = input ? JSON.parse(input) as { node_id?: string } : {};
    response.setHeader("content-type", "application/json");
    if (request.url === "/health") { response.end('{"status":"healthy","backend":"local"}'); return; }
    if (request.url === "/trace/provenance" && body.node_id) {
      const version = (await f.versions(body.node_id)).at(-1);
      if (version) { response.end(JSON.stringify({ broken: false, truncated: false, start_node: { id: `${version.artifactId}#v${version.version}`, label: "Artifact", content_hash: version.content.hash },
        chain: [{ hop: 1, is_terminal: true, via_edge: "produced_for", node: { id: "owned-source-brief-goal", label: "ResearchGoal", excerpt: "Publish the reports of each source Run" } }] })); return; }
    }
    response.end('{"ok":true,"nodes":[],"edges":[],"hits":[],"total":0,"truncated":false}');
  }); context.after(graph.close);
  await f.api.stop(); f.api.config.memoryGraph.url = graph.url; await f.api.start();
  const profileResponse = await f.api.json("/api/models", { name: "owned source Run Brief protocol", model: "owned-scope-model", apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: "owned-source-brief-token", baseUrl: model.url + "/v1" }, "POST"); assert.equal(profileResponse.status, 201);
  const profile = await profileResponse.json() as { id: string };
  assert.equal((await f.api.json("/api/settings", { modelId: profile.id })).status, 200);
  assert.equal((await f.api.json(`/api/sessions/${f.sessionId}/settings`, { modelId: profile.id })).status, 200);
  const subagents = async () => await (await f.api.request(`/api/sessions/${f.sessionId}/subagents`)).json() as Subagent[];
  const start = async (content: string) => {
    const response = await f.api.json(`/api/sessions/${f.sessionId}/runs`, { content }, "POST"); assert.equal(response.status, 201); return await response.json() as SessionRun;
  };
  const settle = async (run: SessionRun) => {
    const terminal = await waitRunnerReview(async () => await (await f.api.request(`/api/sessions/${f.sessionId}/runs/${run.id}`)).json() as SessionRun, value => !["queued", "running"].includes(value.status), "formal source Run completes");
    assert.equal(terminal.status, "completed", JSON.stringify(terminal)); return terminal;
  };
  const runA = await start("OWNED_SOURCE_RUN_A delegate the owned live Brief task."); await settle(runA);
  const childA = (await subagents()).find(child => child.parentTurnId === runA.id); assert.ok(childA); assert.equal(childA.status, "completed");
  const runB = await start("OWNED_SOURCE_RUN_B delegate the owned task that waits after publishing.");
  const childB = await waitRunnerReview(async () => (await subagents()).find(child => child.parentTurnId === runB.id), child => Boolean(child && child.status === "running" && heldCancelledChild), "actual child B publishes before its held model response"); assert.ok(childB);
  assert.equal((await f.api.json(`/api/sessions/${f.sessionId}/subagents/${childB.id}/stop`, {}, "POST")).status, 200);
  await settle(runB);
  const stopped = (await subagents()).find(child => child.id === childB.id); assert.equal(stopped?.status, "cancelled");
  await waitRunnerReview(async () => abortedCancelledChild, Boolean, "real child model transport aborts");
  const artifacts = await f.artifacts();
  const artifactA = artifacts.find(artifact => artifact.logicalName === "report-a.md"), artifactB = artifacts.find(artifact => artifact.logicalName === "report-b.md"); assert.ok(artifactA); assert.ok(artifactB);
  const versionA = (await f.versions(artifactA.id)).at(-1)!, versionB = (await f.versions(artifactB.id)).at(-1)!;
  assert.equal(versionA.turnId, childA.id); assert.equal(versionB.turnId, childB.id); assert.notEqual(versionA.turnId, runA.id); assert.notEqual(versionB.turnId, runB.id);
  const executionRuns = await f.executions();
  for (const version of [versionA, versionB]) { assert.ok(version.executionRunIds.length); assert.ok(executionRuns.some(run => version.executionRunIds.includes(run.id) && run.status === "succeeded")); }
  const task = await f.review(); assert.deepEqual(task.artifactVersionIds.slice().sort(), [versionA.id, versionB.id].sort());
  const reviews = await f.reviews(), reviewA = reviews.find(review => review.artifactVersionId === versionA.id), reviewB = reviews.find(review => review.artifactVersionId === versionB.id); assert.ok(reviewA); assert.ok(reviewB);
  assert.equal(reviewA.decision, "REVISE_AND_RETRY"); assert.equal(reviewA.completeness?.status, "incomplete"); assert.equal(reviewA.completeness.source, "brief"); assert.equal(reviewA.completeness.scope, "run");
  assert.deepEqual(reviewA.completeness.required.map(item => ({ path: item.path, state: item.state })).sort((left, right) => left.path.localeCompare(right.path)), [{ path: "missing-a.csv", state: "missing" }, { path: "report-a.md", state: "present" }]);
  assert.ok(reviewA.findings.some(finding => finding.code === "DELIVERABLE_MISSING" && finding.message.includes("missing-a.csv")));
  assert.ok(!JSON.stringify(reviewA.completeness).includes("cancelled-only.csv"));
  assert.deepEqual(reviewB.completeness, { required: [], source: "none", status: "unconfirmed" }, "a run with its own cancelled child cannot borrow the live child's Session-wide fallback or the batch union");
  assert.ok(!reviewB.findings.some(finding => finding.code === "DELIVERABLE_MISSING")); assert.ok(!reviewB.checks?.includes("completeness"));
  const feedback = (await f.feedback()).find(item => item.taskId === task.id); assert.ok(feedback); assert.deepEqual(feedback.reviewIds.slice().sort(), [reviewA.id, reviewB.id].sort());
  assert.ok(modelRoles.includes("child-a") && modelRoles.includes("child-b"));
  await f.api.stop(); await f.api.start(); assert.deepEqual(await f.reviews(), reviews);
  assert.equal((await subagents()).find(child => child.id === childA.id)?.parentTurnId, runA.id); assert.equal((await subagents()).find(child => child.id === childB.id)?.status, "cancelled");
  assert.deepEqual((await f.feedback()).find(item => item.id === feedback.id), feedback);
});
