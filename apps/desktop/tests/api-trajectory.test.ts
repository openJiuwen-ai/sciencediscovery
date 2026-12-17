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

import * as trajectory from "../src/api/trajectory.js";
import type {
  TrajectoryDetail,
  TrajectoryEntry,
  TrajectoryIndex,
  TrajectoryInputRows,
} from "../src/api/trajectory.js";
import { StubClient, split } from "./api-stub.js";

const ENTRY: TrajectoryEntry = {
  id: "entry/one",
  agentId: "main",
  kind: "output",
  label: "Model output",
  timestamp: "2026-12-04T00:00:01.000Z",
  turn: 1,
  runId: "run/one",
};

const INDEX: TrajectoryIndex = {
  schemaVersion: 1,
  sessionId: "session/one",
  capturedAt: "2026-12-04T00:00:00.000Z",
  agents: [{ id: "main", label: "Main" }, { id: "child", label: "Child", parentId: "main", parentRunId: "run/one" }],
  entries: [ENTRY],
  warnings: [],
  historicalEntries: [],
  untimedEntries: [
    { id: "entry/untimed", agentId: "main", kind: "lifecycle", label: "Time not recorded", timestamp: null },
  ],
};

const DETAIL: TrajectoryDetail = {
  entry: ENTRY,
  value: { text: "hello" },
  context: { input: { systemPrompt: "s" }, blocks: [], assembly: {}, state: {} },
};

const INPUT_ROWS: TrajectoryInputRows = {
  schemaVersion: 1,
  sessionId: "session/one",
  requests: [
    {
      id: "context/one",
      agentId: "main",
      turn: 1,
      first: true,
      systemPrompt: "s",
      toolCount: 2,
      messageCount: 3,
      systemChanged: true,
      toolsChanged: true,
      total: 1,
      rows: [{ kind: "user", text: "question" }, { kind: "context", source: "memory", position: 2 }],
    },
    { id: "context/missing", missing: true },
  ],
};

describe("trajectory reads", () => {
  it("reads the index and forwards the abort signal", async () => {
    const controller = new AbortController();
    const stub = new StubClient().reply(INDEX);

    const index = await trajectory.fetchTrajectoryIndex(stub.asClient(), "session/one", controller.signal);

    // The session id is escaped once: a second pass would send session%252Fone
    // and the route would no longer find the Session.
    assert.equal(stub.calls[0]!.path, "/api/sessions/session%2Fone/trajectory");
    assert.equal(stub.calls[0]!.init.method, undefined);
    assert.equal(stub.calls[0]!.init.signal, controller.signal);
    assert.equal(index, INDEX);
  });

  it("reads one node by its id, escaping the id once", async () => {
    const stub = new StubClient().reply(DETAIL);

    const detail = await trajectory.fetchTrajectoryDetail(stub.asClient(), "session/one", "entry/one");

    assert.equal(stub.calls[0]!.path, "/api/sessions/session%2Fone/trajectory/detail?id=entry%2Fone");
    const url = split(stub.calls[0]!);
    assert.equal(url.pathname, "/api/sessions/session%2Fone/trajectory/detail");
    assert.equal(url.query.get("id"), "entry/one");
    assert.equal(detail, DETAIL);
  });

  it("asks for a batch of requests as one comma-separated ids parameter", async () => {
    const stub = new StubClient().reply(INPUT_ROWS);

    const rows = await trajectory.fetchTrajectoryInputRows(
      stub.asClient(),
      "session/one",
      ["context/one", "context two"],
    );

    assert.equal(
      stub.calls[0]!.path,
      "/api/sessions/session%2Fone/trajectory/input-rows?ids=context%2Fone,context%20two",
    );
    const url = split(stub.calls[0]!);
    assert.equal(url.pathname, "/api/sessions/session%2Fone/trajectory/input-rows");
    // The comma is the separator, not part of an id: decoding the parameter
    // gives the two ids back whole.
    assert.equal(url.query.get("ids"), "context/one,context two");
    assert.equal(rows, INPUT_ROWS);
  });

  it("answers an empty id list locally, because the route rejects one without ids", async () => {
    const stub = new StubClient();

    const rows = await trajectory.fetchTrajectoryInputRows(stub.asClient(), "session/one", []);

    assert.deepEqual(rows, { schemaVersion: 1, sessionId: "session/one", requests: [] });
    assert.equal(stub.calls.length, 0);
  });
});