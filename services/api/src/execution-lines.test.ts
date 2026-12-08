// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";

import type { ExecutionRun } from "@sciencediscovery/schema";

import { createTest } from "../../../test/support/tagged/compat.mjs";

import { countLineChanges, executionLineChanges, MAX_COUNTED_BYTES, sessionExecutionRuns } from "./execution-lines.js";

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
    id: `exec-${Math.random().toString(36).slice(2)}`,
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

function storeOf(revisionsByPath: Record<string, Record<string, unknown>[]>) {
  return {
    getWorkspaceFileProvenance: (_sessionId: string, path: string) => {
      const revisions = revisionsByPath[path];
      return revisions === undefined ? undefined : { revisions };
    },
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

describe("line counts of one execution's files", () => {
  it("counts what was inserted and removed, skipping the shared lines", () => {
    assert.deepEqual(countLineChanges("a\nb\nc", "a\nb\nx\nc"), { added: 1, deleted: 0 });
    assert.deepEqual(countLineChanges("a\nb\nc", "a\nc"), { added: 0, deleted: 1 });
    assert.deepEqual(countLineChanges("a\nb", "a\nc"), { added: 1, deleted: 1 });
    assert.deepEqual(countLineChanges("", "a\nb"), { added: 2, deleted: 0 });
  });

  it("reads Windows line endings as line breaks", () => {
    assert.deepEqual(countLineChanges("a\r\nb", "a\r\nb\r\nc"), { added: 1, deleted: 0 });
  });

  it("counts every line as replaced when a side is too long to compare", () => {
    const long = Array.from({ length: 3_001 }, (_, index) => `line ${index}`).join("\n");
    assert.deepEqual(countLineChanges(long, `${long}\nlast`), { added: 3_002, deleted: 3_001 });
  });

  it("counts a created file as all additions", async () => {
    const execution = run({ createdFiles: ["report.md"] });
    const store = storeOf({
      "report.md": [revision({ contentHash: "h1", executionRunId: execution.id, size: 3 })],
    });
    const recorder = recorderOf({ h1: "a\nb" });
    assert.deepEqual(await executionLineChanges(store, recorder, execution), {
      "report.md": { added: 2, deleted: 0 },
    });
  });

  it("compares a modified file with the revision before it", async () => {
    const execution = run({ modifiedFiles: ["report.md"] });
    const store = storeOf({
      "report.md": [
        revision({ contentHash: "h0", executionRunId: "earlier", size: 3 }),
        revision({ contentHash: "h1", executionRunId: execution.id, size: 3 }),
      ],
    });
    const recorder = recorderOf({ h0: "a\nb\nc", h1: "a\nc\nd" });
    assert.deepEqual(await executionLineChanges(store, recorder, execution), {
      "report.md": { added: 1, deleted: 1 },
    });
  });

  it("says a side is binary instead of counting it", async () => {
    const execution = run({ createdFiles: ["figure.png"] });
    const store = storeOf({
      "figure.png": [revision({ contentHash: "h1", executionRunId: execution.id, size: 4 })],
    });
    const recorder = recorderOf({ h1: Buffer.from([0x89, 0x50, 0x00, 0x01]) });
    assert.deepEqual(await executionLineChanges(store, recorder, execution), {
      "figure.png": { added: 0, deleted: 0, binary: true },
    });
  });

  it("leaves out a path with no revision, no content, or a side too large", async () => {
    const execution = run({ createdFiles: ["a.md", "b.md", "c.md", "d.md"] });
    const store = storeOf({
      // No revision names this execution.
      "a.md": [revision({ contentHash: "h0", executionRunId: "other", size: 3 })],
      // The revision is here but its content is not.
      "b.md": [revision({ contentHash: "gone", executionRunId: execution.id, size: 3 })],
      // A side larger than the counting bound.
      "c.md": [revision({ contentHash: "big", executionRunId: execution.id, size: MAX_COUNTED_BYTES + 1 })],
      // No provenance at all.
    });
    const recorder = recorderOf({ gone: undefined as unknown as string });
    assert.equal(await executionLineChanges(store, recorder, execution), undefined);
  });

  it("reports the run's net change across its writes, not the sum of them", async () => {
    // The file is edited twice and ends where it began: each write changed one
    // line, but the run as a whole changed nothing.
    const first = run({ id: "exec-a", modifiedFiles: ["report.md"], finishedAt: "2026-12-04T10:00:00.000Z" });
    const second = run({ id: "exec-b", modifiedFiles: ["report.md"], finishedAt: "2026-12-04T10:05:00.000Z" });
    const store = storeOf({
      "report.md": [
        revision({ contentHash: "h0", executionRunId: "earlier", size: 3 }),
        revision({ contentHash: "h1", executionRunId: "exec-a", size: 3 }),
        revision({ contentHash: "h2", executionRunId: "exec-b", size: 3 }),
      ],
    });
    const listed = await sessionExecutionRuns(store, recorderOf({ h0: "a\nb", h1: "a\nx", h2: "a\nb" }), [first, second]);
    assert.deepEqual(listed.map((record) => record.runLineChanges), [
      { "report.md": { added: 0, deleted: 0 } },
      { "report.md": { added: 0, deleted: 0 } },
    ]);
    // Each execution still says what that write touched.
    assert.deepEqual(listed[0]?.lineChanges, { "report.md": { added: 1, deleted: 1 } });
    assert.deepEqual(listed[1]?.lineChanges, { "report.md": { added: 1, deleted: 1 } });
  });

  it("reports whether each path the execution wrote still exists", async () => {
    const execution = run({ createdFiles: ["present.md", "gone.md"], id: "presence" });
    const store = storeOf({
      "present.md": [revision({ contentHash: "h1", executionRunId: "presence", size: 3 })],
    });
    const [listed] = await sessionExecutionRuns(store, recorderOf({ h1: "a" }), [execution]);
    assert.deepEqual(listed?.existingFiles, { "present.md": true, "gone.md": false });
  });

  it("attaches the counts to the record it belongs to", async () => {
    const execution = run({ createdFiles: ["report.md"] });
    const store = storeOf({
      "report.md": [revision({ contentHash: "h1", executionRunId: execution.id, size: 3 })],
    });
    const recorder = recorderOf({ h1: "a\nb" });
    const [listed] = await sessionExecutionRuns(store, recorder, [execution]);
    assert.deepEqual((listed as { lineChanges?: unknown }).lineChanges, {
      "report.md": { added: 2, deleted: 0 },
    });
    assert.equal((listed as { id?: string }).id, (execution as { id: string }).id);
  });

  it("does not keep an unconfirmed execution's empty answer", async () => {
    // The row first observed as `unconfirmed` has no file list yet. Its empty
    // answer must not stick to the settled row that follows with the same id.
    const unconfirmed = run({ id: "reconciled-lines", status: "unconfirmed" });
    assert.equal(await executionLineChanges(storeOf({}), recorderOf({}), unconfirmed), undefined);
    const settled = run({ createdFiles: ["report.md"], id: "reconciled-lines" });
    const store = storeOf({
      "report.md": [revision({ contentHash: "h1", executionRunId: "reconciled-lines", size: 3 })],
    });
    assert.deepEqual(await executionLineChanges(store, recorderOf({ h1: "a\nb" }), settled), {
      "report.md": { added: 2, deleted: 0 },
    });
  });

  it("recomputes an answer that covered only some of the run's paths", async () => {
    const execution = run({ createdFiles: ["a.md", "b.md"], id: "partial-lines" });
    // The first read lands before b.md's revision is written: a.md counts and
    // b.md does not, so the answer is incomplete and must not be kept.
    const partial = storeOf({
      "a.md": [revision({ contentHash: "h1", executionRunId: "partial-lines", size: 3 })],
      "b.md": [revision({ contentHash: undefined, executionRunId: "partial-lines", size: 3 })],
    });
    assert.deepEqual(await executionLineChanges(partial, recorderOf({ h1: "a" }), execution), {
      "a.md": { added: 1, deleted: 0 },
    });
    const complete = storeOf({
      "a.md": [revision({ contentHash: "h1", executionRunId: "partial-lines", size: 3 })],
      "b.md": [revision({ contentHash: "h2", executionRunId: "partial-lines", size: 3 })],
    });
    assert.deepEqual(await executionLineChanges(complete, recorderOf({ h1: "a", h2: "b\nc" }), execution), {
      "a.md": { added: 1, deleted: 0 },
      "b.md": { added: 2, deleted: 0 },
    });
  });

  it("leaves a path out when an earlier revision exists but cannot be read", async () => {
    // A previous revision with no content, or one too large to read, is not an
    // empty file: the path is omitted rather than counted as all additions.
    const execution = run({ modifiedFiles: ["big.md"], id: "unreadable-previous" });
    for (const previous of [
      revision({ contentHash: undefined, executionRunId: "earlier", size: 3 }),
      revision({ contentHash: "h0", executionRunId: "earlier", size: MAX_COUNTED_BYTES + 1 }),
    ]) {
      const store = storeOf({
        "big.md": [previous, revision({ contentHash: "h1", executionRunId: "unreadable-previous", size: 3 })],
      });
      assert.equal(await executionLineChanges(store, recorderOf({ h1: "a" }), execution), undefined);
    }
  });
});

describe("the trailing newline is a terminator, not a line (#1904)", () => {
  it("counts a created file by its lines, with or without the final newline", () => {
    assert.deepEqual(countLineChanges("", "a\nb\n"), { added: 2, deleted: 0 });
    assert.deepEqual(countLineChanges("", "a\nb"), { added: 2, deleted: 0 });
  });

  it("counts one appended line as one, whichever side ends with a newline", () => {
    assert.deepEqual(countLineChanges("a\nb\n", "a\nb\nc\n"), { added: 1, deleted: 0 });
    assert.deepEqual(countLineChanges("a\nb", "a\nb\nc\n"), { added: 1, deleted: 0 });
  });

  it("does not report a change when only the final newline moves", () => {
    assert.deepEqual(countLineChanges("a\nb\n", "a\nb"), { added: 0, deleted: 0 });
    assert.deepEqual(countLineChanges("a\nb", "a\nb\n"), { added: 0, deleted: 0 });
  });

  it("still counts a blank line, and an empty file has none", () => {
    assert.deepEqual(countLineChanges("", ""), { added: 0, deleted: 0 });
    assert.deepEqual(countLineChanges("", "\n"), { added: 1, deleted: 0 });
    assert.deepEqual(countLineChanges("", "a\n\n"), { added: 2, deleted: 0 });
  });

  it("reads CRLF the same way", () => {
    assert.deepEqual(countLineChanges("", "a\r\nb\r\n"), { added: 2, deleted: 0 });
    assert.deepEqual(countLineChanges("a\r\nb\r\n", "a\r\nb"), { added: 0, deleted: 0 });
  });
});
