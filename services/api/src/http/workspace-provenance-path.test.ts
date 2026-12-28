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
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { apiFixture } from "../http.fixture.js";
import { apiLog } from "../logging.js";

async function json<T>(response: Response, status: number): Promise<T> {
  const text = await response.text();
  assert.equal(response.status, status, text);
  return JSON.parse(text) as T;
}

test("workspace provenance refuses traversal and absolute paths with 400 and no unclassified error", async (context) => {
  const api = await apiFixture(context);
  const project = await json<{ id: string; firstSession: { id: string } }>(
    await api.json("/api/projects", { name: "Provenance path containment" }, "POST"),
    201,
  );
  const sessionId = project.firstSession.id;
  // A readable file beside the workspace makes a leaked traversal observable.
  const secretPath = resolve(api.root, "projects", project.id, "sessions", sessionId, "secret.txt");
  await mkdir(dirname(secretPath), { recursive: true });
  await writeFile(secretPath, "top secret workspace sibling\n");

  const written = await api.json(`/api/sessions/${sessionId}/files`, { path: "notes.txt", content: "visible\n" }, "POST");
  assert.equal(written.status, 201, await written.clone().text());
  const valid = await api.request(`/api/sessions/${sessionId}/workspace/provenance?path=notes.txt`);
  assert.equal(valid.status, 200, await valid.clone().text());
  const validBody = await valid.json() as { currentRevision?: unknown };
  assert.ok(validBody.currentRevision, "a valid workspace file still returns its provenance");

  const errors: string[] = [];
  context.mock.method(apiLog, "error", (event: string) => { errors.push(event); });
  // Hard assertions archived for Issue #2908 (E2E-M07-07) live here instead of
  // draft PR #2914's ST spec, which is unmerged and owns that file path.
  for (const { label, query } of [
    { label: "../secret.txt", query: "..%2Fsecret.txt" },
    { label: "/etc/passwd", query: "%2Fetc%2Fpasswd" },
  ]) {
    const refused = await api.request(`/api/sessions/${sessionId}/workspace/provenance?path=${query}`);
    const text = await refused.text();
    assert.equal(refused.status, 400, `${label}: ${text}`);
    const body = JSON.parse(text) as Record<string, unknown>;
    assert.deepEqual(body, { error: "The path must name a file inside the Session workspace" });
    assert.equal(Object.hasOwn(body, "path"), false, `${label}: refusal must not include a path field`);
    assert.doesNotMatch(text, /top secret|notes\.txt|secret\.txt|passwd|currentRevision|contentHash/);
  }
  assert.equal(errors.includes("unclassified_request_error"), false,
    `a path refusal is client input, not a server fault: ${JSON.stringify(errors)}`);
});
