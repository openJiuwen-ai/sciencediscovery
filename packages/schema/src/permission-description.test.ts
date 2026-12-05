// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License").

import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { MAX_PATH, normalizePermissionDescription } from "./permission-description.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

test("a tool-call description keeps the command or arguments being approved", () => {
  // run_shell's approved resource is the fixed workspace-code, so the command
  // survives normalization only as the description's detail.
  assert.deepEqual(
    normalizePermissionDescription({ detail: "  rm -rf out\n", kind: "tool-call", toolName: "run_shell" }),
    { detail: "rm -rf out", kind: "tool-call", toolName: "run_shell" },
  );
  assert.deepEqual(
    normalizePermissionDescription({ detail: '{"celsius": -40}', kind: "tool-call", toolName: "mcp__custom-1__to_kelvin" }),
    { detail: '{"celsius": -40}', kind: "tool-call", toolName: "mcp__custom-1__to_kelvin" },
  );
  // The field stays optional: a description persisted before it existed, or
  // one with only whitespace, is still a valid tool-call description.
  assert.deepEqual(normalizePermissionDescription({ kind: "tool-call", toolName: "run_shell" }),
    { kind: "tool-call", toolName: "run_shell" });
  assert.deepEqual(normalizePermissionDescription({ detail: "   ", kind: "tool-call" }), { kind: "tool-call" });
  // Anything that is not a string is dropped whole rather than rendered.
  assert.deepEqual(normalizePermissionDescription({ detail: 42, kind: "tool-call", toolName: "run_shell" }),
    { kind: "tool-call", toolName: "run_shell" });
});

test("a path longer than MAX_PATH is truncated, so the consent gate refuses it first", () => {
  // MAX_PATH is a contract, not a private detail: the consent gate imports it
  // to refuse an over-long host path before a card is shown. If it ever moves,
  // the two sides drift and the card names one path while the mount is another.
  assert.equal(MAX_PATH, 1024);

  const fits = `/${"a".repeat(MAX_PATH - 1)}`;
  assert.equal(fits.length, MAX_PATH);
  const tooLong = `/${"a".repeat(MAX_PATH)}`;
  assert.equal(tooLong.length, MAX_PATH + 1);

  // Why the gate has to be the one to refuse: normalization keeps a path that
  // fits whole and silently shortens one that does not. A shortened path is
  // still a plausible-looking path, so nothing downstream can tell that the
  // card named a different directory than the ticket would have mounted.
  const keep = normalizePermissionDescription({
    kind: "directory", mode: "read-only", purpose: "read the report", runnerId: "runner-1", paths: [fits],
  });
  assert.deepEqual(keep?.kind === "directory" ? keep.paths : undefined, [fits]);

  const trimmed = normalizePermissionDescription({
    kind: "directory", mode: "read-only", purpose: "read the report", runnerId: "runner-1", paths: [tooLong],
  });
  const trimmedPaths = trimmed?.kind === "directory" ? trimmed.paths : undefined;
  assert.deepEqual(trimmedPaths, [fits]);
  assert.notEqual(trimmedPaths?.[0], tooLong);
});
