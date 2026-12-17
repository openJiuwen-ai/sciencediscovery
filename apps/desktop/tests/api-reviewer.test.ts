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

import type { ApiClient } from "../src/api/client.js";
import {
  cancelReview,
  getReviewerSettings,
  getSessionReviewerSettings,
  listArtifactReviews,
  listReviewerAuditTasks,
  requestReview,
  REVIEWER_LEVELS,
  updateSessionReviewerSettings,
} from "../src/api/reviewer.js";

function recorder(): { calls: Array<{ path: string; init?: { body?: string; method?: string } }>; client: ApiClient } {
  const calls: Array<{ path: string; init?: { body?: string; method?: string } }> = [];
  const client = {
    request: async (path: string, init?: { body?: string; method?: string }) => {
      calls.push({ path, init });
      return {} as never;
    },
  } as unknown as ApiClient;
  return { calls, client };
}

test("the reviewer API reads the system switch and the session layer on their own routes", async () => {
  const { calls, client } = recorder();
  await getReviewerSettings(client);
  await getSessionReviewerSettings(client, "session/1");
  await listArtifactReviews(client, "session/1");
  await listReviewerAuditTasks(client, "session/1");
  assert.deepEqual(calls.map((call) => call.path), [
    "/api/reviewer-specialist/settings",
    "/api/sessions/session%2F1/reviewer-specialist/settings",
    "/api/sessions/session%2F1/artifact-reviews",
    "/api/sessions/session%2F1/reviewer-audit-tasks",
  ]);
  assert.ok(calls.every((call) => call.init === undefined), "reads carry no method or body");
});

test("a session settings write replaces both fields rather than patching one", async () => {
  const { calls, client } = recorder();
  await updateSessionReviewerSettings(client, "session-1", { automaticReviewEnabled: false, level: "deep" });
  assert.equal(calls[0]!.path, "/api/sessions/session-1/reviewer-specialist/settings");
  assert.equal(calls[0]!.init?.method, "PUT");
  assert.deepEqual(JSON.parse(calls[0]!.init!.body!), { automaticReviewEnabled: false, level: "deep" });
});

test("requesting and cancelling a review are posts that name the checkpoint", async () => {
  const { calls, client } = recorder();
  await requestReview(client, "session-1", "message-1");
  await cancelReview(client, "session-1");
  assert.equal(calls[0]!.path, "/api/sessions/session-1/reviewer-specialist/review");
  assert.equal(calls[0]!.init?.method, "POST");
  assert.deepEqual(JSON.parse(calls[0]!.init!.body!), { messageId: "message-1" });
  assert.equal(calls[1]!.path, "/api/sessions/session-1/reviewer-specialist/cancel");
  assert.equal(calls[1]!.init?.method, "POST");
  assert.equal(calls[1]!.init?.body, undefined, "a cancel carries no body");
});

test("the level list starts with the cheap deterministic pass", () => {
  assert.deepEqual(REVIEWER_LEVELS, ["quick", "deep"]);
});
