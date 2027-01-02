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
 * E2E-M07-31 (capability-gated): trajectory API boundary contract on the real
 * SessionStore behind the HTTP server.
 *
 * Covers the input-rows request bounds, unknown Session/detail 404s, no-store
 * headers, the event-budget warning, export count agreement and a malformed
 * stream line. Real provider/model execution is not needed for these routes;
 * the test seeds the store's on-disk run files under its owned temp dataDir and
 * keeps the real API server and Store unchanged.
 */
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { apiFixture } from "./http.fixture.js";

type ProjectCreated = { id: string; firstSession: { id: string } };

async function ownedSession(api: Awaited<ReturnType<typeof apiFixture>>) {
  const created = await api.json("/api/projects", { name: `m07 trajectory ${Date.now()}` }, "POST");
  assert.equal(created.status, 201, await created.clone().text());
  const project = await created.json() as ProjectCreated;
  return { projectId: project.id, sessionId: project.firstSession.id };
}

async function seedRun(dataDir: string, sessionId: string, runId: string, events: string[]) {
  await mkdir(join(dataDir, "session-runs"), { recursive: true });
  await mkdir(join(dataDir, "run-events", sessionId, runId), { recursive: true });
  const createdAt = "2026-12-01T10:00:00.000Z";
  await writeFile(join(dataDir, "session-runs", `${sessionId}.json`), JSON.stringify([{
    createdAt,
    id: runId,
    prompt: "Owned trajectory run",
    queueOrder: 1,
    sessionId,
    settingsSnapshot: {},
    status: "completed",
  }]));
  await writeFile(join(dataDir, "run-events", sessionId, runId, "main.jsonl"), `${events.join("\n")}\n`);
}

test("E2E-M07-31 input-rows bounds, unknown resources and no-store headers", async context => {
  const api = await apiFixture(context);
  const { sessionId } = await ownedSession(api);
  const base = `/api/sessions/${sessionId}/trajectory`;

  const noIds = await api.request(`${base}/input-rows`);
  assert.equal(noIds.status, 400);
  assert.equal(noIds.headers.get("cache-control"), "no-store");
  assert.match(await noIds.text(), /ids is required/);

  const distinct = Array.from({ length: 41 }, (_, index) => `context:r${index + 1}`);
  const tooMany = await api.request(`${base}/input-rows?ids=${distinct.join(",")}`);
  assert.equal(tooMany.status, 400);
  assert.equal(tooMany.headers.get("cache-control"), "no-store");
  assert.match(await tooMany.text(), /at most 40 ids per request/);

  // Repeating one id 41 times collapses to one request instead of tripping the cap.
  const duplicates = Array.from({ length: 41 }, () => "context:same").join(",");
  const deduped = await api.request(`${base}/input-rows?ids=${duplicates}`);
  assert.equal(deduped.status, 200);
  assert.equal(deduped.headers.get("cache-control"), "no-store");
  const dedupedBody = await deduped.json() as { requests: Array<{ id: string; missing?: boolean }>; sessionId: string };
  assert.equal(dedupedBody.sessionId, sessionId);
  assert.equal(dedupedBody.requests.length, 1);
  assert.equal(dedupedBody.requests[0]?.id, "context:same");
  assert.equal(dedupedBody.requests[0]?.missing, true);

  const detail = await api.request(`${base}/detail?id=unknown-entry`);
  assert.equal(detail.status, 404);
  assert.equal(detail.headers.get("cache-control"), "no-store");
  assert.match(await detail.text(), /Trajectory entry not found/);

  const missingSession = await api.request("/api/sessions/no-such-session/trajectory");
  assert.equal(missingSession.status, 404);
  assert.match(await missingSession.text(), /Session not found/);

  const missingDetailOnMissingSession = await api.request("/api/sessions/no-such-session/trajectory/detail?id=x");
  assert.equal(missingDetailOnMissingSession.status, 404);
  assert.match(await missingDetailOnMissingSession.text(), /Session not found/);

  const index = await api.request(base);
  assert.equal(index.status, 200);
  assert.equal(index.headers.get("cache-control"), "no-store");
  const body = await index.json() as { sessionId: string; entries: unknown[]; untimedEntries?: unknown[]; warnings: string[] };
  assert.equal(body.sessionId, sessionId);
  assert.deepEqual(body.entries, []);
  assert.deepEqual(body.warnings, []);

  const exported = await api.request(`${base}/export`);
  assert.equal(exported.status, 200);
  assert.equal(exported.headers.get("cache-control"), "no-store");
  assert.match(exported.headers.get("content-type") ?? "", /application\/x-ndjson/);
  assert.match(exported.headers.get("content-disposition") ?? "", /attachment; filename=trajectory\.ndjson/);
  const lines = (await exported.text()).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(lines[0]?.type, "trajectory");
  assert.equal(lines.at(-1)?.type, "complete");
  assert.equal(lines.at(-1)?.entries, lines.length - 2);
});

test("E2E-M07-31 event budget trims the oldest events with a warning and keeps export counts consistent", async context => {
  const api = await apiFixture(context);
  const { sessionId } = await ownedSession(api);
  const runId = "run-budget";
  const records = Array.from({ length: 1005 }, (_, index) => JSON.stringify({
    createdAt: "2026-12-01T10:00:01.000Z",
    event: { type: "assistant.delta", delta: `chunk-${index + 1}` },
    sequence: index + 1,
  }));
  await seedRun(api.root, sessionId, runId, records);
  const previous = process.env.SCIENCE_AGENT_TRAJECTORY_MAX_EVENTS;
  process.env.SCIENCE_AGENT_TRAJECTORY_MAX_EVENTS = "1000";
  try {
    const index = await api.request(`/api/sessions/${sessionId}/trajectory`);
    assert.equal(index.status, 200, await index.clone().text());
    const body = await index.json() as { warnings: string[]; entries: unknown[]; untimedEntries?: unknown[] };
    assert.ok(
      body.warnings.some((warning) => warning.includes("Only the newest 1,000 recorded Run events are shown") && warning.includes("5 older events were left out")),
      JSON.stringify(body.warnings),
    );
    const exported = await api.request(`/api/sessions/${sessionId}/trajectory/export`);
    assert.equal(exported.status, 200);
    const lines = (await exported.text()).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    const header = lines[0] as { entries?: unknown[]; untimedEntries?: unknown[]; warnings?: string[]; type?: string };
    const footer = lines.at(-1) as { entries?: number; type?: string };
    assert.equal(header.type, "trajectory");
    assert.ok(header.warnings?.some((warning) => warning.includes("1,000 recorded Run events")));
    assert.equal(footer.type, "complete");
    assert.equal(footer.entries, lines.length - 2);
    assert.equal(footer.entries, (header.entries?.length ?? 0) + (header.untimedEntries?.length ?? 0));
  } finally {
    if (previous === undefined) delete process.env.SCIENCE_AGENT_TRAJECTORY_MAX_EVENTS;
    else process.env.SCIENCE_AGENT_TRAJECTORY_MAX_EVENTS = previous;
  }
});

test("E2E-M07-31 a malformed stream line is skipped without a 500 or a fabricated entry", async context => {
  const api = await apiFixture(context);
  const { sessionId } = await ownedSession(api);
  const runId = "run-corrupt";
  const good = JSON.stringify({
    createdAt: "2026-12-01T10:00:01.000Z",
    event: { type: "assistant.delta", delta: "valid-line" },
    sequence: 1,
  });
  await seedRun(api.root, sessionId, runId, [good, "{not valid json", JSON.stringify({ createdAt: "bad" })]);
  const index = await api.request(`/api/sessions/${sessionId}/trajectory`);
  assert.equal(index.status, 200, await index.clone().text());
  const body = await index.json() as { entries: Array<{ preview?: string; label?: string }>; warnings: string[] };
  assert.equal(body.entries.some((entry) => `${entry.preview ?? ""} ${entry.label ?? ""}`.includes("not valid json")), false);
  const detail = await api.request(`/api/sessions/${sessionId}/trajectory/detail?id=never-recorded`);
  assert.equal(detail.status, 404);
});

test("E2E-M07-31 an invalid event budget value is refused instead of being clamped", async context => {
  const api = await apiFixture(context);
  const { sessionId } = await ownedSession(api);
  const previous = process.env.SCIENCE_AGENT_TRAJECTORY_MAX_EVENTS;
  process.env.SCIENCE_AGENT_TRAJECTORY_MAX_EVENTS = "10";
  try {
    const response = await api.request(`/api/sessions/${sessionId}/trajectory`);
    assert.notEqual(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
  } finally {
    if (previous === undefined) delete process.env.SCIENCE_AGENT_TRAJECTORY_MAX_EVENTS;
    else process.env.SCIENCE_AGENT_TRAJECTORY_MAX_EVENTS = previous;
  }
});
