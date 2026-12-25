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

import { isIP } from "node:net";

import type { RemoteHostEndpoint, RemoteHostTarget } from "@sciencediscovery/schema";

/** The secrets a remote machine can have, each stored under its own row. */
export type RemoteHostSecretKind = "passphrase" | "password" | "privateKey" | "token";

/**
 * The SSH port a machine was registered with. `null`/absent means the user left
 * it blank, which is how they ask for the destination to be resolved by their
 * SSH configuration instead.
 */
export function normalizeSshPort(value: number | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new Error("The SSH port must be a whole number between 1 and 65535");
  }
  return value;
}

/**
 * Where a self-deployed runner listens. Only an address and a port are
 * accepted: a full URL would let a path or credentials ride along into every
 * later request, and the runner's HTTP contract is rooted at `/`.
 */
export function normalizeRemoteHostEndpoint(input: Partial<RemoteHostEndpoint> | undefined): RemoteHostEndpoint {
  const host = input?.host?.trim() ?? "";
  if (!host || host.length > 255) throw new Error("A self-deployed runner needs an IP address or hostname");
  if (!isIP(host) && !/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(host)) {
    throw new Error("The runner address must be an IP address or a hostname");
  }
  const port = Number(input?.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("The runner port must be a whole number between 1 and 65535");
  }
  const protocol = input?.protocol ?? "http";
  if (protocol !== "http" && protocol !== "https") throw new Error("The runner protocol must be http or https");
  return { host, port, protocol };
}

/**
 * Why this machine cannot be a Session's execution target, or `undefined` when
 * it can. An SSH machine qualifies when it already carries the runner or can
 * receive the deployed one; a self-deployed runner qualifies when the product
 * knows where it listens and holds its token.
 */
export function remoteRunnerUnusableReason(host: RemoteHostTarget): string | undefined {
  if (host.status !== "ready" || !host.capabilities) return "it has not been probed successfully";
  if (host.capabilities.platform !== "Linux") return "remote runners are supported on Linux only";
  if (host.connectionKind === "direct") {
    if (!host.endpoint) return "it has no address";
    return host.hasToken ? undefined : "no connection token is stored for it";
  }
  return undefined;
}

/**
 * Bring a persisted host up to the current shape. Hosts registered before the
 * product could connect to a self-deployed runner carry no connection kind and
 * are SSH targets by definition.
 */
export function normalizePersistedRemoteHost(saved: RemoteHostTarget): RemoteHostTarget {
  const connectionKind = saved.connectionKind === "direct" ? "direct" : "ssh";
  // The two launch settings are rebuilt from their valid parts below, so a
  // record written by an older or experimental build keeps nothing it could
  // not have meant.
  const { readOnlyBinds: savedBinds, bwrapPath: savedBwrap, ...rest } = saved;
  const binds = sandboxBinds(savedBinds);
  let endpoint: RemoteHostEndpoint | undefined;
  if (connectionKind === "direct") {
    try {
      endpoint = normalizeRemoteHostEndpoint(saved.endpoint);
    } catch {
      endpoint = undefined;
    }
  }
  return {
    ...rest,
    ...(saved.capabilities
      ? {
        capabilities: {
          ...saved.capabilities,
          nodeVersion: typeof saved.capabilities.nodeVersion === "string" ? saved.capabilities.nodeVersion : null,
          platform: typeof saved.capabilities.platform === "string" ? saved.capabilities.platform : null,
          runnerCommandAvailable: saved.capabilities.runnerCommandAvailable === true,
        },
      }
      : { capabilities: undefined }),
    connectionKind,
    ...(endpoint ? { endpoint } : {}),
    ...(connectionKind === "ssh" && Number.isInteger(saved.port) ? { port: saved.port } : {}),
    ...(connectionKind === "ssh" && typeof saved.hostName === "string" && saved.hostName.trim()
      ? { hostName: saved.hostName.trim() }
      : {}),
    ...(connectionKind === "ssh" && typeof saved.username === "string" && saved.username.trim()
      ? { username: saved.username.trim() }
      : {}),
    ...(saved.trustedHostKey?.algorithm && saved.trustedHostKey.fingerprint
      ? { trustedHostKey: saved.trustedHostKey }
      : {}),
    runnerCommand: typeof saved.runnerCommand === "string" && saved.runnerCommand.trim()
      ? saved.runnerCommand.trim()
      : "sciencediscovery-runner",
    ...(sandboxBinds(saved.readOnlyBinds).length ? { readOnlyBinds: sandboxBinds(saved.readOnlyBinds) } : {}),
    ...(typeof savedBwrap === "string" && savedBwrap.trim().startsWith("/")
      ? { bwrapPath: savedBwrap.trim() }
      : {}),
  };
}

/** How many host directories one Runner may expose to its sandboxes. */
export const MAX_SANDBOX_BINDS = 32;

/**
 * The host directories a sandbox may see, from whatever a record or a request
 * carries.
 *
 * The Runner receives them as one `SCIENCE_AGENT_SANDBOX_RO_BINDS` value joined
 * by `:`, so a colon inside a path would silently split it into two mounts.
 * Control characters are refused for the same reason: the value is written into
 * a shell `env` assignment when the Runner is launched.
 *
 * Persisted records are read leniently (bad entries are dropped, because a
 * record written by an older or experimental build must not make the machine
 * unopenable); a request is validated strictly, so the operator hears about a
 * typo instead of losing a mount silently.
 */
export function sandboxBinds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const binds: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const path = entry.trim();
    if (!path.startsWith("/") || path.includes(":") || /[\u0000-\u001f]/.test(path)) continue;
    if (path.length > 1024 || binds.includes(path)) continue;
    binds.push(path);
    if (binds.length >= MAX_SANDBOX_BINDS) break;
  }
  return binds;
}

/** Validate what a registration request asks for; throws on the first bad entry. */
export function validateSandboxBinds(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("Sandbox mounts must be a list of absolute host paths");
  if (value.length > MAX_SANDBOX_BINDS) throw new Error(`At most ${MAX_SANDBOX_BINDS} sandbox mounts`);
  const binds: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") throw new Error("Each sandbox mount must be a string");
    const path = entry.trim();
    if (!path.startsWith("/")) throw new Error(`"${path}" is not an absolute path`);
    if (path.includes(":") || /[\u0000-\u001f]/.test(path)) {
      throw new Error(`"${path}" cannot contain a colon or a control character`);
    }
    if (path.length > 1024) throw new Error("A sandbox mount path is longer than 1024 characters");
    if (binds.includes(path)) throw new Error(`"${path}" is listed twice`);
    binds.push(path);
  }
  return binds;
}

/**
 * A persisted Session's allowed remote machines. Sessions saved under the
 * earlier model carried one `remoteRunnerHostId` that pinned every execution to
 * that machine; the machine stays allowed, but the Session is no longer locked
 * out of local execution.
 */
export function normalizePersistedSessionRemoteRunners(
  saved: { runnerIds?: unknown; remoteRunnerHostId?: unknown; remoteRunnerHostIds?: unknown },
): { runnerIds?: string[]; remoteRunnerHostIds?: string[] } {
  if (Array.isArray(saved.runnerIds)) {
    const runnerIds = saved.runnerIds.filter((id): id is string => typeof id === "string");
    return { runnerIds, remoteRunnerHostIds: runnerIds.filter((id) => id !== "local") };
  }
  if (Array.isArray(saved.remoteRunnerHostIds)) {
    return { remoteRunnerHostIds: saved.remoteRunnerHostIds.filter((id): id is string => typeof id === "string") };
  }
  return typeof saved.remoteRunnerHostId === "string" && saved.remoteRunnerHostId
    ? { remoteRunnerHostIds: [saved.remoteRunnerHostId] }
    : {};
}
