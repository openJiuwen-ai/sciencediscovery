// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  // The shared runner starts the pinned JiuwenSwarm instance and hands this
  // worker SCIENCE_AGENT_EXECUTOR/SCIENCE_AGENT_ADAPTER_URL for its lifetime.
  // It is not skipped on Linux: the swarm lane owns it.
  tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "swarm:required"],
});
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

import type { NativeWebProviderClient } from "@sciencediscovery/data-source";
import type {
  ArtifactReviewRun,
  ModelProfile,
  Project,
  ReviewerAuditTask,
  ScientificArtifact,
  ScientificArtifactVersion,
  Session,
  SessionDetail,
} from "@sciencediscovery/schema";
import { reviewerLog } from "@sciencediscovery/provenance";

import { closeApiServer, createApiServer } from "../http/index.js";
import type { ServerConfig } from "../bootstrap/config.js";
import { offlineMcpTransport } from "../mcp/offline-transport.fixture.js";

reviewerLog.setLogDir(join(tmpdir(), "sciencediscovery-reviewer-swarm-st-logs"));

const API_TOKEN = "reviewer-deep-swarm-st-token";
const SCRIPTED_FINDING = "SCRIPTED_SWARM_CITATION_FINDING: the cited source does not support the nearby claim.";
const SCRIPTED_RATIONALE = "Scripted Deep citation verdict produced by the model fixture.";
const DOI = "10.1234/deep-swarm-review.5678";
const REPORT = [
  "# Swarm Deep review fixture",
  "",
  "The intervention eased symptoms in the study [1].",
  "",
  "## References",
  "",
  `[1] Smith J, Doe A, et al. A precise scientific title. Journal of Results. 2024;12(3):34-56. doi:${DOI}`,
  "",
].join("\n");

type WireMessage = { role?: string; content?: unknown };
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

/** The scripted model: it acts as the Deep Reviewer, whichever runtime sends its prompt. */
function scriptedProvider(input: WireRequest, state: { reviewPrompts: string[] }): string {
  const transcript = transcriptOf(input);
  if (/<reviewer-skill id="citation-reviewer"/u.test(transcript)) {
    state.reviewPrompts.push(transcript);
    const locatorId = transcript.match(/"id":"(locator:[^"]+)"/u)?.[1];
    assert.ok(locatorId, "The Deep citation prompt must carry an issued evidence locator");
    return JSON.stringify({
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
    });
  }
  if (/<reviewer-skill id="computation-reviewer"/u.test(transcript)) {
    state.reviewPrompts.push(transcript);
    const locatorId = transcript.match(/"id":"(locator:[^"]+)"/u)?.[1];
    return JSON.stringify({
      computation: {
        findings: [],
        ...(locatorId ? { assessment: "SUPPORTED", locatorIds: [locatorId], rationale: "Scripted computation verdict." } : {}),
        status: "COMPLETED",
      },
    });
  }
  return "Fixture title";
}

async function api<T>(
  origin: string,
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

test("R-ST-SWARM-01 Deep review runs its sub-agent on JiuwenSwarm and records a verified or not-checked source outcome",
  // JiuwenSwarm reaches its model through the adapter hop plus the local
  // gateway, so allow more than the native loop's budget.
  { timeout: 180_000 }, async (context) => {
    assert.equal(process.env.SCIENCE_AGENT_EXECUTOR?.trim(), "jiuwenswarm",
      "this test declares swarm:required; running it on the built-in loop would not prove the backend");

    const tmp = resolve(process.cwd(), ".tmp");
    await mkdir(tmp, { recursive: true });
    const root = await mkdtemp(resolve(tmp, "reviewer-swarm-st-"));
    const state = { reviewPrompts: [] as string[] };
    const requests: WireRequest[] = [];

    const provider = createServer(async (request, response) => {
      const input = await readRequest(request);
      requests.push(input);
      const text = scriptedProvider(input, state);
      if (!input.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
        }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({
        choices: [{ delta: { role: "assistant", content: text }, index: 0 }],
        created: 1,
        id: "fixture-final",
        model: "reviewer-swarm-fixture",
        object: "chat.completion.chunk",
      })}\n\n`);
      response.write(`data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: "stop", index: 0 }],
        created: 1,
        id: "fixture-final",
        model: "reviewer-swarm-fixture",
        object: "chat.completion.chunk",
      })}\n\n`);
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
              snippet: "The fixture source for the Deep citation stage.",
              title: "A precise scientific title",
              url: `https://doi.org/${DOI}`,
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
        : request.url === "/execution-capability"
          ? { checkedAt: new Date().toISOString(), dependencyAvailable: true, instanceId: "test-runner", ready: true, reason: "ready", sandbox: "bubblewrap", sandboxUsable: true }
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
    let server: Server | undefined;
    context.after(async () => {
      try {
        if (server) await closeApiServer(server);
      } finally {
        await close(provider);
        await close(runner);
        assert.ok(root.startsWith(tmp + sep));
        await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    });
    server = createApiServer(config, { mcpTransport: offlineMcpTransport, webProvider });
    const origin = await listen(server);

    const model = await api<ModelProfile>(origin, "/api/models", {
      apiProtocol: "openai-chat-completions",
      apiToken: "fixture-token",
      apiVariant: "deepseek",
      baseUrl: `${providerOrigin}/v1`,
      model: "reviewer-swarm-fixture",
      name: "Reviewer Deep swarm wire fixture",
      thinkingEffort: "low",
      thinkingMode: "disabled",
    });
    // Web search supplies the governed source snapshot through the real broker.
    await api(origin, "/api/settings", {
      enabledConnectorIds: ["web"],
      modelId: model.id,
      semanticReviewEnabled: true,
    }, "PUT", 200);
    await api(origin, "/api/reviewer-specialist/settings", { enabled: true }, "PUT", 200);

    const project = await api<Project>(origin, "/api/projects", {
      name: "Reviewer Deep swarm runtime",
      settingsOverrides: { enabledSkillIds: [], skillSelectionMode: "selected" },
    });
    const session = await api<Session>(origin, `/api/projects/${project.id}/sessions`, {
      approvalMode: "always_allow",
      title: "Reviewer Deep swarm review",
    });
    const sessionPath = `/api/sessions/${session.id}`;
    await api(origin, `${sessionPath}/reviewer-specialist/settings`, {
      automaticReviewEnabled: false,
      level: "deep",
    }, "PUT", 200);

    await api(origin, `${sessionPath}/files`, { content: REPORT, path: "reports/deep-swarm-review.md" });
    const artifact = (await api<ScientificArtifact[]>(origin, `${sessionPath}/artifacts`))
      .find((item) => item.logicalName.endsWith("deep-swarm-review.md"));
    assert.ok(artifact, "The uploaded report must become a reviewable Artifact");
    const version = (await api<ScientificArtifactVersion[]>(origin, `${sessionPath}/artifacts/${artifact.id}/versions`))[0];
    assert.ok(version, "The report Artifact must have a locked version");

    // Manual review exercises the Deep sub-agent directly; it still runs on
    // the JiuwenSwarm executor because that is the process's backend.
    await api(origin, `${sessionPath}/reviewer-specialist/review`, {
      messageId: randomUUID(),
    }, "POST", 202);

    const task = await (async () => {
      const deadline = Date.now() + 150_000;
      let latest: ReviewerAuditTask | undefined;
      while (Date.now() < deadline) {
        const tasks = await api<ReviewerAuditTask[]>(origin, `${sessionPath}/reviewer-audit-tasks`);
        latest = tasks.find((item) => item.reviewLevel === "deep");
        if (latest && ["completed", "failed", "cancelled", "skipped", "superseded"].includes(latest.status)) return latest;
        await new Promise((done) => setTimeout(done, 100));
      }
      throw new Error(`Deep swarm review did not reach a terminal state: ${latest?.status} ${latest?.errorSummary ?? ""}`);
    })();

    assert.equal(task.status, "completed",
      `A JiuwenSwarm Deep review must complete, not fail (${task.status}): ${task.errorSummary ?? ""}`);
    assert.ok(task.reviewIds?.length, "The terminal audit records the review it produced");

    assert.ok(state.reviewPrompts.length >= 1, "Deep review must reach the Reviewer sub-agent model loop under JiuwenSwarm");
    const reviewRequest = requests.find((request) =>
      transcriptOf(request).includes('<reviewer-skill id="citation-reviewer"'));
    assert.ok(reviewRequest, "The Reviewer sub-agent must issue its own model request through the swarm model gateway");
    assert.ok(transcriptOf(reviewRequest).includes("Governed literature search result:"),
      "The Reviewer must receive the governed source snapshot, not only a claim");
    assert.ok(transcriptOf(reviewRequest).includes(`doi.org/${DOI}`));

    const persisted = await api<ArtifactReviewRun[]>(origin, `${sessionPath}/artifact-reviews`);
    const review = persisted.find((item) => item.id === task.reviewIds?.[0]);
    assert.ok(review, "The Deep review is persisted against the reviewed version");
    assert.equal(review.artifactVersionId, version.id);
    assert.equal(review.reviewLevel, "deep");
    assert.ok(["completed", "inconclusive"].includes(review.smartStatus ?? ""));

    // The row asks for source verification or an explicit not-checked outcome.
    const verified = (review.sourceAssessments ?? []).some((assessment) =>
      assessment.assessment.assessment !== "INCONCLUSIVE");
    const explicitNotChecked = (review.notChecked ?? []).some((item) => item.check === "claim_support")
      || (review.citationTasks ?? []).some((item) =>
        item.status === "inconclusive" && Boolean(item.message?.trim()));
    assert.ok(verified || explicitNotChecked,
      "A Deep review either verifies the source or records why it was not checked; it must not stay silent");

    const detail = await api<SessionDetail>(origin, sessionPath);
    const card = detail.messages.find((message) => message.kind === "reviewer_checkpoint"
      && message.reviewerCheckpoint?.toolCallId?.startsWith("manual-review:"));
    assert.ok(card, "The manual review publishes its checkpoint card");
    assert.equal(card.reviewerCheckpoint?.status, "completed");
  });
