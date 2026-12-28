// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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

/**
 * E2E-M07-07 (capability-gated): artifact provenance boundary contract on the
 * real HTTP server, SessionStore and CAS.
 *
 * Pins the standalone Issue #2907 hard assertion: an unknown artifact on the
 * versions route must answer 404 like the sibling content and provenance
 * routes, without leaking internal paths or tokens.
 */
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});
import assert from "node:assert/strict";

import { apiFixture } from "./http.fixture.js";
import { SessionStore } from "./store.js";

type ProjectCreated = { id: string; firstSession: { id: string } };

async function fixture(context: { after(fn: () => Promise<unknown>): void }) {
  let store: SessionStore | undefined;
  const api = await apiFixture(context, {}, {}, {
    createSessionStore: (root, config) => {
      store = new SessionStore(root, {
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
      return store;
    },
  });
  assert.ok(store, "the fixture captured the production SessionStore");
  const created = await api.json("/api/projects", { name: `m07 provenance ${Date.now()}` }, "POST");
  assert.equal(created.status, 201, await created.clone().text());
  const project = await created.json() as ProjectCreated;
  return { api, sessionId: project.firstSession.id, projectId: project.id };
}

test("E2E-M07-07 an unknown artifact answers 404 on versions like content and provenance", async context => {
  const seed = await fixture(context);
  const { api, sessionId } = seed;
  const base = `/api/sessions/${sessionId}`;

  const unknownVersions = await api.request(`${base}/artifacts/artifact-unknown/versions`);
  assert.equal(unknownVersions.status, 404);
  const unknownVersionsText = await unknownVersions.text();
  assert.equal(unknownVersionsText.includes(api.root), false, "the temp data path is not echoed");
  assert.equal(unknownVersionsText.includes(api.config.authToken), false, "the API token is not echoed");
  assert.equal(/owned|auth-token|password|\/workspace\/|\/tmp\//i.test(unknownVersionsText), false);
  assert.deepEqual(JSON.parse(unknownVersionsText), { error: "Artifact not found" });

  const unknownContent = await api.request(`${base}/artifact-versions/version-unknown/content`);
  assert.equal(unknownContent.status, 404);
  assert.deepEqual(JSON.parse(await unknownContent.text()), { error: "Artifact version not found" });

  const unknownProvenance = await api.request(`${base}/artifact-versions/version-unknown/provenance`);
  assert.equal(unknownProvenance.status, 404);
  assert.deepEqual(JSON.parse(await unknownProvenance.text()), { error: "Artifact version not found" });
});
