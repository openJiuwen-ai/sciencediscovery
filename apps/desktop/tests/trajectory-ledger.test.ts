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

import {
  buildLedger,
  earlierRequestWindow,
  initialRequestWindow,
  type LedgerEntry,
  type LedgerIndex,
} from "../src/app/trajectory-ledger.js";

const main = { id: "main:s", label: "Main" };
const at = (seconds: number) => new Date(Date.UTC(2026, 11, 4, 10, 0, seconds)).toISOString();

function entry(id: string, overrides: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    id, agentId: "main:s", kind: "tool", label: "bash", timestamp: at(0),
    ...overrides,
  };
}

function index(entries: LedgerEntry[], agents = [main]): LedgerIndex {
  return { agents, entries, warnings: [] };
}

const request = (id: string, turn: number, overrides: Record<string, unknown> = {}) => ({
  id, turn, rows: [], ...overrides,
});

describe("trajectory ledger", () => {
  it("draws one row per recorded reply, call, result and MCP invocation of the main agent", () => {
    const ledger = buildLedger(index([
      entry("e1", { kind: "output", eventType: "model.completed", contextId: "context:one", turn: 1, timestamp: at(1) }),
      entry("e2", { kind: "tool", eventType: "tool.started", contextId: "context:one", turn: 1, label: "bash", callId: "c1" }),
      entry("e3", { kind: "tool", eventType: "tool.completed", contextId: "context:one", turn: 1, label: "bash", callId: "c1", resultPreview: "a.txt" }),
      entry("e4", { kind: "mcp", eventType: "mcp.invocation", contextId: "context:one", turn: 1, label: "search" }),
      entry("sub", { agentId: "subagent:x", kind: "output", eventType: "model.completed", contextId: "context:sub", turn: 1 }),
      entry("delta", { kind: "output", eventType: "model_delta", contextId: "context:one", turn: 1 }),
      entry("state", { kind: "state", contextId: "context:one", turn: 1 }),
    ]), {
      requests: [request("context:one", 1, {
        first: true, systemPrompt: "rules for the turn", toolCount: 2, messageCount: 5,
        rows: [{ kind: "user", text: "question", position: 0 }],
      })],
    });

    assert.deepEqual(ledger.turns.map((turn) => turn.turn), [1]);
    assert.deepEqual(ledger.turns[0]!.rows.map((row) => row.kind), [
      "user", "assistant", "tool", "mcp",
    ]);
    assert.equal(ledger.turns[0]!.rows[0]!.requestStart, true, "the boundary sits on the first row");
    assert.equal(ledger.turns[0]!.rows[2]!.resultEntryId, "e3", "the completion folds into its call");
    assert.equal(ledger.turns[0]!.rows[2]!.resultPreview, "a.txt");
    assert.equal(ledger.requests[0]!.messageCount, 5);
    assert.equal(ledger.requests[0]!.toolCount, 2);
    assert.deepEqual(ledger.headerRows.map((row) => row.kind), ["system"]);
    assert.equal(ledger.headerRows[0]!.text, "rules for the turn");
    assert.equal(ledger.entryCount, 4, "sub-agent, delta and state entries stay out");
  });

  it("carries a client-sent turn's origin so the view can label it", () => {
    // The model input keeps the continuation's text, so the row's own origin is
    // the only thing that stops the board from reading it as the reader's turn.
    const ledger = buildLedger(index([
      entry("e1", { kind: "output", eventType: "model.completed", contextId: "context:one", turn: 1, timestamp: at(1) }),
    ]), {
      requests: [request("context:one", 1, {
        rows: [
          { kind: "user", text: "typed question", position: 0 },
          { kind: "user", text: "继续步骤 1/4。", position: 1, clientOrigin: "auto_continue" },
        ],
      })],
    });

    const users = ledger.turns[0]!.rows.filter((row) => row.kind === "user");
    assert.equal(users.length, 2);
    assert.equal(users[0]!.clientOrigin, undefined, "a person's turn carries no origin");
    assert.equal(users[1]!.clientOrigin, "auto_continue");
  });

  it("numbers requests from the whole index and waits for the window", () => {
    const ledger = buildLedger(index([
      entry("e1", { kind: "output", eventType: "model.completed", contextId: "context:one", turn: 1, timestamp: at(1) }),
      entry("e2", { kind: "output", eventType: "model.completed", contextId: "context:two", turn: 2, timestamp: at(2) }),
      entry("e3", { kind: "output", eventType: "model.completed", contextId: "context:three", turn: 3, timestamp: at(3) }),
    ]), {
      requests: [
        request("context:two", 2, { rows: [{ kind: "user", text: "q2", position: 0 }] }),
        request("context:three", 3, { rows: [{ kind: "user", text: "q3", position: 0 }] }),
      ],
    });

    assert.deepEqual(ledger.requestIds, ["context:one", "context:two", "context:three"]);
    assert.deepEqual(ledger.turns.map((turn) => turn.turn), [2, 3]);
    assert.equal(ledger.turns[0]!.rows[0]!.requestId, "context:two");
    assert.deepEqual(ledger.turns[0]!.rows.map((row) => row.kind), ["user", "assistant"]);
    assert.equal(ledger.turns[0]!.rows[0]!.requestStart, true);
    assert.equal(
      ledger.turns.flatMap((turn) => turn.rows).some((row) => row.requestId === "context:one"),
      false,
      "entries of requests outside the window stay out",
    );
  });

  it("shows the first request's prompt header once, even outside the loaded window", () => {
    const ledger = buildLedger(index([
      entry("e1", { kind: "output", eventType: "model.completed", contextId: "context:one", turn: 1, timestamp: at(1) }),
      entry("e2", { kind: "output", eventType: "model.completed", contextId: "context:two", turn: 2, timestamp: at(2) }),
    ]), {
      requests: [
        request("context:one", 1, { first: true, systemPrompt: "rules", toolCount: 3, rows: undefined }),
        request("context:two", 2, { rows: [{ kind: "user", text: "q2", position: 0 }] }),
      ],
    });

    assert.deepEqual(ledger.headerRows.map((row) => row.kind), ["system"]);
    assert.equal(ledger.headerRows[0]!.entryId, "e1");
    assert.equal(ledger.headerRows[0]!.requestId, "context:one");
    assert.deepEqual(ledger.turns.map((turn) => turn.turn), [2], "the first request's turn has no loaded rows");
  });

  it("marks a re-assembled request as a retry and withholds its superseded rows", () => {
    const ledger = buildLedger(index([
      entry("e1", { kind: "output", eventType: "model.completed", contextId: "context:one", turn: 1, timestamp: at(1) }),
      entry("e2", { kind: "output", eventType: "model.completed", contextId: "context:two", turn: 1, timestamp: at(2) }),
    ]), {
      requests: [
        request("context:one", 1, { retry: true, rows: [{ kind: "user", text: "old", position: 0 }] }),
        request("context:two", 1, { rows: [{ kind: "user", text: "new", position: 0 }] }),
      ],
    });

    const rows = ledger.turns[0]!.rows;
    assert.equal(ledger.requests.find((row) => row.requestId === "context:one")?.retry, true);
    const boundary = rows.filter((row) => row.requestId === "context:one");
    assert.equal(boundary.length, 1, "a retry keeps one boundary");
    assert.equal(boundary[0]!.requestStart, true);
    assert.equal(boundary[0]!.retry, true);
    assert.equal(rows.find((row) => row.kind === "user")?.text, "new");
  });

  it("marks a request whose predecessor could not be read", () => {
    const ledger = buildLedger(index([
      entry("e1", { kind: "output", eventType: "model.completed", contextId: "context:one", turn: 1, timestamp: at(1) }),
    ]), {
      requests: [request("context:one", 1, { unknownPrevious: true, rows: [], messageCount: 1, toolCount: 0 })],
    });
    const rows = ledger.turns[0]!.rows;
    assert.deepEqual(rows.map((row) => row.kind), ["uncompared", "assistant"]);
    assert.equal(rows[0]!.requestId, "context:one");
    assert.equal(rows[0]!.requestStart, true);
    assert.equal(ledger.requests[0]!.first, undefined);
  });

  it("draws a missing snapshot as its own request row and skips its entries", () => {
    const ledger = buildLedger(index([
      entry("e1", { kind: "output", eventType: "model.completed", contextId: "context:one", turn: 1, timestamp: at(1) }),
      entry("e2", { kind: "output", eventType: "model.completed", contextId: "context:two", turn: 1, timestamp: at(2) }),
    ]), {
      requests: [
        request("context:one", 1, { rows: [{ kind: "user", text: "q1", position: 0 }] }),
        { id: "context:two", missing: true },
      ],
    });

    const rows = ledger.turns[0]!.rows;
    assert.deepEqual(rows.map((row) => row.kind), ["user", "assistant", "missing"]);
    const missing = rows[2]!;
    assert.equal(missing.requestId, "context:two");
    assert.equal(missing.requestNumber, 2);
    assert.equal(missing.requestStart, true);
    assert.equal(missing.turn, 1, "the missing request keeps the turn its index entries name");
    assert.equal(rows.some((row) => row.requestId === "context:two" && row.kind === "assistant"), false,
      "entries of a missing request stay out until its snapshot is readable");
    assert.equal(ledger.requests.find((row) => row.requestId === "context:two")?.entryId, undefined,
      "the missing request metadata does not point at a readable snapshot");
  });

  it("puts compaction markers before the request row and keeps their counts", () => {
    const ledger = buildLedger(index([
      entry("e1", { kind: "output", eventType: "model.completed", contextId: "context:one", turn: 2, timestamp: at(2) }),
    ]), {
      requests: [request("context:one", 2, {
        rows: [
          { kind: "compacted", messages: 2, pruned: 1 },
          { kind: "trimmed", messages: 3 },
          { kind: "user", text: "q", position: 4 },
        ],
      })],
    });

    const rows = ledger.turns[0]!.rows;
    assert.deepEqual(rows.map((row) => row.kind), ["compacted", "trimmed", "user", "assistant"]);
    assert.equal(rows[0]!.requestStart, true);
    assert.equal(rows[0]!.messages, 2);
    assert.equal(rows[0]!.pruned, 1);
    assert.equal(rows[1]!.messages, 3);
  });

  it("keeps context entries without a request only in a loaded turn", () => {
    const ledger = buildLedger(index([
      entry("e1", { kind: "output", eventType: "model.completed", contextId: "context:one", turn: 2, timestamp: at(2) }),
      entry("e2", { kind: "tool", eventType: "tool.completed", label: "orphan", turn: 2, timestamp: at(3) }),
      entry("e3", { kind: "tool", eventType: "tool.completed", label: "earlier", turn: 1, timestamp: at(1) }),
    ]), { requests: [request("context:one", 2)] });

    const rows = ledger.turns[0]!.rows;
    assert.equal(rows.some((row) => row.text === "orphan"), true);
    assert.equal(ledger.turns.some((turn) => turn.turn === 1), false);
    assert.equal(ledger.turns[0]!.rows.some((row) => row.text === "earlier"), false);
  });

  it("lists untimed entries by turn when nothing was loaded yet", () => {
    const ledger = buildLedger(index([
      entry("e1", { kind: "output", eventType: "model.completed", contextId: "context:one", turn: 1, timestamp: null }),
      entry("e2", { kind: "tool", eventType: "tool.completed", turn: 1, timestamp: null }),
    ]), undefined);

    assert.equal(ledger.untimed, true);
    assert.deepEqual(ledger.turns.map((turn) => turn.turn), [1]);
    assert.deepEqual(ledger.turns[0]!.rows.map((row) => row.kind), ["assistant", "tool"]);
    assert.equal(ledger.headerRows.length, 0);
  });

  it("pairs a task call with the sub-agent delegated from its run", () => {
    const ledger = buildLedger(index([
      entry("call", { kind: "tool", eventType: "tool.started", label: "task", runId: "agent-run-1", requestExecutionId: "r1", turn: 1, timestamp: at(1) }),
      entry("result", { kind: "tool", eventType: "tool.completed", label: "task", runId: "agent-run-1", requestExecutionId: "r1", turn: 1, timestamp: at(3) }),
      entry("sub-out", { agentId: "subagent:child", kind: "output", eventType: "model.completed", contextId: "context:sub", turn: 1, timestamp: at(2) }),
      entry("sub-tool", { agentId: "subagent:child", kind: "tool", eventType: "tool.completed", label: "bash", turn: 1, timestamp: at(2) }),
    ], [
      main,
      { id: "subagent:child", label: "核查结构", parentId: "main:s", parentRunId: "r1" },
    ]), undefined);

    const call = ledger.turns[0]!.rows.find((row) => row.kind === "tool");
    assert.equal(call?.subagentId, "subagent:child");
    assert.equal(call?.subagentLabel, "核查结构");
    assert.equal(call?.subagentCount, 2);
    assert.equal(call?.taskResultEntryId, "result");
    assert.deepEqual(ledger.subagents, [{
      id: "subagent:child", label: "核查结构", parentId: "main:s", parentRunId: "r1", count: 2, matched: true,
    }]);
  });

  it("recursively collects second-level and deeper sub-agents for every ledger", () => {
    const childTask = entry("child-task", {
      agentId: "subagent:child", kind: "tool", eventType: "tool.started", label: "task",
      contextId: "context:sub", turn: 1, timestamp: at(2), runId: "agent-run-2", requestExecutionId: "run-2",
    });
    const childResult = entry("child-result", {
      agentId: "subagent:child", kind: "tool", eventType: "tool.completed", label: "task",
      contextId: "context:sub", turn: 1, timestamp: at(4), runId: "agent-run-2", requestExecutionId: "run-2",
    });
    const childOut = entry("child-out", {
      agentId: "subagent:child", kind: "output", eventType: "model.completed",
      contextId: "context:sub", turn: 1, timestamp: at(1),
    });
    const grandOut = entry("grand-out", {
      agentId: "subagent:grand", kind: "output", eventType: "model.completed", label: "model.completed",
      contextId: "context:grand", turn: 1, timestamp: at(3), preview: "二级回答", usage: { input: 4, output: 3 },
    });
    const mainCall = entry("main-task", {
      kind: "tool", eventType: "tool.started", label: "task",
      contextId: "context:one", turn: 1, timestamp: at(0), runId: "agent-run-1", requestExecutionId: "run-1",
    });
    const mainResult = entry("main-result", {
      kind: "tool", eventType: "tool.completed", label: "task",
      contextId: "context:one", turn: 1, timestamp: at(5), runId: "agent-run-1", requestExecutionId: "run-1",
    });
    const nestedIndex = index([
      mainCall, mainResult, childOut, childTask, childResult, grandOut,
    ], [
      main,
      { id: "subagent:child", label: "核查结构", parentId: "main:s", parentRunId: "run-1" },
      { id: "subagent:grand", label: "二级子任务", parentId: "subagent:child", parentRunId: "run-2", usage: { input: 9, output: 2 } },
    ]);

    const mainLedger = buildLedger(nestedIndex, {
      requests: [request("context:one", 1, { rows: [] })],
    });
    assert.equal(mainLedger.agentCount, 3);
    assert.deepEqual(mainLedger.subagents.map((subagent) => ({
      id: subagent.id, parentId: subagent.parentId, count: subagent.count, matched: subagent.matched,
    })), [
      { id: "subagent:child", parentId: "main:s", count: 3, matched: true },
      { id: "subagent:grand", parentId: "subagent:child", count: 1, matched: false },
    ]);
    const mainRows = mainLedger.turns.flatMap((turn) => turn.rows);
    assert.equal(mainRows.find((row) => row.subagentId === "subagent:child")?.subagentCount, 3);
    assert.equal(mainRows.some((row) => row.kind === "subagent-group"), false,
      "a grandchild is not an unmatched delegation of the main Agent");

    const childLedger = buildLedger(nestedIndex, {
      requests: [request("context:sub", 1, { rows: [] })],
    }, { agentId: "subagent:child", includeHeader: false });
    assert.deepEqual(childLedger.subagents.map((subagent) => ({
      id: subagent.id, parentId: subagent.parentId, count: subagent.count, matched: subagent.matched,
    })), [
      { id: "subagent:grand", parentId: "subagent:child", count: 1, matched: true },
    ]);
    const childTaskRow = childLedger.turns.flatMap((turn) => turn.rows)
      .find((row) => row.subagentId === "subagent:grand");
    assert.equal(childTaskRow?.subagentLabel, "二级子任务");
    assert.equal(childTaskRow?.subagentCount, 1);
    assert.deepEqual(childTaskRow?.subagentUsage, { input: 9, output: 2 });
    assert.equal(childTaskRow?.taskResultEntryId, "child-result");
    assert.equal(childLedger.turns.flatMap((turn) => turn.rows).some((row) => row.kind === "subagent-group"), false);

    const grandLedger = buildLedger(nestedIndex, {
      requests: [request("context:grand", 1, { rows: [] })],
    }, { agentId: "subagent:grand", includeHeader: false });
    assert.deepEqual(grandLedger.subagents, []);
    assert.deepEqual(grandLedger.turns.flatMap((turn) => turn.rows).map((row) => row.text), ["model.completed"]);
    assert.equal(grandLedger.entryCount, 1, "the grandchild's ledger shows its own reply");
  });

  it("keeps a sub-agent with no delegation row as its own group at the end of the turn", () => {
    const ledger = buildLedger(index([
      entry("out", { kind: "output", eventType: "model.completed", contextId: "context:one", turn: 1, timestamp: at(1) }),
      entry("sub-out", { agentId: "subagent:orphan", kind: "output", eventType: "model.completed", contextId: "context:sub", turn: 0, timestamp: at(2) }),
    ], [
      main,
      { id: "subagent:orphan", label: "独立核查", parentId: "main:s", parentRunId: "run-absent" },
    ]), undefined);

    const group = ledger.turns[0]!.rows.find((row) => row.kind === "subagent-group");
    assert.equal(group?.subagentId, "subagent:orphan");
    assert.equal(group?.text, "独立核查");
    assert.equal(group?.turn, 1, "the group follows the parent's turn, not the child's own turn 0");
    assert.equal(ledger.turns.some((turn) => turn.turn === 0), false);
    assert.equal(ledger.subagents[0]!.matched, false);
  });

  it("builds a sub-agent's own ledger with its own request numbering and no header", () => {
    const ledger = buildLedger(index([
      entry("sub-out", { agentId: "subagent:child", kind: "output", eventType: "model.completed", contextId: "context:sub", turn: 1, timestamp: at(2) }),
      entry("sub-second", { agentId: "subagent:child", kind: "output", eventType: "model.completed", contextId: "context:sub2", turn: 2, timestamp: at(4) }),
    ], [
      main,
      { id: "subagent:child", label: "核查结构", parentId: "main:s", parentRunId: "r1" },
    ]), { requests: [{ id: "context:sub", turn: 1, rows: [{ kind: "user", text: "q", position: 0 }] }] },
    { agentId: "subagent:child", includeHeader: false });

    assert.deepEqual(ledger.requestIds, ["context:sub", "context:sub2"]);
    assert.deepEqual(ledger.headerRows, []);
    assert.equal(ledger.turns[0]!.rows[0]!.requestId, "context:sub");
  });

  it("carries a reply's preview and reported usage onto its row, and a sub-agent's usage onto its delegation", () => {
    const ledger = buildLedger(index([
      entry("reply", { kind: "output", eventType: "model.completed", contextId: "context:one", turn: 1, timestamp: at(1),
        preview: "The lattice is cubic.", usage: { input: 21, output: 6 } }),
      entry("quiet", { kind: "output", eventType: "model.completed", contextId: "context:one", turn: 1, timestamp: at(2) }),
      entry("shell", { kind: "tool", eventType: "tool.started", label: "run_shell", contextId: "context:one", turn: 1, timestamp: at(3),
        preview: 'run_shell {"command":"ls"}' }),
      // The delegation call records the Session run id the child was created from.
      entry("task", { kind: "tool", eventType: "tool.started", label: "task", contextId: "context:one", turn: 1, timestamp: at(4),
        runId: "agent-run-1", requestExecutionId: "run-1", preview: 'task {"description":"核查结构"}' }),
    ], [
      main,
      { id: "subagent:child", label: "核查结构", parentId: "main:s", parentRunId: "run-1", usage: { input: 400, output: 50 } },
    ]), { requests: [request("context:one", 1, { rows: [] })] });

    const rows = ledger.turns[0]!.rows;
    const replies = rows.filter((row) => row.kind === "assistant");
    assert.equal(replies.length, 2);
    const [reply, quiet] = [replies[0]!, replies[1]!];
    assert.equal(reply.preview, "The lattice is cubic.");
    assert.deepEqual(reply.usage, { input: 21, output: 6 });
    assert.equal(quiet?.usage, undefined, "no usage is invented for a reply that reported none");
    assert.equal(rows.find((row) => row.kind === "tool" && row.text === "run_shell")?.preview, 'run_shell {"command":"ls"}');
    assert.deepEqual(ledger.subagents[0]!.usage, { input: 400, output: 50 });
    assert.deepEqual(rows.find((row) => row.subagentId === "subagent:child")?.subagentUsage, { input: 400, output: 50 },
      "the delegation row carries the sub-agent's usage for its inspector");
  });

  it("reports an empty ledger for an empty index", () => {
    const ledger = buildLedger(index([]), undefined);
    assert.deepEqual(ledger, {
      headerRows: [], turns: [], requests: [], requestIds: [], entryCount: 0, agentCount: 1, untimed: false, warnings: [], subagents: [],
    });
  });
});

describe("trajectory request windows", () => {
  const ids = ["context:a", "context:b", "context:c", "context:d"];

  it("loads the newest page plus the first request", () => {
    assert.deepEqual(initialRequestWindow(ids, 2), [ids[0], ids[2], ids[3]]);
    assert.deepEqual(initialRequestWindow(ids, 4), ids);
    assert.deepEqual(initialRequestWindow([], 2), []);
  });

  it("loads the page before the loaded tail and stops only at the start", () => {
    assert.deepEqual(earlierRequestWindow(ids, new Set([ids[2]!, ids[3]!]), 2), [ids[0], ids[1]]);
    assert.deepEqual(earlierRequestWindow(ids, new Set([ids[0]!, ids[2]!, ids[3]!]), 2), [ids[1]]);
    assert.deepEqual(earlierRequestWindow(ids, new Set([ids[3]!]), 1), [ids[2]]);
    assert.equal(earlierRequestWindow(ids, new Set(ids), 2), undefined);
    assert.equal(earlierRequestWindow(ids, new Set(), 2), undefined);
  });

  it("treats a resolved missing request like a loaded one and never repeats it", () => {
    const many = Array.from({ length: 25 }, (_, index) => `context:${index}`);
    // The newest page plus the pinned first request; context:9 is missing but
    // the server settled it as missing, so it must not block the earlier page.
    const settled = new Set([many[0]!, ...many.slice(5)]);
    assert.deepEqual(earlierRequestWindow(many, settled, 20), many.slice(1, 5));
    many.slice(1, 5).forEach((id) => settled.add(id));
    assert.equal(earlierRequestWindow(many, settled, 20), undefined);

    const newestMissing = new Set([ids[0]!, ids[1]!, ids[2]!, ids[3]!]);
    assert.equal(earlierRequestWindow(ids, newestMissing, 2), undefined,
      "a settled tail including a missing newest request stops at the start");
    const onlyNewest = new Set([ids[3]!]);
    assert.deepEqual(earlierRequestWindow(ids, onlyNewest, 2), [ids[1], ids[2]],
      "paging crosses the already resolved prefix on its way back");
  });

  it("pages the whole gap between the pinned first request and the newest page", () => {
    const many = Array.from({ length: 25 }, (_, index) => `context:${index}`);
    const loaded = new Set(initialRequestWindow(many, 5));
    const pages: string[][] = [];
    let earlier = earlierRequestWindow(many, loaded, 5);
    while (earlier !== undefined && earlier.length > 0) {
      pages.push(earlier);
      earlier.forEach((id) => loaded.add(id));
      earlier = earlierRequestWindow(many, loaded, 5);
    }
    assert.deepEqual([...loaded].sort(), [...many].sort(), "every request is reachable");
    assert.equal(new Set(pages.flat()).size, pages.flat().length, "no page repeats a request");
  });
});
describe("trajectory updates", () => {
  it("marks a request whose system prompt or tool definitions changed", () => {
    const ledger = buildLedger(index([
      entry("e1", { kind: "output", eventType: "model.completed", contextId: "context:one", turn: 1, timestamp: at(1) }),
    ]), {
      requests: [request("context:one", 1, { systemChanged: true, toolsChanged: true, rows: [] })],
    });
    const rows = ledger.turns[0]!.rows;
    const update = rows.find((row) => row.kind === "update");
    assert.equal(update?.systemChanged, true);
    assert.equal(update?.toolsChanged, true);
    assert.equal(rows[0], update, "the update row opens the request");
    assert.equal(update?.requestStart, true, "and carries its boundary dot");
  });
});

describe("trajectory request replies", () => {
  it("gives each request in one turn its own reply usage and end time", () => {
    const ledger = buildLedger(index([
      entry("e1", { kind: "output", eventType: "model.completed", contextId: "context:one", turn: 1, timestamp: at(1), usage: { input: 100, output: 10 } }),
      entry("e2", { kind: "output", eventType: "model.completed", contextId: "context:two", turn: 1, timestamp: at(5), usage: { input: 900, output: 90 } }),
    ]), { requests: [request("context:one", 1), request("context:two", 1)] });
    const one = ledger.requests.find((row) => row.requestId === "context:one");
    const two = ledger.requests.find((row) => row.requestId === "context:two");
    assert.deepEqual(one?.usage, { input: 100, output: 10 });
    assert.equal(one?.endTime, at(1));
    assert.deepEqual(two?.usage, { input: 900, output: 90 });
    assert.equal(two?.endTime, at(5), "the second request keeps its own reply, not the turn's first");
  });
});
