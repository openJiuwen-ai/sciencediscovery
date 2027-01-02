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

// #1765: an authorization nobody answered has to stay readable after the run
// that asked it is gone. Three things carry that on the client — the card that
// survives, the filter that keeps it, and the status line that names the
// question — and none of them is visible from the server-side tests.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { afterEach, test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import type { PermissionDescription } from "@sciencediscovery/schema";
// The runner compiles JSX with the classic runtime, so React has to be in scope.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { ApiClient } from "../src/api/client.js";
import type { PermissionRequest, RunStreamEvent, SessionRunEndedOn } from "../src/api/types.js";
import { waitSeconds } from "../src/permission-summary.js";
import { emptyRunStream, type RunStreamState } from "../src/run-stream/model.js";
import { pendingPermissions, permissionAskIndex, refusedPermissions, visiblePermissions } from "../src/run-stream/permission.js";
import { reduceRunStream } from "../src/run-stream/reducer.js";
import { setLanguage } from "../src/text.js";
import { AssistantTurns } from "../src/views/AssistantTurn.js";
import { PermissionCard } from "../src/views/PermissionCard.js";

// The language store is module state: leave it in the default for the next test
// file the runner loads.
afterEach(() => setLanguage("zh-CN"));

test("two pending asks omit title counts while retaining their request sequence", () => {
  for (const language of ["zh-CN", "en"] as const) {
    setLanguage(language);
    const html = renderToStaticMarkup(<>
      {[1, 2].map(count => <PermissionCard key={count} busy={false} interactive count={count}
        onDecision={() => {}} request={request({ id: `permission-${count}` })} />)}
    </>);
    const titles = [...html.matchAll(/<summary[^>]*>(.*?)<\/summary>/g)].map(match => match[1]);
    assert.equal(titles.length, 2);
    assert.equal(titles[0], titles[1]);
    assert.doesNotMatch(titles.join(""), /[12]/);
    assert.match(html, language === "zh-CN" ? /第 2 次请求/ : /Request 2/);
  }
});

function request(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  const description: PermissionDescription = { kind: "shell" };
  return {
    action: "code",
    createdAt: "2026-01-01T00:00:00Z",
    description,
    id: "permission-1",
    resource: "workspace-code",
    state: "pending",
    summary: "Run a shell script in the Session workspace",
    ...overrides,
  };
}

function card(value: PermissionRequest, options: { interactive?: boolean } = {}): string {
  return renderToStaticMarkup(
    <PermissionCard
      busy={false}
      interactive={options.interactive ?? true}
      onDecision={() => {}}
      request={value}
    />,
  );
}

const client = new Proxy({} as ApiClient, {
  get: () => () => Promise.reject(new Error("no request is expected from a static render")),
});

function turn(run: Partial<RunStreamState>): string {
  return renderToStaticMarkup(
    <AssistantTurns
      client={client}
      onDecide={() => Promise.resolve()}
      run={{ ...emptyRunStream(), modelName: "m", runId: "r1", ...run }}
      sessionId="s1"
    />,
  );
}

function endedRun(endedOn: SessionRunEndedOn): RunStreamState {
  return {
    ...emptyRunStream(),
    endedOn,
    error: {
      code: "permission_wait",
      message: "Permission wait timed out after 1500 ms: code workspace-code (request permission-1). Run a shell script",
      timeout: { channel: "permission_wait", limitMs: 1500, onTimeout: "failed" } as never,
    },
    modelName: "m",
    runId: "r1",
    status: "failed",
    terminal: true,
  };
}

// ── the card that outlives the run ──────────────────────────────────────────

test("an expired card stays on screen but answers to nothing", () => {
  const html = card(request({ state: "expired", waitTimeoutMs: 1500 }));
  // The question is no longer awaiting a decision, so the eyebrow must not keep
  // claiming it is.
  assert.match(html, /授权已超时/);
  assert.doesNotMatch(html, /等待授权/);
  // It has to say why it is still here and why the buttons do nothing.
  assert.match(html, /等待超时，本次授权已失效，运行未执行该操作/);
  assert.match(html, /permission-card-expired/);
  // Every answer is dead: a live button would send a decision the server
  // refuses, and `allow_matching` would be a Session grant from a dead run.
  const buttons = html.match(/<button[^>]*>/g) ?? [];
  assert.equal(buttons.length, 3);
  for (const button of buttons) assert.match(button, /disabled/);
});

test("a pending card is untouched: it still asks for a decision and keeps its buttons", () => {
  const html = card(request({ waitTimeoutMs: 1500 }));
  assert.match(html, /操作授权/);
  assert.doesNotMatch(html, /授权已超时/);
  assert.doesNotMatch(html, /permission-card-expired/);
  const buttons = html.match(/<button[^>]*>/g) ?? [];
  assert.equal(buttons.length, 3);
  for (const button of buttons) assert.doesNotMatch(button, /disabled/);
});

test("a decided card renders nothing: only pending and expired keep a card", () => {
  for (const state of ["allowed", "cancelled", "denied"] as const) {
    assert.equal(card(request({ state })), "", `${state} must not keep a card`);
  }
});

test("pending cards omit wait notices while expired cards retain their explanation", () => {
  for (const waitTimeoutMs of [undefined, 0, 1500]) {
    const html = card(request({ waitTimeoutMs }));
    assert.doesNotMatch(html, /permission-wait|最多等待|不限时/);
  }
  // An expired request that predates the field still explains itself.
  assert.match(card(request({ state: "expired" })), /等待超时，本次授权已失效/);
});

test("a sub-second limit rounds up, so the card never promises less than was granted", () => {
  // 1 500 ms is a limit of 2 s: rounding down would understate the grant.
  assert.equal(waitSeconds(1500), 2);
  assert.equal(waitSeconds(1000), 1);
  assert.equal(waitSeconds(1), 1);
});

test("the expired card is translated rather than left in the source language", () => {
  setLanguage("en");
  const html = card(request({ state: "expired", waitTimeoutMs: 1500 }));
  assert.match(html, /Permission expired/);
  assert.match(html, /The wait ran out, this request no longer grants anything/);
  assert.doesNotMatch(html, /授权已超时/);
});

// ── the filter that keeps it ────────────────────────────────────────────────

test("visiblePermissions keeps pending and expired, and drops what history has settled", () => {
  const visible = visiblePermissions([
    { request: request({ id: "a", state: "pending" }) },
    { request: request({ id: "b", state: "expired" }) },
    { request: request({ id: "c", state: "allowed" }) },
    { request: request({ id: "d", state: "cancelled" }) },
    { request: request({ id: "e", state: "denied" }) },
  ]);
  assert.deepEqual(visible.map((entry) => entry.id), ["a", "b"]);
  // `pendingPermissions` must keep its narrower meaning: the residue repair in
  // use-workspace.ts asks "is anything still waiting on this user?", and an
  // expired question is not.
  const pending = pendingPermissions([
    { request: request({ id: "a", state: "pending" }) },
    { request: request({ id: "b", state: "expired" }) },
  ]);
  assert.deepEqual(pending.map((entry) => entry.id), ["a"]);
});

test("a turn renders the expired card of the run it belongs to", () => {
  const html = turn({ permissions: [{ request: request({ state: "expired", waitTimeoutMs: 1500 }) }] });
  assert.match(html, /授权已超时/);
});

test("a turn hides the card of a request that was answered", () => {
  const html = turn({ permissions: [{ request: request({ state: "allowed" }) }] });
  assert.doesNotMatch(html, /授权已超时/);
  assert.doesNotMatch(html, /等待权限确认/);
});

// ── the status line that names the question ─────────────────────────────────

test("a run that ended on an expired wait names the question it never got an answer to", () => {
  // The status is not decoration: the server writes this field at the terminal
  // transition, so a run that carries it is a finished run. Feeding the field
  // without one would describe a shape the server never publishes.
  const html = turn({ endedOn: {
    action: "code",
    kind: "permission",
    outcome: "expired",
    requestId: "permission-1",
    resource: "workspace-code",
    waitTimeoutMs: 1500,
  }, status: "failed" });
  // The action and the resource, which the failure sentence alone does not name.
  assert.match(html, /本轮因授权等待超时结束，未执行：code · workspace-code/);
  // And the limit the wait actually had.
  assert.match(html, /最多等待 2 秒/);
});

test("a run stopped while waiting reads as stopped, not as an expiry", () => {
  const html = turn({ endedOn: {
    action: "connector",
    kind: "permission",
    outcome: "cancelled",
    requestId: "permission-2",
    resource: "pubmed",
  }, status: "cancelled" });
  assert.match(html, /本轮在等待授权时被中止，未执行：connector · pubmed/);
  assert.doesNotMatch(html, /授权等待超时结束/);
  // No limit was recorded for that wait, so none is claimed.
  assert.doesNotMatch(html, /最多等待/);
  assert.doesNotMatch(html, /不限时/);
});

test("an unlimited wait says so rather than printing zero seconds", () => {
  const html = turn({ endedOn: {
    action: "code",
    kind: "permission",
    outcome: "expired",
    requestId: "permission-3",
    resource: "workspace-code",
    waitTimeoutMs: 0,
  }, status: "failed" });
  assert.match(html, /授权等待不限时/);
  assert.doesNotMatch(html, /最多等待/);
});

test("a run with no attribution says nothing extra", () => {
  const html = turn({ ...endedRun({ action: "code", kind: "permission", outcome: "expired", requestId: "p", resource: "r" }) });
  assert.match(html, /本轮因授权等待超时结束/);
  // The same run without the field must not invent one.
  const bare = turn({ error: emptyRunStream().error, status: "failed", terminal: true });
  assert.doesNotMatch(bare, /本轮因授权等待超时结束/);
  assert.doesNotMatch(bare, /本轮在等待授权时被中止/);
});

// ── the fold that carries it ────────────────────────────────────────────────

test("endedOn reaches the finished turn, unlike blockedReason", () => {
  const endedOn = {
    action: "code" as const,
    kind: "permission" as const,
    outcome: "expired" as const,
    requestId: "permission-1",
    resource: "workspace-code",
    waitTimeoutMs: 1500,
  };
  // The shape here is the one the server publishes, in order: the run parks on
  // the question, goes back to work bare when the wait is given up on, and then
  // reaches its terminal status carrying the attribution written in the same
  // `finally`. The fold has to carry that through to the finished turn
  // (#1765, acceptance 3), while `blockedReason` — the live field — is gone.
  const state = [
    { run: { blockedReason: { kind: "permission", requestId: "permission-1" }, id: "run-1", status: "blocked" }, status: "blocked", type: "run.status" },
    { run: { blockedReason: undefined, id: "run-1", status: "running" }, status: "running", type: "run.status" },
    { run: { endedOn, id: "run-1", status: "failed" }, status: "failed", type: "run.status" },
  ].reduce<RunStreamState>(
    (current, event) => reduceRunStream(current, event as RunStreamEvent),
    emptyRunStream(),
  );
  assert.deepEqual(state.endedOn, endedOn);
  assert.equal(state.blockedReason, undefined);
  assert.equal(state.terminal, true);
  // And the finished turn says which question went unanswered.
  assert.match(turn(state), /本轮因授权等待超时结束，未执行：code · workspace-code/);
});

test("the view refuses to claim an ending on a run that is still going", () => {
  // This shape is deliberately not one the server publishes today: the field is
  // written at the terminal transition, so `endedOn` on a live run would mean
  // the server had gone back to writing it early — the regression this whole
  // change is about. The guard exists so that if it ever does, the transcript
  // stays silent rather than announcing an ending above a turn that is still
  // working. Asserted directly on the view because the fold cannot produce it.
  const html = turn({
    endedOn: { action: "code", kind: "permission", outcome: "expired", requestId: "p1", resource: "workspace-code" },
    status: "running",
  });
  assert.doesNotMatch(html, /本轮因授权等待超时结束/);
  assert.doesNotMatch(html, /本轮在等待授权时被中止/);
});

test("a resumed run drops a stale attribution instead of repeating it", () => {
  // The shape below is what the server publishes, and that is the point of this
  // test (#1765, review). The attribution is written in the `finally` that
  // gives the run its terminal status, so a run that waited, was answered and
  // carried on never carries one — its in-flight snapshots are bare. Feeding a
  // `running` snapshot *with* the field, as an earlier version of this test
  // did, asserts nothing: that shape does not occur, so the fold could have
  // latched the field forever and this would still have passed.
  const resumed = [
    { run: { id: "run-1", status: "blocked" }, status: "blocked", type: "run.status" },
    // Answered, so the run goes back to work without an attribution.
    { run: { blockedReason: undefined, id: "run-1", status: "running" }, status: "running", type: "run.status" },
    { run: { id: "run-1", status: "completed" }, status: "completed", type: "run.status" },
  ].reduce<RunStreamState>(
    (current, event) => reduceRunStream(current, event as RunStreamEvent),
    emptyRunStream(),
  );
  assert.equal(resumed.endedOn, undefined);
  // And the transcript therefore says nothing about an ending: a run that
  // finished did not end on a question.
  assert.doesNotMatch(turn(resumed), /本轮因授权等待超时结束|本轮在等待授权时被中止/);
});

test("the attribution survives only the terminal snapshot that carries it", () => {
  // The other half of the same shape: the run really does end on the wait, so
  // the terminal snapshot carries the field. Both directions are asserted in
  // one place because either alone is satisfied by a fold that always drops it
  // or always keeps it.
  const endedOn = {
    action: "code" as const,
    kind: "permission" as const,
    outcome: "expired" as const,
    requestId: "permission-1",
    resource: "workspace-code",
    waitTimeoutMs: 1500,
  };
  const ended = [
    { run: { id: "run-1", status: "blocked" }, status: "blocked", type: "run.status" },
    { run: { id: "run-1", status: "running" }, status: "running", type: "run.status" },
    { run: { endedOn, error: "Permission wait timed out after 1500 ms", id: "run-1", status: "failed" }, status: "failed", type: "run.status" },
  ].reduce<RunStreamState>(
    (current, event) => reduceRunStream(current, event as RunStreamEvent),
    emptyRunStream(),
  );
  assert.deepEqual(ended.endedOn, endedOn);
  assert.equal(ended.terminal, true);
});

// #1599 review F6: the count and the refusal filter live at the view's only
// integration point, so they are driven here rather than only by hand-built
// props. A cancelled ask is neither a card nor a refusal.
test("the turn numbers its asks and folds only the refusals it made", () => {
  const run: Partial<RunStreamState> = {
    permissions: [
      { request: request({ id: "permission-denied", state: "denied" }) },
      { request: request({ id: "permission-cancelled", state: "cancelled" }) },
      { request: request({ id: "permission-pending", state: "pending" }) },
    ],
  };
  const html = turn(run);
  assert.match(html, /第 3 次请求：/u);
  assert.match(html, /本回合已拒绝（1 次请求）/u);
  // One row, one entry: the cancelled request contributes neither.
  assert.equal((html.match(/class="permission-refused-list"/gu) ?? []).length, 1);
  assert.equal((html.match(/<li>/gu) ?? []).length, 1);
});

test("the derivations behind the count and the row are pinned", () => {
  const entries = [
    { request: request({ id: "first", state: "denied" }) },
    { request: request({ id: "second", state: "cancelled" }) },
    { request: request({ id: "third", state: "pending" }) },
  ];
  assert.deepEqual([...permissionAskIndex(entries)], [["first", 1], ["second", 2], ["third", 3]]);
  assert.deepEqual(refusedPermissions(entries).map((entry) => entry.id), ["first"]);
  // A refusal is only a refusal: a run that ended underneath the ask is not the
  // reader saying no, so it neither counts nor shows in the row.
  assert.deepEqual(refusedPermissions([{ request: request({ id: "expired", state: "expired" }) }]), []);
});
