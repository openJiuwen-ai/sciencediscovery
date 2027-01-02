// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";

import { readDeclaredArtifact, type DeclaredArtifactOutputLike } from "../e2e/declared-artifact.ts";
import {
  analyzeDeclareArtifactEvents,
  collectEventSnapshots,
  decideDeliveryRecovery,
  DEFAULT_DELIVERY_REPAIR_TIMEOUT_MS,
  MAX_DELIVERY_REPAIR_TIMEOUT_MS,
  postBoundedRepairMessage,
  resolveDeliveryRepairTimeoutMs,
} from "../e2e/packaged-delivery-recovery.ts";

interface Fixture {
  contentById?: Record<string, { body?: string; status?: number }>;
  files?: string;
  outputs?: DeclaredArtifactOutputLike[];
  outputsStatus?: number;
  outputsBody?: string;
}

function declaredOutput(
  name: string,
  versionId: string,
  versionNumber = 1,
  createdAt = "2026-12-22T14:51:00.000Z",
  artifact: Record<string, unknown> = {},
): DeclaredArtifactOutputLike {
  return {
    artifact: { id: `artifact-${versionId}`, logicalName: name, name, ...artifact },
    version: { createdAt, id: versionId, mediaType: "text/markdown", turnId: "run-1", version: versionNumber },
  };
}

function fixtureFetch(fixture: Fixture) {
  const calls: Array<{ headers: Record<string, string>; path: string; url: string }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const path = new URL(url).pathname;
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    calls.push({ headers, path, url });
    if (path.endsWith("/files")) {
      return new Response(fixture.files ?? "[]", { status: 200 });
    }
    if (path.endsWith("/artifact-outputs")) {
      return new Response(fixture.outputsBody ?? JSON.stringify(fixture.outputs ?? []), {
        status: fixture.outputsStatus ?? 200,
      });
    }
    const contentMatch = path.match(/\/artifact-versions\/([^/]+)\/content$/u);
    if (contentMatch) {
      const versionId = decodeURIComponent(contentMatch[1]!);
      const entry = fixture.contentById?.[versionId];
      return new Response(entry?.body ?? "", { status: entry?.status ?? 404 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

test("declared subagent artifact succeeds when /files lists only a script and helper never requests /files", async () => {
  const scriptOnlyFiles = JSON.stringify([{ path: "generate_stat_report.py" }]);
  assert.doesNotMatch(scriptOnlyFiles, /\.md/iu, "the pre-fix /files regex assertion fails on this fixture");
  const fake = fixtureFetch({
    contentById: { "version-1": { body: "# Statistical report\n\nMean: 49.5; standard deviation: 3.4.\n", status: 200 } },
    files: scriptOnlyFiles,
    outputs: [declaredOutput("subagents/a5403942/stat-report.md", "version-1")],
  });

  const result = await readDeclaredArtifact({
    apiOrigin: "http://127.0.0.1:43210/",
    artifactName: "stat-report.md",
    fetchImpl: fake.fetchImpl,
    headers: { authorization: "Bearer local-token" },
    sessionId: "session-1",
  });

  assert.equal(result.artifactName, "subagents/a5403942/stat-report.md");
  assert.equal(result.versionId, "version-1");
  assert.match(result.content, /Statistical report/u);
  assert.deepEqual(fake.calls.map((call) => call.path), [
    "/api/sessions/session-1/artifact-outputs",
    "/api/sessions/session-1/artifact-versions/version-1/content",
  ]);
  assert.ok(fake.calls.every((call) => !call.path.endsWith("/files")), "helper must not query the workspace /files listing");
});

test("newest matching declared version is selected even when outputs arrive out of order", async () => {
  const fake = fixtureFetch({
    contentById: {
      "version-1": { body: "older report", status: 200 },
      "version-2": { body: "latest report", status: 200 },
    },
    outputs: [
      declaredOutput("stat-report.md", "version-2", 2, "2026-12-22T14:52:00.000Z"),
      declaredOutput("notes.md", "notes-1", 1, "2026-12-22T14:53:00.000Z"),
      declaredOutput("stat-report.md", "version-1", 1, "2026-12-22T14:51:00.000Z"),
    ],
  });

  const result = await readDeclaredArtifact({
    apiOrigin: "http://127.0.0.1:43210",
    artifactName: "stat-report.md",
    fetchImpl: fake.fetchImpl,
    headers: { authorization: "Bearer local-token" },
    sessionId: "session-1",
  });

  assert.equal(result.versionId, "version-2");
  assert.equal(result.versionNumber, 2);
  assert.equal(result.content, "latest report");
  assert.ok(!fake.calls.some((call) => call.path.includes("/version-1/content")));
});

test("missing declared artifact fails before requesting content", async () => {
  const fake = fixtureFetch({
    contentById: { "other-1": { body: "# Other", status: 200 } },
    outputs: [declaredOutput("other-report.md", "other-1")],
  });

  await assert.rejects(
    readDeclaredArtifact({
      apiOrigin: "http://127.0.0.1:43210",
      artifactName: "stat-report.md",
      fetchImpl: fake.fetchImpl,
      headers: { authorization: "Bearer local-token" },
      sessionId: "session-1",
    }),
    /Declared artifact stat-report\.md was not found/u,
  );
  assert.ok(!fake.calls.some((call) => call.path.includes("/content")));
});

test("non-OK artifact list and non-OK content responses fail loudly", async () => {
  const listFailure = fixtureFetch({ outputsStatus: 500 });
  await assert.rejects(
    readDeclaredArtifact({
      apiOrigin: "http://127.0.0.1:43210",
      artifactName: "stat-report.md",
      fetchImpl: listFailure.fetchImpl,
      headers: { authorization: "Bearer local-token" },
      sessionId: "session-1",
    }),
    /Failed to list declared artifacts.*HTTP 500/u,
  );

  const contentFailure = fixtureFetch({
    contentById: { "version-1": { body: "missing", status: 404 } },
    outputs: [declaredOutput("stat-report.md", "version-1")],
  });
  await assert.rejects(
    readDeclaredArtifact({
      apiOrigin: "http://127.0.0.1:43210",
      artifactName: "stat-report.md",
      fetchImpl: contentFailure.fetchImpl,
      headers: { authorization: "Bearer local-token" },
      sessionId: "session-1",
    }),
    /content request failed: HTTP 404/u,
  );
});

test("empty or whitespace-only declared content fails", async () => {
  for (const body of ["", " \n\t  "]) {
    const fake = fixtureFetch({
      contentById: { "version-1": { body, status: 200 } },
      outputs: [declaredOutput("stat-report.md", "version-1")],
    });
    await assert.rejects(
      readDeclaredArtifact({
        apiOrigin: "http://127.0.0.1:43210",
        artifactName: "stat-report.md",
        fetchImpl: fake.fetchImpl,
        headers: { authorization: "Bearer local-token" },
        sessionId: "session-1",
      }),
      /content is empty/u,
    );
  }
});

test("unrelated names such as stat-report.md.bak and my-stat-report.md do not match", async () => {
  const fake = fixtureFetch({
    contentById: {
      "bak-1": { body: "# Not the declared report", status: 200 },
      "bak-2": { body: "# Not the declared report either", status: 200 },
      "prefix-1": { body: "# Wrong artifact", status: 200 },
    },
    outputs: [
      declaredOutput("stat-report.md.bak", "bak-1"),
      declaredOutput("reports/stat-report.md.bak", "bak-2"),
      declaredOutput("my-stat-report.md", "prefix-1"),
    ],
  });

  await assert.rejects(
    readDeclaredArtifact({
      apiOrigin: "http://127.0.0.1:43210",
      artifactName: "stat-report.md",
      fetchImpl: fake.fetchImpl,
      headers: { authorization: "Bearer local-token" },
      sessionId: "session-1",
    }),
    /Declared artifact stat-report\.md was not found/u,
  );
  assert.ok(!fake.calls.some((call) => call.path.includes("/content")));
});

test("auth and custom headers are forwarded to both packaged client API requests", async () => {
  const headers = { authorization: "Bearer packaged-token", "x-e2e-case": "j5" };
  const fake = fixtureFetch({
    contentById: { "version-1": { body: "# Report", status: 200 } },
    outputs: [declaredOutput("stat-report.md", "version-1", 1, "2026-12-22T14:51:00.000Z", {
      logicalName: "subagents/a5403942/stat-report.md",
      name: "subagents/a5403942/stat-report.md",
    })],
  });

  await readDeclaredArtifact({
    apiOrigin: "http://127.0.0.1:43210",
    artifactName: "stat-report.md",
    fetchImpl: fake.fetchImpl,
    headers,
    sessionId: "session-1",
  });

  assert.equal(fake.calls.length, 2);
  for (const call of fake.calls) {
    assert.equal(call.headers.authorization, "Bearer packaged-token");
    assert.equal(call.headers["x-e2e-case"], "j5");
  }
});

test("event snapshot helper collects per-run and subagent streams and preserves request failures", async () => {
  const calls: string[] = [];
  const snapshots = await collectEventSnapshots({
    children: [{ id: "child-1" }],
    prefix: "/api/sessions/session-1",
    runs: [{ id: "run-1" }, { id: "run-2" }],
    api: async (path) => {
      calls.push(path);
      if (path === "/api/sessions/session-1/runs/run-2/events") throw new Error("events failed");
      if (path.includes("/streams/")) {
        return [{
          event: {
            step: { id: "call-s", kind: "tool", status: "completed", toolCallId: "call-s", toolName: "declare_artifact" },
            subagentId: "child-1",
            type: "subagent.step",
          },
        }];
      }
      return [{
        event: {
          trace: {
            details: { ok: true, artifact: { memory_uri: "artifact://trace.md" } },
            name: "declare_artifact",
            status: "completed",
          },
          type: "tool.completed",
        },
      }];
    },
  });

  assert.deepEqual(calls, [
    "/api/sessions/session-1/runs/run-1/events",
    "/api/sessions/session-1/runs/run-1/streams/subagent-child-1/events",
    "/api/sessions/session-1/runs/run-2/events",
    "/api/sessions/session-1/runs/run-2/streams/subagent-child-1/events",
  ]);
  assert.ok(Array.isArray(snapshots["run-1"]));
  assert.ok(Array.isArray(snapshots["run-1/subagent-child-1"]));
  assert.deepEqual(snapshots["run-2"], { error: "events failed" });
  assert.ok(Array.isArray(snapshots["run-2/subagent-child-1"]));
});

test("declare_artifact event analysis distinguishes unavailable, error, permission-denied, non-invocation and success", () => {
  const unavailable = analyzeDeclareArtifactEvents({
    "run-1": [{
      event: {
        trace: {
          details: { error: { code: "UNKNOWN_TOOL", message: "Unknown tool: declare_artifact" }, ok: false },
          id: "call-unavailable",
          name: "declare_artifact",
          output: "Unknown tool: declare_artifact",
          status: "failed",
        },
        type: "tool.completed",
      },
    }],
  });
  assert.equal(unavailable.classification, "tool-unavailable");
  assert.equal(unavailable.toolAvailable, false);
  assert.equal(unavailable.primaryFailure?.id, "call-unavailable");
  assert.equal(unavailable.primaryFailure?.name, "declare_artifact");
  assert.match(unavailable.primaryFailure?.error ?? "", /Unknown tool/u);

  const failed = analyzeDeclareArtifactEvents({
    "run-1": [
      { event: { trace: { id: "call-err", name: "declare_artifact", status: "running" }, type: "tool.started" } },
      {
        event: {
          trace: {
            details: { error: { code: "ARTIFACT_NAME_COLLISION", message: "Name collision" }, ok: false },
            id: "call-err",
            name: "declare_artifact",
            status: "failed",
          },
          type: "tool.completed",
        },
      },
    ],
  });
  assert.equal(failed.classification, "tool-error");
  assert.equal(failed.toolAvailable, true);
  assert.equal(failed.calls.length, 1, "started and completed events for one call merge into one record");
  assert.equal(failed.primaryFailure?.id, "call-err");
  assert.match(failed.primaryFailure?.error ?? "", /Name collision/u);

  const denied = analyzeDeclareArtifactEvents({
    "run-1": [
      {
        event: {
          request: {
            decision: "denied",
            description: { kind: "tool-call", toolName: "declare_artifact" },
            id: "perm-1",
            resource: "workspace-code",
            state: "denied",
            summary: "Denied by the user.",
            toolCallId: "call-denied",
          },
          type: "permission.resolved",
        },
      },
      {
        event: {
          trace: { id: "call-denied", name: "declare_artifact", output: "Denied by the user.", status: "failed" },
          type: "tool.completed",
        },
      },
    ],
  });
  assert.equal(denied.classification, "permission-denied");
  assert.equal(denied.primaryFailure?.id, "call-denied");
  assert.equal(denied.primaryFailure?.name, "declare_artifact");
  assert.match(denied.primaryFailure?.error ?? "", /Denied by the user/u);
  assert.equal(denied.permissionDenials.length, 1);

  const subagentDenied = analyzeDeclareArtifactEvents({
    "run-1/subagent-child-1": [{
      event: {
        step: {
          content: "Denied by the user.",
          details: { error: { code: "PERMISSION_DENIED", message: "Denied by the user." }, ok: false },
          id: "call-sub",
          kind: "tool",
          status: "failed",
          toolCallId: "call-sub",
          toolName: "declare_artifact",
        },
        subagentId: "child-1",
        type: "subagent.step",
      },
    }],
  });
  assert.equal(subagentDenied.classification, "permission-denied");
  assert.equal(subagentDenied.primaryFailure?.id, "call-sub");
  assert.match(subagentDenied.primaryFailure?.error ?? "", /Denied by the user/u);

  const nonInvocation = analyzeDeclareArtifactEvents({
    "run-1": [
      { event: { trace: { id: "call-shell", name: "run_shell", status: "completed" }, type: "tool.completed" } },
      { event: { type: "assistant.snapshot", content: "All done." } },
    ],
    "run-1/subagent-child-1": { error: "HTTP 500" },
  });
  assert.equal(nonInvocation.classification, "model-non-invocation");
  assert.equal(nonInvocation.invoked, false);
  assert.equal(nonInvocation.calls.length, 0);
  assert.equal(nonInvocation.toolAvailable, undefined);
  assert.deepEqual(nonInvocation.snapshotErrors, [{ error: "HTTP 500", key: "run-1/subagent-child-1" }]);

  const declaredOther = analyzeDeclareArtifactEvents({
    "run-1": [{
      event: {
        trace: {
          details: { ok: true, artifact: { name: "chart.png" } },
          id: "call-other",
          name: "declare_artifact",
          output: "Artifact declared",
          status: "completed",
        },
        type: "tool.completed",
      },
    }],
  });
  assert.equal(declaredOther.classification, "declared-without-required-files");
  assert.equal(declaredOther.toolAvailable, true);
  assert.equal(declaredOther.primaryFailure, undefined);
  assert.equal(declaredOther.calls[0]?.outcome, "completed");
});

test("benign Hyperbot dispatched disposition keeps successful declare_artifact completed and allows repair", () => {
  const succeeded = analyzeDeclareArtifactEvents({
    "run-1": [{
      event: {
        trace: {
          details: {
            artifact: { id: "artifact-trace", logicalName: "trace.md", name: "trace.md" },
            disposition: "dispatched",
            version: { id: "version-trace-1", version: 1 },
          },
          id: "call-dispatched",
          name: "declare_artifact",
          status: "completed",
        },
        type: "tool.completed",
      },
    }],
  });

  assert.equal(succeeded.classification, "declared-without-required-files");
  assert.equal(succeeded.invoked, true);
  assert.equal(succeeded.toolAvailable, true);
  assert.equal(succeeded.failures.length, 0);
  assert.equal(succeeded.primaryFailure, undefined);
  assert.equal(succeeded.calls.length, 1);
  assert.equal(succeeded.calls[0]?.id, "call-dispatched");
  assert.equal(succeeded.calls[0]?.outcome, "completed");
  assert.equal(succeeded.calls[0]?.error, undefined);

  const decision = decideDeliveryRecovery({
    diagnostics: succeeded,
    missing: ["answer.txt"],
    repairAttempts: 0,
  });
  assert.equal(decision.action, "repair");
  assert.equal(decision.attempt, 1);
  assert.match(decision.prompt ?? "", /answer\.txt/u);

  const discovered = analyzeDeclareArtifactEvents({
    "run-1": [{
      event: {
        trace: {
          details: { disposition: "discovered" },
          id: "call-discovered",
          name: "declare_artifact",
          status: "completed",
        },
        type: "tool.completed",
      },
    }],
  });
  assert.equal(discovered.calls[0]?.outcome, "completed");
  assert.equal(discovered.primaryFailure, undefined);

  const rejected = analyzeDeclareArtifactEvents({
    "run-1": [{
      event: {
        trace: {
          details: { disposition: "validation_rejected" },
          id: "call-validation-rejected",
          name: "declare_artifact",
          status: "completed",
        },
        type: "tool.completed",
      },
    }],
  });
  assert.equal(rejected.classification, "tool-error");
  assert.equal(rejected.primaryFailure?.id, "call-validation-rejected");
  assert.equal(decideDeliveryRecovery({
    diagnostics: rejected,
    missing: ["answer.txt"],
  }).action, "fail");

  const permissionRejected = analyzeDeclareArtifactEvents({
    "run-1": [{
      event: {
        trace: {
          details: { disposition: "permission_rejected" },
          id: "call-permission-rejected",
          name: "declare_artifact",
          status: "completed",
        },
        type: "tool.completed",
      },
    }],
  });
  assert.equal(permissionRejected.classification, "permission-denied");
  assert.equal(permissionRejected.primaryFailure?.id, "call-permission-rejected");
});

test("partial declare_artifact batch failure fails immediately with cited path instead of repair", () => {
  const partial = analyzeDeclareArtifactEvents({
    "run-1": [{
      event: {
        trace: {
          details: {
            artifacts: [
              {
                artifact_id: "artifact-trace",
                name: "trace.md",
                ok: true,
                origin: "produced",
                path: "trace.md",
                version: 1,
                version_id: "version-trace-1",
              },
              {
                error: "Artifact declaration failed: citation required",
                errorDetails: {
                  code: "ARTIFACT_CITATION_REQUIRED",
                  guidance: "Call declare_claim before declare_artifact.",
                  message: "Artifact citation is required before publication",
                  retryable: true,
                },
                ok: false,
                path: "answer.txt",
              },
            ],
          },
          id: "call-batch",
          name: "declare_artifact",
          output: JSON.stringify({ artifacts: [{ ok: true, path: "trace.md" }, { ok: false, path: "answer.txt" }] }),
          status: "completed",
        },
        type: "tool.completed",
      },
    }],
  });

  assert.equal(partial.classification, "tool-error");
  assert.equal(partial.invoked, true);
  assert.equal(partial.toolAvailable, true);
  assert.equal(partial.calls.length, 1);
  assert.equal(partial.calls[0]?.outcome, "tool-error");
  assert.equal(partial.primaryFailure?.id, "call-batch");
  assert.equal(partial.primaryFailure?.name, "declare_artifact");
  assert.deepEqual(partial.primaryFailure?.failedPaths, ["answer.txt"]);
  assert.deepEqual(partial.primaryFailure?.failedItems, [{
    code: "ARTIFACT_CITATION_REQUIRED",
    error: "Artifact citation is required before publication",
    path: "answer.txt",
  }]);
  assert.match(partial.primaryFailure?.error ?? "", /answer\.txt/u);
  assert.match(partial.primaryFailure?.error ?? "", /Artifact citation is required/u);

  const decision = decideDeliveryRecovery({
    diagnostics: partial,
    missing: ["answer.txt"],
    repairAttempts: 0,
  });
  assert.equal(decision.action, "fail");
  assert.equal(decision.call?.id, "call-batch");
  assert.match(decision.reason, /call-batch/u);
  assert.match(decision.reason, /answer\.txt/u);
  assert.match(decision.reason, /Artifact citation is required/u);

  const partialPermission = analyzeDeclareArtifactEvents({
    "run-1": [{
      event: {
        trace: {
          details: {
            artifacts: [
              { name: "trace.md", ok: true, path: "trace.md" },
              { error: { code: "PERMISSION_DENIED", message: "Denied by the user." }, ok: false, path: "answer.txt" },
            ],
          },
          id: "call-batch-denied",
          name: "declare_artifact",
          status: "completed",
        },
        type: "tool.completed",
      },
    }],
  });
  assert.equal(partialPermission.classification, "permission-denied");
  assert.equal(partialPermission.primaryFailure?.id, "call-batch-denied");
  assert.deepEqual(partialPermission.primaryFailure?.failedPaths, ["answer.txt"]);
  assert.equal(decideDeliveryRecovery({
    diagnostics: partialPermission,
    missing: ["answer.txt"],
  }).action, "fail");

  const partialUnavailable = analyzeDeclareArtifactEvents({
    "run-1": [{
      event: {
        trace: {
          details: {
            artifacts: [
              { name: "trace.md", ok: true, path: "trace.md" },
              { error: "Error: Tool 'declare_artifact' is not available under the current run capability policy.", ok: false, path: "answer.txt" },
            ],
          },
          id: "call-batch-unavailable",
          name: "declare_artifact",
          status: "completed",
        },
        type: "tool.completed",
      },
    }],
  });
  assert.equal(partialUnavailable.classification, "tool-unavailable");
  assert.equal(partialUnavailable.primaryFailure?.id, "call-batch-unavailable");
  assert.deepEqual(partialUnavailable.primaryFailure?.failedPaths, ["answer.txt"]);
  assert.equal(decideDeliveryRecovery({
    diagnostics: partialUnavailable,
    missing: ["answer.txt"],
  }).action, "fail");
});

test("delivery recovery fails on recorded tool failure and sends at most one bounded repair otherwise", () => {
  const unavailable = analyzeDeclareArtifactEvents({
    "run-1": [{
      event: {
        trace: {
          details: { error: { code: "TOOL_UNAVAILABLE", message: "declare_artifact is unavailable" }, ok: false },
          id: "call-u",
          name: "declare_artifact",
          status: "failed",
        },
        type: "tool.completed",
      },
    }],
  });
  const fail = decideDeliveryRecovery({ diagnostics: unavailable, missing: ["trace.md", "answer.txt"] });
  assert.equal(fail.action, "fail");
  assert.equal(fail.call?.id, "call-u");
  assert.equal(fail.exhausted, undefined);
  assert.match(fail.reason, /call-u/u);

  const nonInvocation = analyzeDeclareArtifactEvents({});
  const repair = decideDeliveryRecovery({
    diagnostics: nonInvocation,
    missing: ["trace.md", "answer.txt"],
    repairAttempts: 0,
  });
  assert.equal(repair.action, "repair");
  assert.equal(repair.attempt, 1);
  assert.match(repair.prompt ?? "", /declare_artifact/u);
  assert.match(repair.prompt ?? "", /trace\.md/u);
  assert.match(repair.prompt ?? "", /answer\.txt/u);
  assert.match(repair.prompt ?? "", /exact logical name "trace\.md"/u);
  assert.match(repair.prompt ?? "", /exact logical name "answer\.txt"/u);

  const exhausted = decideDeliveryRecovery({
    diagnostics: nonInvocation,
    missing: ["answer.txt"],
    repairAttempts: 1,
  });
  assert.equal(exhausted.action, "fail");
  assert.equal(exhausted.exhausted, true);
  assert.equal(exhausted.prompt, undefined);
  assert.equal(exhausted.call, undefined);
  assert.match(exhausted.reason, /still missing after 1 bounded repair/u);

  const declaredOther = analyzeDeclareArtifactEvents({
    "run-1": [{
      event: { trace: { id: "call-ok", name: "declare_artifact", status: "completed" }, type: "tool.completed" },
    }],
  });
  const repairOther = decideDeliveryRecovery({
    diagnostics: declaredOther,
    missing: ["answer.txt"],
    repairAttempts: 0,
  });
  assert.equal(repairOther.action, "repair");
  assert.match(repairOther.prompt ?? "", /answer\.txt/u);
  assert.doesNotMatch(repairOther.prompt ?? "", /trace\.md/u);
  assert.match(repairOther.reason, /completed without declaring/u);

  const completedZeroOutput = decideDeliveryRecovery({
    diagnostics: nonInvocation,
    missing: ["trace.md", "answer.txt"],
    repairAttempts: 1,
  });
  assert.equal(completedZeroOutput.action, "fail", "a completed run with zero declarations is never accepted after the single repair");
  assert.equal(decideDeliveryRecovery({ diagnostics: nonInvocation, missing: [] }).action, "delivered");
});

test("bounded repair POST sends the repair prompt once with run id and times out through its abort signal", async () => {
  let seen: { init?: RequestInit; url?: string } = {};
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    seen = { init, url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url };
    return new Response("event-stream", {
      headers: { "x-sciencediscovery-run-id": "run-repair-1" },
      status: 200,
    });
  }) as typeof fetch;

  const result = await postBoundedRepairMessage({
    content: "Repair missing trace.md and answer.txt with declare_artifact",
    fetchImpl: fakeFetch,
    headers: { authorization: "Bearer local-token" },
    timeoutMs: 1_234,
    url: "http://127.0.0.1:43210/api/sessions/session-1/messages",
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(result.runId, "run-repair-1");
  assert.equal(seen.url, "http://127.0.0.1:43210/api/sessions/session-1/messages");
  assert.equal(seen.init?.method, "POST");
  const headers = new Headers(seen.init?.headers);
  assert.equal(headers.get("content-type"), "application/json");
  assert.equal(headers.get("authorization"), "Bearer local-token");
  assert.deepEqual(JSON.parse(String(seen.init?.body)), {
    content: "Repair missing trace.md and answer.txt with declare_artifact",
  });

  const nonOk = await postBoundedRepairMessage({
    content: "repair",
    fetchImpl: (async () => new Response("Session not found", { status: 404 })) as typeof fetch,
    headers: {},
    timeoutMs: 1_000,
    url: "http://127.0.0.1:43210/api/sessions/missing/messages",
  });
  assert.equal(nonOk.ok, false);
  assert.equal(nonOk.status, 404);
  assert.match(nonOk.error ?? "", /HTTP 404/u);

  let signalSeen: AbortSignal | undefined;
  let aborted = false;
  const hangingFetch = ((_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    signalSeen = init?.signal ?? undefined;
    return new Promise<Response>((_resolve, reject) => {
      signalSeen?.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("aborted"));
      }, { once: true });
    });
  }) as typeof fetch;
  const started = Date.now();
  const timedOut = await postBoundedRepairMessage({
    content: "repair",
    fetchImpl: hangingFetch,
    headers: {},
    timeoutMs: 25,
    url: "http://127.0.0.1:43210/api/sessions/session-1/messages",
  });
  assert.ok(Date.now() - started < 1_000, "bounded repair must return promptly after its timeout");
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.timedOut, true);
  assert.equal(signalSeen?.aborted, true);
  assert.equal(aborted, true);
  assert.match(timedOut.error ?? "", /timed out after 25ms/u);
});

test("repair timeout resolution defaults to the bounded 600_000 ms ceiling and honours smaller overrides", () => {
  assert.equal(DEFAULT_DELIVERY_REPAIR_TIMEOUT_MS, 600_000);
  assert.equal(MAX_DELIVERY_REPAIR_TIMEOUT_MS, 600_000);
  assert.equal(resolveDeliveryRepairTimeoutMs(undefined), 600_000);
  assert.equal(resolveDeliveryRepairTimeoutMs(""), 600_000);
  assert.equal(resolveDeliveryRepairTimeoutMs("not-a-number"), 600_000);
  assert.equal(resolveDeliveryRepairTimeoutMs("-5"), 600_000);
  assert.equal(resolveDeliveryRepairTimeoutMs("120000"), 120_000);
  assert.equal(resolveDeliveryRepairTimeoutMs("9999999"), 600_000);
});
