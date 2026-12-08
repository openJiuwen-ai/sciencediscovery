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

import type { LedgerEntry, LedgerRow } from "../src/app/trajectory-ledger.js";
import { entriesMatch, foldsWithCall, matchesQuery, searchableText } from "../src/app/trajectory-search.js";

function row(overrides: Partial<LedgerRow> = {}): LedgerRow {
  return { key: "row", kind: "tool", text: "run_shell", turn: 1, time: null, ...overrides };
}

function entry(overrides: Partial<LedgerEntry> = {}): LedgerEntry {
  return { id: "entry", agentId: "main:s", kind: "tool", label: "run_shell", timestamp: null, ...overrides };
}

describe("trajectory search", () => {
  it("joins only the fields a row shows, ignoring case and blanks", () => {
    assert.equal(searchableText(["Assistant", "", undefined, null, "  ", "Lat"]), "assistant\nlat");
    assert.equal(searchableText([]), "");
  });

  it("matches a trimmed, case-insensitive substring and lets an empty query through", () => {
    assert.equal(matchesQuery("assistant\nlattice", ""), true);
    assert.equal(matchesQuery("assistant\nlattice", "   "), true);
    assert.equal(matchesQuery("assistant\nlattice", " LATT "), true);
    assert.equal(matchesQuery("assistant\nlattice", "lat"), true);
    assert.equal(matchesQuery("assistant\nlattice", "boron"), false);
  });

  it("folds tool calls and results, but never a delegation row", () => {
    assert.equal(foldsWithCall(row({ kind: "tool" })), true);
    assert.equal(foldsWithCall(row({ kind: "tool-result" })), true);
    assert.equal(foldsWithCall(row({ kind: "tool", subagentId: "subagent:x" })), false);
    assert.equal(foldsWithCall(row({ kind: "mcp" })), false);
    assert.equal(foldsWithCall(row({ kind: "assistant" })), false);
  });

  it("finds a sub-agent by its rows, its label, or the agent name", () => {
    const entries = [
      entry({ id: "e1", label: "task", preview: 'task {"description":"核查结构"}' }),
      entry({ id: "e2", label: "read_file", preview: "read_file a.cif", status: "failed" }),
    ];
    assert.equal(entriesMatch(entries, "read_file"), true);
    assert.equal(entriesMatch(entries, "核查"), true);
    assert.equal(entriesMatch(entries, "failed"), true);
    assert.equal(entriesMatch(entries, "核查结构", "核查结构"), true);
    assert.equal(entriesMatch(entries, "boron"), false);
    assert.equal(entriesMatch(entries, ""), false, "an empty query never expands a sub-agent");
  });

  it("ignores records the ledger folds into another row", () => {
    const entries = [
      entry({ id: "e1", kind: "thinking", label: "thinking", preview: "internal reasoning" }),
      entry({ id: "e2", kind: "state", label: "state", preview: "internal state" }),
    ];
    assert.equal(entriesMatch(entries, "internal"), false);
  });
});
