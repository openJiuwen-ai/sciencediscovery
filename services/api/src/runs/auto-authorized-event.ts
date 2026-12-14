// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import {
  redactPermissionCommand,
  type PermissionAuthorization,
  type RunStreamEvent,
} from "@sciencediscovery/schema";

/**
 * The transcript record of an Auto approval.
 *
 * The event names what the policy let through, not only why: a shell or
 * tool-call description carries the command it examined. That command is
 * persisted and replayed to every client, so re-apply the permission card's
 * credential redaction before publishing it.
 */
export function autoAuthorizedEvent(
  authorization: PermissionAuthorization,
  runId: string,
): Extract<RunStreamEvent, { type: "permission.auto_authorized" }> {
  const description = authorization.description;
  const subagentId = description?.kind === "shell" || description?.kind === "python"
    ? description.subagentId
    : undefined;
  const command = description?.kind === "shell" || description?.kind === "python"
    || description?.kind === "direct-host" || description?.kind === "remote-job"
    ? description.command
    : description?.kind === "tool-call" ? description.detail : undefined;
  const safeCommand = command ? redactPermissionCommand(command) : undefined;
  return {
    action: authorization.action,
    agentId: subagentId ? `subagent:${subagentId}` : "main",
    authorizationId: authorization.id,
    ...(safeCommand ? { command: safeCommand } : {}),
    executionId: authorization.executionId ?? runId,
    ...(authorization.reason ? { reason: authorization.reason } : {}),
    resource: authorization.resource,
    runId,
    scope: "execution",
    source: "auto",
    type: "permission.auto_authorized",
  };
}
