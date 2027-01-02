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
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdtemp, rm } from "node:fs/promises";
import { Server, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { TestContext } from "node:test";

import type { McpGovernanceBroker } from "@sciencediscovery/data-source";
import type { RunnerClient } from "@sciencediscovery/executor";
import { ExecutionBlocks, permissionMatcherResource, type AgentPermissionRuntime, type PrivilegeRequest } from "@sciencediscovery/governance";
import { createBuiltinMcpSourceRegistry, listPtcAllowedTools, ptcToolKey } from "@sciencediscovery/mcp-sources";
import { prepareShellExecutionContext, type ProvenanceRecorder } from "@sciencediscovery/provenance";
import { normalizePermissionDescription, type PermissionAuthorization, type SandboxKind, type SandboxPtcBridge } from "@sciencediscovery/schema";

import type { SessionStore } from "../store.js";
import { createWorkspaceExecutionBindings } from "./workspace-bindings.js";

function callBridge(bridge: SandboxPtcBridge, path: string, method: "GET" | "POST" = "GET", body?: string) {
  return new Promise<{ body: string; status: number }>((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      {
        headers: {
          authorization: `Bearer ${bridge.token}`,
          ...(body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {}),
        },
        method,
        path,
        ...(bridge.kind === "unix"
          ? { socketPath: bridge.socketPath }
          : { hostname: "127.0.0.1", port: bridge.port }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolvePromise({ body: Buffer.concat(chunks).toString("utf8"), status: res.statusCode ?? 0 }));
      },
    );
    req.on("error", rejectPromise);
    if (body) req.write(body);
    req.end();
  });
}

async function createPtcBindingsFixture(
  t: TestContext,
  options: {
    admission?: "reject" | "replay";
    denyPtc?: boolean;
    initialNetworkDenial?: boolean;
    wrongGrant?: "shell" | "other-ptc";
    enabledSourceIds?: string[];
    allowedToolNames?: readonly string[] | null;
    deniedToolNames?: readonly string[];
    remote?: boolean;
    sandbox?: SandboxKind | undefined;
    throwOnExecute?: boolean;
  } = {},
) {
  const root = await mkdtemp(resolve(tmpdir(), "sd-ptc-bind-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const queue = new ExecutionBlocks();
  t.after(() => queue.close());
  const registry = createBuiltinMcpSourceRegistry();
  const privileges: PrivilegeRequest[] = [];
  const shellDispatches: Array<{ ptcBridge?: SandboxPtcBridge }> = [];
  const contexts: Array<Record<string, unknown>> = [];
  const brokerCalls: Array<Record<string, unknown>> = [];
  const runnerClient = {
    executionCapability: async () => (
      options.sandbox === undefined
        ? { ready: true, reason: "ready" }
        : { ready: true, reason: "ready", sandbox: options.sandbox }
    ),
  } as unknown as RunnerClient;
  const broker: Pick<McpGovernanceBroker, "invoke"> = {
    invoke: async (request) => {
      brokerCalls.push(request as unknown as Record<string, unknown>);
      return {
        invocation: {
          adapterVersion: "1",
          attempts: [],
          attribution: "PubMed",
          cache: { hit: false, key: "k", scope: "global-public" },
          finishedAt: new Date().toISOString(),
          id: `inv-${brokerCalls.length}`,
          license: "NLM",
          ...(request.parentToolCallId ? { parentToolCallId: request.parentToolCallId } : {}),
          projectId: request.projectId,
          ...(request.ptcExecutionId ? { ptcExecutionId: request.ptcExecutionId } : {}),
          request: { size: 2, hash: "sha256:00" },
          resultCount: 0,
          sessionId: request.sessionId,
          sourceId: request.sourceId,
          startedAt: new Date().toISOString(),
          status: "succeeded",
          toolCallId: request.toolCallId,
          toolId: request.toolId,
          transport: "mcp",
          turnId: request.turnId,
        },
        result: {
          attribution: "PubMed",
          license: "NLM",
          records: [],
          retrievedAt: new Date().toISOString(),
          sourceId: request.sourceId,
          toolId: request.toolId,
          untrusted: true,
          warnings: [],
        },
      };
    },
  };
  const authorization: PermissionAuthorization = {
    action: "connector",
    createdAt: new Date().toISOString(),
    id: "auth-ptc",
    resource: "ptc",
    approvalMode: "ask_for_dangerous",
    outcome: "allowed",
    permissionEpochId: "epoch-1",
    projectId: "project-1",
    sessionId: "session",
    source: "user_once",
  };
  const store = {
    assertSessionAllowsRunner() {},
    assertSessionWritable() {},
    dataDir: root,
    getSessionRun: async () => ({ status: "running" }),
    effectiveRunnerIds: () => (options.remote ? ["local", "ssh-1"] : ["local"]),
    executionBlocks: queue,
    notifications: { markRead() {} },
    npuDeviceSelection: () => [],
    resolveSandboxEgressProxy: () => undefined,
    shellExecutions: {
      start: async (
        _owner: unknown,
        _identity: unknown,
        _runner: unknown,
        recordExecution: (id: string, dispatch: unknown, completionStatus: () => string) => Promise<unknown>,
        context: (id: string) => Record<string, unknown>,
      ) => {
        if (options.admission === "reject") throw new Error("submission rejected");
        if (options.admission === "replay") return { id: "exec-1", state: "completed" };
        contexts.push(context("exec-1"));
        await recordExecution("exec-1", async (req: Record<string, unknown>) => req, () => "completed");
        return { id: "exec-1", state: "completed" };
      },
    },
    workspaceIdentity: () => ({ id: "workspace" }),
  } as unknown as SessionStore;
  const bindings = createWorkspaceExecutionBindings({
    agentId: "main",
    executionId: "run-1",
    rootRunId: "run-1",
    permission: {
      getEpoch: () => ({
        createdAt: "now",
        environmentRevisionId: "system",
        id: "epoch-1",
        mounts: [{ mode: "read-write", source: "workspace" }],
        networkPolicy: "none",
        reason: "test",
        secretRefs: [],
        sessionId: "session",
      }),
      requirePrivilege: async (req: PrivilegeRequest) => {
        privileges.push(req);
        if (options.denyPtc && req.action === "connector") {
          throw new Error("Permission denied by user");
        }
        if (req.action === "connector" && options.wrongGrant === "shell") {
          return { ...authorization, action: "code", resource: "workspace-code" };
        }
        if (req.action === "connector" && options.wrongGrant === "other-ptc") {
          return { ...authorization, resource: "ptc:0123456789abcdef01234567" };
        }
        return { ...authorization, action: req.action, resource: req.resource };
      },
    } as unknown as AgentPermissionRuntime,
    permissionScopeLabel: "in the Session workspace",
    provenanceRecorder: {
      executeShell: async (input: Record<string, unknown>) => {
        const ptcBridge = input.ptcBridge as SandboxPtcBridge | undefined;
        shellDispatches.push({ ptcBridge });
        if (ptcBridge) {
          const res = await callBridge(ptcBridge, "/v1/tools");
          assert.equal(res.status, 200);
          const callRes = await callBridge(
            ptcBridge,
            "/v1/call",
            "POST",
            JSON.stringify({ arguments: { query: "tp53" }, sourceId: "pubmed", toolId: "search" }),
          );
          assert.equal(callRes.status, 200);
        }
        if (options.initialNetworkDenial && shellDispatches.length === 1) {
          return { exitCode: 1, networkDeniedHosts: ["example.org"], stderr: "", stdout: "" };
        }
        if (options.throwOnExecute) throw new Error("runner crashed");
        return { exitCode: 0, stderr: "", stdout: "ok" };
      },
    } as unknown as ProvenanceRecorder,
    ptc: {
      broker,
      enabledSourceIds: options.enabledSourceIds ?? ["pubmed", "pdb"],
      allowedToolNames: options.allowedToolNames,
      deniedToolNames: options.deniedToolNames,
      projectId: "project-1",
      registry,
    },
    remoteTargets: options.remote
      ? [{
          hostAlias: "SSH 1",
          runnerClient: () => runnerClient,
          runnerId: "ssh-1",
          workspaceKey: "session/main",
        }]
      : [],
    runnerClient,
    sessionId: "session",
    store,
    workspaceRoot: root,
  });
  return { bindings, brokerCalls, contexts, privileges, shellDispatches };
}

test("remote SSH runners and unknown sandbox kinds fail closed with PTC_UNSUPPORTED", async (t) => {
  const remote = await createPtcBindingsFixture(t, { remote: true, sandbox: "bubblewrap" });
  await assert.rejects(
    () => remote.bindings.executeShell!("echo hi", "ephemeral", undefined, "call-ssh", "ssh-1", { ptcSources: ["pubmed"] }),
    /PTC_UNSUPPORTED.*remote SSH/,
  );
  assert.deepEqual(remote.privileges, []);

  const unknown = await createPtcBindingsFixture(t, { sandbox: undefined });
  await assert.rejects(
    () => unknown.bindings.executeShell!("echo hi", "ephemeral", undefined, "call-unk", "local", { ptcSources: ["pubmed"] }),
    /PTC_UNSUPPORTED/,
  );
  assert.deepEqual(unknown.privileges, []);
});

test("unrecognized Runner sandbox values fail before any approval", async (t) => {
  const f = await createPtcBindingsFixture(t, { sandbox: "future-provider" as SandboxKind });
  await assert.rejects(
    () => f.bindings.executeShell!("echo hi", "ephemeral", undefined, "call-future", "local", { ptcSources: ["pubmed"] }),
    /PTC_UNSUPPORTED/,
  );
  assert.deepEqual(f.privileges, []);
  assert.equal(f.shellDispatches.length, 0);
});

test("rejected and replayed shell submissions never open a PTC listener", async (t) => {
  const listen = t.mock.method(Server.prototype, "listen");
  for (const admission of ["reject", "replay"] as const) {
    const f = await createPtcBindingsFixture(t, { admission, sandbox: "none" });
    const start = () => f.bindings.shellExecutions!.start("echo hi", { ptcSources: ["pubmed"] }, undefined, "call", "local");
    if (admission === "reject") await assert.rejects(start, /submission rejected/);
    else assert.equal((await start()).id, "exec-1");
    assert.equal(f.shellDispatches.length, 0);
    assert.equal(listen.mock.callCount(), 0);
  }
});

test("PTC matching grants distinguish shell calls within a turn even without a tool call ID", async (t) => {
  const f = await createPtcBindingsFixture(t, { sandbox: "none" });
  for (const id of ["first", "second", undefined, undefined]) {
    await f.bindings.shellExecutions!.start("echo hi", { ptcSources: ["pubmed"] }, undefined, id, "local");
  }
  const keys = f.privileges.filter((p) => p.action === "connector").map((p) => permissionMatcherResource("connector", p.resource));
  assert.equal(new Set(keys).size, 4);
  assert.equal(new Set(f.brokerCalls.map((call) => call.parentToolCallId)).size, 4);
});

test("custom MCP or disabled sources fail closed with PTC_TOOL_NOT_ALLOWED before any consent card", async (t) => {
  const f = await createPtcBindingsFixture(t, { enabledSourceIds: ["pubmed"], sandbox: "bubblewrap" });
  await assert.rejects(
    () => f.bindings.executeShell!("echo hi", "ephemeral", undefined, "call-bad", "local", { ptcSources: ["custom-mcp", "pdb"] }),
    /PTC_TOOL_NOT_ALLOWED/,
  );
  assert.deepEqual(f.privileges, []);
});

test("specialist tool allowances and denials constrain PTC sources before approval", async (t) => {
  for (const policy of [
    { allowedToolNames: ["run_shell"] },
    { allowedToolNames: [] },
    { deniedToolNames: ["mcp__pubmed__search"] },
    { allowedToolNames: ["mcp__pdb__search_structures"] },
  ]) {
    const f = await createPtcBindingsFixture(t, { ...policy, sandbox: "bubblewrap" });
    await assert.rejects(
      () => f.bindings.executeShell!("echo hi", "ephemeral", undefined, "call-ceiling", "local", { ptcSources: ["pubmed"] }),
      /PTC_TOOL_NOT_ALLOWED/,
    );
    assert.deepEqual(f.privileges, []);
    assert.equal(f.shellDispatches.length, 0);
  }
  const allowed = await createPtcBindingsFixture(t, {
    sandbox: "bubblewrap", allowedToolNames: ["run_shell", "mcp__pubmed__search", "mcp__pdb__search_structures"],
  });
  await allowed.bindings.executeShell!("echo hi", "ephemeral", undefined, "call-allow", "local", { ptcSources: ["pubmed", "pdb"] });
  const connector = allowed.privileges.find((p) => p.action === "connector");
  assert.ok(connector);
  assert.match(connector.summary, /pdb:search_structures/);
  assert.doesNotMatch(connector.summary, /pdb:lookup_structure/);
});

for (const ticket of ["network", "directory"] as const) {
  test(`denied PTC preserves the one-use ${ticket} approval for the next dispatch`, async t => {
    const options = { denyPtc: true, sandbox: "seatbelt" as const };
    const f = await createPtcBindingsFixture(t, options);
    const approval = ticket === "network"
      ? await f.bindings.sandboxNetwork!.request({ hosts: ["example.org"], purpose: "Read metadata" })
      : await f.bindings.directoryAccess!.request({ paths: ["/data/papers"], purpose: "Read papers" });
    assert.equal(approval.state, "allowed");
    assert.ok(approval.authorizationId);
    const environment = {
      ptcSources: ["pubmed"],
      ...(ticket === "network" ? { networkAuthorizationId: approval.authorizationId }
        : { directoryAuthorizationId: approval.authorizationId }),
    };
    const run = (id: string) => f.bindings.executeShell!("echo hi", "ephemeral", undefined, id, "local", environment);
    await assert.rejects(run("denied"), /Permission denied/);
    assert.equal(f.shellDispatches.length, 0);
    options.denyPtc = false;
    await run("allowed");
    await assert.rejects(run("replay"), /consumed or foreign/);
    assert.equal(f.shellDispatches.length, 1);
  });
}

test("reusing a shell approval still shows the command on the separate PTC card", async t => {
  const f = await createPtcBindingsFixture(t, { sandbox: "seatbelt", initialNetworkDenial: true });
  const code = "python query.py";
  const first = await f.bindings.executeShell!(code, "ephemeral", undefined, "first", "local");
  const networkAuthorizationId = first.networkPermission?.authorizationId;
  assert.ok(networkAuthorizationId);
  await f.bindings.executeShell!(code, "ephemeral", undefined, "retry", "local", {
    networkAuthorizationId, ptcSources: ["pubmed"],
  });
  assert.deepEqual(f.privileges.map(p => p.action), ["code", "sandbox_network", "connector"]);
  assert.deepEqual(f.privileges.at(-1)?.description, {
    kind: "ptc", command: code, sandbox: "seatbelt", tools: ["pubmed:search"],
  });
});

test("PTC approval retains every eligible tool and the redacted command beyond the summary limit", async t => {
  const registry = createBuiltinMcpSourceRegistry();
  const enabledSourceIds = registry.list().map(source => source.manifest.id);
  const tools = listPtcAllowedTools(registry, enabledSourceIds).map(tool => ptcToolKey(tool.sourceId, tool.toolId));
  assert.ok(tools.join(", ").length > 500);
  const f = await createPtcBindingsFixture(t, { enabledSourceIds, sandbox: "none" });
  const secret = randomUUID();
  await f.bindings.executeShell!(`MY_TOKEN=${secret} python query.py`, "ephemeral", undefined, "batch", "local",
    { ptcSources: enabledSourceIds, cwd: "papers" });
  assert.deepEqual(f.privileges.map(p => p.action), ["code", "connector"]);
  const connector = f.privileges.find(p => p.action === "connector");
  assert.ok(connector && connector.summary.length <= 500);
  assert.equal(JSON.stringify(connector).includes(secret), false);
  assert.deepEqual(normalizePermissionDescription(connector.description), {
    kind: "ptc", sandbox: "none", tools, cwd: "papers", command: "MY_TOKEN=[REDACTED] python query.py",
  });
});

test("local execution pre-authorizes once, enables bounded graph mirroring, and cleans up the platform bridge", async (t) => {
  const sandbox = process.platform === "linux" ? "bubblewrap" : process.platform === "darwin" ? "seatbelt" : "none";
  const f = await createPtcBindingsFixture(t, { sandbox });
  await f.bindings.shellExecutions!.start("echo hi", { ptcSources: ["pubmed"] }, undefined, "shell-call-bw", "local");
  const connectorCards = f.privileges.filter((p) => p.action === "connector");
  assert.equal(connectorCards.length, 1);
  const resource = connectorCards[0]!.resource;
  assert.match(resource, /^ptc:[0-9a-f]{24}$/);
  assert.equal(permissionMatcherResource("connector", resource), resource, "distinct PTC tool sets must not collapse onto ptc:read-only");
  assert.match(connectorCards[0]!.summary, /Independent of sandbox networkPolicy/);
  assert.match(connectorCards[0]!.summary, /pubmed:search/);

  assert.equal(f.shellDispatches.length, 1);
  const bridge = f.shellDispatches[0]!.ptcBridge;
  assert.ok(bridge);
  assert.equal(bridge.kind, sandbox === "bubblewrap" ? "unix" : "tcp");
  assert.equal(f.brokerCalls.length, 1);
  assert.equal(f.brokerCalls[0]!.parentToolCallId, "shell-call-bw");
  assert.equal(f.brokerCalls[0]!.suppressMemoryGraphMirror, false);
  assert.equal(typeof f.brokerCalls[0]!.reserveGraphRecords, "function");
  assert.equal(Object.hasOwn(f.contexts[0]!, "ptcBridge"), false, "restart-safe context must strip ptcBridge");
  if (bridge.kind === "unix") {
    await assert.rejects(() => access(bridge.socketPath), /ENOENT/, "Unix socket must be removed after execution");
  } else {
    await assert.rejects(() => callBridge(bridge, "/v1/tools"), "TCP bridge must close after execution");
  }
});

for (const sandbox of ["seatbelt", "none"] as const) {
  test(`${sandbox} local execution uses tcp loopback bridge and tears down on failure`, async (t) => {
    const f = await createPtcBindingsFixture(t, { sandbox, throwOnExecute: true });
    await assert.rejects(
      () => f.bindings.executeShell!("echo hi", "ephemeral", undefined, `shell-call-${sandbox}`, "local", { ptcSources: ["pubmed"] }),
      /runner crashed/,
    );
    const bridge = f.shellDispatches[0]!.ptcBridge;
    assert.ok(bridge && bridge.kind === "tcp");
    const card = f.privileges.find((p) => p.action === "connector")!;
    if (sandbox === "none") {
      assert.match(card.summary, /API boundary/);
    }
    await assert.rejects(() => callBridge(bridge, "/v1/tools"), "TCP bridge must be closed in finally");
  });
}

test("PTC rejects a reused shell authorization or a different PTC resource before dispatch", async (t) => {
  for (const wrongGrant of ["shell", "other-ptc"] as const) {
    const f = await createPtcBindingsFixture(t, { wrongGrant, sandbox: "bubblewrap" });
    await assert.rejects(
      () => f.bindings.shellExecutions!.start("echo hi", { ptcSources: ["pubmed"] }, undefined, "shell-1", "local"),
      /PTC authorization/,
    );
    assert.equal(f.shellDispatches.length, 0);
    assert.equal(f.brokerCalls.length, 0);
  }
});

test("denied PTC pre-authorization prevents launch and starts no bridge", async (t) => {
  const f = await createPtcBindingsFixture(t, { denyPtc: true, sandbox: "bubblewrap" });
  await assert.rejects(
    () => f.bindings.executeShell!("echo hi", "ephemeral", undefined, "shell-deny", "local", { ptcSources: ["pubmed"] }),
    /Permission denied/,
  );
  assert.equal(f.shellDispatches.length, 0);
});

test("prepareShellExecutionContext strips ptcBridge from persisted contexts", () => {
  const ctx = prepareShellExecutionContext({
    agentId: "main",
    code: "echo hi",
    executionId: "exec-strip",
    permissionEpoch: {
      createdAt: "now",
      environmentRevisionId: "system",
      id: "epoch",
      mounts: [],
      networkPolicy: "none",
      reason: "test",
      secretRefs: [],
      sessionId: "s",
    },
    ptcBridge: { kind: "tcp", port: 12345, token: "secret-ephemeral" },
    runnerClient: {} as RunnerClient,
    sessionId: "s",
    turnId: "t",
    workspaceRoot: "/tmp",
  });
  assert.equal(Object.hasOwn(ctx, "ptcBridge"), false);
});
