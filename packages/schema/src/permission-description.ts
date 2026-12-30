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

import type { RemoteWorkspaceSyncDirection } from "./remote-job.js";

/** A scientific-environment change a permission request can carry. */
export type PermissionEnvironmentOperation = "create" | "delete" | "install" | "setup" | "uninstall";

/**
 * What a pending permission request is about, as fields rather than as a
 * finished sentence.
 *
 * `PermissionRequest.summary` stays the canonical English statement: it is the
 * audit record and the fallback for clients that predate this field. A client
 * that knows the `kind` composes the same statement in the language the reader
 * is using, so a persisted request replayed tomorrow is not frozen in the
 * language it was created in (#1305).
 *
 * Every text field here is displayed verbatim, not translated: an alias, an
 * account, a workspace path, a tool id. Nothing is localized server-side — the
 * API has no Session locale to translate with.
 *
 * The shell, PTC, python and tool-call variants carry the command text, and that
 * text is persisted with the request and the authorization. A permission
 * record is therefore not metadata-only: treat its `command`/`detail` as
 * potentially sensitive even after `redactPermissionCommand` has removed the
 * values that look like credentials.
 */
export type PermissionDescription =
  | { command?: string; cwd?: string; kind: "shell"; remoteHostAlias?: string; subagentId?: string; truncated?: boolean }
  | { command?: string; cwd?: string; kind: "python"; remoteHostAlias?: string; subagentId?: string; truncated?: boolean }
  | { kind: "language"; language: string; remoteHostAlias?: string; subagentId?: string }
  | { kind: "file-copy"; fileCount: number }
  | { kind: "npu"; operation: "cancel" | "run"; subject: string; subagentId?: string }
  | {
    account: string;
    command: string;
    cwd: string;
    kind: "direct-host";
    executeAfterApproval?: boolean;
    externalScopeId?: string;
    runnerId: string;
    subagentId?: string;
    target: string;
    workspaceRoot: string;
  }
  | { kind: "specialist-runtime"; runtime: string; workspaceRoot: string }
  | { hosts: string[]; kind: "network"; purpose: string; runnerId: string }
  | { kind: "directory"; mode: "read-only"; paths: string[]; purpose: string; runnerId: string; subagentId?: string }
  | {
    environmentId?: string;
    kind: "environment";
    language?: string;
    manager?: string;
    name?: string;
    operation: PermissionEnvironmentOperation;
    runnerId?: string;
  }
  | { direction: RemoteWorkspaceSyncDirection; kind: "workspace-sync"; paths: string[]; runnerId: string }
  | { kind: "skill-publish"; proposalCount: number; subagentId?: string }
  | {
    kind: "ptc";
    command: string;
    cwd?: string;
    sandbox: "bubblewrap" | "seatbelt" | "none";
    subagentId?: string;
    tools: string[];
    truncated?: boolean;
  }
  | { kind: "mcp-tool"; recovered?: boolean; sourceId: string; toolId: string }
  | { kind: "artifact-download"; name: string; path: string }
  | { command: string; hostAlias: string; kind: "remote-job"; mode: string }
  | { hostname?: string; kind: "web"; operation: "fetch" | "search"; query?: string }
  | {
    /**
     * The arguments being approved, verbatim (a shell command, a JSON object),
     * when the tool's own resource cannot carry them: `run_shell` approves the
     * fixed `workspace-code` resource, so the command exists nowhere else.
     */
    detail?: string;
    kind: "tool-call";
    toolName?: string;
    truncated?: boolean;
  };

export type PermissionDescriptionKind = PermissionDescription["kind"];

/**
 * The wording for each kind, in one language. Both front ends implement this
 * table from their own catalog; `formatPermissionDescription` owns the mapping
 * from fields to arguments so neither of them can silently skip a kind.
 */
export type PermissionDescriptionRenderers = {
  [Kind in PermissionDescriptionKind]: (
    description: Extract<PermissionDescription, { kind: Kind }>,
  ) => string;
};

export function formatPermissionDescription(
  description: PermissionDescription,
  renderers: PermissionDescriptionRenderers,
): string {
  const render = renderers[description.kind] as (input: PermissionDescription) => string;
  return render(description);
}

/**
 * Remove credentials from a command or script before it is written into a
 * permission request.
 *
 * The command is kept because the approval policy has to tell `ls` from
 * `rm -rf`, and the card has to name what is being approved. The values are
 * not: a request is persisted in the catalog and may be replayed later, so a
 * literal token in the command would outlive the run that used it.
 *
 * Only the value is replaced; the shape stays readable, which is what the
 * policy classifies and what a reader needs to recognise the command.
 */
export function redactPermissionCommand(command: string): string {
  // A prefix is part of the variable name (`OPENAI_API_KEY`, `MY_TOKEN`), so
  // the key pattern anchors on the suffix rather than on a word boundary.
  const secretKey = "(?:[A-Za-z0-9_]*(?:TOKEN|PASSWORD|SECRET(?:_[A-Z]+)*|KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN))";
  return command
    // Quoted values first: a secret can contain a space, and the unquoted
    // pattern below deliberately stops at the opening quote.
    .replace(new RegExp(`(${secretKey}\\s*[=:]\\s*)(["'])([^"']*)\\2`, "gi"), "$1$2[REDACTED]$2")
    .replace(/(--(?:password|token|api-key|secret)(?:\s+|=))(["'])([^"']*)\2/gi, "$1$2[REDACTED]$2")
    .replace(/(\s(?:-u|--user)(?:\s+|=))(["'])([^"']*)\2/gi, "$1$2[REDACTED]$2")
    .replace(/(\s(?:-u|--user))(["'])([^"']*)\2/gi, "$1$2[REDACTED]$2")
    .replace(new RegExp(`(${secretKey}\\s*[=:]\\s*)([^\\s"'\`;]+)`, "gi"), "$1[REDACTED]")
    .replace(/(--(?:password|token|api-key|secret)(?:\s+|=))([^\s"'`;]+)/gi, "$1[REDACTED]")
    .replace(/(\s(?:-u|--user)(?:\s+|=))([^\s:]+):([^\s"'`;]+)/gi, "$1$2:[REDACTED]")
    .replace(/(\s-u)([^\s:]+):([^\s"'`;]+)/gi, "$1$2:[REDACTED]")
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/(\bBasic\s+)[A-Za-z0-9+/=]+/gi, "$1[REDACTED]")
    .replace(/(\bAuthorization:\s*token\s+)[^\s"'`;]+/gi, "$1[REDACTED]")
    .replace(/(\bhttps?:\/\/[^/\s:@]+:)([^@\s/]+)(@)/gi, "$1[REDACTED]$3");
}

const MAX_IDENTIFIER = 200;
/**
 * The longest path a permission description keeps. Exported because the
 * consent gate has to refuse a path this long before a card is shown: the
 * ticket and the Runner use the full string, so a longer path would make
 * the card name a truncated path while a different one is granted.
 */
export const MAX_PATH = 1024;
const MAX_COMMAND = 20_000;
const MAX_HOSTS = 16;
const MAX_PATHS = 50;

function text(value: unknown, max = MAX_IDENTIFIER): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/**
 * Bound a command and say whether anything was cut. The policy must not treat
 * a truncated command as readable: the dangerous part may be in the tail that
 * was dropped.
 */
function boundedText(value: unknown, max: number): { text?: string; truncated: boolean } {
  if (typeof value !== "string") return { truncated: false };
  const trimmed = value.trim();
  if (!trimmed) return { truncated: false };
  return { text: trimmed.slice(0, max), truncated: trimmed.length > max };
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function texts(value: unknown, max: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.flatMap((entry) => text(entry, MAX_PATH) ?? []).slice(0, max);
  return items.length ? items : undefined;
}

/**
 * Read a description that crossed a trust boundary: the catalog on disk, or a
 * request body from any client. Anything unrecognized is dropped whole, which
 * leaves the canonical `summary` in charge rather than a half-valid card.
 */
export function normalizePermissionDescription(value: unknown): PermissionDescription | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  switch (raw.kind) {
    case "shell":
    case "python": {
      const command = boundedText(raw.command, MAX_COMMAND);
      const cwd = text(raw.cwd, MAX_PATH);
      const remoteHostAlias = text(raw.remoteHostAlias);
      const subagentId = text(raw.subagentId);
      return {
        ...(command.text ? { command: command.text } : {}),
        ...(cwd ? { cwd } : {}),
        kind: raw.kind,
        ...(remoteHostAlias ? { remoteHostAlias } : {}),
        ...(subagentId ? { subagentId } : {}),
        ...(command.truncated ? { truncated: true } : {}),
      };
    }
    case "language": {
      const language = text(raw.language);
      if (!language) return undefined;
      const remoteHostAlias = text(raw.remoteHostAlias);
      const subagentId = text(raw.subagentId);
      return { kind: "language", language, ...(remoteHostAlias ? { remoteHostAlias } : {}), ...(subagentId ? { subagentId } : {}) };
    }
    case "file-copy": {
      const fileCount = count(raw.fileCount);
      return fileCount === undefined ? undefined : { kind: "file-copy", fileCount };
    }
    case "npu": {
      const subject = text(raw.subject);
      if (!subject || (raw.operation !== "cancel" && raw.operation !== "run")) return undefined;
      const subagentId = text(raw.subagentId);
      return { kind: "npu", operation: raw.operation, subject, ...(subagentId ? { subagentId } : {}) };
    }
    case "direct-host": {
      const runnerId = text(raw.runnerId);
      const command = text(raw.command, MAX_COMMAND);
      if (!runnerId || !command) return undefined;
      const subagentId = text(raw.subagentId);
      const externalScopeId = text(raw.externalScopeId);
      return {
        account: text(raw.account) ?? "",
        command,
        cwd: text(raw.cwd, MAX_PATH) ?? "",
        kind: "direct-host",
        ...(raw.executeAfterApproval === true ? { executeAfterApproval: true } : {}),
        ...(externalScopeId ? { externalScopeId } : {}),
        runnerId,
        ...(subagentId ? { subagentId } : {}),
        target: text(raw.target) ?? "",
        workspaceRoot: text(raw.workspaceRoot, MAX_PATH) ?? "",
      };
    }
    case "specialist-runtime": {
      const runtime = text(raw.runtime);
      const workspaceRoot = text(raw.workspaceRoot, MAX_PATH);
      return runtime && workspaceRoot ? { kind: "specialist-runtime", runtime, workspaceRoot } : undefined;
    }
    case "network": {
      const runnerId = text(raw.runnerId);
      const hosts = texts(raw.hosts, MAX_HOSTS);
      const purpose = text(raw.purpose);
      return runnerId && hosts && purpose ? { hosts, kind: "network", purpose, runnerId } : undefined;
    }
    case "directory": {
      if (raw.mode !== "read-only") return undefined;
      const runnerId = text(raw.runnerId);
      const paths = texts(raw.paths, 8);
      const purpose = text(raw.purpose);
      if (!runnerId || !paths?.length || !purpose) return undefined;
      const subagentId = text(raw.subagentId);
      return { kind: "directory", mode: "read-only", paths, purpose, runnerId, ...(subagentId ? { subagentId } : {}) };
    }
    case "environment": {
      if (!["create", "delete", "install", "setup", "uninstall"].includes(String(raw.operation))) return undefined;
      const operation = raw.operation as PermissionEnvironmentOperation;
      const environmentId = text(raw.environmentId);
      const language = text(raw.language);
      const manager = text(raw.manager);
      const name = text(raw.name);
      const runnerId = text(raw.runnerId);
      return {
        ...(environmentId ? { environmentId } : {}),
        kind: "environment",
        ...(language ? { language } : {}),
        ...(manager ? { manager } : {}),
        ...(name ? { name } : {}),
        operation,
        ...(runnerId ? { runnerId } : {}),
      };
    }
    case "workspace-sync": {
      const runnerId = text(raw.runnerId);
      const paths = texts(raw.paths, MAX_PATHS);
      if (!runnerId || !paths || (raw.direction !== "pull" && raw.direction !== "push")) return undefined;
      return { direction: raw.direction, kind: "workspace-sync", paths, runnerId };
    }
    case "skill-publish": {
      const proposalCount = count(raw.proposalCount);
      if (proposalCount === undefined) return undefined;
      const subagentId = text(raw.subagentId);
      return { kind: "skill-publish", proposalCount, ...(subagentId ? { subagentId } : {}) };
    }
    case "ptc": {
      const { sandbox, tools } = raw;
      if (sandbox !== "bubblewrap" && sandbox !== "seatbelt" && sandbox !== "none") return undefined;
      // Never drop individual tools or truncate a key on an approval card.
      if (!Array.isArray(tools) || !tools.length || tools.length > 128
        || !tools.every(key => typeof key === "string" && key.length <= MAX_IDENTIFIER
          && /^[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+$/u.test(key))) return undefined;
      const command = boundedText(raw.command, MAX_COMMAND);
      if (!command.text) return undefined;
      const cwd = text(raw.cwd, MAX_PATH);
      const subagentId = text(raw.subagentId);
      return {
        kind: "ptc", sandbox, tools: [...tools], command: command.text,
        ...(cwd ? { cwd } : {}),
        ...(subagentId ? { subagentId } : {}),
        ...(command.truncated || raw.truncated === true ? { truncated: true } : {}),
      };
    }
    case "mcp-tool": {
      const sourceId = text(raw.sourceId);
      const toolId = text(raw.toolId);
      if (!sourceId || !toolId) return undefined;
      return { kind: "mcp-tool", ...(raw.recovered === true ? { recovered: true } : {}), sourceId, toolId };
    }
    case "artifact-download": {
      const name = text(raw.name);
      const path = text(raw.path, MAX_PATH);
      return name && path ? { kind: "artifact-download", name, path } : undefined;
    }
    case "remote-job": {
      const mode = text(raw.mode, 32);
      const hostAlias = text(raw.hostAlias);
      const command = text(raw.command, MAX_COMMAND);
      return mode && hostAlias && command ? { command, hostAlias, kind: "remote-job", mode } : undefined;
    }
    case "web": {
      if (raw.operation !== "search" && raw.operation !== "fetch") return undefined;
      const query = text(raw.query);
      const hostname = text(raw.hostname);
      if (raw.operation === "search" ? !query : !hostname) return undefined;
      return { ...(hostname ? { hostname } : {}), kind: "web", operation: raw.operation, ...(query ? { query } : {}) };
    }
    case "tool-call": {
      const toolName = text(raw.toolName);
      const detail = boundedText(raw.detail, MAX_COMMAND);
      return {
        kind: "tool-call",
        ...(detail.text ? { detail: detail.text } : {}),
        ...(toolName ? { toolName } : {}),
        ...(detail.truncated ? { truncated: true } : {}),
      };
    }
    default:
      return undefined;
  }
}
