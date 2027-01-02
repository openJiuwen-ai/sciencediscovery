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
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";

import { ApiRequestError, type ApiClient } from "../src/api/client.js";
import * as sessions from "../src/api/sessions.js";
import { StubClient, json, split } from "./api-stub.js";

type CreateSessionBody = Parameters<typeof sessions.createSession>[2];
type UpdateSessionBody = Parameters<typeof sessions.updateSession>[2];

/** A client whose one streamed file declares `body`'s length as its size. */
function oneFile(body: string, headers: Record<string, string>): Parameters<typeof sessions.readWorkspaceFile>[0] {
  return {
    fetchStream: async () => new Response(body, { headers }),
  } as never;
}

/** A client whose one streamed file has no body at all. */
function emptyFile(headers: Record<string, string>): Parameters<typeof sessions.readWorkspaceFile>[0] {
  return {
    fetchStream: async () => new Response(null, { headers }),
  } as never;
}

/** A client whose file arrives in chunks, with no declared length. */
function chunkedFile(chunks: readonly string[], headers: Record<string, string>): Parameters<typeof sessions.readWorkspaceFile>[0] {
  return {
    fetchStream: async () => new Response(new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    }), { headers }),
  } as never;
}

describe("project and session reads", () => {
  it("lists projects and creates one with the name in the body", async () => {
    const stub = new StubClient().reply([]).reply({ firstSession: {}, project: {} });
    const client = stub.asClient();

    await sessions.listProjects(client);
    await sessions.createProject(client, "材料筛选");

    assert.equal(stub.calls.length, 2);
    assert.equal(stub.calls[0]!.path, "/api/projects");
    assert.equal(stub.calls[0]!.init.method, undefined);
    assert.equal(stub.calls[1]!.path, "/api/projects");
    assert.equal(stub.calls[1]!.init.method, "POST");
    assert.deepEqual(json(stub.calls[1]!), { name: "材料筛选" });
  });

  it("sends an external folder only with the explicit external Project request", async () => {
    const stub = new StubClient().reply({ firstSession: {}, project: {} }).reply({});
    const client = stub.asClient();

    await sessions.createProject(client, "我的仓库", "/home/me/repo");
    await sessions.updateProjectWorkspace(client, "project/one", "/home/me/other");

    assert.deepEqual(json(stub.calls[0]!), {
      externalRoot: "/home/me/repo",
      name: "我的仓库",
      workspaceKind: "external",
    });
    assert.equal(stub.calls[1]!.path, "/api/projects/project%2Fone/workspace");
    assert.equal(stub.calls[1]!.init.method, "PUT");
    assert.deepEqual(json(stub.calls[1]!), { externalRoot: "/home/me/other" });
  });

  it("names the project and the list state, defaulting to active", async () => {
    const stub = new StubClient().reply([]).reply([]);
    const client = stub.asClient();

    await sessions.listSessions(client, "project/one");
    await sessions.listSessions(client, "project/one", "archived");

    const first = split(stub.calls[0]!);
    assert.equal(first.pathname, "/api/projects/project%2Fone/sessions");
    assert.equal(first.query.get("state"), "active");
    assert.equal(split(stub.calls[1]!).query.get("state"), "archived");
  });

  it("posts archive and restore to the Session they name", async () => {
    const stub = new StubClient().reply({}).reply({});
    const client = stub.asClient();

    await sessions.archiveSession(client, "session/one");
    await sessions.restoreSession(client, "session/one");

    assert.equal(stub.calls[0]!.path, "/api/sessions/session%2Fone/archive");
    assert.equal(stub.calls[0]!.init.method, "POST");
    assert.equal(stub.calls[1]!.path, "/api/sessions/session%2Fone/restore");
    assert.equal(stub.calls[1]!.init.method, "POST");
    // Neither carries a body: the route takes the id from the path, and inventing
    // one here would break the day the route accepts something else.
    assert.equal(stub.calls[0]!.init.body, undefined);
    assert.equal(stub.calls[1]!.init.body, undefined);
  });

  it("creates a session by posting the body it was handed", async () => {
    const stub = new StubClient().reply({});
    const body = { modelId: "model/one", title: "新会话" } as unknown as CreateSessionBody;

    await sessions.createSession(stub.asClient(), "project/one", body);

    assert.equal(stub.calls[0]!.path, "/api/projects/project%2Fone/sessions");
    assert.equal(stub.calls[0]!.init.method, "POST");
    assert.deepEqual(json(stub.calls[0]!), body);
  });

  it("reads one session with GET and updates it with PATCH", async () => {
    const stub = new StubClient().reply({}).reply({});
    const body = { title: "改个名字" } as unknown as UpdateSessionBody;

    await sessions.getSession(stub.asClient(), "session/one");
    await sessions.updateSession(stub.asClient(), "session/one", body);

    assert.equal(stub.calls[0]!.path, "/api/sessions/session%2Fone");
    assert.equal(stub.calls[0]!.init.method, undefined);
    assert.equal(stub.calls[1]!.path, "/api/sessions/session%2Fone");
    assert.equal(stub.calls[1]!.init.method, "PATCH");
    assert.deepEqual(json(stub.calls[1]!), body);
  });

  it("reaches runs and subagents through the session", async () => {
    const stub = new StubClient().reply([]).reply([]);
    const client = stub.asClient();

    await sessions.listRuns(client, "session/one");
    await sessions.listSubagents(client, "session/one");

    assert.equal(stub.calls[0]!.path, "/api/sessions/session%2Fone/runs");
    assert.equal(stub.calls[1]!.path, "/api/sessions/session%2Fone/subagents");
  });
});

describe("stopping a run", () => {
  it("cancels a named run or asks for the current one", async () => {
    const stub = new StubClient().reply({}).reply({ cancelled: true });
    const client = stub.asClient();

    await sessions.cancelRun(client, "session/one", "run/one");
    await sessions.cancelCurrentRun(client, "session/one");

    assert.equal(stub.calls[0]!.path, "/api/sessions/session%2Fone/runs/run%2Fone/cancel");
    assert.equal(stub.calls[0]!.init.method, "POST");
    assert.equal(stub.calls[1]!.path, "/api/sessions/session%2Fone/runs/current/cancel");
    assert.equal(stub.calls[1]!.init.method, "POST");
  });
});

describe("workspace files and artifacts", () => {
  it("reads the three lists from their own routes", async () => {
    const stub = new StubClient().reply([]).reply([]).reply([]);
    const client = stub.asClient();

    await sessions.listWorkspaceFiles(client, "session/one");
    await sessions.listArtifacts(client, "session/one");
    await sessions.listArtifactOutputs(client, "session/one");

    assert.equal(stub.calls[0]!.path, "/api/sessions/session%2Fone/files");
    assert.equal(stub.calls[1]!.path, "/api/sessions/session%2Fone/artifacts");
    assert.equal(stub.calls[2]!.path, "/api/sessions/session%2Fone/artifact-outputs");
  });

  it("reads the truncation header beside the unchanged files array", async () => {
    const calls: string[] = [];
    const file = { modifiedAt: "2026-01-01T00:00:00.000Z", path: "report.png", size: 12 };
    const client = {
      requestWithHeaders: async (path: string) => {
        calls.push(path);
        return { body: [file], headers: new Headers({ "x-workspace-files-truncated": "true" }) };
      },
    } as unknown as ApiClient;

    const listing = await sessions.listWorkspaceFilesWithStatus(client, "session/one");

    assert.deepEqual(calls, ["/api/sessions/session%2Fone/files"]);
    assert.equal(listing.truncated, true);
    assert.deepEqual(listing.files, [file]);
  });

  it("treats a client with no header support as an untruncated listing", async () => {
    const file = { modifiedAt: "2026-01-01T00:00:00.000Z", path: "only.txt", size: 4 };
    const stub = new StubClient().reply([file]);

    const listing = await sessions.listWorkspaceFilesWithStatus(stub.asClient(), "session/one");

    assert.deepEqual(listing, { files: [file], truncated: false });
  });

  it("asks one run for its change to a file, encoding the run, the session and the path", async () => {
    const stub = new StubClient().reply({ kind: "text", path: "data/a b.csv" });
    const client = stub.asClient();

    await sessions.readRunFileDiff(client, "session/one", "run/one", "data/a b.csv");

    const call = split(stub.calls[0]!);
    assert.equal(call.pathname, "/api/sessions/session%2Fone/runs/run%2Fone/file-diff");
    assert.equal(call.query.get("path"), "data/a b.csv");
  });

  it("reads file and artifact bytes with their type, and encodes both path and id", async () => {
    const stub = new StubClient().stream("file body").stream("artifact body");
    const client = stub.asClient();

    const file = await sessions.readWorkspaceFile(client, "session/one", "data/a b.txt");
    const artifact = await sessions.readArtifactVersion(client, "session/one", "version/one");

    const fileCall = split(stub.calls[0]!);
    assert.equal(fileCall.pathname, "/api/sessions/session%2Fone/file");
    assert.equal(fileCall.query.get("path"), "data/a b.txt");
    assert.equal(stub.calls[1]!.path, "/api/sessions/session%2Fone/artifact-versions/version%2Fone/content");
    // A picture or a workbook would arrive here too, so the reader hands back
    // the bytes rather than the text a PNG would decode to.
    assert.equal(new TextDecoder().decode(file.bytes), "file body");
    assert.equal(new TextDecoder().decode(artifact.bytes), "artifact body");
    assert.equal(file.mediaType, "text/plain;charset=UTF-8");
    assert.equal(artifact.mediaType, "text/plain;charset=UTF-8");
  });

  it("refuses a workspace file whose declared size is over the caller's bound", async () => {
    const oversized = oneFile("12345", { "content-length": "5", "content-type": "image/png" });
    await assert.rejects(
      sessions.readWorkspaceFile(oversized, "s1", "big.png", 4),
      (reason: unknown) => reason instanceof ApiRequestError && reason.code === "FILE_TOO_LARGE",
    );
  });

  it("reads a file whose declared size is within the bound", async () => {
    const within = oneFile("12345", { "content-length": "5", "content-type": "image/png" });
    const file = await sessions.readWorkspaceFile(within, "s1", "small.png", 5);
    assert.equal(new TextDecoder().decode(file.bytes), "12345");
  });

  it("refuses a chunked file that crosses the bound while it streams", async () => {
    const oversized = chunkedFile(["123", "456"], { "content-type": "image/png" });
    await assert.rejects(
      sessions.readWorkspaceFile(oversized, "s1", "big.png", 5),
      (reason: unknown) => reason instanceof ApiRequestError && reason.code === "FILE_TOO_LARGE",
    );
  });

  it("reads a bounded response with no body as empty bytes", async () => {
    const empty = emptyFile({ "content-type": "image/png" });
    const file = await sessions.readWorkspaceFile(empty, "s1", "empty.png", 5);
    assert.equal(file.bytes.byteLength, 0);
    assert.equal(file.mediaType, "image/png");
  });

  it("reads a chunked file that stays within the bound", async () => {
    const within = chunkedFile(["12", "345"], { "content-type": "image/png" });
    const file = await sessions.readWorkspaceFile(within, "s1", "small.png", 5);
    assert.equal(new TextDecoder().decode(file.bytes), "12345");
    assert.equal(file.mediaType, "image/png");
  });
});

describe("writes that must not be loose", () => {
  it("deletes a session by repeating its id back as confirmation", async () => {
    const stub = new StubClient().reply({ deleted: "session/one" });

    await sessions.deleteSession(stub.asClient(), "session/one");

    assert.equal(stub.calls[0]!.path, "/api/sessions/session%2Fone");
    assert.equal(stub.calls[0]!.init.method, "DELETE");
    assert.deepEqual(json(stub.calls[0]!), { confirmationId: "session/one" });
  });

  it("deletes a project by repeating its id back as confirmation", async () => {
    const stub = new StubClient().reply({ deleted: "project/one" });

    await sessions.deleteProject(stub.asClient(), "project/one");

    assert.equal(stub.calls[0]!.path, "/api/projects/project%2Fone");
    assert.equal(stub.calls[0]!.init.method, "DELETE");
    // A Project takes its Sessions with it, so the same id gate applies.
    assert.deepEqual(json(stub.calls[0]!), { confirmationId: "project/one" });
  });

  it("renames a project with the name alone", async () => {
    const stub = new StubClient().reply({ id: "project/one", name: "脓毒症研究" });

    const renamed = await sessions.renameProject(stub.asClient(), "project/one", "脓毒症研究");

    assert.equal(stub.calls[0]!.path, "/api/projects/project%2Fone");
    assert.equal(stub.calls[0]!.init.method, "PATCH");
    assert.deepEqual(json(stub.calls[0]!), { name: "脓毒症研究" });
    // The answer is the stored Project — trimming and duplicate checks are the
    // server's, and the row shows what it returned.
    assert.equal(renamed.name, "脓毒症研究");
  });

  it("sends the Runner allowlist whole, including an empty list", async () => {
    const stub = new StubClient().reply({}).reply({});
    const client = stub.asClient();

    await sessions.setProjectRunnerIds(client, "project/one", ["local", "gpu-01"]);
    await sessions.setProjectRunnerIds(client, "project/one", []);

    assert.equal(stub.calls[0]!.path, "/api/projects/project%2Fone");
    assert.equal(stub.calls[0]!.init.method, "PATCH");
    assert.deepEqual(json(stub.calls[0]!), { runnerIds: ["local", "gpu-01"] });
    // An empty array means "no machine may run this", not "leave it alone".
    assert.deepEqual(json(stub.calls[1]!), { runnerIds: [] });
  });
});

describe("uploading", () => {
  it("posts one multipart batch with every file and the conflict policy", async () => {
    const stub = new StubClient().reply({ files: [] });
    const first = new File(["a"], "a.txt", { type: "text/plain" });
    const second = new File(["b"], "b.csv", { type: "text/csv" });

    await sessions.uploadWorkspaceFiles(stub.asClient(), "session/one", [first, second], "overwrite");

    const call = stub.calls[0]!;
    const url = split(call);
    assert.equal(url.pathname, "/api/sessions/session%2Fone/workspace/upload");
    assert.equal(url.query.get("conflict"), "overwrite");
    assert.equal(call.init.method, "POST");
    assert.ok(call.init.body instanceof FormData, "the upload body is not multipart");
    const files = call.init.body.getAll("files");
    assert.equal(files.length, 2);
    assert.deepEqual(files.map((entry) => (entry as File).name), ["a.txt", "b.csv"]);
  });

  it("defaults to rename, which does not destroy a file the agent may have read", async () => {
    const stub = new StubClient().reply({ files: [] });

    await sessions.uploadWorkspaceFiles(stub.asClient(), "session/one", [new File(["a"], "a.txt")]);

    assert.equal(split(stub.calls[0]!).query.get("conflict"), "rename");
  });

  it("reads the per-file ceiling off health and keeps an absent block absent", async () => {
    const stub = new StubClient().reply({ workspace: { maxFileBytes: 1024 } }).reply({});
    const client = stub.asClient();

    assert.equal(await sessions.getWorkspaceUploadLimit(client), 1024);
    assert.equal(await sessions.getWorkspaceUploadLimit(client), undefined);
    assert.equal(stub.calls[0]!.path, "/api/health");
    assert.equal(stub.calls[1]!.path, "/api/health");
  });
});

describe("failures", () => {
  it("hands the original rejection back to the caller", async () => {
    const failure = new Error("409 conflict");
    const stub = new StubClient().fail(failure);

    await assert.rejects(
      () => sessions.listProjects(stub.asClient()),
      (reason: unknown) => reason === failure,
    );
  });
});
