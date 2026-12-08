// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { randomUUID } from "node:crypto";

import {
  NO_SANDBOX_NETWORK_ACCESS,
  DEFAULT_ENVIRONMENT_REVISION_ID,
  normalizePermissionDescription,
  type PermissionAction,
  type PermissionAuthorization,
  type PermissionAuthorizationSource,
  type PermissionEpoch,
  type PermissionGrantScope,
  type SandboxNetworkAccess,
} from "@sciencediscovery/schema";

export function createPermissionEpoch(
  sessionId: string,
  reason: string,
  memoryLostReason?: string,
  executeGrantScope?: PermissionGrantScope,
  /** Sandbox network access snapshot; the epoch freezes it for its lifetime. */
  networkAccess: SandboxNetworkAccess = NO_SANDBOX_NETWORK_ACCESS,
): PermissionEpoch {
  return {
    createdAt: new Date().toISOString(),
    environmentRevisionId: DEFAULT_ENVIRONMENT_REVISION_ID,
    id: randomUUID(),
    ...(executeGrantScope ? { executeGrantScope } : {}),
    mounts: [{ mode: "read-write", source: "workspace" }],
    ...(memoryLostReason ? { memoryLostReason } : {}),
    networkAccess: structuredClone(networkAccess),
    networkPolicy: networkAccess.mode,
    reason: cleanLabel(reason, "Session created"),
    secretRefs: [],
    sessionId,
  };
}

export function cleanLabel(value: string, fallback: string): string {
  const cleaned = value.trim().replace(/\s+/g, " ").slice(0, 120);
  return cleaned || fallback;
}

/**
 * The class a host command belongs to, for an "allow similar" consent.
 *
 * A direct-host consent used to be keyed on the exact command string, so the
 * answer could only ever re-match itself and the button promised something it
 * could not do (#2136). The class is the program plus the first token that is
 * not a flag — its subcommand or, for a command without one, its first operand:
 * `gh issue edit 1` and `gh issue close 2` share `gh issue`; `rm -rf build`
 * keys on `rm build`; `curl https://a` and `curl https://b` stay in one class.
 * Flags, later operands and their values are left out on purpose, so what a
 * grant covers is one shape of command, not one exact line.
 *
 * The value goes into the same grant table as every other matcher, so it keeps
 * the same scope, the same revocation and the same "clear everything" path.
 */
export function directCommandClass(command: string): string {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  const program = (tokens[0] ?? "").split("/").pop() ?? "";
  const operand = tokens.slice(1).find((token) => !token.startsWith("-")) ?? "";
  return `direct-class:${program}${operand ? ` ${operand}` : ""}`;
}

export function permissionMatcherResource(action: PermissionAction, resource: string): string {
  const parts = resource.split(":");
  if (action === "connector") return parts.slice(0, 2).join(":");
  if (action === "artifact_download") return parts.slice(0, 2).join(":");
  if (action === "remote_job") return parts.slice(0, 3).join(":");
  return resource;
}

export function parsePermissionAuthorization(recordJson: string): PermissionAuthorization {
  const authorization = JSON.parse(recordJson) as Omit<PermissionAuthorization, "source"> & {
    description?: unknown;
    source: PermissionAuthorizationSource | "never_ask";
  };
  const { description, source, ...record } = authorization;
  // A description that crossed the database boundary is normalized like any
  // other untrusted copy; a legacy record without one stays valid as it is.
  const normalized = normalizePermissionDescription(description);
  return {
    ...record,
    ...(normalized ? { description: normalized } : {}),
    source: source === "never_ask" ? "always_allow" : source,
  };
}
