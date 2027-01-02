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

/** A decision rotates the Permission Epoch even when it denies (the store does
 *  this for every decision, deny included), so the refusal must not be mistaken
 *  for one a later grant replaced (#1599 review). */
test("a denial's own epoch rotation does not forget the refusal", async () => {
  let current = epoch("epoch-1");
  let asked = 0;
  let emitted = 0;
  const runtime = createAgentPermissionRuntime(current, {
    emitRequired: () => { emitted += 1; },
    readAuthorization: () => undefined,
    readEpoch: () => current,
    requestPermission: async () => {
      asked += 1;
      return { allowed: false, request: request("permission-" + asked) };
    },
    waitForDecision: async (pending) => {
      // The store creates a new epoch for the denial and writes it on the session.
      current = epoch("epoch-2");
      return { ...pending, state: "denied" };
    },
  });

  await assert.rejects(
    () => runtime.requirePrivilege({ action: "code", resource: "workspace-code", summary: "Run code" }),
    /denied/i,
  );
  assert.equal(asked, 1, "the first request asks");
  assert.equal(emitted, 1, "and shows one card");
  assert.equal(runtime.getEpoch().id, "epoch-2", "the denial's epoch rotation is picked up");

  await assert.rejects(
    () => runtime.requirePrivilege({ action: "code", resource: "workspace-code", summary: "Run code" }),
    /rest of this turn/,
  );
  assert.equal(asked, 1, "the denial's own rotation must not re-ask");
  assert.equal(emitted, 1, "and must not raise a second card");
});

/** A grant made later in the turn replaces earlier refusals, whichever allow
 *  path carried it (#1599 review). */
test("a later grant in the turn starts it clean", async () => {
  let current = epoch("epoch-1");
  let asked = 0;
  let emitted = 0;
  const runtime = createAgentPermissionRuntime(current, {
    emitRequired: () => { emitted += 1; },
    readAuthorization: (id) => authorization(id),
    readEpoch: () => current,
    requestPermission: async (action) => {
      asked += 1;
      if (action === "connector") {
        current = epoch("epoch-2");
        return { allowed: true, authorization: authorization("authorization-connector") };
      }
      return { allowed: false, request: request("permission-" + asked) };
    },
    waitForDecision: async (pending) => ({ ...pending, state: "denied" }),
  });

  await assert.rejects(
    () => runtime.requirePrivilege({ action: "code", resource: "workspace-code", summary: "Run code" }),
    /denied/i,
  );
  assert.equal(asked, 1);

  await runtime.requirePrivilege({ action: "connector", resource: "arxiv:search", summary: "Search arXiv" });
  assert.equal(asked, 2, "the connector grant is asked and allowed");

  await assert.rejects(
    () => runtime.requirePrivilege({ action: "code", resource: "workspace-code", summary: "Run code" }),
    /denied/i,
  );
  assert.equal(asked, 3, "the grant replaced the earlier refusal");
  assert.equal(emitted, 2, "and the capability is asked again rather than replayed");
});

/** The replay must keep the decision's own word, not render a cancelled or
 *  timed-out question as a refusal, and must not report a second question that
 *  was never shown (#1599 review, #1765). */
test("a replayed refusal keeps the decision's own word", async () => {
  for (const state of ["denied", "expired", "cancelled"] as const) {
    let asked = 0;
    const runtime = createAgentPermissionRuntime(epoch("epoch-1"), {
      emitRequired: () => {},
      readAuthorization: () => undefined,
      readEpoch: () => epoch("epoch-1"),
      requestPermission: async () => {
        asked += 1;
        return { allowed: false, request: request("permission-" + asked) };
      },
      waitForDecision: async (pending) => ({ ...pending, state }),
    });

    await assert.rejects(
      () => runtime.requirePrivilege({ action: "code", resource: "workspace-code", summary: "Run code" }),
      state === "denied" ? /denied/i : state === "expired" ? /timed out unanswered/i : /cancelled/i,
    );
    const replay = await runtime
      .requirePrivilege({ action: "code", resource: "workspace-code", summary: "Run code" })
      .then(() => "", (error: Error) => error.message);
    assert.equal(asked, 1, `${state}: the replay asks nothing new`);
    assert.doesNotMatch(replay, /asked \d+ times/, `${state}: no count that did not happen`);
    if (state === "expired") {
      assert.match(replay, /timed out unanswered earlier in this turn/);
      assert.doesNotMatch(replay, /Permission denied/);
    } else if (state === "cancelled") {
      assert.match(replay, /cancelled before a decision earlier in this turn/);
      assert.doesNotMatch(replay, /Permission denied/);
    } else {
      assert.match(replay, /Permission denied for the rest of this turn/);
    }
  }
});

/** An automatic allow takes no decision, so it must not discard a refusal the
 *  reader made (#1599 review). In the store this path is a standing grant,
 *  `always_allow`, or an approved preflight — none of them asks anybody. */
test("an automatic allow does not forget a refusal the reader made", async () => {
  let asked = 0;
  let emitted = 0;
  const runtime = createAgentPermissionRuntime(epoch("epoch-1"), {
    emitRequired: () => { emitted += 1; },
    readAuthorization: (id) => authorization(id),
    readEpoch: () => epoch("epoch-1"),
    requestPermission: async (action) => {
      asked += 1;
      if (action === "connector") return { allowed: true, authorization: authorization("authorization-connector") };
      return { allowed: false, request: request("permission-" + asked) };
    },
    waitForDecision: async (pending) => ({ ...pending, state: "denied" }),
  });

  await assert.rejects(
    () => runtime.requirePrivilege({ action: "code", resource: "workspace-code", summary: "Run code" }),
    /denied/i,
  );
  assert.equal(asked, 1);
  assert.equal(emitted, 1);

  // No card, no epoch rotation, no reader decision: just a standing grant.
  await runtime.requirePrivilege({ action: "connector", resource: "arxiv:search", summary: "Search arXiv" });
  assert.equal(asked, 2, "the auto-allowed capability does not ask");

  await assert.rejects(
    () => runtime.requirePrivilege({ action: "code", resource: "workspace-code", summary: "Run code" }),
    /rest of this turn/,
  );
  assert.equal(asked, 2, "the automatic allow must not re-ask the refused capability");
  assert.equal(emitted, 1, "and must not raise a second card");
});

test("an Auto authorization is reported to the run without a card", async () => {
  const currentEpoch = epoch("epoch-1");
  const auto: PermissionAuthorization = {
    action: "code",
    approvalMode: "auto",
    createdAt: "2026-01-01T00:00:00.000Z",
    id: "auto-1",
    outcome: "allowed",
    permissionEpochId: currentEpoch.id,
    projectId: "project-1",
    reason: "The command only reads files in the session workspace.",
    resource: "workspace-code",
    sessionId: "session-1",
    source: "auto",
  };
  const seen: PermissionAuthorization[] = [];
  const runtime = createAgentPermissionRuntime(currentEpoch, {
    emitRequired: () => { throw new Error("Auto must not raise a card"); },
    onAutoAuthorized: (authorization) => seen.push(authorization),
    readAuthorization: () => undefined,
    readEpoch: () => currentEpoch,
    requestPermission: async () => ({ allowed: true, authorization: auto }),
    waitForDecision: async () => { throw new Error("Auto must not wait"); },
  });
  const result = await runtime.requirePrivilege({ action: "code", resource: "workspace-code", summary: "Run code" });
  assert.equal(result, auto);
  assert.deepEqual(seen, [auto]);
});

/** #3168: a run with human input disabled never waits on a card. A privilege
 *  that would ask the reader is refused at once, the card is never emitted,
 *  and the refusal sticks for the turn. */
test("humanInputDisabled refuses a card-requiring privilege without emitting or waiting", async () => {
  let asked = 0;
  let emitted = 0;
  let waited = 0;
  const runtime = createAgentPermissionRuntime(epoch("epoch-1"), {
    emitRequired: () => { emitted += 1; },
    humanInputDisabled: true,
    readAuthorization: () => undefined,
    readEpoch: () => epoch("epoch-1"),
    requestPermission: async () => {
      asked += 1;
      return { allowed: false, request: request("permission-" + asked) };
    },
    waitForDecision: async () => {
      waited += 1;
      throw new Error("human input disabled: must not wait");
    },
  });

  await assert.rejects(
    () => runtime.requirePrivilege({ action: "code", resource: "workspace-code", summary: "Run code" }),
    /Human input is disabled for this run/,
  );
  assert.equal(asked, 1, "the capability is checked once");
  assert.equal(emitted, 0, "no permission card is emitted");
  assert.equal(waited, 0, "the run never pauses for a decision");

  // The refusal is remembered for the turn: no second check, same refusal.
  await assert.rejects(
    () => runtime.requirePrivilege({ action: "code", resource: "workspace-code", summary: "Run code" }),
    /Human input is disabled for this run/,
  );
  assert.equal(asked, 1, "the refused capability is not re-checked");
  assert.equal(emitted, 0);
});

test("humanInputDisabled still lets an already-allowed privilege through", async () => {
  const allowed = authorization("authorization-1");
  const runtime = createAgentPermissionRuntime(epoch("epoch-1"), {
    emitRequired: () => { throw new Error("human input disabled: must not emit"); },
    humanInputDisabled: true,
    readAuthorization: (id) => id === allowed.id ? allowed : undefined,
    readEpoch: () => epoch("epoch-1"),
    requestPermission: async () => ({ allowed: true, authorization: allowed }),
    waitForDecision: async () => { throw new Error("human input disabled: must not wait"); },
  });
  const result = await runtime.requirePrivilege({ action: "code", resource: "workspace-code", summary: "Run code" });
  assert.equal(result.id, "authorization-1");
});

test("humanInputDisabled asks only a dry run so a refusal leaves no pending request", async () => {
  // #3168 review F6: the check must not persist a pending PermissionRequest for
  // a privilege it is about to refuse anyway.
  const seenContexts: Array<{ dryRun?: boolean }> = [];
  const runtime = createAgentPermissionRuntime(epoch("epoch-1"), {
    emitRequired: () => { throw new Error("human input disabled: must not emit"); },
    humanInputDisabled: true,
    readAuthorization: () => undefined,
    readEpoch: () => epoch("epoch-1"),
    requestPermission: async (_action, _resource, _summary, context) => {
      seenContexts.push(context ?? {});
      return { allowed: false, request: request("permission-dry") };
    },
    waitForDecision: async () => { throw new Error("human input disabled: must not wait"); },
  });
  await assert.rejects(
    () => runtime.requirePrivilege({ action: "code", resource: "workspace-code", summary: "Run code" }),
    /Human input is disabled for this run/,
  );
  assert.equal(seenContexts.length, 1);
  assert.equal(seenContexts[0]!.dryRun, true, "the refusal asks a dry run, not a persisted pending request");
});
