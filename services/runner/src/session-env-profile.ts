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

/**
 * Session env profiles: environment continuity between the persistent shell
 * session and later python/r/shell executions for the same Agent. The profile
 * is captured from the shell worker's own `env` dump
 * after each evaluation — it never contains host environ entries because the
 * shell itself starts from `--clearenv` — and is re-injected after
 * `--clearenv` into subsequent sandbox launches under a controlled policy.
 */

import { isAbsolute } from "node:path";

export interface SessionEnvProfile {
  /** Sandbox-internal cwd captured from the shell: `/workspace/subdir` where the
   *  sandbox mounts the workspace there, and the real host path under Seatbelt,
   *  which mounts nothing (#2071). */
  cwd: string;
  updatedAt: string;
  variables: Record<string, string>;
}

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Runner-owned baseline keys: the sandbox launch always sets these itself.
 * The outbound variables are here because sandbox network access owns them —
 * a Session must not be able to redirect (or disable) the egress bridge by
 * exporting its own value in the persistent shell.
 */
export const PROFILE_RESERVED_KEYS = new Set([
  "ALL_PROXY",
  // Runner-injected GitHub credential (or a user-exported equivalent): never
  // sedimented into the session profile or carried across language launches.
  "GH_ENTERPRISE_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "HOME",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "OLDPWD",
  "PATH",
  "PWD",
  "PYTHONNOUSERSITE",
  "PYTHONPATH",
  "PYTHONUNBUFFERED",
  "R_ENVIRON_USER",
  "SCIENCEDISCOVERY_SKILLS_DIR",
  "SCIENCEDISCOVERY_SKILL_EXTENSIONS_DIR",
  "SD_PTC_SOCKET",
  "SD_PTC_TOKEN",
  "SD_PTC_URL",
  "SHLVL",
  "all_proxy",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "_",
]);

/**
 * Runner-owned keys specific to the Windows AppContainer launch (W20): the
 * encoding/cache pins only exist there, so they are reserved only when the
 * launch that consumes the profile is an AppContainer launch. Everywhere
 * else (bubblewrap/Seatbelt/direct) a session may legitimately export
 * PYTHONUTF8 or an MPLCONFIGDIR and expect it to carry over (review F39:
 * reserving them globally silently dropped those session variables).
 */
export const APP_CONTAINER_PROFILE_RESERVED_KEYS = new Set([
  "MPLCONFIGDIR",
  "PYTHONIOENCODING",
  "PYTHONUTF8",
]);

/** Keys that change loader/interpreter startup behavior: never sedimented. */
const PROFILE_BLOCKED_KEYS = new Set([
  "BASHOPTS",
  "BASH_ENV",
  "CDPATH",
  "ENV",
  "IFS",
  "PROMPT_COMMAND",
  "PS4",
  "PYTHONHOME",
  "PYTHONSTARTUP",
  "SHELLOPTS",
]);

const PROFILE_BLOCKED_PREFIXES = ["BASH_FUNC_", "LD_"];

/** Keep bwrap argv bounded: oversized values are dropped at capture time. */
const PROFILE_MAX_VALUE_BYTES = 32 * 1024;
const PROFILE_MAX_TOTAL_BYTES = 256 * 1024;

export function profileKeyAllowed(name: string, extraReserved?: ReadonlySet<string>): boolean {
  return ENV_NAME_PATTERN.test(name)
    && !PROFILE_RESERVED_KEYS.has(name)
    && !(extraReserved?.has(name) ?? false)
    && !PROFILE_BLOCKED_KEYS.has(name)
    && !PROFILE_BLOCKED_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/** Filter a raw shell env dump down to the injectable profile variables.
 *
 * The optional domain adds provider-specific reserved keys (e.g. the
 * AppContainer encoding pins) on top of the always-reserved baseline: only
 * the launch provider that actually owns those keys drops them.
 */
export function sedimentableVariables(
  dump: Record<string, string>,
  extraReserved?: ReadonlySet<string>,
): Record<string, string> {
  const variables: Record<string, string> = {};
  let totalBytes = 0;
  for (const name of Object.keys(dump).toSorted()) {
    const value = dump[name]!;
    if (!profileKeyAllowed(name, extraReserved)) continue;
    const entryBytes = Buffer.byteLength(name) + Buffer.byteLength(value);
    if (Buffer.byteLength(value) > PROFILE_MAX_VALUE_BYTES) continue;
    if (totalBytes + entryBytes > PROFILE_MAX_TOTAL_BYTES) continue;
    totalBytes += entryBytes;
    variables[name] = value;
  }
  return variables;
}

/**
 * Only an absolute cwd may carry over as a launch cwd.
 *
 * Both spellings reach here: `/workspace/...` from a mount-based sandbox, and
 * the real host path from Seatbelt, which has no mount to name (#2071). Which
 * one is valid for the next launch is decided by the caller, against the
 * workspace root it is about to use — a relative path would resolve against
 * whatever directory the Runner happens to start in.
 */
export function sedimentableCwd(cwd: string): string | undefined {
  return isAbsolute(cwd) ? cwd : undefined;
}

/**
 * Profiles are keyed by Session, Agent, and Permission Epoch, mirroring the
 * persistent runtime reuse key. Lifetime is tied to the owning shell session.
 */
export class SessionEnvProfileStore {
  private readonly profiles = new Map<string, SessionEnvProfile>();

  private key(sessionId: string, agentId: string, permissionEpochId: string): string {
    return JSON.stringify([sessionId, agentId, permissionEpochId]);
  }

  get(sessionId: string, agentId: string, permissionEpochId: string): SessionEnvProfile | undefined {
    const profile = this.profiles.get(this.key(sessionId, agentId, permissionEpochId));
    return profile ? { ...profile, variables: { ...profile.variables } } : undefined;
  }

  /** Capture from a raw shell env dump; stores only the injectable subset. */
  update(sessionId: string, agentId: string, permissionEpochId: string, cwd: string, dump: Record<string, string>): void {
    this.profiles.set(this.key(sessionId, agentId, permissionEpochId), {
      cwd: sedimentableCwd(cwd) ?? "/workspace",
      updatedAt: new Date().toISOString(),
      variables: sedimentableVariables(dump),
    });
  }

  clear(sessionId: string, agentId: string, permissionEpochId: string): void {
    this.profiles.delete(this.key(sessionId, agentId, permissionEpochId));
  }

  clearSession(sessionId: string): void {
    for (const key of this.profiles.keys()) {
      const [candidateSessionId] = JSON.parse(key) as [string, string, string];
      if (candidateSessionId === sessionId) this.profiles.delete(key);
    }
  }
}
