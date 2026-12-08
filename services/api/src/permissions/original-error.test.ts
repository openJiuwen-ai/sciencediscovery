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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { PermissionWaitExpiredError } from "@sciencediscovery/schema";
import type { PermissionRequest } from "@sciencediscovery/schema";

import type { SessionStore } from "../store.js";
import { waitForPermissionDecision } from "./index.js";

/** The publication inside this module fails exactly the way a broken store does. */
const RUN_NOT_FOUND = () => new Error("Run not found");

function request(): PermissionRequest {
  return {
    action: "shell",
    id: "permission-1",
    resource: "/workspace",
    state: "pending",
    summary: "Run the analysis",
  } as unknown as PermissionRequest;
}

test("the error that ended the wait is the one the caller sees, not the cleanup's", async () => {
  // Incident B in #2127: the wait's own `catch` publishes the cancelled request
  // on the store that just failed, so a bare `await` there replaced the real
  // cause with "Run not found" — the run then reported the symptom of the
  // cleanup rather than the reason it stopped.
  const original = Object.assign(new Error("ENODATA: no data available, read"), { code: "ENODATA" });
  const store = {
    cancelPendingPermissionRequest: async () => ({ ...request(), state: "cancelled" }),
    getPermissionRequest: () => { throw original; },
    updateSessionRunStatusIfCurrent: async () => undefined,
  } as unknown as SessionStore;
  const runWait = {
    emit: async () => { throw RUN_NOT_FOUND(); },
    runId: "run-1",
    sessionId: "session-1",
  };

  await assert.rejects(
    waitForPermissionDecision(store, request(), 60_000, undefined, runWait),
    (error: Error) => {
      assert.equal(error, original, "the original cause is rethrown unchanged");
      assert.equal(error.message, "ENODATA: no data available, read");
      return true;
    },
  );
});

test("an expired wait still ends as an expired wait when the cleanup cannot publish", async () => {
  // The other publication site: the wait ran out, so the request is retired as
  // `expired`, and that publication fails on the same broken store. The caller
  // must still receive the expired-wait error that ends the run, not the
  // cleanup's "Run not found".
  const pending = { ...request(), state: "pending" };
  const store = {
    expirePendingPermissionRequest: async () => ({ ...request(), state: "expired" }),
    getPermissionRequest: () => pending,
    updateSessionRunStatusIfCurrent: async () => undefined,
  } as unknown as SessionStore;
  const runWait = {
    emit: async () => { throw RUN_NOT_FOUND(); },
    runId: "run-1",
    sessionId: "session-1",
  };

  await assert.rejects(
    waitForPermissionDecision(store, request(), 5, undefined, runWait),
    (error: Error) => {
      assert.ok(error instanceof PermissionWaitExpiredError, `expected an expired wait, got ${error.message}`);
      return true;
    },
  );
});

test("a wait that can publish still reports the reason it ended", async () => {
  // Positive control for the two cases above: with a working store the original
  // error comes through for the ordinary reason too, so the assertions are not
  // passing because every path ends in "Run not found".
  const original = new Error("Permission request disappeared before it was decided");
  const published: string[] = [];
  const store = {
    cancelPendingPermissionRequest: async () => ({ ...request(), state: "cancelled" }),
    getPermissionRequest: () => { throw original; },
    updateSessionRunStatusIfCurrent: async () => undefined,
  } as unknown as SessionStore;
  const runWait = {
    emit: async (event: { type: string }) => { published.push(event.type); },
    runId: "run-1",
    sessionId: "session-1",
  };

  await assert.rejects(
    waitForPermissionDecision(store, request(), 60_000, undefined, runWait),
    (error: Error) => error === original,
  );
  assert.deepEqual(published, ["permission.resolved"]);
});
