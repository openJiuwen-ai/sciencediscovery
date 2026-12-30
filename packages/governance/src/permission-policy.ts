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
  type PermissionDirectoryMount,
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
  /** Read-only host context mounts carried by this epoch; absent when none. */
  directoryMounts?: PermissionDirectoryMount[],
): PermissionEpoch {
  return {
    createdAt: new Date().toISOString(),
    ...(directoryMounts?.length
      ? { directoryMounts: directoryMounts.map((mount) => ({ ...mount })) }
      : {}),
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
 * Flags that change what a command destroys rather than which target it touches.
 * A line carrying one is its own class, so approving a benign shape never
 * authorizes its force, privileged or delete-everything variant: `docker run
 * --privileged …` does not ride on `docker run ubuntu`, and `kubectl delete pods
 * --all` does not ride on `kubectl delete pods api-0`. An ordinary flag (`-n`,
 * `--title`) stays out of the key as before.
 */
const DANGEROUS_FLAGS = new Set([
  "-A", "-D", "-f", "--all", "--force", "--force-if-includes", "--force-with-lease",
  "--hard", "--mirror", "--no-verify", "--privileged",
]);

/**
 * How many tokens after the program name its subcommand path is: `gh issue
 * edit` is `gh` plus two, `docker run` is `docker` plus one. A program that does
 * not declare one here is not generalized: only its exact line may match it.
 */
const SUBCOMMAND_DEPTH: Record<string, number> = {
  cargo: 1,
  docker: 1,
  gh: 2,
  kubectl: 2,
  npm: 1,
  pnpm: 1,
  uv: 1,
};

/**
 * The class a host command belongs to, for an "allow similar" consent.
 *
 * A direct-host consent used to be keyed on the exact command string, so the
 * answer could not even re-match itself in a later run and the button promised
 * something it could not do (#2136). A grant now names a declared operation of
 * the tool: `gh issue edit 1` and `gh issue edit 2` share `gh issue edit`,
 * `docker run ubuntu` and `docker run alpine` share `docker run`, while
 * `gh issue close 2` is its own class. `git` declares no depth, so every `git`
 * line is its own class.
 *
 * The depth is the tool's own, not "the first two words": `gh` and `kubectl`
 * declare two tokens (`issue edit`, `get pods`), the other listed programs one.
 * A flag before that depth is complete hides which operation the line is
 * (`gh --repo x issue edit 1`), so the line stays whole; flags after it and the
 * operands behind it never enter the key.
 *
 * A program without a declared subcommand is not generalized at all: `rm`,
 * `chmod`, `dd` and `curl` are matched by their exact line, because their first
 * operand decides the target (`rm -rf build` must not cover `rm -rf build
 * /etc`, nor `chmod 777 notes.txt` cover `chmod 777 /etc/shadow`). Lines that
 * chain, redirect, substitute or quote are one line of several commands, and
 * wrapped lines (`sudo …`, `env …`, `sh -c …`) hide the program that runs, so
 * those are kept whole as well.
 *
 * A class therefore covers exactly what its name says: the declared operation,
 * or the line. It still reaches later runs and child Agents of the same
 * Session, which is what makes the answer worth more than 「仅允许一次」; it is
 * revoked through the same grant table as every other matcher, so it keeps the
 * same scope, revocation and "clear everything" path.
 *
 * The class is never the whole grant key: the host the command runs on decides
 * what it can touch, so the key carries a digest of the Runner, target, account,
 * workspace and cwd next to the class. A grant made on one Builder cannot
 * authorize the same words on another Runner or target, account or workspace.
 */
export interface DirectHostScope {
  externalScopeId?: string;
  account: string;
  cwd: string;
  runnerId: string;
  target: string;
  workspaceRoot: string;
}

/** The part of a direct-host grant that must not travel: where it runs. */
export function directHostScopeKey(scope: DirectHostScope): string {
  const fields = [scope.runnerId, scope.target, scope.account, scope.workspaceRoot, scope.cwd];
  // Preserve existing managed grants. Replacing an external directory revokes its scope.
  if (scope.externalScopeId) fields.push(scope.externalScopeId);
  return createHash("sha256")
    .update(JSON.stringify(fields))
    .digest("hex")
    .slice(0, 16);
}

export function directCommandClass(command: string, scope?: DirectHostScope): string {
  // Collapse horizontal whitespace only: a newline separates commands and must
  // stay in the line so COMPOUND_LINE can see it, and so two different lines
  // never share one exact key.
  const line = command.trim().replace(/[ \t]+/g, " ");
  const exact = `direct-class:${line}`;
  const tokens = line ? line.split(" ") : [];
  const program = tokens[0] ?? "";
  const name = program.split(/[\\/]/).pop() ?? "";
  const depth = SUBCOMMAND_DEPTH[name] ?? 0;
  const base = ((): string => {
    if (!program || program.includes("=")) return exact;
    if (COMPOUND_LINE.test(line) || WRAPPER_PROGRAMS.has(name)) return exact;
    // A flag that changes what the command destroys pins the line to itself.
    // The short form (`-f`, `-D`) and the `--flag=value` form are the same
    // hazard, so the test is on the name before `=`.
    if (tokens.some((token) => DANGEROUS_FLAGS.has(token.split("=")[0] ?? token))) return exact;
    // A program without a declared subcommand only matches its own line.
    if (depth === 0) return exact;
    const words: string[] = [];
    for (const token of tokens.slice(1)) {
      // A flag before the subcommand is complete hides the operation
      // (`gh --repo x issue edit 1`), so the line stays whole.
      if (token.startsWith("-")) return exact;
      words.push(token);
      if (words.length === depth) return `direct-class:${program} ${words.join(" ")}`;
    }
    // Fewer tokens than the program declares: no complete subcommand is named.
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
