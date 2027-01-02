import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionRun } from "@sciencediscovery/schema";
import type { ModelClientPolicy, streamModelTurn } from "@sciencediscovery/model";
import { registerVisionImage } from "@sciencediscovery/workspace";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { prepareModelGateway } from "./agent-run/jiuwenswarm-model-gateway.js";
import { waitFor } from "./native-artifact.fixture.js";
import { SessionStore } from "./store.js";

test("R2-CAPI-015 automatic feedback is read-only, survives a failed Lead turn and is consumed only by a successful new user task", { tags: ["agent:required"], timeout: 130000 }, async context => {
  const f = await agentArtifactFixture(context);
  const published = await f.publish("feedback-report.md");
  const task = (await waitFor(f.tasks, rows => rows.some(row => row.artifactVersionIds.includes(published.version.id) && row.status === "completed"), 90000)).find(row => row.artifactVersionIds.includes(published.version.id))!;
  const feedback = await f.feedback(); assert.equal(feedback.length, 1); assert.equal(feedback[0]!.taskId, task.id); assert.equal(feedback[0]!.status, "ready");
  const runsBefore = await (await f.api.request(`/api/sessions/${f.sessionId}/runs`)).json() as SessionRun[];
  assert.equal(runsBefore.length, 1, "automatic review never wakes the Lead");
  f.control.fail = true;
  const failed = await f.start("First owned follow-up must retain delivery on failure.");
  assert.equal((await f.settle(failed)).status, "failed"); const retained = (await f.feedback())[0]!;
  assert.equal(retained.status, "ready");
  assert.equal(retained.delivery?.status, "deferred");
  assert.equal(retained.delivery?.reason, "run_ended_before_consumption");
  assert.equal(retained.delivery?.runId, failed.id);
  f.control.fail = false;
  const index = f.modelRequests.length;
  const success = await f.start("Second owned follow-up can use the diagnostic as data.");
  assert.equal((await f.settle(success)).status, "completed");
  const delivered = JSON.stringify(f.modelRequests.slice(index));
  assert.ok(delivered.includes(`Audit ${task.id}:`));
  assert.ok(delivered.includes("read-only diagnostic context"));
  assert.ok(delivered.includes("does not authorize file changes, tool calls, or other side effects"));
  assert.equal((await f.feedback())[0]!.status, "consumed");
  const nextIndex = f.modelRequests.length;
  const third = await f.start("Third independent task."); assert.equal((await f.settle(third)).status, "completed");
  const thirdRequests = f.modelRequests.slice(nextIndex);
  assert.ok(thirdRequests.length > 0);
  for (const request of thirdRequests) {
    const messages = (request.messages as Array<{ role: string; content: unknown }>) ?? [];
    const latestUser = messages.filter(message => message.role === "user").find(message => JSON.stringify(message.content).includes("Third independent task."));
    assert.ok(latestUser);
    assert.ok(!JSON.stringify(latestUser.content).includes(`Audit ${task.id}:`));
    assert.ok(!JSON.stringify(messages.filter(message => message.role === "system")).includes(`Audit ${task.id}:`));
  }
  assert.equal((await f.tasks()).length, 1);
  await f.api.stop(); await f.api.start(); assert.equal((await f.feedback())[0]!.status, "consumed");
});

test("R2-CAPI-015 live run receives completed review feedback on its next model request without persisting it", { tags: ["agent:required"], timeout: 130000 }, async context => {
  const f = await agentArtifactFixture(context);
  const firstPath = await f.upload(`live-${Date.now()}-a.md`, "# First live artifact\n");
  const secondPath = await f.upload(`live-${Date.now()}-b.md`, "# Second live artifact\n");
  f.planned.push(
    { name: "declare_artifact", arguments: { path: firstPath, name: "live-first.md" }, discover: true },
    { name: "declare_artifact", arguments: { path: secondPath, name: "live-second.md" }, discover: true },
  );
  f.control.holdAfterFirstDeclaration = true;
  try {
    const run = await f.start("Publish both prepared files in this turn.");
    const task = (await waitFor(f.tasks, rows => rows.some(row => row.status === "completed"), 90000))[0]!;
    const ready = (await waitFor(f.feedback, rows => rows.some(row => row.taskId === task.id && row.status === "ready"), 30000))
      .find(row => row.taskId === task.id)!;
    assert.equal(ready.delivery?.status, "deferred");
    assert.equal(ready.delivery?.reason, "live_run_waiting_for_turn_boundary");
    assert.equal(ready.delivery?.runId, run.id);
    await new Promise(done => setTimeout(done, 900));
    f.control.holdAfterFirstDeclaration = false; f.release();
    assert.equal((await f.settle(run, 30000)).status, "completed");
    const injected = f.modelRequests.filter(request => JSON.stringify(request).includes(`Audit ${task.id}:`));
    assert.ok(injected.length > 0);
    for (const request of injected) {
      const messages = request.messages as Array<{ role: string; content: unknown }>;
      const latestUser = messages.findLast(message => message.role === "user");
      assert.ok(JSON.stringify(latestUser?.content).includes(`Audit ${task.id}:`));
    }
    const detail = await (await f.api.request(`/api/sessions/${f.sessionId}`)).json() as { messages: Array<{ content: unknown }> };
    assert.ok(!JSON.stringify(detail.messages).includes(`Audit ${task.id}:`));
    const delivered = (await f.feedback()).find(row => row.taskId === task.id)!;
    assert.equal(delivered.status, "consumed");
    assert.equal(delivered.delivery?.status, "injected");
    assert.equal(delivered.delivery?.reason, "turn_boundary");
    assert.equal(delivered.delivery?.runId, run.id);
  } finally {
    f.control.holdAfterFirstDeclaration = false; f.release();
  }
});

test("R2-CAPI-015 live feedback is not recorded as injected when the model request carrying it fails", { tags: ["agent:required"], timeout: 130000 }, async context => {
  const f = await agentArtifactFixture(context);
  const firstPath = await f.upload(`fail-${Date.now()}-a.md`, "# First live artifact\n");
  const secondPath = await f.upload(`fail-${Date.now()}-b.md`, "# Second live artifact\n");
  f.planned.push(
    { name: "declare_artifact", arguments: { path: firstPath, name: "fail-first.md" }, discover: true },
    { name: "declare_artifact", arguments: { path: secondPath, name: "fail-second.md" }, discover: true },
  );
  f.control.holdAfterFirstDeclaration = true;
  try {
    const run = await f.start("Publish both prepared files in this turn.");
    const task = (await waitFor(f.tasks, rows => rows.some(row => row.status === "completed"), 90000))[0]!;
    const ready = (await waitFor(f.feedback, rows => rows.some(row => row.taskId === task.id && row.status === "ready"), 30000))
      .find(row => row.taskId === task.id)!;
    assert.equal(ready.delivery?.status, "deferred");
    assert.equal(ready.delivery?.reason, "live_run_waiting_for_turn_boundary");
    await new Promise(done => setTimeout(done, 900));
    const beforeRelease = f.modelRequests.length;
    f.control.holdAfterFirstDeclaration = false;
    f.control.fail = true;
    f.release();
    assert.equal((await f.settle(run, 30000)).status, "failed");
    const attempted = f.modelRequests.slice(beforeRelease);
    assert.ok(attempted.some(request => JSON.stringify(request).includes(`Audit ${task.id}:`)),
      "the failed model request still carried the live feedback on the wire");
    const retained = (await f.feedback()).find(row => row.taskId === task.id)!;
    assert.equal(retained.status, "ready");
    assert.equal(retained.delivery?.status, "deferred");
    assert.equal(retained.delivery?.reason, "run_ended_before_injection");
    assert.equal(retained.delivery?.runId, run.id);
  } finally {
    f.control.holdAfterFirstDeclaration = false; f.control.fail = false; f.release();
  }
});

test("R2-CAPI-015 live feedback delivery is finalized before the failed run becomes observable", { tags: ["agent:required"], timeout: 130000 }, async context => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = await agentArtifactFixture(context, {}, undefined, undefined, {
    createSessionStore: (root, config) => {
      const store = new SessionStore(root, {
        gatewayIdleTimeoutMs: config.gatewayIdleTimeoutMs,
        gatewayTurnTimeoutMs: config.gatewayTurnTimeoutMs,
        kernelIdleTimeoutMs: config.kernelIdleTimeoutMs,
        permissionWaitTimeoutMs: config.permissionWaitTimeoutMs,
        runnerExecTimeoutMs: config.runnerExecTimeoutMs,
      }, {
        runnerMaxOutputBytes: config.runnerMaxOutputBytes,
        runnerMaxWorkspaceBytes: config.runnerMaxWorkspaceBytes,
        uploadMaxFileBytes: config.workspaceUpload.maxFileBytes,
        uploadMaxRequestBytes: config.workspaceUpload.maxRequestBytes,
      }, config.memoryGraph.neo4jPassword, config.memoryGraph.available !== false, config.accountsBaseUrl);
      const record = store.recordReviewFeedbackDelivery.bind(store);
      store.recordReviewFeedbackDelivery = async (sessionId, feedbackId, delivery) => {
        if (delivery.reason === "run_ended_before_injection") {
          entered.resolve();
          await release.promise;
        }
        return record(sessionId, feedbackId, delivery);
      };
      return store;
    },
  });
  const firstPath = await f.upload(`ordered-${Date.now()}-a.md`, "# First ordered artifact\n");
  const secondPath = await f.upload(`ordered-${Date.now()}-b.md`, "# Second ordered artifact\n");
  f.planned.push(
    { name: "declare_artifact", arguments: { path: firstPath, name: "ordered-first.md" }, discover: true },
    { name: "declare_artifact", arguments: { path: secondPath, name: "ordered-second.md" }, discover: true },
  );
  f.control.holdAfterFirstDeclaration = true;
  try {
    const run = await f.start("Publish both prepared files in this turn.");
    const task = (await waitFor(f.tasks, rows => rows.some(row => row.status === "completed"), 90000))[0]!;
    const ready = (await waitFor(f.feedback, rows => rows.some(row => row.taskId === task.id && row.status === "ready"), 30000))
      .find(row => row.taskId === task.id)!;
    assert.equal(ready.delivery?.reason, "live_run_waiting_for_turn_boundary");
    await new Promise(done => setTimeout(done, 900));
    f.control.holdAfterFirstDeclaration = false;
    f.control.fail = true;
    f.release();
    await Promise.race([
      entered.promise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("feedback delivery finalization never started")), 30000).unref()),
    ]);
    const observed = await (await f.api.request(`/api/sessions/${f.sessionId}/runs/${run.id}`)).json() as SessionRun;
    assert.notEqual(observed.status, "failed", "a failed run status must not be visible before feedback delivery is finalized");
    const events = await (await f.api.request(`/api/sessions/${f.sessionId}/runs/${run.id}/events`)).json() as Array<{ event: { type: string } }>;
    assert.equal(events.some(row => row.event.type === "run.failed"), false, "run.failed must not be emitted before feedback delivery is finalized");
    release.resolve();
    assert.equal((await f.settle(run, 30000)).status, "failed");
    const retained = (await f.feedback()).find(row => row.taskId === task.id)!;
    assert.equal(retained.status, "ready");
    assert.equal(retained.delivery?.status, "deferred");
    assert.equal(retained.delivery?.reason, "run_ended_before_injection");
    assert.equal(retained.delivery?.runId, run.id);
  } finally {
    f.control.holdAfterFirstDeclaration = false; f.control.fail = false; release.resolve(); f.release();
  }
});

test("R2-CAPI-015 live feedback keeps a registered vision image after the tool-result block", { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "feedback-vision-st-"));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  await writeFile(join(root, "photo.png"), png);
  const marker = await registerVisionImage(join(root, "photo.png"));
  assert.ok(marker);
  const feedback = "Audit audit-task-1:\nReviewer findings: check the attached image.";
  const seen: unknown[][] = [];
  const delivered: string[] = [];
  const streamer = (async (_endpoint: unknown, _system: unknown, history: unknown[]) => {
    seen.push(history);
    return {
      assistantMessage: { role: "assistant", content: "ok" },
      toolCalls: [],
      streamDiagnostics: { protocol: "openai-chat-completions", unparseableSsePayloads: 0 },
    };
  }) as typeof streamModelTurn;
  const policy: ModelClientPolicy = { maxRetries: 0, maxTokens: 1000, requestTimeoutMs: 1000 };
  const controller = new AbortController();
  const token = "tokentokentokentokentoken";
  const gateway = prepareModelGateway({
    baseUrl: "http://provider.test", model: "claude-x", apiProtocol: "anthropic-messages",
  }, policy, controller.signal, streamer, undefined, {
    progress() {},
    takeReviewFeedback: () => feedback,
    reviewFeedbackDelivered: (value) => { delivered.push(value); },
  }, token, undefined, true);
  const server = createServer((request, response) => { void gateway.handle(request, response); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-flash",
        messages: [
          { role: "user", content: "这是啥" },
          { role: "assistant", content: "", tool_calls: [
            { id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } },
            { id: "c2", type: "function", function: { name: "list_files", arguments: "{}" } },
          ] },
          { role: "tool", tool_call_id: "c1", content: `The image photo.png is attached.\n${marker}` },
          { role: "tool", tool_call_id: "c2", content: "photo.png" },
        ],
      }),
    });
    assert.equal(response.status, 200);
    await response.text();
    const history = seen[0] as Array<{ role: string; content: unknown }>;
    assert.deepEqual(history.map((message) => message.role), ["user", "assistant", "tool", "tool", "user"]);
    const imageMessage = history[4]!;
    assert.ok(Array.isArray(imageMessage.content));
    const parts = imageMessage.content as Array<{ type: string; text?: string; image_url?: { url?: string } }>;
    assert.equal(parts.some((part) => part.type === "image_url" && part.image_url?.url?.startsWith("data:image/png;base64,")), true);
    assert.equal(parts.at(-1)?.type, "text");
    assert.equal(parts.at(-1)?.text, feedback);
    assert.deepEqual(delivered, [feedback]);
  } finally {
    server.close();
    controller.abort();
    await rm(root, { recursive: true, force: true });
  }
});
