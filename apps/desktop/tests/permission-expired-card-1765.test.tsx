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
import { pendingPermissions, visiblePermissions } from "../src/run-stream/permission.js";
import { reduceRunStream } from "../src/run-stream/reducer.js";
import { setLanguage } from "../src/text.js";
import { AssistantTurns } from "../src/views/AssistantTurn.js";
import { PermissionCard } from "../src/views/PermissionCard.js";

// The language store is module state: leave it in the default for the next test
// file the runner loads.
afterEach(() => setLanguage("zh-CN"));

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
  assert.match(html, /需要权限/);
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

test("the card states the limit this run had, and 0 reads as unlimited", () => {
  // The run's own limit, not the current setting: settings activate on the next
  // run, so today's value would describe a wait this request never had.
  assert.match(card(request({ waitTimeoutMs: 1500 })), /最多等待 2 秒，超时后该操作不会执行/);
  assert.match(card(request({ waitTimeoutMs: 0 })), /授权等待不限时/);
  // Absent means the request predates the field: no limit can be claimed.
  const legacy = card(request());
  assert.doesNotMatch(legacy, /最多等待/);
  assert.doesNotMatch(legacy, /不限时/);
  // An expired request that predates the field still explains itself.
  assert.match(card(request({ state: "expired" })), /等待超时，本次授权已失效/);
});

test("a sub-second limit rounds up, so the card never promises less than was granted", () => {
  // 1 500 ms is a limit of 2 s: rounding down would understate the grant.
  assert.equal(waitSeconds(1500), 2);
  assert.equal(waitSeconds(1000), 1);
  assert.equal(waitSeconds(1), 1);
  assert.match(card(request({ waitTimeoutMs: 1500 })), /2 秒/);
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
  const html = turn({ endedOn: {
    action: "code",
    kind: "permission",
    outcome: "expired",
    requestId: "permission-1",
    resource: "workspace-code",
    waitTimeoutMs: 1500,
  } });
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
  } });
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
  } });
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
  // The terminal event carries the run record the server wrote, which still
  // holds the attribution because `updateSessionRun` merges rather than
  // replaces. The fold has to carry it through to the finished turn
  // (#1765, acceptance 3), while `blockedReason` — the live field — is gone.
  const state = [
    { run: { id: "run-1", status: "blocked" }, status: "blocked", type: "run.status" },
    { run: { endedOn, id: "run-1", status: "running" }, status: "running", type: "run.status" },
    { run: { endedOn, id: "run-1", status: "failed" }, status: "failed", type: "run.status" },
  ].reduce<RunStreamState>(
    (current, event) => reduceRunStream(current, event as RunStreamEvent),
    emptyRunStream(),
  );
  assert.deepEqual(state.endedOn, endedOn);
  assert.equal(state.blockedReason, undefined);
  assert.equal(state.terminal, true);
});

test("a resumed run drops a stale attribution instead of repeating it", () => {
  const state = [
    { run: { endedOn: {
      action: "code", kind: "permission", outcome: "cancelled", requestId: "p1", resource: "workspace-code",
    }, id: "run-1", status: "running" }, status: "running", type: "run.status" },
    // The run came back and moved on: the old wait is history, and a fold line
    // that kept it would claim the run is still stopped on it.
    { run: { id: "run-1", status: "completed" }, status: "completed", type: "run.status" },
  ].reduce<RunStreamState>(
    (current, event) => reduceRunStream(current, event as RunStreamEvent),
    emptyRunStream(),
  );
  assert.equal(state.endedOn, undefined);
});
