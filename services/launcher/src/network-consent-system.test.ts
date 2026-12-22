// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { boundPort } from "../../../test/helpers/st-assertions.js";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { currentTest } from "../../../test/support/tagged/context.mjs";
import { cliSystem } from "../../../test/helpers/cli-system.js";
import { observe, runnerToken } from "../../../test/helpers/runner-process.js";

const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap", "model:mock", "status:external"] });
test("R2-SVC-023 approved denial token reaches actual model for a safe new same-command call and scope controls remain governed", { timeout: 240_000 }, async t => {
  let requests = 0;
  const origin = createServer((_request, response) => { requests++; response.end("owned exact-host retrieval"); });
  await new Promise<void>(done => origin.listen(0, "::", done));
  t.after(async () => { origin.closeAllConnections(); await new Promise<void>(done => origin.close(() => done())); });
  const host = `localtest.me:${boundPort(origin)}`;
  const command = `printf 'visit\\n' >> attempts.txt; curl --fail --silent --show-error --max-time 5 http://${host}/`;
  let stage = 0, token = "", preflight = "", autoToken = "", firstId = "";
  const views: any[] = []; let system!: Awaited<ReturnType<typeof cliSystem>>;
  // `execution_status` and `request_sandbox_network` stay behind discovery, so a
  // plan step that needs one is answered in two model turns: a
  // `tool_search select:<name>` turn, then the step itself once it is offered.
  // The follow-up repeats the promoted step: it must not re-read the stage's
  // result view nor advance the stage, and it must not add a view of its own.
  const searched = new Set<string>();
  let promoted: { name: string; arguments: Record<string, unknown> } | undefined;
  const planned = async (index: number, view: any) => {
    const tool = (name: string, arguments_: Record<string, unknown>) => ({ name, arguments: arguments_ });
    switch (index) {
      case 0: return tool("run_shell", { command });
      case 1:
        token = view.networkPermission?.authorizationId ?? ""; firstId = view.executionId ?? "";
        if (!token) return undefined;
        return tool("execution_status", { execution_id: firstId });
      case 2: return tool("run_shell", { command, network_authorization_id: token });
      case 3: return tool("execution_status", { execution_id: firstId });
      case 4: return tool("run_shell", { command, network_authorization_id: token });
      case 5: return tool("run_shell", { command, network_authorization_id: "owned-foreign-token" });
      case 6: return tool("request_sandbox_network", { hosts: [host], purpose: "Owned explicit preflight control" });
      case 7:
        preflight = view.authorizationId;
        return tool("run_shell", { command: command + "; printf changed", network_authorization_id: preflight });
      case 8: return tool("run_shell", { command, cwd: "subdir", network_authorization_id: preflight });
      case 9:
        await system.json(`/api/sessions/${system.sessionId}`, { approvalMode: "always_allow" }, "PATCH");
        return tool("run_shell", { command });
      case 10:
        autoToken = view.networkPermission?.authorizationId;
        await system.json(`/api/sessions/${system.sessionId}`, { approvalMode: "ask_for_dangerous" }, "PATCH");
        return tool("run_shell", { command, network_authorization_id: autoToken });
      default: return undefined;
    }
  };
  system = await cliSystem(t, { nextTool: async input => {
    const messages = input.messages.filter((message: any) => message.role === "tool");
    const last = messages.at(-1)?.content;
    const text = typeof last === "string" ? last : JSON.stringify(last ?? "");
    let view: any; try { view = JSON.parse(text.split("\n")[0] ?? "null"); } catch { view = { text }; }
    if (promoted) { const next = promoted; promoted = undefined; stage++; return next; }
    if (stage) views.push(view);
    const next = await planned(stage, view);
    if (!next) { stage++; return undefined; }
    const offered = new Set(((input.tools ?? []) as Array<{ function?: { name?: string } }>).map(tool => tool.function?.name));
    if (!offered.has(next.name) && offered.has("tool_search") && !searched.has(next.name)) {
      searched.add(next.name); promoted = next;
      return { name: "tool_search", arguments: { query: `select:${next.name}` } };
    }
    stage++;
    return next;
  } });
  await system.json("/api/sandbox-network-settings", { mode: "domain-allowlist", allowedDomains: ["unrelated-owned.invalid"], allowPrivateNetwork: true, egressProxyPolicy: "none" }, "PUT");
  const workspace = resolve(system.root, "projects", system.projectId, "sessions", system.sessionId, "workspace"); await mkdir(resolve(workspace, "subdir"), { recursive: true });
  const decisions: Array<{ action: string; stage: number; id: string }> = []; let busy = false, decisionFailure: unknown;
  const timer = setInterval(() => { if (busy) { return; } busy = true; void (async () => {
    const pending = await system.json(`/api/permission-requests?sessionId=${system.sessionId}`);
    for (const request of pending.filter((value: any) => value.state === "pending" && !decisions.some(decision => decision.id === value.id))) {
      decisions.push({ action: request.action, stage, id: request.id });
      if (request.action === "sandbox_network" && stage === 1) {
        assert.equal(requests, 0); assert.equal(await readFile(resolve(workspace, "attempts.txt"), "utf8"), "visit\n", "consent cannot replay the already terminal command");
      }
      const decision = request.action === "code" && [8, 9].includes(stage) ? "deny" : "allow_once";
      await system.json(`/api/permission-requests/${request.id}/decision`, { decision });
    }
  })().catch(error => { decisionFailure = error; }).finally(() => { busy = false; }); }, 25);
  t.after(() => clearInterval(timer));
  const run = await system.json(`/api/sessions/${system.sessionId}/runs`, { content: "Owned local network consent task" });
  const outcome = await observe(() => system.json(`/api/sessions/${system.sessionId}/runs/${run.id}`), value => ["completed", "failed", "cancelled"].includes(value.status), "actual model network consent run settles", 180_000);
  clearInterval(timer); if (decisionFailure) throw decisionFailure;
  assert.equal(outcome.status, "completed", JSON.stringify(outcome));
  assert.ok(token, "fresh allowed network authorization must reach the actual model-facing run_shell content");
  assert.equal(views[0].networkPermission.state, "allowed"); assert.equal(views[1].networkPermission.authorizationId, token, "fresh execution_status exposes the same usable continuation");
  assert.equal(views[0].state, "completed"); assert.equal(views[0].outcome, "command-failed");
  assert.equal(views[2].state, "completed"); assert.equal(views[2].outcome, "succeeded");
  assert.equal(views[3].networkPermission?.authorizationId, undefined, "consumed token is hidden on later inspection");
  assert.match(JSON.stringify(views[4]), /unknown|consumed|foreign/iu); assert.match(JSON.stringify(views[5]), /unknown|consumed|foreign/iu);
  assert.ok(preflight && autoToken); assert.equal(views.at(-1).state, "completed");
  // JiuwenSwarm approves every tool call before the Control API checks the network
  // receipt; Hyperbot only prompts for code approval on stages [1, 8, 11].
  const expectedCodeStages = currentTest()?.entry.backend === "hyperbot" ? [1, 8, 11] : [1, 3, 5, 6, 8, 9, 11];
  assert.deepEqual(decisions.filter(decision => decision.action === "code").map(decision => decision.stage), expectedCodeStages);
  assert.deepEqual(decisions.filter(decision => decision.action === "sandbox_network").map(decision => decision.stage), [1, 7]);
  assert.equal(requests, 2); assert.equal(await readFile(resolve(workspace, "attempts.txt"), "utf8"), "visit\nvisit\nvisit\nvisit\n");
  assert.doesNotMatch(JSON.stringify(views), new RegExp(runnerToken));
  const { executions } = await system.json(`/api/sessions/${system.sessionId}/agent-activity`);
  const deniedExecution = executions.find((value: any) => value.id === firstId);
  assert.equal(deniedExecution.state, "completed");
  assert.equal(deniedExecution.outcome, "command-failed");
});
