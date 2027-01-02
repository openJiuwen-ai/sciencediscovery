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
import { isReviewerReportCandidate, reviewerLog } from "@sciencediscovery/provenance";
import { createApiServer, closeApiServer } from "../http/index.js";
import type { ServerConfig } from "../bootstrap/config.js";
import { offlineMcpTransport } from "../mcp/offline-transport.fixture.js";
import { createJiuwenSwarmAgentFactory } from "../agent-run/jiuwenswarm-agent.js";
import type { NativeAgentOptions } from "../native-agent/index.js";
import { deepReviewFixture } from "../deep-review.fixture.js";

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
const NUMERIC_EVIDENCE_REPORT = [
  "# Deep review routing fixture",
  "",
  "The intervention eased symptoms in the study [1].",
  "",
  "The intervention reduced symptom burden by 42% [evidence1].",
  "",
  "## References",
  "",
  `[1] Smith J, Doe A, et al. A precise scientific title. Journal of Results. 2024;12(3):34-56. doi:${DOI}`,
  "",
].join("\n");

type WireMessage = { role?: string; content?: unknown; tool_call_id?: string };
type WireRequest = {
  messages?: WireMessage[];
  model?: string;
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

async function fixture(context: TestContext, options: { executor?: "native" | "jiuwenswarm"; report?: string } = {}) {
  const tmp = resolve(process.cwd(), ".tmp");
  await mkdir(tmp, { recursive: true });
  const root = await mkdtemp(resolve(tmp, "reviewer-deep-st-"));
  const oldExecutor = process.env.SCIENCE_AGENT_EXECUTOR;
  const oldAdapter = process.env.SCIENCE_AGENT_ADAPTER_URL;
  process.env.SCIENCE_AGENT_EXECUTOR = options.executor ?? "native";
  if (options.executor === "jiuwenswarm") process.env.SCIENCE_AGENT_ADAPTER_URL = "http://unused.test";
  else delete process.env.SCIENCE_AGENT_ADAPTER_URL;

  const state = { reportVersionId: "", reviewPrompts: [] as string[] };
  const modelRequests: Record<"A" | "B", WireRequest[]> = { A: [], B: [] };
  const modelAuthorizations: Record<"A" | "B", string[]> = { A: [], B: [] };
  const makeProvider = (slot: "A" | "B", replyModel: string) => createServer(async (request, response) => {
    const input = await readRequest(request);
    modelRequests[slot].push(input);
    modelAuthorizations[slot].push(request.headers.authorization ?? "");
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
      model: replyModel,
      choices: [{ index: 0, delta: value, finish_reason: finish }],
    });
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify(chunk(delta, null))}\n\n`);
    response.write(`data: ${JSON.stringify(chunk({}, result.tool ? "tool_calls" : "stop"))}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  const provider = makeProvider("A", "reviewer-deep-fixture");
  const reviewProvider = makeProvider("B", "reviewer-deep-fixture-b");
  const providerOrigin = await listen(provider);
  const reviewProviderOrigin = await listen(reviewProvider);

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
      await close(provider);
      await close(reviewProvider);
      await close(runner);
      if (oldExecutor === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR;
      else process.env.SCIENCE_AGENT_EXECUTOR = oldExecutor;
      if (oldAdapter === undefined) delete process.env.SCIENCE_AGENT_ADAPTER_URL;
      else process.env.SCIENCE_AGENT_ADAPTER_URL = oldAdapter;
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
  const reviewModel = await ok<ModelProfile>("/api/models", {
    name: "Reviewer Deep secondary wire fixture",
    model: "reviewer-deep-fixture-b",
    baseUrl: `${reviewProviderOrigin}/v1`,
    apiToken: "fixture-token-b",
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

  await ok(`${sessionPath}/files`, { path: "reports/deep-review.md", content: options.report ?? REPORT });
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

  async function waitTask(id: string): Promise<ReviewerAuditTask> {
    let latest: ReviewerAuditTask | undefined;
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      latest = (await ok<ReviewerAuditTask[]>(`${sessionPath}/reviewer-audit-tasks`)).find((task) => task.id === id);
      if (latest && ["cancelled", "completed", "failed", "skipped", "superseded"].includes(latest.status)) return latest;
      await new Promise((done) => setTimeout(done, 50));
    }
    throw new Error(`Reviewer Deep task timed out: ${latest?.status}`);
  }

  return {
    ok,
    path: sessionPath,
    model,
    reviewModel,
    requests: modelRequests.A,
    modelRequests,
    modelAuthorizations,
    reviewPrompts: state.reviewPrompts,
    version,
    waitRun,
    waitTask,
  };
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

test("R-ST-02 Deep review inside the main Agent run routes Reviewer calls to the configured reviewModelId", async (context) => {
  const f = await fixture(context, { report: NUMERIC_EVIDENCE_REPORT });
  await f.ok(`${f.path}/settings`, { modelId: f.model.id, reviewModelId: f.reviewModel.id }, "PUT", 200);
  const run = await f.ok<SessionRun>(`${f.path}/runs`, {
    content: "Use the Reviewer Specialist to run a Deep review of the fixed report. Work in the main Agent.",
  });
  await f.waitRun(run.id);

  assert.ok(f.modelRequests.A.length > 0, "main chat must call modelId A");
  assert.ok(f.modelRequests.B.length > 0, "Deep review must call reviewModelId B");
  assert.ok(f.modelRequests.A.every((request) => request.model === "reviewer-deep-fixture"));
  assert.ok(f.modelRequests.A.every((request) => !transcriptOf(request).includes('<reviewer-skill id="citation-reviewer"')),
    "main chat must stay on the main Agent model");
  assert.ok(f.modelRequests.B.every((request) => request.model === "reviewer-deep-fixture-b"));
  assert.ok(f.modelRequests.B.every((request) => transcriptOf(request).includes('<reviewer-skill id="citation-reviewer"')));
  assert.ok(f.modelRequests.B.some((request) => transcriptOf(request).includes("eased symptoms in the study")));
  assert.deepEqual(new Set(f.modelAuthorizations.A), new Set(["Bearer fixture-token"]));
  assert.deepEqual(new Set(f.modelAuthorizations.B), new Set(["Bearer fixture-token-b"]));
  const stored = (await f.ok<ArtifactReviewRun[]>(`${f.path}/artifact-reviews`))
    .find((item) => item.artifactVersionId === f.version.id);
  assert.equal(stored?.reviewLevel, "deep");
  assert.equal(stored?.smartStatus, "completed");
  assert.ok(stored?.findings.some((finding) => finding.message === SCRIPTED_FINDING));
});

test("R-ST-03 manual Deep review routes model calls to reviewModelId for a report with a numeric Evidence claim", async (context) => {
  const f = await fixture(context, { report: NUMERIC_EVIDENCE_REPORT });
  const put = await f.ok<{ effective: { modelId?: string; reviewModelId?: string }; sources: { reviewModelId?: string } }>(`${f.path}/settings`, { modelId: f.model.id, reviewModelId: f.reviewModel.id }, "PUT", 200);
  assert.equal(put.effective.reviewModelId, f.reviewModel.id, JSON.stringify(put));
  const queued = await f.ok<{ task: ReviewerAuditTask }>(
    `${f.path}/reviewer-specialist/review`, { messageId: randomUUID() }, "POST", 202,
  );
  const task = await f.waitTask(queued.task.id);
  assert.equal(task.status, "completed", JSON.stringify(task));

  assert.equal(f.modelRequests.A.length, 0, "manual Deep review must not call the main Agent model");
  assert.ok(f.modelRequests.B.length > 0, "manual Deep review must call the configured review model");
  assert.ok(f.modelRequests.B.every((request) => request.model === "reviewer-deep-fixture-b"));
  assert.ok(f.modelRequests.B.every((request) => transcriptOf(request).includes('<reviewer-skill id="citation-reviewer"')));
  assert.ok(f.modelRequests.B.some((request) => transcriptOf(request).includes("eased symptoms in the study")));
  assert.ok(f.modelAuthorizations.B.every((authorization) => authorization === "Bearer fixture-token-b"));
  const stored = (await f.ok<ArtifactReviewRun[]>(`${f.path}/artifact-reviews`))
    .find((item) => item.artifactVersionId === f.version.id);
  assert.equal(stored?.reviewLevel, "deep");
  assert.equal(stored?.smartStatus, "completed");
  assert.ok(stored?.findings.some((finding) => finding.code === "CITATION_EVIDENCE_ALIAS_UNRESOLVED"),
    "Deep review must still evaluate the report's numeric Evidence claim");
});

test("R-ST-04 manual Deep review falls back to the main Agent model when reviewModelId is unset", async (context) => {
  const f = await fixture(context, { report: NUMERIC_EVIDENCE_REPORT });
  const settings = await f.ok<{ effective: { modelId?: string; reviewModelId?: string } }>(`${f.path}/settings`);
  assert.equal(settings.effective.modelId, f.model.id);
  assert.equal(settings.effective.reviewModelId, undefined);

  const queued = await f.ok<{ task: ReviewerAuditTask }>(
    `${f.path}/reviewer-specialist/review`, { messageId: randomUUID() }, "POST", 202,
  );
  const task = await f.waitTask(queued.task.id);
  assert.equal(task.status, "completed", JSON.stringify(task));

  assert.equal(f.modelRequests.B.length, 0, "an unset reviewModelId must not call the unused profile");
  assert.ok(f.modelRequests.A.length > 0, "Deep review must fall back to modelId A");
  assert.ok(f.modelRequests.A.every((request) => request.model === "reviewer-deep-fixture"));
  assert.ok(f.modelRequests.A.some((request) => transcriptOf(request).includes('<reviewer-skill id="citation-reviewer"')));
  assert.ok(f.modelAuthorizations.A.every((authorization) => authorization === "Bearer fixture-token"));
  const stored = (await f.ok<ArtifactReviewRun[]>(`${f.path}/artifact-reviews`))
    .find((item) => item.artifactVersionId === f.version.id);
  assert.equal(stored?.reviewLevel, "deep");
  assert.equal(stored?.smartStatus, "completed");
});

test("R-ST-05 main-run review_checkpoint keeps a JSON-only Deep Session at Quick without Deep review credentials", async (context) => {
  const f = await deepReviewFixture(context, { declaredJsonOnly: true });
  const created = await f.api.json("/api/models", {
    name: "Owned tokenless review model",
    model: "owned-review-model-no-token",
    apiProtocol: "openai-chat-completions",
    apiVariant: "openai",
    baseUrl: f.modelUrl,
  }, "POST");
  assert.equal(created.status, 201, await created.clone().text());
  const tokenless = await created.json() as { id: string };
  const settings = await f.api.json(`/api/sessions/${f.session.id}/settings`, {
    modelId: f.profile.id,
    reviewModelId: tokenless.id,
  }, "PUT");
  assert.equal(settings.status, 200, await settings.clone().text());

  const jsonArtifact = f.versions[0]!;
  f.modelControl.leadTools.push({
    prompt: "Use the Reviewer Specialist",
    name: "review_checkpoint",
    arguments: {
      artifactVersionIds: [jsonArtifact.version.id],
      reason: "Check the declared JSON report without reading Deep credentials.",
    },
  });
  const started = await f.api.json(`/api/sessions/${f.session.id}/runs`, {
    content: "Use the Reviewer Specialist to review the declared JSON report.",
  }, "POST");
  assert.equal(started.status, 201, await started.clone().text());
  const run = await started.json() as SessionRun;
  const deadline = Date.now() + 30_000;
  let terminal: SessionRun | undefined;
  while (Date.now() < deadline) {
    terminal = await (await f.api.request(`/api/sessions/${f.session.id}/runs/${run.id}`)).json() as SessionRun;
    if (!["queued", "running"].includes(terminal.status)) break;
    await new Promise((done) => setTimeout(done, 50));
  }
  assert.equal(terminal?.status, "completed", JSON.stringify(terminal));

  const detail = await (await f.api.request(`/api/sessions/${f.session.id}`)).json() as SessionDetail;
  const card = detail.messages.find((message) => message.kind === "reviewer_checkpoint");
  assert.ok(card, "the main run must publish a Reviewer checkpoint card");
  assert.equal(card.reviewerCheckpoint?.status, "completed", JSON.stringify(card.reviewerCheckpoint));
  assert.doesNotMatch(String(card.reviewerCheckpoint?.error ?? card.content), /The Session review model is unavailable/u);

  const persisted = (await f.reviews()).filter((review) => review.artifactVersionId === jsonArtifact.version.id);
  if (isReviewerReportCandidate(jsonArtifact.artifact, jsonArtifact.version)) {
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0]?.reviewLevel, "quick");
    assert.ok(persisted[0]?.checks?.includes("structure"));
    assert.ok(!persisted[0]?.checks?.includes("citation"));
    assert.equal(persisted[0]?.decision, "ACCEPT_AND_PROCEED");
  } else {
    assert.equal(persisted.length, 0);
  }
});

test("R-ST-06 per-run inference override applies to both the main Agent run and its Deep Reviewer", async (context) => {
  const f = await fixture(context, { report: NUMERIC_EVIDENCE_REPORT });
  await f.ok(`${f.path}/settings`, { modelId: f.model.id, reviewModelId: f.reviewModel.id }, "PUT", 200);
  const run = await f.ok<SessionRun>(`${f.path}/runs`, {
    content: "Use the Reviewer Specialist to run a Deep review of the fixed report. Work in the main Agent.",
    inferenceOverride: {
      apiToken: "override-token",
      baseUrl: `${f.reviewModel.baseUrl}/override`,
      model: "override-model",
    },
  });
  await f.waitRun(run.id);

  assert.equal(f.modelRequests.A.length, 0, "the per-run override replaces the main Agent model endpoint");
  assert.ok(f.modelRequests.B.length > 0, "the per-run override routes main and Reviewer calls to the override endpoint");
  assert.ok(f.modelRequests.B.every((request) => request.model === "override-model"),
    "every model call in the run sends the override model name");
  assert.ok(f.modelRequests.B.some((request) => transcriptOf(request).includes('<reviewer-skill id="citation-reviewer"')),
    "the Deep Reviewer follows the same per-run override as the main Agent");
  assert.deepEqual(new Set(f.modelAuthorizations.B), new Set(["Bearer override-token"]));
  const stored = (await f.ok<ArtifactReviewRun[]>(`${f.path}/artifact-reviews`))
    .find((item) => item.artifactVersionId === f.version.id);
  assert.equal(stored?.reviewLevel, "deep");
  assert.equal(stored?.smartStatus, "completed");
});

test("R-ST-07 main-run Deep review runs on a provider-backed tokenless review model", async (context) => {
  const f = await fixture(context, { report: NUMERIC_EVIDENCE_REPORT });
  const provider = await f.ok<{ id: string }>("/api/providers", {
    name: "Tokenless review provider",
    baseUrl: f.reviewModel.baseUrl,
    apiProtocol: "openai-chat-completions",
    apiVariant: "deepseek",
  });
  const tokenless = await f.ok<ModelProfile>(`/api/providers/${provider.id}/models`, { model: "reviewer-deep-fixture-b" });
  assert.equal(tokenless.hasApiToken, false);
  await f.ok(`${f.path}/settings`, { modelId: f.model.id, reviewModelId: tokenless.id }, "PUT", 200);

  const run = await f.ok<SessionRun>(`${f.path}/runs`, {
    content: "Use the Reviewer Specialist to run a Deep review of the fixed report. Work in the main Agent.",
  });
  await f.waitRun(run.id);

  assert.ok(f.modelRequests.B.length > 0, "Deep review must call the provider-backed review model");
  assert.ok(f.modelRequests.B.every((request) => request.model === "reviewer-deep-fixture-b"));
  assert.ok(f.modelRequests.B.some((request) => transcriptOf(request).includes('<reviewer-skill id="citation-reviewer"')),
    "the Deep Reviewer must run on the tokenless provider model");
  assert.deepEqual(new Set(f.modelAuthorizations.B), new Set(["Bearer dummy"]),
    "a tokenless provider model uses the client's placeholder, not a stored review-model credential");
  const stored = (await f.ok<ArtifactReviewRun[]>(`${f.path}/artifact-reviews`))
    .find((item) => item.artifactVersionId === f.version.id);
  assert.equal(stored?.reviewLevel, "deep");
  assert.equal(stored?.smartStatus, "completed");
});

test("R-ST-08 manual Deep review runs on a provider-backed tokenless review model", async (context) => {
  const f = await fixture(context, { report: NUMERIC_EVIDENCE_REPORT });
  const provider = await f.ok<{ id: string; tokenOptional: boolean }>("/api/providers", {
    name: "Tokenless manual review provider",
    baseUrl: f.reviewModel.baseUrl,
    apiProtocol: "openai-chat-completions",
    apiVariant: "deepseek",
    tokenOptional: true,
  });
  assert.equal(provider.tokenOptional, true, "the provider explicitly opts into tokenless use");
  const tokenless = await f.ok<ModelProfile>(`/api/providers/${provider.id}/models`, { model: "reviewer-deep-fixture-b" });
  assert.equal(tokenless.hasApiToken, false);
  await f.ok(`${f.path}/settings`, { modelId: f.model.id, reviewModelId: tokenless.id }, "PUT", 200);

  const queued = await f.ok<{ task: ReviewerAuditTask }>(
    `${f.path}/reviewer-specialist/review`, { messageId: randomUUID() }, "POST", 202,
  );
  const task = await f.waitTask(queued.task.id);
  assert.equal(task.status, "completed", JSON.stringify(task));
  assert.equal(f.modelRequests.A.length, 0, "manual Deep review must not call the main Agent model");
  assert.ok(f.modelRequests.B.length > 0, "manual Deep review must call the tokenless review model");
  assert.ok(f.modelRequests.B.every((request) => request.model === "reviewer-deep-fixture-b"));
  assert.ok(f.modelRequests.B.some((request) => transcriptOf(request).includes('<reviewer-skill id="citation-reviewer"')),
    "manual Deep review must run the Reviewer sub-agent on the tokenless provider model");
  assert.deepEqual(new Set(f.modelAuthorizations.B), new Set(["Bearer dummy"]),
    "a tokenless provider model uses the client's placeholder, not a stored review-model credential");
  const stored = (await f.ok<ArtifactReviewRun[]>(`${f.path}/artifact-reviews`))
    .find((item) => item.artifactVersionId === f.version.id);
  assert.equal(stored?.reviewLevel, "deep");
  assert.equal(stored?.smartStatus, "completed");
});

test("R-ST-09 manual Deep review still refuses a credential-required model without a token", async (context) => {
  const f = await fixture(context, { report: NUMERIC_EVIDENCE_REPORT });
  const standalone = await f.ok<ModelProfile>("/api/models", {
    name: "Tokenless standalone review model",
    model: "reviewer-deep-fixture-b",
    baseUrl: f.reviewModel.baseUrl,
    apiProtocol: "openai-chat-completions",
    apiVariant: "deepseek",
  });
  assert.equal(standalone.hasApiToken, false);
  await f.ok(`${f.path}/settings`, { modelId: f.model.id, reviewModelId: standalone.id }, "PUT", 200);

  const queued = await f.ok<{ task: ReviewerAuditTask }>(
    `${f.path}/reviewer-specialist/review`, { messageId: randomUUID() }, "POST", 202,
  );
  const task = await f.waitTask(queued.task.id);
  assert.equal(task.status, "failed", JSON.stringify(task));
  assert.equal(task.errorSummary, "The Session review model is unavailable");
  assert.equal(f.modelRequests.B.length, 0, "a credential-required model must not be called without a token");
});

test("R-ST-10 main-run Deep review still refuses a credential-required model without a token", async (context) => {
  const f = await fixture(context, { report: NUMERIC_EVIDENCE_REPORT });
  const standalone = await f.ok<ModelProfile>("/api/models", {
    name: "Tokenless standalone main-run review model",
    model: "reviewer-deep-fixture-b",
    baseUrl: f.reviewModel.baseUrl,
    apiProtocol: "openai-chat-completions",
    apiVariant: "deepseek",
  });
  assert.equal(standalone.hasApiToken, false);
  await f.ok(`${f.path}/settings`, { modelId: f.model.id, reviewModelId: standalone.id }, "PUT", 200);

  const run = await f.ok<SessionRun>(`${f.path}/runs`, {
    content: "Use the Reviewer Specialist to run a Deep review of the fixed report. Work in the main Agent.",
  });
  await f.waitRun(run.id);

  const detail = await f.ok<SessionDetail>(f.path);
  const card = detail.messages.find((message) => message.kind === "reviewer_checkpoint");
  assert.equal(card?.reviewerCheckpoint?.status, "failed");
  assert.equal(card?.reviewerCheckpoint?.error, "The Session review model is unavailable");
  assert.equal(f.modelRequests.B.length, 0, "a credential-required model must not be called without a token");
});

test("R-ST-11 main-run Deep review fails closed for a migrated provider after its model token is cleared", async (context) => {
  const f = await deepReviewFixture(context);
  const models = await (await f.api.request("/api/models")).json() as ModelProfile[];
  const migratedModel = models.find((model) => model.id === f.profile.id);
  assert.ok(migratedModel?.providerId, "the fixture's standalone profile must migrate to a provider on API start");
  const providerList = await (await f.api.request("/api/providers")).json() as {
    providers: Array<{ id: string; migratedFromStandalone?: boolean; tokenOptional: boolean }>;
  };
  const migratedProvider = providerList.providers.find((provider) => provider.id === migratedModel.providerId);
  assert.equal(migratedProvider?.migratedFromStandalone, true);
  assert.equal(migratedProvider?.tokenOptional, false);

  const mainCreated = await f.api.json("/api/models", {
    apiProtocol: "openai-chat-completions",
    apiToken: "owned-main-token",
    apiVariant: "openai",
    baseUrl: `${f.modelUrl}/v1`,
    model: "owned-review-model",
    name: "Owned main model",
  }, "POST");
  assert.equal(mainCreated.status, 201, await mainCreated.clone().text());
  const mainModel = await mainCreated.json() as ModelProfile;
  const settings = await f.api.json(`/api/sessions/${f.session.id}/settings`, {
    modelId: mainModel.id,
    reviewModelId: migratedModel.id,
  }, "PUT");
  assert.equal(settings.status, 200, await settings.clone().text());

  const cleared = await f.api.json(`/api/models/${f.profile.id}`, {
    apiProtocol: f.profile.apiProtocol,
    apiToken: null,
    apiVariant: f.profile.apiVariant,
    baseUrl: f.profile.baseUrl,
    model: f.profile.model,
    name: f.profile.name,
  }, "PUT");
  assert.equal(cleared.status, 200, await cleared.clone().text());

  const reportVersion = f.versions.at(-1)!;
  f.modelControl.leadTools.push({
    prompt: "Use the Reviewer Specialist",
    name: "review_checkpoint",
    arguments: {
      artifactVersionIds: [reportVersion.version.id],
      reason: "Review the report after its migrated provider lost its token.",
    },
  });
  const started = await f.api.json(`/api/sessions/${f.session.id}/runs`, {
    content: "Use the Reviewer Specialist to review the report.",
  }, "POST");
  assert.equal(started.status, 201, await started.clone().text());
  const run = await started.json() as SessionRun;
  const deadline = Date.now() + 30_000;
  let terminal: SessionRun | undefined;
  while (Date.now() < deadline) {
    terminal = await (await f.api.request(`/api/sessions/${f.session.id}/runs/${run.id}`)).json() as SessionRun;
    if (!["queued", "running"].includes(terminal.status)) break;
    await new Promise((done) => setTimeout(done, 50));
  }
  assert.equal(terminal?.status, "completed", JSON.stringify(terminal));

  const detail = await (await f.api.request(`/api/sessions/${f.session.id}`)).json() as SessionDetail;
  const card = detail.messages.find((message) => message.kind === "reviewer_checkpoint");
  assert.equal(card?.reviewerCheckpoint?.status, "failed");
  assert.equal(card?.reviewerCheckpoint?.error, "The Session review model is unavailable");
  assert.equal((await f.reviews()).length, 0);
  assert.ok(f.modelCalls.length > 0, "the main Agent must still run with its own model's token");
  assert.ok(f.modelCalls.every((call) => call.authorization === "Bearer owned-main-token"),
    "no review call may run on the migrated provider without its cleared token");
});

test("manual Deep reviewer workspace carries disabled selected custom MCP sources", async (context) => {
  const f = await fixture(context, { executor: "jiuwenswarm" });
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
    createJiuwenSwarmAgentFactory({ adapterUrl: "http://unused.test" })({} as NativeAgentOptions),
  );
  const reviewerOptions: NativeAgentOptions[] = [];
  context.mock.method(prototype, "execute", async function(this: { options: NativeAgentOptions }) {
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
