// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License").

import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { MAX_PATH, normalizePermissionDescription, redactPermissionCommand } from "./permission-description.js";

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
  assert.deepEqual(
    normalizePermissionDescription({ command: "cat notes.md", cwd: "sub", kind: "shell" }),
    { command: "cat notes.md", cwd: "sub", kind: "shell" },
  );
  // Older requests, and requests from a client that does not send it, stay valid.
  assert.deepEqual(normalizePermissionDescription({ kind: "shell" }), { kind: "shell" });
  assert.deepEqual(normalizePermissionDescription({ command: 42, kind: "python" }), { kind: "python" });
  // Oversized text is bounded, and the cut is recorded: the policy must not
  // trust the visible prefix when the dangerous part may be in the tail.
  const long = normalizePermissionDescription({ command: "x".repeat(30_000), kind: "shell" });
  assert.deepEqual(long, { command: "x".repeat(20_000), kind: "shell", truncated: true });
  const exact = normalizePermissionDescription({ command: "x".repeat(20_000), kind: "shell" });
  assert.equal(exact?.kind === "shell" ? exact.truncated : undefined, undefined);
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
  // A prefix is part of the variable name.
  assert.equal(redactPermissionCommand("MY_TOKEN=abc123 ls"), "MY_TOKEN=[REDACTED] ls");
  assert.equal(redactPermissionCommand("OPENAI_API_KEY=sk-abc123 ls"), "OPENAI_API_KEY=[REDACTED] ls");
  assert.equal(redactPermissionCommand("AWS_SECRET_ACCESS_KEY=abc123 ls"), "AWS_SECRET_ACCESS_KEY=[REDACTED] ls");
  assert.equal(redactPermissionCommand("PRIVATE_KEY=abc123 ls"), "PRIVATE_KEY=[REDACTED] ls");
  assert.equal(redactPermissionCommand("ENCRYPTION_KEY=abc123 ls"), "ENCRYPTION_KEY=[REDACTED] ls");
  assert.equal(redactPermissionCommand("MY_ENCRYPTION_KEY=abc123 ls"), "MY_ENCRYPTION_KEY=[REDACTED] ls");
  assert.equal(redactPermissionCommand("SIGNING_KEY=abc123 ls"), "SIGNING_KEY=[REDACTED] ls");
  assert.equal(redactPermissionCommand("curl -u 'user:two words' https://example.org"),
    "curl -u '[REDACTED]' https://example.org");
  assert.equal(redactPermissionCommand('curl --user="user:two words" https://example.org'),
    'curl --user="[REDACTED]" https://example.org');
  assert.equal(redactPermissionCommand("curl -u'user:two words' https://example.org"),
    "curl -u'[REDACTED]' https://example.org");
  assert.equal(redactPermissionCommand('curl --user"user:two words" https://example.org'),
    'curl --user"[REDACTED]" https://example.org');
  assert.equal(redactPermissionCommand("curl -H 'Authorization: token abc123' https://example.org"),
    "curl -H 'Authorization: token [REDACTED]' https://example.org");
  // curl's user/password pair, in all three spellings.
  assert.equal(redactPermissionCommand("curl -u user:pass https://example.org"),
    "curl -u user:[REDACTED] https://example.org");
  assert.equal(redactPermissionCommand("curl --user=user:pass https://example.org"),
    "curl --user=user:[REDACTED] https://example.org");
  assert.equal(redactPermissionCommand("curl -uuser:pass https://example.org"),
    "curl -uuser:[REDACTED] https://example.org");
  // The shape a policy classifies stays readable.
  assert.equal(redactPermissionCommand("ls -la notes.md"), "ls -la notes.md");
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

test("PTC permission descriptions preserve command truncation on replay and reject incomplete tool lists", () => {
  const input = { kind: "ptc", tools: ["pubmed:search"], command: "x".repeat(20_001), sandbox: "bubblewrap" };
  const normalized = normalizePermissionDescription(input);
  assert.ok(normalized?.kind === "ptc");
  assert.equal(normalized.truncated, true);
  assert.equal(normalized.command.length, 20_000);
  assert.deepEqual(normalizePermissionDescription(normalized), normalized);
  for (const tools of [[], ["pubmed:search", 42], ["invalid"], ["pubmed:search\nother"], ["x:" + "a".repeat(200)]]) {
    assert.equal(normalizePermissionDescription({ ...input, tools }), undefined);
  }
});

test("direct-host consent retains the external directory identity", () => {
  const card = { kind: "direct-host", command: "pwd", cwd: ".", runnerId: "local", target: "instance",
    account: "user", workspaceRoot: "/project", externalScopeId: "original", executeAfterApproval: true };
  assert.deepEqual(normalizePermissionDescription(card), card);
});
