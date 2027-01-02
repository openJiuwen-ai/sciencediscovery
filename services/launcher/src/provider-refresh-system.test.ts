// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { cliSystem } from "../../../test/helpers/cli-system.js";
import { observe } from "../../../test/helpers/runner-process.js";

const { test } = createTest(import.meta.url, { tags: ["category:st", "swarm:required", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap", "model:mock"] });
test("R2-SVC-016 concurrent real API refresh after actual Runner sandbox downgrade tightens all projects once", { timeout: 180_000 }, async t => {
  const system = await cliSystem(t, { tools: 1 });
  assert.equal((await system.json("/api/execution-provider", { refresh: true })).capability.sandboxed, true);
  const second = await system.json("/api/projects", { name: "Other downgrade project" });
  const always = [system.sessionId, second.firstSession.id];
  const ask: string[] = [];
  const previous = new Map<string, any>(), runs = new Map<string, string>();
  for (const [index, id] of always.entries()) {
    await system.json(`/api/sessions/${id}/settings`, { modelId: system.modelId, enabledConnectorIds: [], skillSelectionMode: "selected", enabledSkillIds: [] }, "PUT");
    await system.json(`/api/sessions/${id}`, { approvalMode: "always_allow" }, "PATCH");
    previous.set(id, await system.json(`/api/sessions/${id}/permission-epoch`));
    const run = await system.json(`/api/sessions/${id}/runs`, { content: "Owned capability refresh prelude" }); runs.set(id, run.id);
    await observe(() => system.json(`/api/sessions/${id}/runs/${run.id}`), value => value.status === "completed", "real model prelude completes");
    const created = await system.json(`/api/projects/${index ? second.project.id : system.projectId}/sessions`, { title: `Owned unchanged ask ${index}`, approvalMode: "ask_for_dangerous" });
    ask.push(created.id); previous.set(created.id, await system.json(`/api/sessions/${created.id}/permission-epoch`));
  }
  const replacement = await system.replaceRunner({ sandboxProvider: "none" });
  const responses = await Promise.all(Array.from({ length: 8 }, () => system.json("/api/execution-provider", { refresh: true })));
  assert.ok(responses.every(value => value.capability.sandboxed === false));
  assert.equal((replacement.output().match(/OBSERVED_ROUTE=\/execution-capability\n/gu) ?? []).length, 1, replacement.output());
  for (const id of always) {
    const session = await system.json(`/api/sessions/${id}`), epoch = await system.json(`/api/sessions/${id}/permission-epoch`);
    assert.equal(session.approvalMode, "ask_for_dangerous"); assert.notEqual(epoch.id, previous.get(id).id);
    const events = await system.json(`/api/sessions/${id}/runs/${runs.get(id)}/events`);
    const changes = events.filter((record: any) => record.event.type === "session.approval_mode.changed");
    assert.equal(changes.length, 1); assert.equal(changes[0].event.previousApprovalMode, "always_allow"); assert.equal(changes[0].event.permissionEpochId, epoch.id);
    assert.equal((await system.json(`/api/sessions/${id}/permission-epoch`)).id, epoch.id, "reload preserves replacement epoch");
  }
  for (const id of ask) { assert.equal((await system.json(`/api/sessions/${id}`)).approvalMode, "ask_for_dangerous"); assert.equal((await system.json(`/api/sessions/${id}/permission-epoch`)).id, previous.get(id).id); }
  assert.equal((await system.json("/api/execution-provider")).capability.sandboxed, false);
  const operational = await readFile(resolve(system.root, "logs", "api.log"), "utf8");
  assert.equal((operational.match(/event=execution_provider_downgraded\s/gu) ?? []).length, 1, operational);
  const fresh = await system.json(`/api/sessions/${system.sessionId}/runs`, { content: "Owned fresh post-downgrade command" });
  const pending = await observe(() => system.json(`/api/permission-requests?sessionId=${system.sessionId}`), requests => requests.some((request: any) => request.state === "pending"), "previous AlwaysAllow epoch cannot authorize fresh Shell");
  assert.ok(pending.some((request: any) => request.state === "pending" && request.permissionEpochId !== previous.get(system.sessionId).id));
  assert.equal(await readFile(resolve(system.root, "projects", system.projectId, "sessions", system.sessionId, "workspace", "result.txt"), "utf8"), "visit\n");
  await system.json(`/api/sessions/${system.sessionId}/runs/${fresh.id}/cancel`, {});
});
