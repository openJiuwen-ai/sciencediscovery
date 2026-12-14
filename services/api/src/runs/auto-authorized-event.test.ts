// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import type { PermissionAuthorization } from "@sciencediscovery/schema";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { autoAuthorizedEvent } from "./auto-authorized-event.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});

function authorization(over: Partial<PermissionAuthorization> = {}): PermissionAuthorization {
  return {
    action: "code",
    approvalMode: "auto",
    createdAt: "2026-12-14T00:00:00.000Z",
    id: "authorization-1",
    outcome: "allowed",
    permissionEpochId: "epoch-1",
    projectId: "project-1",
    reason: "The command only reads files in the session workspace.",
    resource: "workspace-code",
    sessionId: "session-1",
    source: "auto",
    ...over,
  };
}

test("an Auto shell approval carries the redacted command it examined", () => {
  const event = autoAuthorizedEvent(authorization({
    executionId: "run-1",
    description: { command: "TOKEN=abc123 ls", kind: "shell" },
  }), "run-1");
  assert.equal(event.command, "TOKEN=[REDACTED] ls");
  assert.equal(event.executionId, "run-1");
  assert.equal(event.source, "auto");
});

test("an Auto tool-call approval carries and redacts its detail", () => {
  const event = autoAuthorizedEvent(authorization({
    description: { detail: "curl -H 'Authorization: Bearer abc123' https://example.org", kind: "tool-call",
      toolName: "run_shell" },
  }), "run-1");
  assert.equal(event.command, "curl -H 'Authorization: Bearer [REDACTED]' https://example.org");
});

test("an Auto approval without a command description carries no command", () => {
  const event = autoAuthorizedEvent(authorization({
    action: "connector",
    resource: "web:search",
    description: { kind: "web", operation: "search", query: "CRISPR" },
  }), "run-1");
  assert.equal("command" in event, false);
});

test("an Auto subagent shell names the subagent", () => {
  const event = autoAuthorizedEvent(authorization({
    description: { command: "ls", kind: "shell", subagentId: "child" },
  }), "run-1");
  assert.equal(event.agentId, "subagent:child");
});
