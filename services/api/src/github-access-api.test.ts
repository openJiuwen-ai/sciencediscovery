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

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { apiFixture, ownedHttp } from "./http.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64", "model:none"],
});

const ROUTE = "/api/github-access-settings";
const TOKEN_A = "github_pat_11AAAAAA0aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN_B = "ghp_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

type Api = Awaited<ReturnType<typeof apiFixture>>;

async function body<T>(response: Response, status = 200): Promise<T> {
  const text = await response.clone().text();
  assert.equal(response.status, status, text);
  return JSON.parse(text) as T;
}

/** A Runner stub that records every persistent-kernel teardown request. */
async function runnerStub() {
  const teardowns: Array<{ reason: string; sessionId: string }> = [];
  const stub = await ownedHttp((req, res) => {
    if (req.url === "/execution-capability") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ sandbox: "none", shellHome: "host", hostNetwork: true, instanceId: "internal" }));
      return;
    }
    if (req.method === "POST" && req.url === "/kernels/teardown") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { reason: string; sessionId: string };
        teardowns.push(parsed);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ count: 0, reason: parsed.reason }));
      });
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });
  return { teardowns, stub };
}

async function createProjectAndSession(api: Api, approvalMode?: "auto" | "ask_for_dangerous") {
  const project = await body<{ id: string }>(await api.json("/api/projects", { name: "GitHub access" }, "POST"), 201);
  const session = await body<{ id: string }>(await api.json(`/api/projects/${project.id}/sessions`, {
    title: "GitHub access session",
    ...(approvalMode ? { approvalMode } : {}),
  }, "POST"), 201);
  return { project, session };
}

test("GET reports no token configured before anything is saved", async t => {
  const api = await apiFixture(t);
  const settings = await body<{ tokenConfigured: boolean }>(await api.request(ROUTE));
  assert.deepEqual(settings, { tokenConfigured: false });
});

test("PUT stores the token encrypted, never echoes it, and GET only reports the configured flag", async t => {
  const api = await apiFixture(t);
  const saved = await body<{ changed: boolean; tokenConfigured: boolean; updatedAt: string }>(
    await api.json(ROUTE, { token: TOKEN_A }),
  );
  assert.equal(saved.changed, true);
  assert.equal(saved.tokenConfigured, true);
  assert.equal(typeof saved.updatedAt, "string");
  const savedText = JSON.stringify(saved);
  assert.equal(savedText.includes(TOKEN_A), false, "a save response must not echo the token");

  const read = await body<{ tokenConfigured: boolean; updatedAt: string }>(await api.request(ROUTE));
  assert.equal(read.tokenConfigured, true);
  assert.equal(read.updatedAt, saved.updatedAt);
  assert.equal(JSON.stringify(read).includes(TOKEN_A), false, "GET must not return the token");

  // The database row holds ciphertext, never the plaintext token.
  const database = new DatabaseSync(resolve(api.root, "catalog.sqlite"), { readOnly: true });
  const row = database.prepare("SELECT encrypted_token, updated_at FROM github_sandbox_secret WHERE id = 1")
    .get() as { encrypted_token: string; updated_at: string } | undefined;
  database.close();
  assert.ok(row, "github_sandbox_secret holds the saved row");
  assert.equal(row.encrypted_token.includes(TOKEN_A), false, "stored ciphertext must not contain the token");
  assert.equal(row.updated_at, saved.updatedAt);
});

test("GitHub settings expose only the active shell mode from the local Runner", async t => {
  const runner = await runnerStub();
  t.after(runner.stub.close);
  const api = await apiFixture(t, { runnerUrl: runner.stub.url });
  assert.deepEqual(await body(await api.request(ROUTE)), {
    tokenConfigured: false, execution: { sandbox: "none", shellHome: "host", hostNetwork: true },
  });
});

test("saving the same token again is not a change and does not tear down persistent shells", async t => {
  const runner = await runnerStub();
  t.after(runner.stub.close);
  const api = await apiFixture(t, { runnerUrl: runner.stub.url });
  const { session } = await createProjectAndSession(api);
  const first = await body<{ changed: boolean }>(await api.json(ROUTE, { token: TOKEN_A }));
  assert.equal(first.changed, true);
  const toreDown = runner.teardowns.map((item) => item.sessionId);
  assert.ok(toreDown.includes(session.id), "a new token tears down the session's persistent shells");

  const countAfterFirst = runner.teardowns.length;
  const repeated = await body<{ changed: boolean }>(await api.json(ROUTE, { token: TOKEN_A }));
  assert.equal(repeated.changed, false);
  assert.equal(runner.teardowns.length, countAfterFirst, "an unchanged token must not tear down again");
});

test("replacing or removing the token tears down every unarchived session", async t => {
  const runner = await runnerStub();
  t.after(runner.stub.close);
  const api = await apiFixture(t, { runnerUrl: runner.stub.url });
  const { project, session } = await createProjectAndSession(api);
  const archived = await body<{ id: string }>(await api.json(`/api/projects/${project.id}/sessions`, {
    title: "Archived session",
  }, "POST"), 201);
  const archivedResponse = await api.request(`/api/sessions/${archived.id}/archive`, { method: "POST" });
  assert.equal(archivedResponse.status, 200, "the archived session fixture must archive");
  await api.json(ROUTE, { token: TOKEN_A });
  runner.teardowns.length = 0;

  const replaced = await body<{ changed: boolean }>(await api.json(ROUTE, { token: TOKEN_B }));
  assert.equal(replaced.changed, true);
  const tornDown = runner.teardowns.map((item) => item.sessionId);
  assert.ok(tornDown.includes(session.id), "a live session is torn down when the token changes");
  assert.equal(tornDown.includes(archived.id), false, "an archived session is not torn down");
  assert.ok(runner.teardowns.every((item) => item.reason === "GitHub access credential changed; persistent memory was lost"));

  runner.teardowns.length = 0;
  const removed = await body<{ changed: boolean; tokenConfigured: boolean; updatedAt?: string }>(
    await api.json(ROUTE, { token: null }),
  );
  assert.equal(removed.changed, true);
  assert.equal(removed.tokenConfigured, false);
  assert.equal(removed.updatedAt, undefined);
  const tornDownAgain = runner.teardowns.map((item) => item.sessionId);
  assert.ok(tornDownAgain.includes(session.id), "removing the token is applied on the next shell start");
  assert.equal(tornDownAgain.includes(archived.id), false);

  const removedAgain = await body<{ changed: boolean }>(await api.json(ROUTE, { token: null }));
  assert.equal(removedAgain.changed, false);
});

test("an unreadable stored ciphertext cannot block removal", async t => {
  const api = await apiFixture(t);
  const initial = await body<{ tokenConfigured: boolean }>(await api.request(ROUTE));
  assert.equal(initial.tokenConfigured, false, "the store must be initialized before planting the row");
  const database = new DatabaseSync(resolve(api.root, "catalog.sqlite"));
  database.prepare(
    "INSERT INTO github_sandbox_secret (id, encrypted_token, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET encrypted_token = excluded.encrypted_token, updated_at = excluded.updated_at",
  ).run("v1.AAAAAAAAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA.AAAA", "2026-01-01T00:00:00.000Z");
  database.close();

  const before = await body<{ tokenConfigured: boolean; tokenUnreadable?: boolean }>(await api.request(ROUTE));
  assert.equal(before.tokenUnreadable, true);
  assert.equal(before.tokenConfigured, true, "the stored row is reported as configured even when it cannot be decrypted");
  const removed = await body<{ changed: boolean; tokenConfigured: boolean; updatedAt?: string }>(
    await api.json(ROUTE, { token: null }),
  );
  assert.equal(removed.changed, true);
  assert.equal(removed.tokenConfigured, false);
  assert.equal(removed.updatedAt, undefined);
  const after = await body<{ tokenConfigured: boolean }>(await api.request(ROUTE));
  assert.equal(after.tokenConfigured, false);
});

test("a token of the wrong shape or an unknown field is a 400 that never reaches storage", async t => {
  const api = await apiFixture(t);
  for (const [label, requestBody, expected] of [
    ["not a token", { token: "not-a-github-token" }, "Not a GitHub token"],
    ["empty", { token: "   " }, "The GitHub token cannot be empty"],
    ["too long", { token: `ghp_${"a".repeat(20_000)}` }, "The GitHub token is too long"],
    ["non-string", { token: 123 }, "Not a GitHub token"],
    ["unknown field", { token: TOKEN_A, extra: true }, "Unknown GitHub access setting: extra"],
    ["missing token", {}, "The GitHub access setting token is required"],
  ] as const) {
    const response = await api.request(ROUTE, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(requestBody),
    });
    const payload = await body<{ error: string }>(response, 400);
    assert.equal(payload.error, expected, label);
  }
  for (const [label, raw] of [["array", "[]"], ["string", "\"x\""], ["null", "null"]] as const) {
    const response = await api.request(ROUTE, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: raw,
    });
    await body(response, 400);
    assert.ok(label);
  }
  const after = await body<{ tokenConfigured: boolean }>(await api.request(ROUTE));
  assert.equal(after.tokenConfigured, false, "a refused body must not store anything");
});
