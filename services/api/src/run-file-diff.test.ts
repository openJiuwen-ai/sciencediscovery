// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";

import type { ExecutionRun } from "@sciencediscovery/schema";

import { createTest } from "../../../test/support/tagged/compat.mjs";

import { countLineChanges, MAX_COUNTED_BYTES } from "./execution-lines.js";
import { diffText, MAX_DIFF_CELLS, runFileDiff } from "./run-file-diff.js";

const { describe, it } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const ref = { hash: "a".repeat(64), size: 1 };

function run(over: Partial<ExecutionRun> = {}): ExecutionRun {
  return {
    cgroupMode: "none",
    code: ref,
    createdFiles: [],
    environmentRevisionId: "env-1",
    exitCode: 0,
    finishedAt: "2026-12-04T10:00:00.000Z",
    id: "exec-1",
    kernelId: "kernel-1",
    kernelMode: null,
    language: null,
    modifiedFiles: [],
    networkPolicy: "none",
    permissionEpochId: "epoch-1",
    runnerVersion: "1.0.0",
    sandbox: "none",
    sessionId: "s1",
    startedAt: "2026-12-04T09:59:00.000Z",
    status: "succeeded",
    stderr: ref,
    stdout: ref,
    tool: "run_shell",
    toolVersion: "1.1.0",
    turnId: "run-1",
    workingDirectory: "workspace",
    ...over,
  };
}

function revision(over: Record<string, unknown>) {
  return {
    contentHash: "h0",
    fileId: "f1",
    id: `rev-${Math.random().toString(36).slice(2)}`,
    path: "report.md",
    projectId: "p1",
    sessionId: "s1",
    size: 10,
    ...over,
  };
}

function storeOf(revisionsByPath: Record<string, Record<string, unknown>[]>, runs: ExecutionRun[] = []) {
  return {
    getWorkspaceFileProvenance: (_sessionId: string, path: string) => {
      const revisions = revisionsByPath[path];
      return revisions === undefined ? undefined : { revisions };
    },
    listExecutionRuns: async () => runs,
  } as never;
}

function recorderOf(bytes: Record<string, string | Buffer>) {
  return {
    cas: {
      read: async (hash: string) => {
        const value = bytes[hash];
        if (value === undefined) throw new Error(`missing ${hash}`);
        return Buffer.isBuffer(value) ? value : Buffer.from(value);
      },
    },
  } as never;
}

describe("the line comparison behind a run's file diff", () => {
  it("reports one hunk with three lines of context around a one-line insertion", () => {
    const before = "a\nb\nc\nd\ne\nf\ng";
    const after = "a\nb\nc\nd\nX\ne\nf\ng";
    const diff = diffText(before, after);
    assert.equal(diff.added, 1);
    assert.equal(diff.deleted, 0);
    assert.equal(diff.hunks?.length, 1);
    assert.deepEqual(diff.hunks?.[0], { newLines: 7, newStart: 2, oldLines: 6, oldStart: 2, lines: [
      " b",
      " c",
      " d",
      "+X",
      " e",
      " f",
      " g",
    ] });
  });

  it("reports a removal as lines beginning with a minus", () => {
    const diff = diffText("a\nb\nc", "a\nc");
    assert.deepEqual(diff.hunks?.[0]?.lines, [" a", "-b", " c"]);
    assert.equal(diff.added, 0);
    assert.equal(diff.deleted, 1);
  });

  it("counts every line of an empty side as added, which is how a created file reads", () => {
    const diff = diffText("", "a\nb");
    assert.equal(diff.added, 2);
    assert.equal(diff.deleted, 0);
    assert.deepEqual(diff.hunks?.[0]?.lines, ["+a", "+b"]);
    assert.equal(diff.hunks?.[0]?.oldStart, 0);
    assert.equal(diff.hunks?.[0]?.oldLines, 0);
  });

  it("reads a trailing newline as a terminator, not as an extra empty line", () => {
    // The line counts the row shows use the same definition.
    const created = diffText("", "a\nb\n");
    assert.equal(created.added, 2);
    assert.deepEqual(created.hunks?.[0]?.lines, ["+a", "+b"], "no phantom empty added line");
    const onlyTerminator = diffText("a\nb\n", "a\nb");
    assert.deepEqual({ added: onlyTerminator.added, deleted: onlyTerminator.deleted }, { added: 0, deleted: 0 });
    assert.deepEqual(onlyTerminator.hunks, []);
    const appended = diffText("a\n", "a\nb\n");
    assert.deepEqual({ added: appended.added, deleted: appended.deleted }, { added: 1, deleted: 0 });
  });

  it("keeps the counts countLineChanges reports", () => {
    const before = "keep\nold one\nkeep two\nold two\nkeep three";
    const after = "keep\nnew one\nkeep two\nkeep three\nnew three";
    const diff = diffText(before, after);
    assert.deepEqual({ added: diff.added, deleted: diff.deleted }, countLineChanges(before, after));
  });

  it("degrades to counts when the changed window is too large to line up", () => {
    // A window just over the cell bound: every line differs, so nothing trims.
    const side = Math.ceil(Math.sqrt(MAX_DIFF_CELLS)) + 1;
    const before = Array.from({ length: side }, (_, index) => `old ${index}`).join("\n");
    const after = Array.from({ length: side }, (_, index) => `new ${index}`).join("\n");
    const diff = diffText(before, after);
    assert.equal(diff.coarse, true);
    assert.deepEqual(diff.hunks, []);
    assert.equal(diff.added, side);
    assert.equal(diff.deleted, side);
  });

  it("degrades a side over the line bound without reading it line by line", () => {
    const long = Array.from({ length: 3_001 }, (_, index) => `line ${index}`).join("\n");
    const diff = diffText(long, `${long}\nlast`);
    assert.equal(diff.coarse, true);
    assert.deepEqual(diff.hunks, []);
    assert.deepEqual({ added: diff.added, deleted: diff.deleted }, { added: 3_002, deleted: 3_001 });
  });
});

describe("one run's comparison of a file it wrote", () => {
  it("compares a created file with nothing, so every line is an addition", async () => {
    const execution = run({ createdFiles: ["report.md"] });
    const store = storeOf({
      "report.md": [revision({ contentHash: "h1", executionRunId: execution.id, size: 3 })],
    }, [execution]);
    const diff = await runFileDiff(store, recorderOf({ h1: "a\nb" }), "s1", "run-1", "report.md");
    assert.equal(diff?.before, false);
    assert.equal(diff?.kind, "text");
    assert.equal(diff?.added, 2);
    assert.deepEqual(diff?.hunks?.[0]?.lines, ["+a", "+b"]);
  });

  it("compares a modified file with the revision before the run's first write", async () => {
    const execution = run({ modifiedFiles: ["report.md"] });
    const store = storeOf({
      "report.md": [
        revision({ contentHash: "h0", executionRunId: "earlier-run", size: 5 }),
        revision({ contentHash: "h1", executionRunId: execution.id, size: 5 }),
      ],
    }, [execution]);
    const diff = await runFileDiff(store, recorderOf({ h0: "a\nb\nc", h1: "a\nc\nd" }), "s1", "run-1", "report.md");
    assert.equal(diff?.before, true);
    assert.equal(diff?.added, 1);
    assert.equal(diff?.deleted, 1);
    assert.deepEqual(diff?.hunks?.[0]?.lines, [" a", "-b", " c", "+d"]);
  });

  it("compares the first and last revision when one run wrote the file twice", async () => {
    const first = run({ createdFiles: ["report.md"], id: "exec-a" });
    const second = run({ finishedAt: "2026-12-04T10:05:00.000Z", id: "exec-b", modifiedFiles: ["report.md"] });
    const store = storeOf({
      "report.md": [
        revision({ contentHash: "h0", executionRunId: "earlier-run", size: 3 }),
        revision({ contentHash: "h1", executionRunId: "exec-a", size: 3 }),
        revision({ contentHash: "h2", executionRunId: "exec-b", size: 3 }),
      ],
    }, [first, second]);
    const diff = await runFileDiff(store, recorderOf({ h0: "a\nb", h1: "a\nx", h2: "a\nc" }),
      "s1", "run-1", "report.md");
    assert.equal(diff?.before, true);
    assert.equal(diff?.added, 1);
    assert.equal(diff?.deleted, 1);
    assert.deepEqual(diff?.hunks?.[0]?.lines, [" a", "-b", "+c"]);
  });

  it("says a side is binary instead of showing its bytes", async () => {
    const execution = run({ createdFiles: ["figure.png"] });
    const store = storeOf({
      "figure.png": [revision({ contentHash: "h1", executionRunId: execution.id, size: 4 })],
    }, [execution]);
    const diff = await runFileDiff(store, recorderOf({ h1: Buffer.from([0x89, 0x50, 0x00, 0x01]) }),
      "s1", "run-1", "figure.png");
    assert.deepEqual(diff, { added: 0, before: false, deleted: 0, kind: "binary", path: "figure.png" });
  });

  it("says the file itself is too large to compare", async () => {
    const execution = run({ modifiedFiles: ["big.md"] });
    const store = storeOf({
      "big.md": [revision({ contentHash: "h1", executionRunId: execution.id, size: MAX_COUNTED_BYTES + 1 })],
    }, [execution]);
    const diff = await runFileDiff(store, recorderOf({ h1: "a" }), "s1", "run-1", "big.md");
    assert.equal(diff?.kind, "oversized");
  });

  it("says an earlier side too large to read is not compared", async () => {
    const execution = run({ modifiedFiles: ["big.md"] });
    const store = storeOf({
      "big.md": [
        revision({ contentHash: "h0", executionRunId: "earlier", size: MAX_COUNTED_BYTES + 1 }),
        revision({ contentHash: "h1", executionRunId: execution.id, size: 3 }),
      ],
    }, [execution]);
    const diff = await runFileDiff(store, recorderOf({ h1: "a" }), "s1", "run-1", "big.md");
    assert.equal(diff?.kind, "unavailable");
  });

  it("does not treat an unreadable earlier side as an empty file", async () => {
    const execution = run({ modifiedFiles: ["report.md"] });
    const store = storeOf({
      "report.md": [
        revision({ contentHash: undefined, executionRunId: "earlier", size: 3 }),
        revision({ contentHash: "h1", executionRunId: execution.id, size: 3 }),
      ],
    }, [execution]);
    const diff = await runFileDiff(store, recorderOf({ h1: "a" }), "s1", "run-1", "report.md");
    assert.equal(diff?.kind, "unavailable");
  });

  it("reports nothing for a file the run did not write", async () => {
    const execution = run({ createdFiles: ["other.md"] });
    const store = storeOf({
      "report.md": [revision({ contentHash: "h0", executionRunId: "earlier", size: 3 })],
    }, [execution]);
    assert.equal(await runFileDiff(store, recorderOf({}), "s1", "run-1", "report.md"), undefined);
  });
});
