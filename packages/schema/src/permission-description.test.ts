// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License").

import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { normalizePermissionDescription, redactPermissionCommand } from "./permission-description.js";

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

test("shell and python descriptions keep the command that will run", () => {
  // The approval policy cannot tell `ls` from `rm -rf` without this field; the
  // fixed workspace-code resource does not carry it.
  assert.deepEqual(
    normalizePermissionDescription({ command: "  ls -la\n", kind: "shell" }),
    { command: "ls -la", kind: "shell" },
  );
  assert.deepEqual(
    normalizePermissionDescription({ command: "print(1)", kind: "python" }),
    { command: "print(1)", kind: "python" },
  );
  // Older requests, and requests from a client that does not send it, stay valid.
  assert.deepEqual(normalizePermissionDescription({ kind: "shell" }), { kind: "shell" });
  assert.deepEqual(normalizePermissionDescription({ command: 42, kind: "python" }), { kind: "python" });
  // Oversized text is bounded like every other command field.
  const long = normalizePermissionDescription({ command: "x".repeat(30_000), kind: "shell" });
  assert.equal(long?.kind === "shell" ? long.command?.length : 0, 20_000);
});

test("command credentials are redacted before the request is stored", () => {
  assert.equal(redactPermissionCommand("TOKEN=abc123 ls"), "TOKEN=[REDACTED] ls");
  assert.equal(redactPermissionCommand("curl --password hunter2 https://example.org"),
    "curl --password [REDACTED] https://example.org");
  assert.equal(redactPermissionCommand("curl -H 'Authorization: Bearer abc.def-123' https://example.org"),
    "curl -H 'Authorization: Bearer [REDACTED]' https://example.org");
  assert.equal(redactPermissionCommand("curl -H 'Authorization: Basic dXNlcjpwYXNz' https://example.org"),
    "curl -H 'Authorization: Basic [REDACTED]' https://example.org");
  assert.equal(redactPermissionCommand("curl -H 'X-Api-Key: abc123' https://example.org"),
    "curl -H 'X-Api-Key: [REDACTED]' https://example.org");
  assert.equal(redactPermissionCommand('TOKEN="two words" ls'), 'TOKEN="[REDACTED]" ls');
  assert.equal(redactPermissionCommand('curl --password "two words" https://example.org'),
    'curl --password "[REDACTED]" https://example.org');
  assert.equal(redactPermissionCommand("git clone https://user:secret@example.org/repo"),
    "git clone https://user:[REDACTED]@example.org/repo");
  // The shape a policy classifies stays readable.
  assert.equal(redactPermissionCommand("ls -la notes.md"), "ls -la notes.md");
});
