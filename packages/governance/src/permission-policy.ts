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

import { createHash, randomUUID } from "node:crypto";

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
 * Programs whose second token is a documented subcommand. For those the
 * subcommand names the operation, so it is the part the class keeps and the
 * operands that follow it may vary. The list is short on purpose: add a program
 * only after checking that its second token really is a verb and that its later
 * operands are identifiers rather than the target the user approved. `git` is
 * deliberately absent — `git config --global …` and `git push --force …` change
 * what the same verb can do, so it keeps every operand like any other program.
 */
const SUBCOMMAND_PROGRAMS = new Set(["gh", "jj", "svn"]);

/**
 * A wrapper decides what actually runs. Without resolving it, a class built from
 * the wrapper's own tokens would cover everything it is given.
 */
const WRAPPER_PROGRAMS = new Set([
  "command", "doas", "env", "exec", "nice", "nohup", "pkexec", "su", "sudo",
  "timeout", "watch", "xargs",
]);

/**
 * Chaining, redirection, substitution or quoting turns one line into more than
 * the program it starts with, so only the line itself may match it.
 */
const COMPOUND_LINE = /[;&|<>`$()'"\n]/;

/**
 * The class a host command belongs to, for an "allow similar" consent.
 *
 * A direct-host consent used to be keyed on the exact command string, so the
 * answer could not even re-match itself in a later run and the button promised
 * something it could not do (#2136). One shape is worth generalizing: a tool
 * whose second token is a documented subcommand, where the subcommand names the
 * operation — `gh issue edit 1` and `gh issue close 2` share `gh issue`.
 *
 * Every other line is its own class. For a single-purpose command an operand
 * decides the target (`rm -rf build` must not cover `rm -rf build /etc`, nor
 * `chmod 777 notes.txt` cover `chmod 777 /etc/shadow`), and a flag changes what
 * the same verb does (`git push --force` must not ride on `git push`). Lines
 * that chain, redirect, substitute or quote are one line of several commands,
 * and wrapped lines (`sudo …`, `env …`, `sh -c …`) hide the program that runs,
 * so those are kept whole as well.
 *
 * A class therefore covers exactly what its name says: the operation, or the
 * line. It still reaches later runs and child Agents of the same Session, which
 * is what makes the answer worth more than 「仅允许一次」; it is revoked through
 * the same grant table as every other matcher, so it keeps the same scope,
 * revocation and "clear everything" path.
 *
 * The class is never the whole grant key: the host the command runs on decides
 * what it can touch, so the key carries a digest of the Runner, target, account,
 * workspace and cwd next to the class. A grant made on one Builder cannot
 * authorize the same words on another Runner, account or workspace.
 */
export interface DirectHostScope {
  account: string;
  cwd: string;
  runnerId: string;
  target: string;
  workspaceRoot: string;
}

/** The part of a direct-host grant that must not travel: where it runs. */
export function directHostScopeKey(scope: DirectHostScope): string {
  return createHash("sha256")
    .update(JSON.stringify([scope.runnerId, scope.target, scope.account, scope.workspaceRoot, scope.cwd]))
    .digest("hex")
    .slice(0, 16);
}

export function directCommandClass(command: string, scope?: DirectHostScope): string {
  const line = command.trim().replace(/\s+/g, " ");
  const exact = `direct-class:${line}`;
  const tokens = line ? line.split(" ") : [];
  const program = tokens[0] ?? "";
  const name = program.split(/[\\/]/).pop() ?? "";
  const base = ((): string => {
    if (!program || program.includes("=")) return exact;
    if (COMPOUND_LINE.test(line) || WRAPPER_PROGRAMS.has(name)) return exact;
    // A flag is part of what the command does, so it pins the line to itself.
    if (tokens.some((token) => token.startsWith("-"))) return exact;
    const subcommand = tokens[1];
    if (SUBCOMMAND_PROGRAMS.has(name) && subcommand !== undefined) {
      return `direct-class:${program} ${subcommand}`;
    }
    return exact;
  })();
  return scope ? `${base}@${directHostScopeKey(scope)}` : base;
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
