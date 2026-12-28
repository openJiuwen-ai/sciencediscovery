// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd.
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

import {
  isWorkspaceToolingPath,
  workspacePythonToolingDirectories,
  WORKSPACE_TOOLING_DIRECTORIES,
} from "@sciencediscovery/schema";
import type {
  ExecutionFileLines,
  SessionArtifactOutput,
  SessionExecutionRun,
  WorkspaceFile,
} from "../api/types.js";
import { ownerRunId, type TurnLineage } from "./turn-artifacts.js";
import { documentKind } from "./preview-kind.js";

/** What one run did to one workspace file. */
export type TurnFileChange = "created" | "modified";

/** What a turn's list calls a file, from its name. The artifact kinds cover
 *  most files; a script is the one a turn writes that no artifact kind names. */
export type FileKind = "dataset" | "figure" | "html" | "json" | "markdown" | "other" | "script";

/** A file a run wrote, and that none of the run's declared artifacts stands for. */
export interface TurnFile {
  change: TurnFileChange;
  /** Workspace-relative, with `/` between the segments. */
  path: string;
  /** The run whose change to the file the row opens. It is the turn's run id,
   *  which the diff route reads the run's executions by. */
  runId: string;
  /** How many bytes the file holds now; absent when the listing does not carry it. */
  size?: number;
  /** Lines the run's executions added and removed, summed over them. Absent
   *  when the server could not count them (`binary`), or did not report counts
   *  for this execution. */
  added?: number;
  deleted?: number;
  /** One side is not text; the counts would not mean anything. */
  binary?: true;
}

/** The rows a turn lists before the rest wait behind its expander. */
export const TURN_FILE_LIMIT = 4;

/**
 * Directories that hold tooling state rather than the agent's own output.
 *
 * The names come from the shared workspace ignore policy in
 * `@sciencediscovery/schema`, which the server's workspace scan and CAS
 * snapshots also consume. Structural Python package-target and virtualenv
 * detection is applied from the execution paths below, so arbitrary target
 * names such as `pylib/` are left out without another hardcoded list.
 */
export const TOOLING_DIRECTORIES: ReadonlySet<string> = new Set(WORKSPACE_TOOLING_DIRECTORIES);

/** A workspace path as the transcript compares it: `/` between the segments and
 *  no `.` segment, so `./report.md` and `report.md` are one file. A path that
 *  climbs out of the workspace names nothing the transcript can open. */
export function normalizeWorkspacePath(value: string): string | undefined {
  const segments: string[] = [];
  for (const segment of value.replaceAll("\\", "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") return undefined;
    segments.push(segment);
  }
  return segments.length > 0 ? segments.join("/") : undefined;
}

/** Whether a path is inside a directory that only holds tooling state. */
function isToolingPath(path: string, structuralDirectories: ReadonlySet<string>): boolean {
  return isWorkspaceToolingPath(path, structuralDirectories);
}

/** What a file is, from its name: the same reading the panel gives a document,
 *  narrowed to what a turn's list draws differently. */
export function fileKind(path: string): FileKind {
  switch (documentKind(path)) {
    case "image": return "figure";
    case "csv":
    case "sheet": return "dataset";
    case "json": return "json";
    case "markdown": return "markdown";
    case "html": return "html";
    case "python": return "script";
    default: return "other";
  }
}

/**
 * One record per execution.
 *
 * A reconciliation can append the settled outcome of an execution that was
 * first seen as `unconfirmed`. The latest settled record is the one to read,
 * ranked by its finish time the way the server ranks it
 * (`settledExecutionRuns` in `packages/provenance`), and an execution that
 * never settled says nothing about what it wrote.
 */
function settledExecutions(executions: readonly SessionExecutionRun[]): SessionExecutionRun[] {
  const latest = new Map<string, SessionExecutionRun>();
  for (const execution of executions) {
    if (execution.status === "unconfirmed") continue;
    const seen = latest.get(execution.id);
    if (seen !== undefined && seen.finishedAt > execution.finishedAt) continue;
    latest.set(execution.id, execution);
  }
  return [...latest.values()];
}

/** The line fields one execution reported for a file, if it reported any. */
function lineFields(line: ExecutionFileLines | undefined): Pick<TurnFile, "added" | "deleted" | "binary"> {
  if (line === undefined) return {};
  if (line.binary === true) return { binary: true };
  return { added: line.added, deleted: line.deleted };
}

/** A file this run wrote in one execution and edited in another keeps the
 *  "created" change, and the edits add to its counts. */
function withLines(file: TurnFile, line: ExecutionFileLines | undefined): TurnFile {
  if (line === undefined) return file;
  if (line.binary === true || file.binary === true) return { ...file, binary: true, added: undefined, deleted: undefined };
  return { ...file, added: (file.added ?? 0) + line.added, deleted: (file.deleted ?? 0) + line.deleted };
}

/** The run's net counts replace whatever a single write reported, rather than
 *  adding to it: the row and the comparison must state one change. */
function withRunLine(file: TurnFile, line: ExecutionFileLines): TurnFile {
  if (line.binary === true) return { ...file, binary: true, added: undefined, deleted: undefined };
  const next: TurnFile = { ...file, added: line.added, deleted: line.deleted };
  delete next.binary;
  return next;
}

/**
 * The files each run wrote, ready for the transcript.
 *
 * A run's files come from its executions: every code or shell execution records
 * which workspace files it created and which it modified, whether or not the
 * model went on to declare any of them as artifacts. A file that one of the
 * run's declared artifacts stands for is left out, because the turn's artifact
 * cards already show it; the list here is what is left. A file the run created
 * and then edited counts as created.
 *
 * Executions on a remote machine are skipped: they wrote into that machine's
 * workspace, and nothing is here to open. So are a subagent's executions, for
 * the same reason one level closer: a subagent runs in a workspace of its own
 * (`store.agentWorkspacePath`), and its recorded paths are relative to that
 * root, while a row here opens the session's workspace. The row would
 * be listed and then fail to open, or open a same-named session file — and two
 * subagents writing one relative path would collapse into one row. The turn's
 * own executions name the session's run directly, and only those are listed.
 *
 * `workspace` is the session's file listing; it only supplies each file's
 * current size. Whether a file still exists comes from the execution record's
 * `existingFiles`, which the server answers from the file's live provenance —
 * the same lookup the comparison uses. A listing is not used for existence:
 * it is capped at the scan bound and can be empty before it has loaded.
 */
export function turnFilesByRun(
  executions: readonly SessionExecutionRun[],
  outputs: readonly SessionArtifactOutput[],
  lineage: TurnLineage,
  workspace: readonly WorkspaceFile[] = [],
): Map<string, TurnFile[]> {
  const declared = new Map<string, Set<string>>();
  const sizeOf = new Map<string, number>();
  for (const file of workspace) {
    const path = normalizeWorkspacePath(file.path);
    if (path !== undefined) sizeOf.set(path, file.size);
  }
  for (const output of outputs) {
    const runId = ownerRunId(output.version, lineage);
    if (runId === undefined) continue;
    const paths = declared.get(runId) ?? new Set<string>();
    // A version names its file in `sourcePath`. The artifact's own name is
    // considered too: it is that path unless the declaration chose a name.
    for (const candidate of [output.version.sourcePath, output.artifact.name]) {
      const path = candidate === undefined ? undefined : normalizeWorkspacePath(candidate);
      if (path !== undefined) paths.add(path);
    }
    declared.set(runId, paths);
  }

  const byRun = new Map<string, Map<string, TurnFile>>();
  const relevantExecutions = settledExecutions(executions).filter((execution) =>
    execution.remoteHostAlias === undefined && lineage.runIds.has(execution.turnId));
  const structuralDirectories = workspacePythonToolingDirectories([
    ...relevantExecutions.flatMap((execution) => [...execution.createdFiles, ...execution.modifiedFiles]),
    ...workspace.flatMap((file) => {
      const path = normalizeWorkspacePath(file.path);
      return path === undefined ? [] : [path];
    }),
  ]);
  for (const execution of relevantExecutions) {
    // The run itself, never a subagent the lineage would climb to: the files
    // are relative to the workspace the execution ran in (see the doc comment).
    const runId = execution.turnId;
    const files = byRun.get(runId) ?? new Map<string, TurnFile>();
    const taken = declared.get(runId);
    const record = (value: string, change: TurnFileChange): void => {
      const path = normalizeWorkspacePath(value);
      if (path === undefined || isToolingPath(path, structuralDirectories) || taken?.has(path) === true) return;
      // A file the run removed later is still named by the execution record;
      // the server's live record says it is gone, and its row would open a
      // comparison that cannot answer. Unknown presence keeps the row.
      const present = execution.existingFiles?.[value] ?? execution.existingFiles?.[path];
      if (present === false) return;
      // The counts travel under the path the execution reported, which is the
      // same spelling as its change list; the normalised spelling is a fallback
      // for a leading `./`. The run's net counts win when the server sent them:
      // a file written twice is one change, not the sum of its writes, and the
      // comparison tab opens that same span.
      const runLine = execution.runLineChanges?.[value] ?? execution.runLineChanges?.[path];
      const line = runLine ?? execution.lineChanges?.[value] ?? execution.lineChanges?.[path];
      const existing = files.get(path);
      if (existing !== undefined) {
        files.set(path, runLine === undefined
          ? (existing.change === "created"
              ? withLines(existing, line)
              : { ...existing, change: change === "created" ? "created" : existing.change, ...lineFields(line) })
          : withRunLine(existing, runLine));
        return;
      }
      const size = sizeOf.get(path);
      files.set(path, { change, path, runId, ...(size === undefined ? {} : { size }), ...lineFields(line) });
    };
    for (const path of execution.createdFiles) record(path, "created");
    for (const path of execution.modifiedFiles) record(path, "modified");
    byRun.set(runId, files);
  }

  const result = new Map<string, TurnFile[]>();
  for (const [runId, files] of byRun) {
    if (files.size === 0) continue;
    // Code-unit order, so a path sorts the same way whatever the reader's locale.
    const ordered = [...files.values()].sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
    result.set(runId, ordered);
  }
  return result;
}
