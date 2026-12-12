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

import { stat, writeFile } from "node:fs/promises";

import { resolveWorkspaceFile } from "@sciencediscovery/workspace";
import type { Subagent, SubagentBrief, SubagentInput, WorkspaceFile, WorkspaceFileRevisionInput } from "@sciencediscovery/schema";

import { validateSubagentOutputValue } from "../subagent-brief.js";
import { SessionStore } from "../store.js";
import { normalizeSubagentInputSources } from "../store/subagents.js";
import { committedWorkspaceSnapshot, isExternalWorkspaceRoot, workspaceSnapshotFiles, VersionStore, withWorkspaceMutation, type AgentStateRef } from "@sciencediscovery/cas";

/** Session-workspace prefix holding each subagent's private handoff scratch space. */
export const SUBAGENT_PRIVATE_WORKSPACE_PREFIX = "subagents/";

/** Files below the prefix are subagent-internal bookkeeping, not user workspace content. */
export function isSubagentPrivateWorkspacePath(path: string): boolean {
  return path.startsWith(SUBAGENT_PRIVATE_WORKSPACE_PREFIX);
}

const MAX_SUBAGENT_HANDOFF_FILES = 100;

/** Per-file cap for parent→child handoff copies (Biomni inputs can exceed 30MB). */
export const MAX_SUBAGENT_HANDOFF_FILE_BYTES = 64_000_000;

/** Aggregate cap across all handoff copies in one prepare. */
export const MAX_SUBAGENT_HANDOFF_TOTAL_BYTES = 128_000_000;

const SUBAGENT_RAW_STRUCTURED_RESULT_LIMIT = 20_000;

export function subagentInputReferenceText(input: SubagentInput | undefined): string {
  const brief = input?.brief;
  return [
    input?.description,
    input?.prompt,
    brief?.goal,
    ...(brief?.constraints ?? []),
    ...(brief?.outputRequirements ?? []),
    ...(brief?.collaborationRules ?? []),
  ].filter((item): item is string => typeof item === "string").join("\n");
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function mentionsWorkspacePath(text: string, path: string): boolean {
  const boundary = "[^A-Za-z0-9._/-]";
  return new RegExp(`(^|${boundary})(?:(?:/workspace/)|(?:\\./))?${escapeRegExp(path)}($|${boundary})`).test(text);
}

export function normalizeSubagentInputPath(path: string): string {
  return path.trim().replace(/^\/workspace\/+/, "").replace(/^\.\/+/, "");
}

export function selectSubagentHandoffInputs(parentInputFiles: WorkspaceFile[], input: SubagentInput | undefined): {
  files: WorkspaceFile[];
  skippedInputPaths: NonNullable<NonNullable<Subagent["handoff"]>["skippedInputPaths"]>;
} {
  const available = new Map(parentInputFiles.map((file) => [file.path, file]));
  const explicitPaths = [...new Set((input?.inputPaths ?? []).map(normalizeSubagentInputPath).filter(Boolean))];
  const skippedInputPaths: NonNullable<NonNullable<Subagent["handoff"]>["skippedInputPaths"]> = [];
  if (explicitPaths.length) {
    const files = explicitPaths.flatMap((path) => {
      const file = available.get(path);
      if (!file) {
        skippedInputPaths.push({ path, reason: "handoff requested input not found" });
        return [];
      }
      return [file];
    });
    return { files, skippedInputPaths };
  }
  const referenceText = subagentInputReferenceText(input);
  const basenameCounts = new Map<string, number>();
  for (const file of parentInputFiles) {
    const basename = file.path.split("/").at(-1)!;
    basenameCounts.set(basename, (basenameCounts.get(basename) ?? 0) + 1);
  }
  const referencedFiles = parentInputFiles.filter((file) => {
    if (mentionsWorkspacePath(referenceText, file.path)) return true;
    const basename = file.path.split("/").at(-1)!;
    return basenameCounts.get(basename) === 1 && mentionsWorkspacePath(referenceText, basename);
  });
  return {
    files: referencedFiles,
    skippedInputPaths,
  };
}

export async function prepareSubagentHandoff(store: SessionStore, sessionId: string, subagentId: string, input?: SubagentInput): Promise<NonNullable<Subagent["handoff"]>> {
  const privateWorkspacePath = `${SUBAGENT_PRIVATE_WORKSPACE_PREFIX}${subagentId}`;
  const manifestPath = `${privateWorkspacePath}/handoff.json`;
  const workspaceRoot = store.workspacePath(sessionId);
  const childRoot = store.agentWorkspacePath(sessionId, subagentId);
  const sourceWorkspaceId = store.workspaceIdentity(sessionId).id;
  const workspaceId = store.workspaceIdentity(sessionId, `subagent:${subagentId}`).id;
  const versions = new VersionStore(store.dataDir);
  if (await isExternalWorkspaceRoot(store.dataDir, workspaceRoot)) {
    throw new Error("Subagent handoff is not available for a Project whose workspace is a local folder: the folder is not versioned, so input files cannot be captured. Use a managed Project.");
  }
  const inputSources = normalizeSubagentInputSources(input?.inputSources) ?? [];
  const sourceSnapshot = inputSources.length && !input?.inputPaths?.length
    ? await versions.putRecord("WorkspaceTree", { entries: [] })
    : await committedWorkspaceSnapshot(versions, workspaceRoot);
  const sourceFiles = await workspaceSnapshotFiles(versions, sourceSnapshot);
  // The observation carries the file's own mtime, like every other registration
  // path (`papers.ts`, `recorder.ts`): a clock read after the committed snapshot
  // never matches `stat` on the next listing, which would append an unattributed
  // revision over this one (#1125). A file that no longer exists cannot be
  // observed, so it is skipped rather than stamped with a time that is known to
  // be wrong.
  const observed = await Promise.all(sourceFiles
    .filter((file) => !isSubagentPrivateWorkspacePath(file.path) && !file.path.startsWith("tracks/"))
    .filter((file) => !store.getWorkspaceFileProvenance(sessionId, file.path))
    .map(async (file) => {
      const live = await stat(resolveWorkspaceFile(workspaceRoot, file.path)).catch(() => undefined);
      if (!live) return undefined;
      return { path: file.path, mode: "observe" as const, origin: "unknown" as const,
        modifiedAt: live.mtime.toISOString(), size: file.content.size, contentHash: file.content.digest.slice(7),
        originMeta: { sourceSnapshotId: sourceSnapshot.digest } };
    }));
  await store.recordWorkspaceFileRevisions(sessionId, observed.filter((revision) => revision !== undefined));
  // Selection, byte limits and both delivery aliases describe the same committed
  // source even if the parent starts another write during this handoff.
  const availableParentInputFiles: WorkspaceFile[] = sourceFiles
    .filter((file) => !isSubagentPrivateWorkspacePath(file.path) && !file.path.startsWith("tracks/"))
    .map((file) => {
      const revision = store.getWorkspaceFileProvenance(sessionId, file.path)?.currentRevision;
      return { path: file.path, size: file.content.size, modifiedAt: new Date().toISOString(),
        ...(revision?.contentHash === file.content.digest.slice(7) ? { provenance: {
          revisionId: revision.id, fileId: revision.fileId, origin: revision.origin, recordedAt: revision.createdAt,
        } } : {}) };
    });
  const selected = inputSources.length && !input?.inputPaths?.length
    ? { files: [], skippedInputPaths: [] }
    : selectSubagentHandoffInputs(availableParentInputFiles, input);
  const parentInputFiles = selected.files;
  const files: Array<{ file: WorkspaceFile; sourceRoot: string; sourceWorkspaceId: string;
    sourceSnapshot: AgentStateRef; sourceSubagentId?: string }> = parentInputFiles.map(file =>
      ({ file, sourceRoot: workspaceRoot, sourceWorkspaceId, sourceSnapshot }));
  const sourceSnapshots: Array<{ subagentId: string; workspaceId: string; snapshotId: string; paths: string[] }> = [];
  const destinations = new Set(parentInputFiles.flatMap(file => [file.path, `inputs/${file.path}`]));
  for (const source of inputSources) {
    const assertSettled = () => {
      const previous = store.getSubagent(sessionId, source.subagentId);
      if (!previous || previous.id === subagentId || !previous.handoff?.workspaceId) {
        throw new Error("Input source must be an existing independent subagent in this Session");
      }
      if (!["completed", "failed", "cancelled", "timed_out"].includes(previous.status)
        || store.shellExecutions.list({ sessionId, agentId: `subagent:${previous.id}` }).some(execution =>
          ["queued", "running", "unknown"].includes(execution.state) || execution.finalization === "pending")) {
        throw new Error("Input source still has running or unconfirmed work; inspect it before handing off files");
      }
    };
    assertSettled();
    const sourceRoot = store.agentWorkspacePath(sessionId, source.subagentId);
    const workspaceId = store.workspaceIdentity(sessionId, `subagent:${source.subagentId}`).id;
    const snapshot = await committedWorkspaceSnapshot(versions, sourceRoot);
    assertSettled();
    const snapshotFiles = await workspaceSnapshotFiles(versions, snapshot);
    const paths = source.paths.map(normalizeSubagentInputPath);
    for (const path of paths) {
      if (path === "handoff.json" || path.startsWith("subagents/") || path.startsWith("tracks/")) {
        throw new Error(`Input source path is reserved: ${path}`);
      }
      const captured = snapshotFiles.find(file => file.path === path);
      if (!captured) throw new Error(`Required input source file is absent: ${source.subagentId}/${path}`);
      if ([path, `inputs/${path}`].some(target => destinations.has(target))) {
        throw new Error(`Input sources overlap at ${path}; choose one version of each file`);
      }
      destinations.add(path); destinations.add(`inputs/${path}`);
      const revision = store.getWorkspaceFileProvenance(sessionId, `subagents/${source.subagentId}/${path}`)?.currentRevision;
      files.push({ sourceRoot, sourceWorkspaceId: workspaceId, sourceSnapshot: snapshot, sourceSubagentId: source.subagentId,
        file: { path, size: captured.content.size, modifiedAt: new Date().toISOString(),
          ...(revision?.contentHash === captured.content.digest.slice(7) ? { provenance: {
            revisionId: revision.id, fileId: revision.fileId, origin: revision.origin, recordedAt: revision.createdAt,
          } } : {}) } });
    }
    sourceSnapshots.push({ subagentId: source.subagentId, workspaceId, snapshotId: snapshot.digest, paths });
  }
  await store.createAgentWorkspace(sessionId, subagentId);
  const owner = { sessionId, agentId: "main" };
  const inputPaths: string[] = [];
  const skippedInputPaths: NonNullable<NonNullable<Subagent["handoff"]>["skippedInputPaths"]> = [...selected.skippedInputPaths];
  let copiedBytes = 0;
  let copiedFiles = 0;
  const provenanceInputs: WorkspaceFileRevisionInput[] = [];
  for (const { file, sourceRoot, sourceWorkspaceId, sourceSnapshot, sourceSubagentId } of files) {
    if (copiedFiles >= MAX_SUBAGENT_HANDOFF_FILES) {
      if (sourceSubagentId) throw new Error("Required input source exceeds the handoff file limit");
      skippedInputPaths.push({ path: file.path, reason: "handoff file count limit exceeded", size: file.size });
      continue;
    }
    if (file.size > MAX_SUBAGENT_HANDOFF_FILE_BYTES) {
      if (sourceSubagentId) throw new Error(`Required input source file exceeds the size limit: ${file.path}`);
      skippedInputPaths.push({ path: file.path, reason: "handoff single file size limit exceeded", size: file.size });
      continue;
    }
    if (copiedBytes + file.size > MAX_SUBAGENT_HANDOFF_TOTAL_BYTES) {
      if (sourceSubagentId) throw new Error("Required input source exceeds the total handoff size limit");
      skippedInputPaths.push({ path: file.path, reason: "handoff total size limit exceeded", size: file.size });
      continue;
    }
    const copiedPath = `inputs/${file.path}`;
    try {
      const transfer = store.transfers.start(owner, {
        sourceWorkspaceId, targetWorkspaceId: workspaceId,
        files: [copiedPath, file.path].map((targetPath) => ({ sourcePath: file.path, targetPath })),
      }, {
        sourceSnapshot,
        checkpointLocalBatch: true,
        // Only the orchestrator grants this selected parent-to-child delivery;
        // child tools never receive a capability to browse the parent's root.
        resolve: (id) => {
          store.assertSessionWritable(sessionId);
          if (id === sourceWorkspaceId) return { id, root: sourceRoot };
          if (id === workspaceId) return { id, root: childRoot };
          throw new Error("Workspace is outside this handoff");
        },
      });
      const result = await store.transfers.wait(transfer.id, owner);
      const { sourceSnapshotId } = result;
      if (!sourceSnapshotId) throw new Error(result.error ?? "Handoff source snapshot was not recorded");
      for (const copied of result.progress.filter((entry) => entry.state === "completed")) {
        const info = await stat(resolveWorkspaceFile(childRoot, copied.targetPath));
        provenanceInputs.push({
          mode: "write",
          modifiedAt: info.mtime.toISOString(),
          origin: "system",
          originMeta: { kind: "subagent-handoff-copy", sourcePath: file.path, sourceWorkspaceId,
            ...(sourceSubagentId ? { sourceSubagentId } : {}),
            workspaceId, transferId: result.id, sha256: copied.sha256, sourceSnapshotId },
          ...(file.provenance ? { parentRevisionId: file.provenance.revisionId } : {}),
          path: `${privateWorkspacePath}/${copied.targetPath}`,
          size: copied.size,
          contentHash: copied.sha256,
          subagentId,
        });
      }
      if (result.state !== "completed") throw new Error(result.error ?? "Handoff transfer did not complete");
      inputPaths.push(copiedPath);
      copiedBytes += file.size;
      copiedFiles += 1;
    } catch (error) {
      if (sourceSubagentId) throw error;
      skippedInputPaths.push({
        path: file.path,
        reason: error instanceof Error ? `handoff copy failed: ${error.message}` : "handoff copy failed",
        size: file.size,
      });
    }
  }
  const manifestTarget = resolveWorkspaceFile(childRoot, "handoff.json");
  await withWorkspaceMutation(versions, childRoot, () => writeFile(manifestTarget, `${JSON.stringify({
    createdAt: new Date().toISOString(),
    inputPaths,
    parentInputPaths: parentInputFiles.map((file) => file.path),
    ...(sourceSnapshots.length ? { sourceSnapshots } : {}),
    privateWorkspacePath,
    workspaceId,
    ...(skippedInputPaths.length ? { skippedInputPaths } : {}),
    subagentId,
  }, null, 2)}\n`, { encoding: "utf8", flag: "wx" }), { kind: "subagent-handoff" });
  const manifestStat = await stat(manifestTarget);
  provenanceInputs.push({
    mode: "write",
    modifiedAt: manifestStat.mtime.toISOString(),
    origin: "system",
    originMeta: { kind: "subagent-handoff-manifest" },
    path: manifestPath,
    size: manifestStat.size,
    subagentId,
  });
  await store.recordWorkspaceFileRevisions(sessionId, provenanceInputs);
  return {
    workspaceId,
    inputPaths,
    manifestPath,
    privateWorkspacePath,
    ...(skippedInputPaths.length ? { skippedInputPaths } : {}),
  };
}

export function numberedLines(items: string[]): string {
  return items.map((item, index) => `${index + 1}. ${item}`).join("\n");
}

export function formatSubagentExecutionPrompt(input: SubagentInput, handoff: NonNullable<Subagent["handoff"]>): string {
  const brief = input.brief;
  return [
    ...(brief ? [
      "The structured brief defines acceptance criteria and takes precedence over conflicting task instructions below.",
      `Brief version: ${brief.version ?? 1}`,
      `Task: ${input.description}`,
      `Goal:\n${brief.goal}`,
      `Constraints:\n${numberedLines(brief.constraints)}`,
      `Output requirements:\n${numberedLines(brief.outputRequirements)}`,
      `Collaboration rules:\n${numberedLines(brief.collaborationRules)}`,
    ] : []),
    input.prompt,
    `Workspace ID: ${handoff.workspaceId ?? "legacy-private-workspace"}`,
    "Code execution starts in your independent writable Workspace. The parent Workspace is not mounted or readable. Use relative paths for delivered inputs and your outputs; request explicit file delivery when an input is missing.",
    "Handoff manifest visible inside your workspace: handoff.json",
    input.inputSources?.length
      ? "handoff.json records the committed snapshot for each source task. Reuse these retained files and complete only the requested repair, validation or publication. Files from an interrupted or failed task are not automatically verified; report any remaining gaps. Use matching data, code and generated summaries from the accepted revision rather than stale parent summaries."
      : "",
    handoff.inputPaths.length
      ? `Input snapshots visible inside your workspace:\n${handoff.inputPaths.join("\n")}`
      : "No parent workspace input files were selected for this subagent.",
    handoff.skippedInputPaths?.length
      ? "Some parent workspace files were not copied into this private workspace; see handoff.json for the skipped input list."
      : "",
    brief?.outputJsonSchema ? [
      "Final output requirement:",
      "End your response with a single JSON object that satisfies this JSON Schema.",
      JSON.stringify(brief.outputJsonSchema),
    ].join("\n") : "",
  ].filter(Boolean).join("\n\n");
}

export function parseFinalJsonObject(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("Subagent produced no final text to validate");
  const parsed = JSON.parse(trimmed) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Subagent final text must be a single JSON object");
  }
  return parsed;
}

export function validateSubagentStructuredResult(brief: SubagentBrief | undefined, assistantOutput: string): Partial<Pick<Subagent, "rawStructuredResult" | "resultValidation" | "structuredResult">> {
  if (!brief?.outputJsonSchema) return {};
  let structuredResult: unknown;
  let errors: string[] = [];
  let passed = false;
  try {
    structuredResult = parseFinalJsonObject(assistantOutput);
    errors = validateSubagentOutputValue(structuredResult, brief.outputJsonSchema);
    passed = errors.length === 0;
  } catch (error) {
    errors = [error instanceof Error ? error.message : "Subagent structured result parsing failed"];
  }
  return {
    ...(passed ? { structuredResult } : { rawStructuredResult: assistantOutput.trim().slice(0, SUBAGENT_RAW_STRUCTURED_RESULT_LIMIT) }),
    resultValidation: {
      errors,
      schema: brief.outputJsonSchema,
      status: errors.length ? "failed" : "passed",
      validatedAt: new Date().toISOString(),
    },
  };
}
