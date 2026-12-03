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
 * Which build is this page running?
 *
 * Three sources can answer, in the order the About page trusts them:
 *
 *   1. `window.sdShell.build()` — the Electron shell's read of the packaged
 *      `resources/version.json` (plus `app.getVersion()` in a dev shell).
 *   2. `GET /health` → `build` — present only when the stack was started by
 *      the shell, which injected `SD_BUILD_*`.
 *   3. Nothing. A browser that is not hosted by the shell gets no identity at
 *      all, and the page says so instead of printing a placeholder version.
 *
 * This module is the one owner of the normalisation and display rules, so the
 * About page, the offline screen's diagnostics and the feedback payload cannot
 * drift into three different answers. It never reads the bundle's
 * `__SCIENCE_DISCOVERY_BUILD__` (that constant is the desktop package's own
 * `0.0.0`, not this installation's version).
 */

import type { ApiClient } from "../api/client.js";
import { getHealth, type BuildIdentity, type HealthReport } from "../api/models.js";

export type { BuildIdentity };

/** The commit the packaged payload was assembled from, when it is a real Git
 *  SHA. `"unknown"` (assemble-backend's no-git fallback) and an empty string
 *  are not identities: linking either would produce a 404 and displaying it
 *  would claim a build nobody can point at. Seven characters is git's shortest
 *  unambiguous abbreviation. */
const COMMIT_SHA = /^[0-9a-f]{7,40}$/i;

export const COMMIT_BASE_URL = "https://github.com/openJiuwen-ai/sciencediscovery/commit/";

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** Turn an untyped bridge/health payload into an identity, or null when it
 *  carries no usable field. Keeping arbitrary strings here (rather than an
 *  empty object) is what lets the page say "unknown" per field instead of
 *  rendering an empty row. */
export function normalizeBuildIdentity(value: unknown): BuildIdentity | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  const identity: BuildIdentity = {
    ...(text(raw.appVersion) !== undefined ? { appVersion: text(raw.appVersion) } : {}),
    ...(text(raw.repoCommit) !== undefined ? { repoCommit: text(raw.repoCommit) } : {}),
    ...(text(raw.builtAt) !== undefined ? { builtAt: text(raw.builtAt) } : {}),
    ...(text(raw.platform) !== undefined ? { platform: text(raw.platform) } : {}),
  };
  return Object.keys(identity).length > 0 ? identity : null;
}

/** A Git SHA worth showing/linking, or null for `"unknown"`, empty and any
 *  other string that is not hexadecimal. */
export function validCommit(value: string | undefined | null): string | null {
  const commit = text(value);
  return commit !== undefined && COMMIT_SHA.test(commit) ? commit : null;
}

/** The short form used everywhere a reader sees a commit (`44d09cd6`). */
export function shortCommit(value: string | undefined | null): string | null {
  const commit = validCommit(value);
  return commit === null ? null : commit.slice(0, 8);
}

/** The GitHub commit page for a valid SHA; null when there is no commit to
 *  open (the About page then draws plain text, never a dead link). */
export function commitUrl(value: string | undefined | null): string | null {
  const commit = validCommit(value);
  return commit === null ? null : `${COMMIT_BASE_URL}${commit}`;
}

export interface FormattedBuildTime {
  /** The instant in the reader's time zone, formatted for the interface
   *  language. Null when the recorded value is not a date we can parse. */
  local: string | null;
  /** The manifest's own UTC text, shown verbatim so a bug report can quote a
   *  value that does not depend on the reporter's clock. */
  utc: string;
}

/** Format `builtAt` twice: local time for reading, the recorded UTC text for
 *  quoting. An unparseable value still returns its raw text instead of
 *  pretending the build had no time. */
export function formatBuildTime(
  builtAt: string | undefined | null,
  languageTag: string,
): FormattedBuildTime | null {
  const raw = text(builtAt);
  if (raw === undefined) return null;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return { local: null, utc: raw };
  return {
    local: date.toLocaleString(languageTag, {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }),
    utc: raw,
  };
}

/** The one-line answer a user can paste into an Issue:
 *  `ScienceDiscovery 0.4.0 (win32) · commit 44d09cd6 · built 2026-…Z`. Fields
 *  the payload does not carry use the caller's unknown label; nothing is
 *  invented to fill the shape. */
export function buildSummaryLine(identity: BuildIdentity | null, unknown: string): string {
  const version = text(identity?.appVersion) ?? unknown;
  const platform = text(identity?.platform) ?? unknown;
  const commit = shortCommit(identity?.repoCommit) ?? unknown;
  const built = text(identity?.builtAt) ?? unknown;
  return `ScienceDiscovery ${version} (${platform}) · commit ${commit} · built ${built}`;
}

/** The short version/build label used by the feedback diagnostics header and
 *  the feedback payload's `meta.version` (`0.4.0 · commit 44d09cd6`). It never
 *  falls back to the bundle's `0.0.0`. */
export function buildVersionLabel(identity: BuildIdentity | null): string {
  const parts = [
    text(identity?.appVersion),
    shortCommit(identity?.repoCommit) === null ? undefined : `commit ${shortCommit(identity?.repoCommit)}`,
  ].filter((part): part is string => part !== undefined);
  return parts.length > 0 ? parts.join(" · ") : "unknown";
}

interface ShellBuildBridge {
  /** The preload exposes a promise-returning function (the main process reads
   *  version.json). A plain value is accepted too, so a test harness — or a
   *  future synchronous preload — does not have to imitate the IPC shape. */
  build?: (() => Promise<unknown>) | unknown;
}

function shellBridge(): ShellBuildBridge | undefined {
  const scope = globalThis as {
    sdShell?: ShellBuildBridge;
    window?: { sdShell?: ShellBuildBridge };
  };
  return scope.window?.sdShell ?? scope.sdShell;
}

export type BuildIdentitySource = "shell" | "health" | "none";

export interface LoadedBuildIdentity {
  identity: BuildIdentity | null;
  source: BuildIdentitySource;
}

/** Resolve the build identity once, trying the shell before `/health`.
 *  Failures are answers here ("this source had nothing"), never exceptions:
 *  the About page is reachable exactly when something else is broken. */
export async function loadBuildIdentity(client?: Pick<ApiClient, "request">): Promise<LoadedBuildIdentity> {
  const bridge = shellBridge();
  if (bridge?.build !== undefined && bridge.build !== null) {
    try {
      const value = typeof bridge.build === "function" ? await bridge.build() : bridge.build;
      const identity = normalizeBuildIdentity(value);
      if (identity !== null) return { identity, source: "shell" };
    } catch {
      // A shell whose bridge predates this field, or a transport hiccup: fall
      // through to the authenticated health answer.
    }
  }
  if (client !== undefined) {
    try {
      const report: HealthReport = await getHealth(client as ApiClient);
      const identity = normalizeBuildIdentity(report.build);
      if (identity !== null) return { identity, source: "health" };
    } catch {
      // The stack may simply not report a build (a browser-started dev stack).
    }
  }
  return { identity: null, source: "none" };
}
