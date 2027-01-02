// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createTest } from "../support/tagged/compat.mjs";
import { selectLoopGuardReceipts } from "./swarm-loop-guard-receipts.ts";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });

const receipt = (tool_call_id: string, content = "Header") => ({ tool_call_id, content });

test("loop-guard receipt selection is independent of the different-page receipt's arrival position", () => {
  const repeatedIds = Array.from({ length: 20 }, (_, index) => `reading-${index + 1}`);
  const differentPage = receipt("different-page", "Tail");
  const repeated = repeatedIds.map((id, index) => receipt(id, `warning ${index + 10}`));
  for (const messages of [
    [differentPage, ...repeated],
    [...repeated.slice(0, 7), differentPage, ...repeated.slice(7)],
    [...repeated, differentPage],
  ]) {
    const selected = selectLoopGuardReceipts(messages);
    assert.ok(selected.differentPage);
    assert.equal(selected.differentPage.content, "Tail");
    assert.deepEqual(selected.repeated.map(row => row.tool_call_id), repeatedIds);
  }
});

test("loop-guard receipt selection reports a missing different-page receipt", () => {
  assert.equal(selectLoopGuardReceipts([receipt("reading-1")]).differentPage, undefined);
});
