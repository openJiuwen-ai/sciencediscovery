// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { RejectedCreationHints, redirectTarget } from "./rejected-creation-hints.js";

test("a rejected creation and a later read of the same explicitly named path get the hint (#2468 A9-04)", () => {
  const hints = new RejectedCreationHints();
  hints.noteRejection({ name: "run_shell", parameters: { command: "printf 'x' >> p0-a-marker.txt", wait_ms: 90_000 } });
  const sentence = hints.explain({ name: "read_file", parameters: { path: "p0-a-marker.txt" } },
    "Error: ENOENT: no such file or directory, stat '/workspace/p0-a-marker.txt'");
  assert.ok(sentence);
  assert.match(sentence!, /rejected before dispatch/u);
  assert.match(sentence!, /ran no code and wrote no file/u);
  assert.doesNotMatch(sentence!, /was created|dependency/u, "it never claims the file was created or invents a dependency");
});

test("a different path gets no fabricated hint (#2468 A9-04)", () => {
  const hints = new RejectedCreationHints();
  hints.noteRejection({ name: "run_shell", parameters: { command: "printf 'x' >> p0-a-marker.txt" } });
  assert.equal(hints.explain({ name: "read_file", parameters: { path: "other.txt" } },
    "Error: ENOENT: no such file or directory"), undefined);
});

test("the hint is only added to a real not-found result, never to a readable file (#2468 A9-04)", () => {
  const hints = new RejectedCreationHints();
  hints.noteRejection({ name: "write_file", parameters: { path: "report.md" } });
  assert.equal(hints.explain({ name: "read_file", parameters: { path: "report.md" } }, "file contents"), undefined);
});

test("an ambiguous command with several redirection targets yields no hint", () => {
  assert.equal(redirectTarget("a > one.txt; b >> two.txt"), undefined);
  assert.equal(redirectTarget("printf x >> only.txt"), "only.txt");
  assert.equal(redirectTarget("printf x > only.txt && cat only.txt"), "only.txt", "the same single target repeats");
  assert.equal(redirectTarget(undefined), undefined);
});

test("a non-creation tool's rejection is not remembered as a file", () => {
  const hints = new RejectedCreationHints();
  hints.noteRejection({ name: "run_shell", parameters: { command: "cat report.md" } });
  assert.equal(hints.explain({ name: "read_file", parameters: { path: "report.md" } },
    "Error: ENOENT: no such file or directory"), undefined);
});
