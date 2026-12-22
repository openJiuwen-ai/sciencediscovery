// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { createServer, type Server, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import type {
  ArtifactReviewRun,
  ModelProfile,
  Project,
  ReviewCheckpointResult,
  ReviewerAuditTask,
  ScientificArtifact,
  ScientificArtifactVersion,
  Session,
  SessionDetail,
  SessionRun,
} from "@sciencediscovery/schema";
import type { NativeWebProviderClient } from "@sciencediscovery/data-source";
import { reviewerLog } from "@sciencediscovery/provenance";
import { createApiServer, closeApiServer } from "../http/index.js";
import { startFakeSwarmAdapter } from "../testing/fake-swarm-adapter.fixture.js";
import type { ServerConfig } from "../bootstrap/config.js";
import { offlineMcpTransport } from "../mcp/offline-transport.fixture.js";
import { createJiuwenSwarmAgentFactory } from "../agent-run/jiuwenswarm-agent.js";
import type { AgentRuntimeOptions } from "../agent-run/agent-runtime.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "model:mock"],
});

// Keep the Reviewer trace out of the checkout; the API fixture owns its own data directory.
reviewerLog.setLogDir(join(tmpdir(), "sciencediscovery-reviewer-st-logs"));

const API_TOKEN = "reviewer-deep-st-token";
const CHECKPOINT_TOOL_CALL_ID = "deep-review-checkpoint";
const SCRIPTED_FINDING = "SCRIPTED_DEEP_CITATION_FINDING: the cited source does not support the nearby claim.";
const SCRIPTED_RATIONALE = "Scripted Deep citation verdict produced by the model fixture.";
const DOI = "10.1234/deep-review.5678";
const REPORT = [
  "# Deep review fixture",
  "",
  "The intervention eased symptoms in the study [1].",
  "",
  "## References",
  "",
  `[1] Smith J, Doe A, et al. A precise scientific title. Journal of Results. 2024;12(3):34-56. doi:${DOI}`,
  "",
].join("\n");

type WireMessage = { role?: string; content?: unknown; tool_call_id?: string };
type WireRequest = {
  messages?: WireMessage[];
  stream?: boolean;
  tools?: Array<{ function?: { name?: string } }>;
};

async function listen(server: Server): Promise<string> {
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", done);
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  });
}

async function readRequest(request: IncomingMessage): Promise<WireRequest> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) as WireRequest : {};
}

function messageText(message: WireMessage): string {
  if (typeof message.content === "string") return message.content;
  try {
    return JSON.stringify(message.content ?? "");
  } catch {
    return String(message.content ?? "");
  }
}

function transcriptOf(request: WireRequest): string {
  return (request.messages ?? []).map(messageText).join("\n");
}

/** The scripted model: it answers the main loop, and acts as the Deep Reviewer. */
function scriptedProvider(input: WireRequest, state: {
  reportVersionId: string;
  reviewPrompts: string[];
}): { text?: string; tool?: { args: unknown; id: string; name: string } } {
  const transcript = transcriptOf(input);
  const completedToolCalls = new Set((input.messages ?? [])
    .filter((message) => message.role === "tool")
    .map((message) => message.tool_call_id));

  // The Deep sub-agent runs with an empty tool list and carries its mandatory
  // built-in Reviewer guide in the prompt. Answer as the Reviewer it asked for.
  if (/<reviewer-skill id="citation-reviewer"/u.test(transcript)) {
    state.reviewPrompts.push(transcript);
    const locatorId = transcript.match(/"id":"(locator:[^"]+)"/u)?.[1];
    assert.ok(locatorId, "The Deep citation prompt must carry an issued evidence locator");
    return {
      text: JSON.stringify({
        citation: {
          assessment: "CONTRADICTED",
          findings: [{
            code: "CITATION_CLAIM_NOT_SUPPORTED",
            evidenceAliases: [],
            message: SCRIPTED_FINDING,
            severity: "critical",
          }],
          locatorIds: [locatorId],
          rationale: SCRIPTED_RATIONALE,
          status: "COMPLETED",
        },
      }),
    };
  }
  // The computation stage is scripted too, so the fixture would stay valid if
  // the session had a computation gateway. It is not invoked on this path.
  if (/<reviewer-skill id="computation-reviewer"/u.test(transcript)) {
    state.reviewPrompts.push(transcript);
    const locatorId = transcript.match(/"id":"(locator:[^"]+)"/u)?.[1];
    return {
      text: JSON.stringify({
        computation: {
          findings: [],
          ...(locatorId ? { assessment: "SUPPORTED", locatorIds: [locatorId], rationale: "Scripted computation verdict." } : {}),
          status: "COMPLETED",
        },
      }),
    };
  }
  // Main Agent: ask for the checkpoint once, then finish.
  if (input.tools?.length) {
    // Under JiuwenSwarm review_checkpoint sits behind tool_search; promote it
    // first, the way a real model has to before it can call the tool.
    const offered = (input.tools ?? []).map((tool) => tool.function?.name ?? "");
    if (!offered.includes("review_checkpoint") && offered.includes("tool_search")) {
      return {
        tool: {
          args: { query: "select:review_checkpoint" },
          id: "deep-review-search",
          name: "tool_search",
        },
      };
    }
    if (!completedToolCalls.has(CHECKPOINT_TOOL_CALL_ID)) {
      return {
        tool: {
          args: {
            artifactVersionIds: [state.reportVersionId],
            reason: "Review the fixed report with the Session's approved Deep review policy.",
          },
          id: CHECKPOINT_TOOL_CALL_ID,
          name: "review_checkpoint",
        },
      };
    }
    return { text: "DEEP_REVIEW_REQUEST_FINISHED" };
  }
  return { text: "Fixture title" };
}

async function fixture(context: TestContext, options: { mockExecute?: boolean } = {}) {
  const tmp = resolve(process.cwd(), ".tmp");
  await mkdir(tmp, { recursive: true });
  const root = await mkdtemp(resolve(tmp, "reviewer-deep-st-"));
  const adapter = options.mockExecute ? undefined : await startFakeSwarmAdapter();
  const oldEnv = {
    SCIENCE_AGENT_EXECUTOR: process.env.SCIENCE_AGENT_EXECUTOR,
    SCIENCE_AGENT_ADAPTER_URL: process.env.SCIENCE_AGENT_ADAPTER_URL,
    SCIENCE_AGENT_JIUWENSWARM_TOOLS: process.env.SCIENCE_AGENT_JIUWENSWARM_TOOLS,
    SCIENCE_AGENT_JIUWENSWARM_SKILLS: process.env.SCIENCE_AGENT_JIUWENSWARM_SKILLS,
    SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS: process.env.SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS,
  };
  Object.assign(process.env, {
    SCIENCE_AGENT_EXECUTOR: "jiuwenswarm",
    SCIENCE_AGENT_ADAPTER_URL: adapter ? adapter.url : "http://unused.test",
    SCIENCE_AGENT_JIUWENSWARM_TOOLS: "ours",
    SCIENCE_AGENT_JIUWENSWARM_SKILLS: "ours",
    SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS: "task",
  });

  const state = { reportVersionId: "", reviewPrompts: [] as string[] };
  const requests: WireRequest[] = [];
  const provider = createServer(async (request, response) => {
    const input = await readRequest(request);
    requests.push(input);
    const result = scriptedProvider(input, state);
    if (!input.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: result.text ?? null,
            ...(result.tool ? {
              tool_calls: [{
                id: result.tool.id,
                type: "function",
                function: { name: result.tool.name, arguments: JSON.stringify(result.tool.args) },
              }],
            } : {}),
          },
          finish_reason: result.tool ? "tool_calls" : "stop",
        }],
      }));
      return;
    }
    const delta = result.tool
      ? {
          role: "assistant",
          tool_calls: [{
            index: 0,
            id: result.tool.id,
            type: "function",
            function: { name: result.tool.name, arguments: JSON.stringify(result.tool.args) },
          }],
        }
      : { role: "assistant", content: result.text ?? "" };
    const chunk = (value: unknown, finish: string | null) => ({
      id: `fixture-${result.tool?.id ?? "final"}`,
      object: "chat.completion.chunk",
      created: 1,
      model: "reviewer-deep-fixture",
      choices: [{ index: 0, delta: value, finish_reason: finish }],
    });
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify(chunk(delta, null))}\n\n`);
    response.write(`data: ${JSON.stringify(chunk({}, result.tool ? "tool_calls" : "stop"))}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  const providerOrigin = await listen(provider);

  // Deep Citation needs one governed source snapshot. The broker keeps its
  // permission check, caching and audit; only the search engine is replaced.
  const webProvider = {
    async invoke(input: { request?: string }) {
      return {
        content: JSON.stringify({
          query: input.request ?? "",
          results: [{
            title: "A precise scientific title",
            url: `https://doi.org/${DOI}`,
            snippet: "The fixture source for the Deep citation stage.",
          }],
        }),
        durationMs: 1,
        isError: false,
      };
    },
  } as unknown as NativeWebProviderClient;

  const runner = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(request.url === "/health"
      ? { npuBroker: { enabled: false }, scientificEnvs: { available: false, enabled: false }, sandbox: { available: false } }
      : {}));
  });
  const runnerOrigin = await listen(runner);

  const config: ServerConfig = {
    authToken: API_TOKEN,
    dataDir: root,
    gatewayIdleTimeoutMs: 60_000,
    gatewayTurnTimeoutMs: 0,
    host: "127.0.0.1",
    kernelIdleTimeoutMs: 0,
    modelCatalogPath: resolve(root, "absent-models.json"),
    paperPythonPath: resolve(root, "no-python"),
    paperWorkerPath: resolve(root, "no-worker"),
    permissionWaitTimeoutMs: 0,
    port: 0,
    runnerExecTimeoutMs: 0,
    runnerMaxOutputBytes: 1_000_000,
    runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-token",
    runnerUrl: runnerOrigin,
    sshConfigPath: resolve(root, "ssh-config"),
    staticDir: resolve(root, "no-web"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
    memoryGraph: { url: "", internalToken: "" },
    evolve: { url: "", internalToken: "" },
  };
  let api: Server | undefined;
  context.after(async () => {
    try {
      if (api) await closeApiServer(api);
    } finally {
      await adapter?.close();
      await close(provider);
      await close(runner);
      for (const [k, v] of Object.entries(oldEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      assert.ok(root.startsWith(tmp + sep));
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
  api = createApiServer(config, { mcpTransport: offlineMcpTransport, webProvider });
  const origin = await listen(api);

  async function ok<T>(
    path: string,
    input?: unknown,
    method = input === undefined ? "GET" : "POST",
    expected = input === undefined ? 200 : 201,
  ): Promise<T> {
    const response = await fetch(origin + path, {
      method,
      headers: {
        authorization: `Bearer ${API_TOKEN}`,
        "content-type": "application/json",
        "Idempotency-Key": randomUUID(),
      },
      ...(input === undefined ? {} : { body: JSON.stringify(input) }),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    assert.equal(response.status, expected, `${method} ${path}: ${text}`);
    return JSON.parse(text) as T;
  }

  const model = await ok<ModelProfile>("/api/models", {
    name: "Reviewer Deep native wire fixture",
    model: "reviewer-deep-fixture",
    baseUrl: `${providerOrigin}/v1`,
    apiToken: "fixture-token",
    apiProtocol: "openai-chat-completions",
    apiVariant: "deepseek",
    thinkingMode: "disabled",
    thinkingEffort: "low",
  });
  // Web search supplies the governed source snapshot through the real broker.
  await ok("/api/settings", {
    modelId: model.id,
    enabledConnectorIds: ["web"],
    semanticReviewEnabled: true,
  }, "PUT", 200);
  await ok("/api/reviewer-specialist/settings", { enabled: true }, "PUT", 200);

  const project = await ok<Project>("/api/projects", {
    name: "Reviewer Deep real runtime",
    settingsOverrides: { enabledSkillIds: [], skillSelectionMode: "selected" },
  });
  const session = await ok<Session>(`/api/projects/${project.id}/sessions`, {
    title: "Reviewer Deep review",
    approvalMode: "always_allow",
  });
  const sessionPath = `/api/sessions/${session.id}`;
  await ok(`${sessionPath}/reviewer-specialist/settings`, {
    automaticReviewEnabled: false,
    level: "deep",
  }, "PUT", 200);

  await ok(`${sessionPath}/files`, { path: "reports/deep-review.md", content: REPORT });
  const artifact = (await ok<ScientificArtifact[]>(`${sessionPath}/artifacts`))
    .find((item) => item.logicalName.endsWith("deep-review.md"));
  assert.ok(artifact, "The uploaded report must become a reviewable Artifact");
  const version = (await ok<ScientificArtifactVersion[]>(`${sessionPath}/artifacts/${artifact.id}/versions`))[0];
  assert.ok(version, "The report Artifact must have a locked version");
  state.reportVersionId = version.id;

  async function waitRun(id: string): Promise<SessionRun> {
    let latest: SessionRun | undefined;
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      latest = (await ok<SessionRun[]>(`${sessionPath}/runs`)).find((run) => run.id === id);
      if (latest?.status === "completed") return latest;
      if (latest && ["failed", "cancelled", "interrupted"].includes(latest.status)) {
        throw new Error(`Reviewer Deep run ${latest.status}: ${latest.error ?? ""}`);
      }
      await new Promise((done) => setTimeout(done, 50));
    }
    throw new Error(`Reviewer Deep run timed out: ${latest?.status}`);
  }

  return { ok, path: sessionPath, model, requests, reviewPrompts: state.reviewPrompts, version, waitRun };
}

test("R-ST-01 Deep review runs through the real sub-agent loop and lands in the checkpoint, card and feedback", async (context) => {
  const f = await fixture(context);
  const run = await f.ok<SessionRun>(`${f.path}/runs`, {
    content: "Use the Reviewer Specialist to run a Deep review of the fixed report. Work in the main Agent.",
  });
  await f.waitRun(run.id);

  // The main Agent asked for the checkpoint; its real tool result is what the
  // model saw, so parse that instead of a TestContext-local return value.
  const toolResult = f.requests
    .flatMap((request) => request.messages ?? [])
    .find((message) => message.role === "tool" && message.tool_call_id === CHECKPOINT_TOOL_CALL_ID);
  assert.ok(toolResult, "The main Agent must receive the real review_checkpoint result");
  const result = JSON.parse(String(toolResult.content)) as ReviewCheckpointResult;
  assert.equal(result.checkpoint.status, "completed");
  assert.equal(result.checkpoint.parentRunId, run.id);
  assert.equal(result.reviews.length, 1);
  const review = result.reviews[0]!;

  // Parsing and validation of the scripted Deep JSON.
  assert.equal(review.reviewLevel, "deep");
  assert.equal(review.smartStatus, "completed");
  assert.equal(review.decision, "REVISE_AND_RETRY");
  assert.deepEqual(
    review.findings.filter((finding) => finding.code === "CITATION_CLAIM_NOT_SUPPORTED").map((finding) => finding.message),
    [SCRIPTED_FINDING],
  );
  assert.equal(review.sourceAssessments?.[0]?.assessment.assessment, "CONTRADICTED");
  assert.equal(review.sourceAssessments?.[0]?.assessment.rationale, SCRIPTED_RATIONALE);
  assert.equal(review.citationTasks?.[0]?.status, "completed");

  // The verdict came from the real sub-agent loop: a model request carrying the
  // built-in Reviewer guide and the governed source snapshot, with no tools.
  assert.ok(f.reviewPrompts.length >= 1, "Deep review must reach the Reviewer sub-agent model loop");
  assert.ok(f.reviewPrompts.some((prompt) =>
    prompt.includes("Governed literature search result:")
    && prompt.includes(`doi.org/${DOI}`)), "The Reviewer must receive the governed source snapshot, not only a claim");
  const reviewRequest = f.requests.find((request) => transcriptOf(request).includes('<reviewer-skill id="citation-reviewer"'));
  assert.ok(reviewRequest, "The Reviewer sub-agent must issue its own model request");
  const reviewToolNames = (reviewRequest.tools ?? []).map((tool) => tool.function?.name ?? "");
  for (const forbidden of ["review_checkpoint", "task", "run_python", "run_r", "run_shell", "write_file"]) {
    assert.ok(!reviewToolNames.includes(forbidden),
      `The restricted Reviewer sub-agent must not see ${forbidden}; saw: ${reviewToolNames.join(", ")}`);
  }

  // Persisted review record.
  const persisted = await f.ok<ArtifactReviewRun[]>(`${f.path}/artifact-reviews`);
  const stored = persisted.find((item) => item.artifactVersionId === f.version.id);
  assert.ok(stored, "The Deep review must be persisted against the reviewed version");
  assert.equal(stored.reviewLevel, "deep");
  assert.equal(stored.smartStatus, "completed");
  assert.ok(stored.findings.some((finding) => finding.message === SCRIPTED_FINDING));

  // The card/feedback row the user and the main Agent read.
  const detail = await f.ok<SessionDetail>(f.path);
  const card = detail.messages.find((message) =>
    message.kind === "reviewer_checkpoint" && message.reviewerCheckpoint?.toolCallId === CHECKPOINT_TOOL_CALL_ID);
  assert.ok(card, "The Reviewer checkpoint card must be stored in the Session");
  assert.equal(card.reviewerCheckpoint?.status, "completed");
  assert.match(card.content, /^Reviewer Specialist feedback/u);
  assert.match(card.content, /Status: REVISION_REQUIRED/u);
  assert.match(card.content, /level: deep, deep status: completed/u);
  assert.ok(card.content.includes(SCRIPTED_FINDING));
  assert.ok(card.content.includes(SCRIPTED_RATIONALE), "The card must carry the sourced contradiction note");
});

test("manual Deep reviewer workspace carries disabled selected custom MCP sources", async (context) => {
  const f = await fixture(context, { mockExecute: true });
  const disabled = await f.ok<{ id: string; name: string }>("/api/mcp/servers", {
    name: "Disabled reviewer MCP",
    url: "http://127.0.0.1:1/mcp",
    enabled: false,
  });
  await f.ok("/api/settings", {
    modelId: f.model.id,
    enabledConnectorIds: ["web", disabled.id],
    semanticReviewEnabled: true,
  }, "PUT", 200);
  await f.ok(`${f.path}/reviewer-specialist/settings`, {
    automaticReviewEnabled: false,
    level: "deep",
  }, "PUT", 200);
  const prototype = Object.getPrototypeOf(
    createJiuwenSwarmAgentFactory({ adapterUrl: "http://unused.test" })({} as AgentRuntimeOptions),
  );
  const reviewerOptions: AgentRuntimeOptions[] = [];
  context.mock.method(prototype, "execute", async function(this: { options: AgentRuntimeOptions }) {
    const options = this.options;
    assert.equal(options.contextScope, "reviewer", "manual Deep review must run only its reviewer subagent");
    reviewerOptions.push(options);
    return {
      finalMessages: [{
        role: "assistant",
        content: JSON.stringify({
          citation: { assessment: "INCONCLUSIVE", findings: [], locatorIds: [], rationale: "Fixture reviewer", status: "INCONCLUSIVE" },
        }),
      }],
    };
  });
  const queued = await f.ok<{ task: ReviewerAuditTask }>(
    `${f.path}/reviewer-specialist/review`, { messageId: randomUUID() }, "POST", 202,
  );
  let task = queued.task;
  const deadline = Date.now() + 20_000;
  while (!["completed", "failed", "cancelled", "skipped", "superseded"].includes(task.status) && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 50));
    task = (await f.ok<ReviewerAuditTask[]>(`${f.path}/reviewer-audit-tasks`))
      .find((row) => row.id === queued.task.id)!;
  }
  assert.equal(task.status, "completed", JSON.stringify(task));
  assert.ok(reviewerOptions.length > 0, "manual Deep review must reach the Reviewer subagent");
  for (const options of reviewerOptions) {
    assert.deepEqual(options.disabledMcpSources, [{ sourceId: disabled.id, name: "Disabled reviewer MCP" }]);
  }
});
