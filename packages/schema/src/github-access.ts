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
 * GitHub access for sandboxed shell commands (Issue #2460).
 *
 * The user registers a repository-scoped read-only GitHub token in Settings.
 * The API keeps it encrypted and hands it to local Runner shell executions as
 * `GH_TOKEN`, so read-only `gh` queries run inside the sandbox instead of
 * escalating to a host direct-shell approval. Write operations never use this
 * token: a read-only token is refused by GitHub and writes keep their own
 * host-side authorization.
 *
 * The token is write-only from the client's point of view: the read model
 * carries only whether one is configured and when it last changed.
 */

/** Only the execution fields needed to describe local shell behavior. */
export type LocalShellMode = Pick<import("./environment.js").RunnerExecutionCapability, "sandbox" | "shellHome" | "hostNetwork">;

/** Recognize CLI-specific messages even when gh ran inside a wrapper. */
export function hasGithubCliEvidence(stderr: string): boolean {
  return /To get started with GitHub CLI, please run:|not logged into any GitHub hosts|^GraphQL: [^\n]*(?:Resource not accessible by (?:personal access token|integration)|insufficient authentication scopes)|^gh: [^\n]*\(HTTP (?:401|403)\)|The token in GH_TOKEN is invalid/imu.test(stderr);
}

export interface GithubAccessSettings {
  /** Active local Runner mode, independent of pending desktop preferences. */
  execution?: LocalShellMode;
  /** Set only when the stored token could not be decrypted locally. */
  tokenUnreadable?: boolean;
  updatedAt?: string;
  /** True when an encrypted token is stored; the token itself is never returned. */
  tokenConfigured: boolean;
}

/** `token: null` removes the stored token; a string replaces it. */
export interface UpdateGithubAccessSettingsRequest {
  token: string | null;
}

/** The outcome of a settings update: whether stored credential state changed. */
export interface UpdateGithubAccessSettingsResult extends GithubAccessSettings {
  /** True when the stored token was added, replaced or removed. */
  changed: boolean;
}

/** Environment variable the sandboxed shell sees the read-only token under. */
export const GITHUB_SANDBOX_TOKEN_ENV = "GH_TOKEN";

/** Environment variables that must never sediment into a session environment profile. */
export const GITHUB_TOKEN_ENV_NAMES: readonly string[] = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN"];

/**
 * Check that a value typed by the user looks like a GitHub token.
 *
 * Accepts the classic `gh[pousr]_…` tokens and fine-grained `github_pat_…`
 * tokens. No network probe is made: format only, so saving the setting never
 * depends on GitHub being reachable. Invalid or absent tokens surface as 401
 * from `gh` itself when used.
 */
export function normalizeGithubSandboxToken(value: unknown): string {
  if (typeof value !== "string") throw new Error("Not a GitHub token");
  const token = value.trim();
  if (!token) throw new Error("The GitHub token cannot be empty");
  if (token.length > 16_384) throw new Error("The GitHub token is too long");
  if (!/^(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+$/.test(token)) throw new Error("Not a GitHub token");
  return token;
}
