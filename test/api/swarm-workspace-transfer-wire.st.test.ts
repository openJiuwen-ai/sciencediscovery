// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, stat } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import type { RemoteHostTarget, SessionRun, WorkspaceFileProvenance, WorkspaceTransfer } from "../../packages/schema/src/index.js";
import { remoteWorkspaceKey } from "../../services/api/src/remote-runner.js";
import { ownedHttp, sandboxedRunnerFixture } from "../../services/api/src/http.fixture.js";
import { waitFor } from "../../services/api/src/native-artifact.fixture.js";
import { modelToolText } from "../helpers/swarm-model-result.fixture.js";
import { runnerProcess, runnerToken } from "../helpers/runner-process.js";
import { createTest } from "../support/tagged/compat.mjs";
import { swarmArtifactFixture, verifySwarmRuntime } from "./swarm-runtime.fixture.js";

const { test, before } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "swarm:required", "status:external"],
});
before(verifySwarmRuntime);

type Receipt = Pick<WorkspaceTransfer, "state" | "progress" | "error" | "sourceWorkspaceId" | "targetWorkspaceId"> & { transferId: string };
type Workspace = { id: string; runnerId: string };
type Mapping = { source_path: string; target_path: string };

async function setup(t: TestContext) {
  // F16 (issue #1690): switching a Session to `always_allow` requires a provider
  // with a proven sandbox, so point the API at a Runner that reports one. The
  // remote runners this suite starts for transfers are separate from it.
  const runner = await sandboxedRunnerFixture(t);
  const f = await swarmArtifactFixture(t, { runnerUrl: runner.url });
  const permit = async (session: string) => {
    const endpoint = `/api/sessions/${session}`;
    const approval = await f.api.json(endpoint, { approvalMode: "always_allow" }, "PATCH");
    assert.equal(approval.status, 200, await approval.clone().text());
    const skills = await f.api.json(endpoint, { enabledSkillIds: [], skillSelectionMode: "selected" }, "PATCH");
    assert.equal(skills.status, 200, await skills.clone().text());
  };
  await permit(f.sessionId);
  const secondSession = async () => {
    const response = await f.api.json(`/api/projects/${f.project.id}/sessions`, { title: "Separate transfer workspace" }, "POST");
    assert.equal(response.status, 201, await response.clone().text());
    const other = await response.json() as { id: string };
    await permit(other.id);
    return other.id;
  };
  const invoke = async (calls: Array<{ name: string; args: Record<string, unknown> }>, session = f.sessionId) => {
    const planned = calls.map(call => ({ name: call.name, arguments: call.args, id: `owned-transfer-call-${randomUUID()}` }));
    f.planned.push(planned);
    const runs = `/api/sessions/${session}/runs`;
    const label = calls.map(call => String(call.args.operation ?? call.name)).join(" and ");
    const queued = await f.api.json(runs, { content: `Run the instrument's authorized ${label} operation.` }, "POST");
    assert.equal(queued.status, 201, await queued.clone().text());
    const started = await queued.json() as SessionRun;
    const run = await waitFor(async () => {
      const response = await f.api.request(`${runs}/${started.id}`);
      assert.equal(response.status, 200);
      return await response.json() as SessionRun;
    }, current => !["queued", "running", "blocked"].includes(current.status), 30_000);
    assert.equal(run.status, "completed", JSON.stringify(run));
    const wire = f.modelRequests.at(-1)?.messages as Array<{ role: string; tool_call_id?: string; content: string }>;
    return Promise.all(planned.map(call => {
      const receipt = wire.findLast(message => message.role === "tool" && message.tool_call_id === call.id);
      assert.ok(receipt, `No model receipt for ${call.name} ${call.id}`);
      return modelToolText(receipt.content);
    }));
  };
  const tool = async (name: string, args: Record<string, unknown>, session?: string) => (await invoke([{ name, args }], session))[0]!;
  const transfer = (operation: string, args = {}, session = f.sessionId) => tool("workspace_transfer", { operation, ...args }, session);
  const workspaces = async (session?: string) => JSON.parse(await transfer("workspaces", {}, session)) as Workspace[];
  const workspace = async (runnerId = "local", session?: string) => {
    const id = (await workspaces(session)).find(row => row.runnerId === runnerId)?.id;
    assert.ok(id, `Workspace for ${runnerId} exists`);
    return id;
  };
  const local = async (session?: string) => {
    const catalog = await workspaces(session);
    assert.equal(catalog.length, 1);
    assert.equal(catalog[0]?.runnerId, "local");
    assert.ok(catalog[0]?.id);
    return catalog[0].id;
  };
  const list = async (session?: string) => JSON.parse(await transfer("list", {}, session)) as Receipt[];
  const state = async (transferId: string) => JSON.parse(await transfer("status", { transfer_id: transferId })) as Receipt;
  const begin = (workspace: string, files: Mapping[], conflict?: "reject" | "overwrite", target = workspace) => transfer("start", {
    source_workspace_id: workspace, target_workspace_id: target, files, ...(conflict ? { conflict } : {}),
  });
  const completed = async (source: string, files: Mapping[], conflict?: "reject" | "overwrite", target = source) => {
    const queued = JSON.parse(await begin(source, files, conflict, target)) as Receipt;
    assert.equal(queued.state, "queued");
    return waitFor(() => state(queued.transferId), receipt => !["queued", "running"].includes(receipt.state), 30_000);
  };
  const read = async (path: string, status = 200) => {
    const response = await f.api.request(`/api/sessions/${f.sessionId}/file?${new URLSearchParams({ path })}`);
    assert.equal(response.status, status, await response.clone().text());
    return await response.text();
  };
  const selectRunners = async (runnerIds: string[], session = f.sessionId) => {
    const updated = await f.api.json(`/api/sessions/${session}`, { runnerIds }, "PATCH");
    assert.equal(updated.status, 200, await updated.clone().text());
  };
  return { ...f, secondSession, invoke, tool, transfer, workspace, workspaces, local, list, state, begin, completed, read, selectRunners };
}

const map = (source_path: string, target_path: string): Mapping => ({ source_path, target_path });

type TransferFixture = Awaited<ReturnType<typeof setup>>;

async function remoteRunner(t: TestContext, f: TransferFixture, name: string, options: {
  quota?: number;
  beforeSnapshotRead?: (path: string) => Promise<void>;
  dropPublishReply?: boolean;
} = {}) {
  const runner = await runnerProcess(t, { sandboxProvider: "none", maxWorkspaceBytes: options.quota ?? 100_000_000 },
    undefined, undefined, { SD_ST_RECORD_HTTP: "1" });
  let connectOrigin = runner.origin;
  let droppedReplies = 0;
  const boundaryErrors: Error[] = [];
  if (options.beforeSnapshotRead || options.dropPublishReply) {
    const boundary = await ownedHttp((request, response) => {
      void (async () => {
        const path = request.url!;
        if (request.method === "GET" && path.startsWith("/remote-workspace/snapshots/")) {
          await options.beforeSnapshotRead?.(new URL(path, runner.origin).searchParams.get("path") ?? "");
        }
        if (response.destroyed) return;
        const forward = httpRequest(runner.origin + path, { method: request.method, headers: request.headers }, upstream => {
          if (options.dropPublishReply && request.method === "PUT" && path.startsWith("/remote-workspace/transfer-file?") && upstream.statusCode === 201) {
            upstream.resume();
            upstream.once("end", () => { droppedReplies++; response.destroy(); });
            return;
          }
          response.writeHead(upstream.statusCode!, upstream.headers);
          upstream.pipe(response);
        });
        forward.once("error", error => { boundaryErrors.push(error); response.destroy(error); });
        request.pipe(forward);
      })().catch(error => { boundaryErrors.push(error); response.destroy(error); });
    });
    t.after(async () => { await boundary.close(); assert.deepEqual(boundaryErrors, []); });
    connectOrigin = boundary.url;
  }
  const endpoint = new URL(connectOrigin);
  const registered = await f.api.json("/api/remote-hosts", {
    alias: name, runnerName: name, connectionKind: "direct",
    endpoint: { host: endpoint.hostname, port: Number(endpoint.port), protocol: "http" }, token: runnerToken,
  }, "POST");
  assert.equal(registered.status, 201, await registered.clone().text());
  const host = await registered.json() as RemoteHostTarget;
  const connect = async (action: "connect" | "disconnect" = "connect") => {
    const response = await f.api.json(`/api/runners/${host.id}/${action}`, {}, "POST");
    assert.equal(response.status, 200, await response.clone().text());
  };
  await connect();
  const key = (session = f.sessionId) => remoteWorkspaceKey(f.project.id, session, host.workspaceNamespace);
  const fileUrl = (path: string, session?: string) => `/remote-workspace/file?${new URLSearchParams({ workspace: key(session), path })}`;
  const put = async (path: string, body: string, session?: string) => {
    const response = await fetch(runner.origin + fileUrl(path, session) + "&conflict=overwrite", {
      method: "PUT", headers: { authorization: `Bearer ${runnerToken}` }, body, signal: AbortSignal.timeout(15_000),
    });
    assert.equal(response.status, 201, await response.clone().text());
  };
  const read = async (path: string, session?: string) => {
    const response = await runner.request(fileUrl(path, session));
    assert.equal(response.status, 200, await response.clone().text());
    return await response.text();
  };
  const list = async (session?: string) => {
    const response = await runner.request(`/remote-workspace/files?${new URLSearchParams({ workspace: key(session) })}`);
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json() as Array<{ path: string }>).map(row => row.path);
  };
  const published = () => runner.output().split("\n").filter(line => line.startsWith("OBSERVED_ROUTE=/remote-workspace/transfer-file?"));
  const diskPath = (path: string) => resolve(runner.root, "remote-workspaces", key(), path);
  return { host, connect, put, read, list, published, diskPath, droppedReplies: () => droppedReplies };
}

test("a Swarm transfer into a Unicode directory records exact bytes and the transfer identity in workspace provenance", async t => {
  const f = await setup(t);
  const path = await f.upload("calibration.csv", "name,value\n体积,7.25\n");
  const local = await f.local();
  const target = "观察/校准.csv";
  const receipt = await f.completed(local, [map(path, target)]);
  assert.equal(receipt.state, "completed", JSON.stringify(receipt));
  assert.deepEqual(receipt.progress.map(item => [item.sourcePath, item.targetPath, item.bytes, item.state]),
    [[path, target, Buffer.byteLength("name,value\n体积,7.25\n"), "completed"]]);
  assert.equal(await f.read(target), "name,value\n体积,7.25\n");
  const provenance = JSON.parse(await f.tool("get_file_provenance", { path: target })) as WorkspaceFileProvenance;
  assert.equal(provenance.currentRevision?.origin, "system");
  assert.equal(provenance.currentRevision?.originMeta?.transferId, receipt.transferId);
});

test("a copied Swarm transfer retains its journal after Control restarts and leaves a later user edit in place", async t => {
  const f = await setup(t);
  const path = await f.upload("calibration.txt", "original observation\n");
  const local = await f.local();
  const target = "retained.txt";
  const receipt = await f.completed(local, [map(path, target)]);
  assert.equal(receipt.state, "completed");
  const form = new FormData();
  form.append("files", new Blob(["edited after copying\n"]), target);
  const saved = await f.api.request(`/api/sessions/${f.sessionId}/workspace/upload?conflict=overwrite`, { method: "POST", body: form });
  assert.equal(saved.status, 201, await saved.clone().text());
  await f.api.stop();
  await f.api.start();
  assert.deepEqual(await f.state(receipt.transferId), receipt);
  assert.equal((await f.list()).filter(row => row.transferId === receipt.transferId).length, 1);
  assert.equal(await f.read(target), "edited after copying\n");
});

test("an absent source in a Swarm batch produces a terminal diagnosis before the valid mapping publishes anything", async t => {
  const f = await setup(t);
  const path = await f.upload("available.txt", "source stays here\n");
  const local = await f.local();
  const receipt = await f.completed(local, [map(path, "would-be-copy.txt"), map("missing.txt", "other-copy.txt")]);
  assert.equal(receipt.state, "failed");
  assert.match(receipt.error ?? "", /Source file is absent from snapshot: missing\.txt/u);
  assert.deepEqual(receipt.progress, []);
  await f.read("would-be-copy.txt", 404);
  assert.equal(await f.read(path), "source stays here\n");
});

test("a duplicate destination in a Swarm transfer is refused before the durable queue records a job", async t => {
  const f = await setup(t);
  const first = await f.upload("primary.txt", "reading alpha\n");
  const second = await f.upload("secondary.txt", "reading beta\n");
  const local = await f.local();
  const result = await f.begin(local, [map(first, "same.txt"), map(second, "same.txt")]);
  assert.match(result, /Duplicate transfer target path/u);
  assert.deepEqual(await f.list(), []);
  await f.read("same.txt", 404);
});

test("default transfer conflict preserves the pre-existing destination and keeps the earlier committed receipt", async t => {
  const f = await setup(t);
  const source = await f.upload("measurements.txt", "incoming retained reading\n");
  const occupied = await f.upload("already-exists.txt", "user's earlier reading\n");
  const local = await f.local();
  const first = "copied-before-conflict.txt";
  const untouched = "after-the-conflict.txt";
  const receipt = await f.completed(local, [map(source, first), map(source, occupied), map(source, untouched)]);
  assert.equal(receipt.state, "partial", JSON.stringify(receipt));
  assert.deepEqual(receipt.progress.map(item => [item.targetPath, item.state]),
    [[first, "completed"], [occupied, "failed"], [untouched, "pending"]]);
  assert.equal(await f.read(first), "incoming retained reading\n");
  assert.equal(await f.read(occupied), "user's earlier reading\n");
  await f.read(untouched, 404);
});

test("an explicit Swarm overwrite preserves the uploaded revision and records the copied revision as current", async t => {
  const f = await setup(t);
  const source = await f.upload("new-calibration.txt", "7.25 mL final\n");
  const target = await f.upload("calibration.txt", "7.50 mL preliminary\n");
  const local = await f.local();
  const receipt = await f.completed(local, [map(source, target)], "overwrite");
  assert.equal(receipt.state, "completed", JSON.stringify(receipt));
  assert.equal(await f.read(target), "7.25 mL final\n");
  const provenance = JSON.parse(await f.tool("get_file_provenance", { path: target })) as WorkspaceFileProvenance;
  assert.deepEqual(provenance.revisions.map(item => item.origin), ["upload", "system"]);
  assert.equal(provenance.currentRevision?.originMeta?.transferId, receipt.transferId);
});

test("the owning Swarm agent's finished transfer cannot be queried or cancelled from a sibling session", async t => {
  const f = await setup(t);
  const source = await f.upload("owner-only.txt", "calibration scoped to the owner\n");
  const sibling = await f.secondSession();
  const local = await f.local();
  const otherWorkspace = await f.local(sibling);
  assert.notEqual(local, otherWorkspace);
  const receipt = await f.completed(local, [map(source, "owned-copy.txt")]);
  assert.equal(receipt.state, "completed");
  for (const operation of ["status", "cancel"]) {
    assert.match(await f.transfer(operation, { transfer_id: receipt.transferId }, sibling), /Transfer not found for this Agent/u);
  }
  assert.deepEqual(await f.state(receipt.transferId), receipt);
  assert.equal(await f.read("owned-copy.txt"), "calibration scoped to the owner\n");
});

test("a completed Swarm transfer returns the same receipt when cancellation is repeated", async t => {
  const f = await setup(t);
  const path = await f.upload("transfer-final.txt", "already published\n");
  const receipt = await f.completed(await f.local(), [map(path, "final-copy.txt")]);
  assert.equal(receipt.state, "completed");
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(JSON.parse(await f.transfer("cancel", { transfer_id: receipt.transferId })), receipt);
  }
  assert.equal(await f.read("final-copy.txt"), "already published\n");
});

test("a Swarm directory mapping copies the committed nested input tree under its renamed destination", async t => {
  const f = await setup(t);
  const text = await f.upload("readings.txt", "calibration readings\n");
  const notes = await f.upload("notes.md", "# Instrument log\n");
  const local = await f.local();
  const prepared = await f.completed(local, [map(text, "experiment/readings.txt"), map(notes, "experiment/notes/log.md")]);
  assert.equal(prepared.state, "completed", JSON.stringify(prepared));
  const copied = await f.completed(local, [map("experiment", "reviewed")]);
  assert.equal(copied.state, "completed", JSON.stringify(copied));
  assert.deepEqual(copied.progress.map(row => [row.sourcePath, row.targetPath, row.state]).sort(), [
    ["experiment/notes/log.md", "reviewed/notes/log.md", "completed"],
    ["experiment/readings.txt", "reviewed/readings.txt", "completed"],
  ]);
  assert.equal(await f.read("reviewed/readings.txt"), "calibration readings\n");
  assert.equal(await f.read("reviewed/notes/log.md"), "# Instrument log\n");
});

test("overlapping expanded Swarm directory targets are refused without publishing any member of the batch", async t => {
  const f = await setup(t);
  const item = await f.upload("schedule.txt", "owned method order\n");
  const local = await f.local();
  assert.equal((await f.completed(local, [map(item, "method/schedule.txt")])).state, "completed");
  const rejected = await f.completed(local, [map("method", "archive"), map(item, "archive/schedule.txt")]);
  assert.equal(rejected.state, "failed");
  assert.match(rejected.error ?? "", /Expanded transfer paths overlap at the target/u);
  assert.deepEqual(rejected.progress, []);
  await f.read("archive/schedule.txt", 404);
  assert.equal(await f.read("method/schedule.txt"), "owned method order\n");
});

test("two transfers from the same Swarm model turn competing for one path commit only the first successful publication", async t => {
  const f = await setup(t);
  const local = await f.local();
  const left = await f.upload("alpha.txt", "reading alpha\n");
  const right = await f.upload("beta.txt", "reading beta\n");
  const destination = "one-selected-reading.txt";
  const started = await f.invoke([left, right].map(source => ({ name: "workspace_transfer", args: {
    operation: "start", source_workspace_id: local, target_workspace_id: local, files: [map(source, destination)],
  } })));
  const queued = started.map(value => JSON.parse(value) as Receipt);
  assert.equal(new Set(queued.map(row => row.transferId)).size, 2);
  const terminal = await waitFor(() => f.list(), rows => rows.length === 2 && rows.every(row => !["queued", "running"].includes(row.state)), 30_000);
  assert.deepEqual(terminal.map(row => row.state).sort(), ["completed", "failed"]);
  const chosen = terminal.find(row => row.state === "completed")!;
  assert.equal(await f.read(destination), await f.read(chosen.progress[0]!.sourcePath));
  const provenance = JSON.parse(await f.tool("get_file_provenance", { path: destination })) as WorkspaceFileProvenance;
  assert.equal(provenance.revisions.length, 1);
  assert.equal(provenance.currentRevision?.originMeta?.transferId, chosen.transferId);
});

test("a Swarm transfer into an attached Runner publishes verified bytes in that session only", async t => {
  const f = await setup(t);
  const peer = await remoteRunner(t, f, "calibration-runner");
  const sibling = await f.secondSession();
  await f.selectRunners(["local", peer.host.id]);
  const bytes = "样品,峰值\r\n甲,4.125\r\n";
  const source = await f.upload("sample.csv", bytes);
  const local = await f.workspace();
  const destination = await f.workspace(peer.host.id);
  const target = "instrument/output 50%.csv";
  const result = await f.completed(local, [map(source, target)], undefined, destination);
  assert.equal(result.state, "completed", JSON.stringify(result));
  assert.equal(result.targetWorkspaceId, destination);
  assert.equal(result.progress[0]?.bytes, Buffer.byteLength(bytes));
  assert.equal(await peer.read(target), bytes);
  assert.deepEqual(await peer.list(sibling), []);
  assert.equal(peer.published().length, 1);
  await f.read(target, 404);
});

test("a Swarm pull of a zero-length Runner file records an actual publication and local provenance", async t => {
  const f = await setup(t);
  const peer = await remoteRunner(t, f, "blank-control-runner");
  await f.selectRunners(["local", peer.host.id]);
  await peer.put("blank-control.csv", "");
  const local = await f.workspace();
  const source = await f.workspace(peer.host.id);
  const target = "zero-sample.csv";
  const result = await f.completed(source, [map("blank-control.csv", target)], undefined, local);
  assert.equal(result.state, "completed", JSON.stringify(result));
  assert.deepEqual(result.progress, [{ sourcePath: "blank-control.csv", targetPath: target, size: 0, bytes: 0, state: "completed" }]);
  assert.equal(await f.read(target), "");
  const provenance = JSON.parse(await f.tool("get_file_provenance", { path: target })) as WorkspaceFileProvenance;
  assert.equal(provenance.currentRevision?.originMeta?.transferId, result.transferId);
  assert.equal(provenance.currentRevision?.originMeta?.sourceWorkspaceId, source);
  assert.ok(provenance.currentRevision?.originMeta?.sourceSnapshotId);
});

test("a Swarm transfer between two connected Runners reads the source snapshot and leaves both local and source trees untouched", async t => {
  const f = await setup(t);
  const source = await remoteRunner(t, f, "measurement-runner");
  const target = await remoteRunner(t, f, "review-runner");
  await f.selectRunners(["local", source.host.id, target.host.id]);
  await source.put("run/readings.csv", "value\n22\n");
  await source.put("run/notes.txt", "instrument in range\n");
  const from = await f.workspace(source.host.id);
  const to = await f.workspace(target.host.id);
  const result = await f.completed(from, [map("run", "review")], undefined, to);
  assert.equal(result.state, "completed", JSON.stringify(result));
  assert.deepEqual(result.progress.map(row => row.targetPath).sort(), ["review/notes.txt", "review/readings.csv"]);
  assert.equal(await target.read("review/readings.csv"), "value\n22\n");
  assert.equal(await target.read("review/notes.txt"), "instrument in range\n");
  assert.deepEqual((await source.list()).sort(), ["run/notes.txt", "run/readings.csv"]);
  assert.equal(target.published().length, 2);
  await f.read("review/readings.csv", 404);
});

test("an attached Runner removed from the session selection cannot accept a new Swarm file transfer", async t => {
  const f = await setup(t);
  const peer = await remoteRunner(t, f, "revocable-runner");
  await f.selectRunners(["local", peer.host.id]);
  const local = await f.workspace();
  const remote = await f.workspace(peer.host.id);
  const source = await f.upload("owned-sample.txt", "retained by local session\n");
  await f.selectRunners(["local"]);
  assert.deepEqual(await f.workspaces(), [{ id: local, description: "Local Workspace", runnerId: "local" }]);
  assert.match(await f.begin(local, [map(source, "old-destination.txt")], undefined, remote), /Workspace is not owned by this Agent or its allowed Runners/u);
  assert.deepEqual(await f.list(), []);
  assert.deepEqual(await peer.list(), []);
  assert.equal(peer.published().length, 0);
});

test("a disconnected but selected Runner leaves no transfer job, and recommissioning it permits an explicit retry", async t => {
  const f = await setup(t);
  const peer = await remoteRunner(t, f, "reconnected-runner");
  await f.selectRunners(["local", peer.host.id]);
  const source = await f.upload("resumable.txt", "retained current calibration\n");
  const local = await f.workspace();
  const remote = await f.workspace(peer.host.id);
  await peer.connect("disconnect");
  assert.match(await f.begin(local, [map(source, "copied.txt")], undefined, remote), /connect|ready/iu);
  assert.deepEqual(await f.list(), []);
  assert.equal(peer.published().length, 0);
  await peer.connect();
  const retried = await f.completed(local, [map(source, "copied.txt")], undefined, remote);
  assert.equal(retried.state, "completed", JSON.stringify(retried));
  assert.equal(await peer.read("copied.txt"), "retained current calibration\n");
  assert.equal(peer.published().length, 1);
});

test("editing an attached Runner file after snapshot creation preserves the immutable Swarm transfer source", async t => {
  const f = await setup(t);
  let edit: (() => Promise<void>) | undefined;
  let edits = 0;
  const peer = await remoteRunner(t, f, "immutable-source-runner", {
    beforeSnapshotRead: async () => { assert.ok(edit); await edit(); edits++; },
  });
  await f.selectRunners(["local", peer.host.id]);
  await peer.put("live.csv", "before,14\n");
  edit = () => peer.put("live.csv", "after,77\n");
  const result = await f.completed(await f.workspace(peer.host.id), [map("live.csv", "frozen.csv")], undefined, await f.workspace());
  assert.equal(result.state, "completed", JSON.stringify(result));
  assert.equal(edits, 1);
  assert.equal(await peer.read("live.csv"), "after,77\n");
  assert.equal(await f.read("frozen.csv"), "before,14\n");
});

test("a lost Runner success receipt leaves an unknown Swarm transfer without replay after Control restarts", async t => {
  const f = await setup(t);
  const peer = await remoteRunner(t, f, "uncertain-result-runner", { dropPublishReply: true });
  await f.selectRunners(["local", peer.host.id]);
  const source = await f.upload("observed.txt", "published before wire closed\n");
  const target = "received.txt";
  const result = await f.completed(await f.workspace(), [map(source, target)], undefined, await f.workspace(peer.host.id));
  assert.equal(result.state, "unknown", JSON.stringify(result));
  assert.equal(result.progress[0]?.state, "unknown");
  assert.equal(peer.droppedReplies(), 1);
  assert.equal(await peer.read(target), "published before wire closed\n");
  await f.api.stop();
  await f.api.start();
  assert.deepEqual(await f.state(result.transferId), result);
  assert.equal(peer.published().length, 1);
  assert.equal(await peer.read(target), "published before wire closed\n");
});

test("Runner quota refusal preserves existing content and an explicit smaller Swarm overwrite still fits", async t => {
  const f = await setup(t);
  const peer = await remoteRunner(t, f, "limited-result-runner", { quota: 12 });
  await f.selectRunners(["local", peer.host.id]);
  await peer.put("other.txt", "control");
  await peer.put("sample.txt", "old");
  const oversized = await f.upload("too-large.txt", "123456");
  const fitted = await f.upload("fits.txt", "12345");
  const local = await f.workspace();
  const destination = await f.workspace(peer.host.id);
  const refused = await f.completed(local, [map(oversized, "sample.txt")], "overwrite", destination);
  assert.equal(refused.state, "unknown", JSON.stringify(refused));
  assert.match(refused.error ?? "", /exceeds its execution quota/u);
  assert.equal(await peer.read("sample.txt"), "old");
  const copied = await f.completed(local, [map(fitted, "sample.txt")], "overwrite", destination);
  assert.equal(copied.state, "completed", JSON.stringify(copied));
  assert.equal(await peer.read("sample.txt"), "12345");
  assert.equal(await peer.read("other.txt"), "control");
});

test("cancelling a Swarm transfer during the first Runner snapshot read never publishes a local file", async t => {
  const f = await setup(t);
  const gate = Promise.withResolvers<void>();
  let waiting = false;
  const peer = await remoteRunner(t, f, "cancellable-source", {
    beforeSnapshotRead: async () => { waiting = true; await gate.promise; },
  });
  await f.selectRunners(["local", peer.host.id]);
  await peer.put("incoming.csv", "held reading\n");
  const target = "cancelled-copy.csv";
  try {
    const queued = JSON.parse(await f.begin(await f.workspace(peer.host.id), [map("incoming.csv", target)], undefined, await f.workspace())) as Receipt;
    await waitFor(async () => waiting, Boolean);
    const current = await f.state(queued.transferId);
    assert.equal(current.progress[0]?.state, "copying");
    await f.read(target, 404);
    const result = JSON.parse(await f.transfer("cancel", { transfer_id: queued.transferId })) as Receipt;
    assert.equal(result.state, "cancelled", JSON.stringify(result));
    assert.equal(result.progress[0]?.state, "cancelled");
    await f.read(target, 404);
  } finally { gate.resolve(); }
});

test("cancelling after one Runner file commits retains that Swarm receipt and cancels the remaining mappings", async t => {
  const f = await setup(t);
  const gate = Promise.withResolvers<void>();
  let waiting = false;
  const peer = await remoteRunner(t, f, "partially-transferred-source", {
    beforeSnapshotRead: async path => { if (path === "second.csv") { waiting = true; await gate.promise; } },
  });
  await f.selectRunners(["local", peer.host.id]);
  await peer.put("first.csv", "one committed reading\n");
  await peer.put("second.csv", "one waiting reading\n");
  await peer.put("third.csv", "one queued reading\n");
  const mappings = ["first.csv", "second.csv", "third.csv"].map(path => map(path, `saved/${path}`));
  try {
    const queued = JSON.parse(await f.begin(await f.workspace(peer.host.id), mappings, undefined, await f.workspace())) as Receipt;
    await waitFor(async () => waiting, Boolean);
    const interim = await f.state(queued.transferId);
    assert.deepEqual(interim.progress.map(row => row.state), ["completed", "copying", "pending"]);
    const result = JSON.parse(await f.transfer("cancel", { transfer_id: queued.transferId })) as Receipt;
    assert.equal(result.state, "partial", JSON.stringify(result));
    assert.deepEqual(result.progress.map(row => row.state), ["completed", "cancelled", "cancelled"]);
    assert.equal(await f.read("saved/first.csv"), "one committed reading\n");
    await f.read("saved/second.csv", 404);
    await f.read("saved/third.csv", 404);
  } finally { gate.resolve(); }
});

test("removing a selected Runner while a Swarm transfer waits for bytes stops publication of the in-progress mapping", async t => {
  const f = await setup(t);
  const gate = Promise.withResolvers<void>();
  let waiting = false;
  const peer = await remoteRunner(t, f, "removed-during-copy", {
    beforeSnapshotRead: async () => { waiting = true; await gate.promise; },
  });
  await f.selectRunners(["local", peer.host.id]);
  await peer.put("sample.csv", "measurement belongs on the Runner\n");
  const target = "removed-runner-copy.csv";
  try {
    const queued = JSON.parse(await f.begin(await f.workspace(peer.host.id), [map("sample.csv", target)], undefined, await f.workspace())) as Receipt;
    await waitFor(async () => waiting, Boolean);
    await f.selectRunners(["local"]);
    gate.resolve();
    const result = await waitFor(() => f.state(queued.transferId), row => row.state === "failed");
    assert.equal(result.progress[0]?.bytes, 0);
    assert.match(result.error ?? "", /not allowed by this Session/u);
    await f.read(target, 404);
    assert.equal(await peer.read("sample.csv"), "measurement belongs on the Runner\n");
  } finally { gate.resolve(); }
});

test("a Swarm transfer between real Runners preserves executable mode from the captured source manifest", async t => {
  const f = await setup(t);
  const source = await remoteRunner(t, f, "script-authoring-runner");
  const target = await remoteRunner(t, f, "script-review-runner");
  await f.selectRunners(["local", source.host.id, target.host.id]);
  const script = "#!/bin/sh\nprintf '%s\\n' 'calibration complete'\n";
  await source.put("calibrate.sh", script);
  await chmod(source.diskPath("calibrate.sh"), 0o750);
  const copied = await f.completed(await f.workspace(source.host.id), [map("calibrate.sh", "approved/calibrate.sh")], undefined, await f.workspace(target.host.id));
  assert.equal(copied.state, "completed", JSON.stringify(copied));
  assert.equal(await target.read("approved/calibrate.sh"), script);
  assert.equal((await stat(target.diskPath("approved/calibrate.sh"))).mode & 0o111, 0o110);
});
