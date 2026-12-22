// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { ArtifactReviewRun, ScientificArtifact, ScientificArtifactVersion, ExecutionRun, SessionRun, ReviewerAuditTask, ReviewFeedback } from "@sciencediscovery/schema";
import { startRunnerServer } from "@sciencediscovery/runner/server";
import { apiFixture, discoverOwnedModelTool, ownedHttp } from "./http.fixture.js";

export async function waitRunnerReview<T>(read: () => Promise<T>, accepts: (value: T) => boolean, description: string) {
  const deadline = Date.now() + 30_000;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (accepts(last)) {
      return last;
    }
    await new Promise(done => setTimeout(done, 30));
  }
  throw new Error(`${description}: ${JSON.stringify(last)}`);
}
const shellQuote = (text: string) => `'${text.replace(/'/g, `'"'"'`)}'`;
interface IssuedLocator { id: string; locator: { field?: string; outputPath?: string }; excerpt: string }

export async function runnerReviewFixture(context: { after(callback: () => Promise<unknown>): void }, options: { createApi?: typeof apiFixture } = {}) {
  const token = "owned-review-runner";
  let runner: Server | undefined;
  context.after(async () => {
    const owned = runner;
    if (owned) {
      owned.closeAllConnections();
      await new Promise<void>(done => owned.close(() => done()));
    }
  });
  const planned: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const discoveryAttempts = new WeakSet<object>();
  const control = { mode: "all" as "all" | "data-only" | "forged" };
  const semanticCalls: Array<{ mode: string; issued: IssuedLocator[]; returned: string[]; prompt: string }> = [];
  const modelCalls: Array<Record<string, unknown>> = [];
  const model = await ownedHttp(async (request, response) => {
    assert.equal(request.headers.authorization, "Bearer owned-runner-review-model");
    let input = ""; for await (const chunk of request) input += chunk;
    const body = JSON.parse(input) as { stream?: boolean; messages?: Array<{ content?: unknown }> } & Record<string, unknown>;
    modelCalls.push(body);
    const prompt = (body.messages ?? []).map(message => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");
    const issuedText = /Issued E4 computation evidence:\s*(\[[^\n]+\])/u.exec(prompt)?.[1];
    let output: string;
    if (issuedText) {
      const issued = JSON.parse(issuedText) as IssuedLocator[];
      const returned = control.mode === "all" ? issued.map(item => item.id) : control.mode === "forged" ? ["locator:" + "f".repeat(64)]
        : issued.filter(item => item.locator.field !== "source_code" && item.locator.field !== "stdout").map(item => item.id);
      semanticCalls.push({ mode: control.mode, issued, returned, prompt });
      output = JSON.stringify({ computation: { assessment: "SUPPORTED", status: "COMPLETED", findings: [], locatorIds: returned, rationale: "Only the supplied immutable evidence was compared." } });
    } else output = JSON.stringify({ title: "Owned real Runner review", citation: { status: "COMPLETED", findings: [] }, computation: { status: "COMPLETED", findings: [] } });
    const queued = body.stream !== false && !issuedText ? planned[0] : undefined;
    const tool = queued ? discoverOwnedModelTool(body, queued, discoveryAttempts) ?? planned.shift() : undefined;
    const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: randomUUID(), type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] }
      : { role: "assistant", content: output };
    response.setHeader("content-type", body.stream === false ? "application/json" : "text/event-stream");
    if (body.stream === false) response.end(JSON.stringify({ choices: [{ message: delta, finish_reason: "stop" }] }));
    else response.end(`data: ${JSON.stringify({ id: "owned-runner-review", object: "chat.completion.chunk", model: "owned-review", choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  }); context.after(model.close);
  const versionsByArtifact = new Map<string, ScientificArtifactVersion>();
  const claimInputs: Array<{ cites_artifact_aliases: Record<string, string>; cites_artifact_versions: Record<string, number> }> = [];
  const graph = await ownedHttp(async (request, response) => {
    let bytes = ""; for await (const chunk of request) bytes += chunk;
    const body = bytes ? JSON.parse(bytes) as Record<string, unknown> : {};
    response.setHeader("content-type", "application/json");
    if (request.url === "/health") { response.end('{"status":"healthy","backend":"local"}'); return; }
    if (request.url === "/persist/claim") {
      const value = body as { cites_artifact_aliases: Record<string, string>; cites_artifact_versions: Record<string, number> };
      claimInputs.push(value);
      response.end(JSON.stringify({ status: "ok", claim_id: randomUUID(), chip_map: Object.fromEntries(Object.entries(value.cites_artifact_aliases).map(([alias, id]) =>
        [alias, { id, kind: "artifact", label: alias, version: value.cites_artifact_versions[alias] }])) })); return;
    }
    if (request.url === "/trace/provenance") {
      const version = versionsByArtifact.get(String(body.node_id));
      if (version) { response.end(JSON.stringify({ broken: false, truncated: false, start_node: { id: `${version.artifactId}#v${version.version}`, label: "Artifact", content_hash: version.content.hash },
        chain: [{ hop: 1, is_terminal: true, via_edge: "produced_for", node: { id: "owned-runner-goal", label: "ResearchGoal", excerpt: "Generate the owned report with the actual Runner" } }] })); return; }
    }
    response.end('{"ok":true,"nodes":[],"edges":[],"total":0,"truncated":false,"hits":[]}');
  }); context.after(graph.close);
  const api = await (options.createApi ?? apiFixture)(context, { runnerToken: token, memoryGraph: { url: graph.url, internalToken: "owned-review-graph" } });
  await api.stop();
  // Local API and Runner own the same data directory, matching normal local
  // deployment and the Runner's actual workspace-ownership validation.
  runner = await startRunnerServer({ authToken: token, dataDir: api.root, host: "127.0.0.1", port: 0, sandboxProvider: "bubblewrap", bwrapPath: "/usr/bin/bwrap",
    scientificEnvsEnabled: false, execTimeoutMs: 0, maxOutputBytes: 1_000_000, maxWorkspaceBytes: 100_000_000, npuBrokerEnabled: false });
  const runnerUrl = `http://127.0.0.1:${(runner.address() as AddressInfo).port}`;
  const health = await (await fetch(runnerUrl + "/health", { headers: { authorization: `Bearer ${token}` } })).json() as { sandbox: string };
  assert.equal(health.sandbox, "bubblewrap"); api.config.runnerUrl = runnerUrl; await api.start();
  assert.equal((await api.json("/api/models", { name: "owned Runner review model", model: "owned-review", apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: "owned-runner-review-model", baseUrl: model.url + "/v1" }, "POST")).status, 201);
  assert.equal((await api.json("/api/memory/settings", { enabled: true, backend: "local" })).status, 200);
  const created = await api.json("/api/projects", { name: "owned actual Runner review" }, "POST"); assert.equal(created.status, 201);
  const project = await created.json() as { id: string; firstSession: { id: string } };
  const sessionId = project.firstSession.id;
  const configure = async (id: string, level: "quick" | "deep" = "deep") => {
    const mode = await api.json(`/api/sessions/${id}`, { approvalMode: "always_allow" }, "PATCH"); assert.equal(mode.status, 200, await mode.clone().text());
    assert.equal((await api.json(`/api/sessions/${id}/reviewer-specialist/settings`, { level, automaticReviewEnabled: false })).status, 200);
  }; await configure(sessionId);
  const artifacts = async (id = sessionId) => (await (await api.request(`/api/sessions/${id}/artifacts`)).json()) as ScientificArtifact[];
  const versions = async (artifactId: string, id = sessionId) => (await (await api.request(`/api/sessions/${id}/artifacts/${artifactId}/versions`)).json()) as ScientificArtifactVersion[];
  const executions = async (id = sessionId) => (await (await api.request(`/api/sessions/${id}/execution-runs`)).json()) as ExecutionRun[];
  const casText = async (hash: string) => { const result = await api.request(`/api/cas/${hash}`); assert.equal(result.status, 200); return result.text(); };
  const publish = async (name: string, content: string, options: { sessionId?: string; reference?: { artifact: ScientificArtifact; version: ScientificArtifactVersion }; stdout?: string } = {}) => {
    const id = options.sessionId ?? sessionId, existing = (await artifacts(id)).find(item => item.logicalName === name);
    const base = existing ? (await versions(existing.id, id)).at(-1) : undefined;
    const command = `mkdir -p outputs; printf '%s' ${shellQuote(content)} > ${shellQuote(name)}; printf '%s' ${shellQuote(options.stdout ?? `generated:${name}\n`)}`;
    planned.push({ name: "run_shell", arguments: { command } });
    if (options.reference) planned.push({ name: "declare_claim", arguments: { content: "Response rate was 42% [artifact1].", claim_type: "computed", confidence: "high", locator: "report", cites_evidence_aliases: {},
      cites_artifact_aliases: { artifact1: options.reference.artifact.id + "#v" + options.reference.version.version } } });
    planned.push({ name: "declare_artifact", arguments: { path: name, ...(existing && base ? { artifact_id: existing.id, base_version_id: base.id } : { name }) } });
    const response = await api.json(`/api/sessions/${id}/runs`, { content: `Generate and publish the owned ${name} using the actual Runner.` }, "POST"); assert.equal(response.status, 201);
    const run = await response.json() as SessionRun;
    const finished = await waitRunnerReview(async () => await (await api.request(`/api/sessions/${id}/runs/${run.id}`)).json() as SessionRun, value => !["queued", "running"].includes(value.status), "Native generation run settles");
    assert.equal(finished.status, "completed", JSON.stringify(finished)); assert.equal(planned.length, 0);
    const artifact = (await artifacts(id)).find(item => item.logicalName === name);
    assert.ok(artifact, JSON.stringify({ artifacts: await artifacts(id), toolResults: (modelCalls.at(-1)?.messages as Array<{ role: string; content: unknown }> | undefined)?.filter(message => message.role === "tool") }).slice(0, 12000));
    const version = (await versions(artifact.id, id)).at(-1)!;
    assert.equal(version.turnId, run.id); assert.equal(await casText(version.content.hash), content);
    const generated = (await executions(id)).find(item => version.executionRunIds.includes(item.id));
    assert.ok(generated, JSON.stringify({ version, executions: await executions(id) })); assert.equal(generated.status, "succeeded");
    assert.equal(await casText(generated.code.hash), command); assert.equal(await casText(generated.stdout.hash), options.stdout ?? `generated:${name}\n`);
    versionsByArtifact.set(artifact.id, version);
    return { artifact, version, execution: generated, run };
  };
  const reviews = async (id = sessionId) => (await (await api.request(`/api/sessions/${id}/artifact-reviews`)).json()) as ArtifactReviewRun[];
  const tasks = async (id = sessionId) => (await (await api.request(`/api/sessions/${id}/reviewer-audit-tasks`)).json()) as ReviewerAuditTask[];
  const feedback = async (id = sessionId) => (await (await api.request(`/api/sessions/${id}/review-feedback`)).json()) as ReviewFeedback[];
  const review = async (id = sessionId) => {
    const response = await api.json(`/api/sessions/${id}/reviewer-specialist/review`, { messageId: randomUUID() }, "POST"); assert.equal(response.status, 202, await response.clone().text());
    const task = (await response.json() as { task: ReviewerAuditTask }).task;
    const terminal = await waitRunnerReview(async () => (await tasks(id)).find(item => item.id === task.id)!, value => value && !["queued", "running"].includes(value.status), "Reviewer task settles");
    assert.equal(terminal.status, "completed", JSON.stringify(terminal)); assert.ok(terminal.reviewIds);
    return { ...terminal, reviewIds: terminal.reviewIds };
  };
  return { api, project, sessionId, configure, artifacts, versions, executions, casText, publish, reviews, tasks, feedback, review, control, semanticCalls, claimInputs };
}
