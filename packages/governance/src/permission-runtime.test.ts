// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import type { PermissionAuthorization, PermissionEpoch, PermissionRequest } from "@sciencediscovery/schema";

import { createAgentPermissionRuntime } from "./permission-runtime.js";

function epoch(id: string): PermissionEpoch {
  return {
    createdAt: "2026-01-01T00:00:00.000Z",
    environmentRevisionId: "environment-1",
    id,
    mounts: [],
    networkPolicy: "none",
    reason: "test",
    secretRefs: [],
    sessionId: "session-1",
  };
}

function request(id: string, state: PermissionRequest["state"] = "pending"): PermissionRequest {
  return {
    action: "code",
    createdAt: "2026-01-01T00:00:00.000Z",
    id,
    resource: "workspace-code",
    sessionId: "session-1",
    state,
    summary: "Run code",
  };
}

function authorization(id: string): PermissionAuthorization {
  return {
    action: "code",
    approvalMode: "ask_for_dangerous",
    createdAt: "2026-01-01T00:00:00.000Z",
    id,
    outcome: "allowed",
    permissionEpochId: "epoch-2",
    projectId: "project-1",
    resource: "workspace-code",
    sessionId: "session-1",
    source: "user_once",
  };
}

test("governance permission runtime emits through the root sink and refreshes a shared live epoch", async () => {
  let currentEpoch = epoch("epoch-1");
  let checks = 0;
  const emitted: string[] = [];
  const allowed = authorization("authorization-1");
  const runtime = createAgentPermissionRuntime(currentEpoch, {
    emitRequired: (pending) => emitted.push(pending.id),
    readAuthorization: (id) => id === allowed.id ? allowed : undefined,
    readEpoch: () => currentEpoch,
    requestPermission: async () => {
      checks += 1;
      return { allowed: false, request: request("request-1") };
    },
    waitForDecision: async (pending) => {
      currentEpoch = epoch("epoch-2");
      return {
        ...pending,
        decisionEpochId: currentEpoch.id,
        permissionAuthorizationId: allowed.id,
        state: "allowed",
      };
    },
  });

  await runtime.requirePrivilege({
    action: "code",
    resource: "workspace-code",
    summary: "Run code",
  });

  assert.deepEqual(emitted, ["request-1"]);
  assert.equal(checks, 1);
  assert.equal(runtime.getEpoch().id, "epoch-2");
});

test("permission runtime reuses an existing grant without emitting approval UI", async () => {
  let checks = 0;
  const covered = authorization("authorization-covered");
  const runtime = createAgentPermissionRuntime(epoch("epoch-1"), {
    emitRequired: () => assert.fail("existing grants must not emit a permission card"),
    readAuthorization: () => covered,
    readEpoch: () => epoch("epoch-1"),
    requestPermission: async () => {
      checks += 1;
      return { allowed: true, authorization: covered };
    },
    waitForDecision: async () => assert.fail("existing grants must not wait"),
  });

  await runtime.requirePrivilege({
    action: "connector",
    resource: "pubmed",
    summary: "Query PubMed",
  });
  assert.equal(checks, 1);
});

test("manual permission decisions resume only their own action", async () => {
  const requests = new Map([
    ["code", request("request-code")],
    ["connector", {
      ...request("request-connector"),
      action: "connector" as const,
      resource: "arxiv:search",
      summary: "Search arXiv",
    }],
  ]);
  const decisions = new Map<string, PermissionRequest>();
  const waiters = new Map<string, (decision: PermissionRequest) => void>();
  const authorizations = new Map<string, PermissionAuthorization>();
  const emitted: string[] = [];
  const runtime = createAgentPermissionRuntime(epoch("epoch-1"), {
    emitRequired: (pending) => emitted.push(pending.id),
    readAuthorization: (id) => authorizations.get(id),
    readEpoch: () => epoch("epoch-2"),
    requestPermission: async (action) => ({ allowed: false, request: requests.get(action)! }),
    waitForDecision: (pending) => new Promise((resolve) => waiters.set(pending.id, resolve)),
  });

  let codeCompleted = false;
  let connectorCompleted = false;
  const codeRun = runtime.requirePrivilege({
    action: "code",
    resource: "workspace-code",
    summary: "Run code",
  }).then(() => {
    codeCompleted = true;
  });
  const connectorRun = runtime.requirePrivilege({
    action: "connector",
    resource: "arxiv:search",
    summary: "Search arXiv",
  }).then(() => {
    connectorCompleted = true;
  });
  await Promise.resolve();
  assert.deepEqual(emitted.toSorted(), ["request-code", "request-connector"]);

  const codeAuthorization = authorization("authorization-code");
  authorizations.set(codeAuthorization.id, codeAuthorization);
  const allowed = {
    ...requests.get("code")!,
    decisionEpochId: "epoch-2",
    permissionAuthorizationId: codeAuthorization.id,
    state: "allowed" as const,
  };
  decisions.set(allowed.id, allowed);
  waiters.get(allowed.id)!(allowed);
  await codeRun;
  assert.equal(codeCompleted, true);
  assert.equal(connectorCompleted, false, "an unrelated pending action must remain paused");

  const denied = { ...requests.get("connector")!, state: "denied" as const };
  decisions.set(denied.id, denied);
  waiters.get(denied.id)!(denied);
  await assert.rejects(connectorRun, /Permission denied: Search arXiv/);
});

/** A privilege whose wait ended without an answer must not be reported as a
 *  refusal (#1765). "Denied" says the user read the question and said no;
 *  saying that about a question nobody answered is a false record and sends the
 *  reader looking for a decision they never made. Each unanswered state keeps
 *  its own wording, and a real refusal keeps the old one. */
test("an unanswered authorization is not reported as a refusal", async () => {
  const outcomes = [
    { expected: /Permission wait timed out unanswered.*not executed.*: Run code/, state: "expired" as const },
    { expected: /Permission request was cancelled.*not executed.*: Run code/, state: "cancelled" as const },
    { expected: /Permission denied: Run code/, state: "denied" as const },
  ];
  for (const outcome of outcomes) {
    const runtime = createAgentPermissionRuntime(epoch("epoch-1"), {
      emitRequired: () => {},
      readAuthorization: () => undefined,
      readEpoch: () => epoch("epoch-1"),
      requestPermission: async () => ({ allowed: false, request: request(`request-${outcome.state}`) }),
      waitForDecision: async (pending) => ({ ...pending, state: outcome.state }),
    });
    await assert.rejects(
      runtime.requirePrivilege({ action: "code", resource: "workspace-code", summary: "Run code" }),
      outcome.expected,
      `state ${outcome.state} must produce its own wording`,
    );
  }
});


test("a refusal is remembered for the rest of the turn (#1599)", async () => {
  let asked = 0;
  let emitted = 0;
  const runtime = createAgentPermissionRuntime(epoch("epoch-1"), {
    emitRequired: () => { emitted += 1; },
    readAuthorization: () => undefined,
    readEpoch: () => epoch("epoch-1"),
    requestPermission: async () => {
      asked += 1;
      return { allowed: false, request: request("permission-" + asked) };
    },
    waitForDecision: async (pending) => ({ ...pending, state: "denied" }),
  });

  await assert.rejects(
    () => runtime.requirePrivilege({ action: "code", resource: "workspace-code", summary: "Run code" }),
    /denied/i,
  );
  assert.equal(asked, 1, "the first request asks");
  assert.equal(emitted, 1, "and shows one card");

  // The same capability again: no second card, and the result says the answer
  // still stands so the agent stops shopping for another tool.
  await assert.rejects(
    () => runtime.requirePrivilege({ action: "code", resource: "workspace-code", summary: "Run code" }),
    /rest of this turn/,
  );
  assert.equal(asked, 1, "a refused capability is not asked twice in one turn");
  assert.equal(emitted, 1, "and raises no second card");

  // A different capability of the same action is a different question.
  await assert.rejects(
    () => runtime.requirePrivilege({ action: "code", resource: "workspace-other", summary: "Other work" }),
    /denied/i,
  );
  assert.equal(asked, 2, "another capability still asks");
});

test("a new Permission Epoch starts clean", async () => {
  let asked = 0;
  let current = epoch("epoch-1");
  const runtime = createAgentPermissionRuntime(current, {
    emitRequired: () => {},
    readAuthorization: (id) => authorization(id),
    readEpoch: () => current,
    requestPermission: async () => {
      asked += 1;
      return asked === 1
        ? { allowed: false, request: request("permission-1") }
        : { allowed: true, authorization: authorization("authorization-1") };
    },
    waitForDecision: async (pending) => ({ ...pending, state: "denied" }),
  });

  await assert.rejects(
    () => runtime.requirePrivilege({ action: "code", resource: "workspace-code", summary: "Run code" }),
    /denied/i,
  );

  // The reader granted something, which rotated the epoch: the refusal of the
  // earlier epoch no longer applies, so the capability is asked about again.
  current = epoch("epoch-2");
  const granted = await runtime.requirePrivilege({ action: "code", resource: "workspace-code", summary: "Run code" });
  assert.equal(granted.id, "authorization-1");
  assert.equal(asked, 2, "the new epoch asks instead of replaying the old refusal");
});
