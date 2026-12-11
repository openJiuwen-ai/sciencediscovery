// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createResearchPackage, importResearchPackage } from "@sciencediscovery/research-package";
import type { ResearchContinuationOperation, Session, SessionDetail, SystemTimeoutSettings } from "@sciencediscovery/schema";
import { firstFreeEpoch, portsForEpoch, stackEnvForPorts } from "../../../application/src/ports.js";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { researchTrajectoryFixture } from "../../../test/support/research-package.fixture.js";
import { loadServerConfig } from "./bootstrap/config.js";
import { apiFixture, ownedHttp } from "./http.fixture.js";
import { waitFor } from "./native-artifact.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

async function read<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

test("R2-ISSUE-1815 the selected Windows or macOS shell port epoch reaches the Control Runner health client", async t => {
  const calls: string[] = [];
  const runner = await ownedHttp((request, response) => {
    calls.push(request.url ?? "");
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({
      execution: { ready: true }, platform: "linux", sandbox: "bubblewrap", status: "ok",
    }));
  });
  t.after(runner.close);

  // Model an occupied first two epochs; the selected Runner uses a port owned by this test.
  const unavailable = new Set([portsForEpoch(0).runnerPort, portsForEpoch(1).legacyPort]);
  const epoch = await firstFreeEpoch(port => !unavailable.has(port), 3);
  assert.equal(epoch, 2);
  const env = stackEnvForPorts({ ...portsForEpoch(epoch), runnerPort: Number(new URL(runner.url).port) });
  const { runnerUrl } = loadServerConfig({ ...env, SCIENCE_AGENT_AUTH_TOKEN: "owned-epoch-api" });
  assert.equal(runnerUrl, runner.url);

  const api = await apiFixture(t, { runnerUrl });
  type Health = { liveness?: string; status?: string; runner?: { execution?: { ready: boolean } } };
  const health = await waitFor(async () => {
    const response = await api.request("/health");
    const body = await response.json() as Health;
    if (response.status !== 503 || body.liveness !== "starting") {
      assert.equal(response.status, 200, JSON.stringify(body));
    }
    return body;
  }, body => body.liveness !== "starting");
  assert.equal(health.status, "ok");
  assert.equal(health.runner?.execution?.ready, true);
  assert.ok(calls.includes("/health"), JSON.stringify(calls));
});

test("R2-ISSUE-1821 a fresh Control API exposes the fifteen-minute shipped idle timeout and preserves an explicit override", async t => {
  const { gatewayIdleTimeoutMs, gatewayTurnTimeoutMs } = loadServerConfig({ SCIENCE_AGENT_AUTH_TOKEN: "owned-timeout-api" });
  const api = await apiFixture(t, { gatewayIdleTimeoutMs, gatewayTurnTimeoutMs });
  const settings = () => api.request("/api/timeout-settings").then(response => read<SystemTimeoutSettings>(response));
  const defaults = await settings();
  assert.equal(defaults.gatewayIdleTimeoutMs, 900_000);
  assert.equal(defaults.gatewayTurnTimeoutMs, 0);

  const configured = { ...defaults, gatewayIdleTimeoutMs: 300_000 };
  assert.deepEqual(await read(await api.json("/api/timeout-settings", configured)), configured);
  await api.stop();
  await api.start();
  assert.deepEqual(await settings(), configured);
});

test("R2-ISSUE-1870 rebuilt trajectory warnings do not prevent a writable copy of imported research", async t => {
  const api = await apiFixture(t);
  const project = await read<{ id: string; firstSession: Session }>(
    await api.json("/api/projects", { name: "Owned trajectory warning continuation" }, "POST"), 201,
  );
  const fixture = researchTrajectoryFixture();
  const { memoryGraph: _memoryGraph, ...records } = fixture.records;
  const warning = "Owned diagnostic from the exporter with an incomplete local index";
  // The package preserves both warnings. Rebuilding the trajectory view deduplicates them.
  const session = records.sessions[0]!;
  const sessions = [{
    ...session,
    trajectory: {
      ...session.trajectory,
      index: { ...session.trajectory.index, warnings: [warning, warning] },
    },
  }, ...records.sessions.slice(1)];
  const history = importResearchPackage(fixture.bytes);
  const archive = createResearchPackage({
    source: history.manifest.source, records: { ...records, sessions },
    objects: [...history.objects].map(([path, bytes]) => ({ path, bytes })),
  });
  const source = `/api/sessions/${project.firstSession.id}`;
  await read(await api.request(`/api/projects/${project.id}/research-package/import?sessionId=${project.firstSession.id}`, {
    method: "POST", body: Buffer.from(archive.bytes),
  }), 201);

  type Trajectory = { warnings: string[]; entries: Array<{ id: string; eventType: string }> };
  const before = await read<Trajectory>(await api.request(`${source}/trajectory`));
  assert.deepEqual(before.warnings.filter(text => text === warning), [warning]);
  const originalContext = before.entries.find(entry => entry.eventType === "context.captured");
  assert.ok(originalContext);

  const continuation = `${source}/research-continuations`;
  const { id } = await read<ResearchContinuationOperation>(await api.json(continuation, { requestId: randomUUID() }, "POST"), 202);
  const receipt = await waitFor(
    async () => read<ResearchContinuationOperation>(await api.request(`${continuation}/${id}`)),
    operation => operation.state !== "copying",
    30_000,
  );
  assert.equal(receipt.state, "ready", JSON.stringify(receipt));
  assert.ok(receipt.entrySessionId);
  assert.notEqual(receipt.entrySessionId, project.firstSession.id);
  const copy = `/api/sessions/${receipt.entrySessionId}`;
  const detail = await read<SessionDetail>(await api.request(copy));
  assert.equal(detail.researchSnapshot?.role, "research_copy");
  const rebuilt = await read<Trajectory>(await api.request(`${copy}/trajectory`));
  assert.deepEqual(rebuilt.entries.map(entry => entry.eventType), before.entries.map(entry => entry.eventType));
  assert.deepEqual(rebuilt.warnings.filter(text => text === warning), [warning]);
  const copiedContext = rebuilt.entries.find(entry => entry.eventType === "context.captured");
  assert.ok(copiedContext);
  assert.notEqual(copiedContext.id, originalContext.id);
  const copiedInput = await read<{ context: { input: unknown } }>(await api.request(`${copy}/trajectory/detail?id=${copiedContext.id}`));
  assert.deepEqual(copiedInput.context.input, fixture.input);
  const updatedCopy = await read<Session>(await api.json(copy, { title: "Owned writable copy" }, "PATCH"));
  assert.equal(updatedCopy.title, "Owned writable copy");
  const sourceAfter = await read<Trajectory>(await api.request(`${source}/trajectory`));
  assert.deepEqual(sourceAfter.entries, before.entries);
  assert.deepEqual(sourceAfter.warnings, before.warnings);
});
