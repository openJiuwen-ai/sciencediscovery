// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License").

import assert from "node:assert/strict";
import test from "node:test";

import { normalizePersistedRemoteHost, sandboxBinds, validateSandboxBinds } from "./remote-hosts.js";

function machine(overrides: Record<string, unknown>) {
  return normalizePersistedRemoteHost({
    alias: "10.1.3.100",
    connectionKind: "ssh",
    createdAt: "2026-12-01T00:00:00.000Z",
    id: "runner-1",
    runnerCommand: "sciencediscovery-runner",
    status: "ready",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  } as never);
}

test("a persisted machine keeps the mounts it can actually hand to a sandbox", () => {
  const host = machine({
    readOnlyBinds: ["/data1/gs_agent/opendde", "relative/dir", "/a:b", "/data1/gs_agent/opendde", "/root/miniconda3"],
    bwrapPath: "/tmp/cdr-bwrap/bin/bwrap",
  });
  assert.deepEqual(host.readOnlyBinds, ["/data1/gs_agent/opendde", "/root/miniconda3"]);
  assert.equal(host.bwrapPath, "/tmp/cdr-bwrap/bin/bwrap");
});

test("a machine without mounts persists without the fields", () => {
  const host = machine({ readOnlyBinds: [], bwrapPath: "" });
  assert.equal(host.readOnlyBinds, undefined);
  assert.equal(host.bwrapPath, undefined);
});

test("reading a persisted list drops what a Runner cannot mount", () => {
  assert.deepEqual(
    sandboxBinds(["/data1/gs_agent/opendde", "", "/", "/with/space ok", "not-absolute", "/line\nbreak"]),
    ["/data1/gs_agent/opendde", "/", "/with/space ok"],
  );
  assert.equal(sandboxBinds("nonsense").length, 0);
});

test("a request with a bad mount is refused rather than silently dropped", () => {
  assert.throws(() => validateSandboxBinds(["relative/path"]), /absolute path/u);
  assert.throws(() => validateSandboxBinds(["/a:b"]), /colon/u);
  assert.throws(() => validateSandboxBinds(["/a", "/a"]), /twice/u);
  assert.throws(() => validateSandboxBinds([1]), /string/u);
  assert.deepEqual(validateSandboxBinds(undefined), []);
  assert.deepEqual(validateSandboxBinds(["/data1/gs_agent/opendde"]), ["/data1/gs_agent/opendde"]);
});
