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
  DEFAULT_SUBAGENT_MAX_TURNS,
  DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
} from "@sciencediscovery/orchestration";
import {
  SUBAGENT_STOP_REASONS,
  type ModelRunInfo,
  type Subagent,
  type SubagentBrief,
  type SubagentInput,
  type SubagentResultValidation,
  type SubagentStopReason,
} from "@sciencediscovery/schema";

import { normalizeSubagentBrief } from "../subagent-brief.js";
import { INTERRUPTION_PLACEHOLDER_ERRORS, SUBAGENT_RESTART_LOAD_PLACEHOLDER_ERROR } from "../subagent-continuation.js";
import { hasOwn, isRecord } from "./catalog.js";

function persistedBriefVersion(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined;
  const version = Number(value.version);
  return Number.isInteger(version) && version >= 1 && version <= 1000 ? version : undefined;
}

export function normalizePersistedSubagent(value: unknown): Subagent | undefined {
  if (!isRecord(value)) return undefined;
  const rawInput = isRecord(value.input) ? value.input : undefined;
  const legacyBrief = isRecord(value.brief) ? value.brief : undefined;
  const description = typeof rawInput?.description === "string"
    ? rawInput.description
    : typeof legacyBrief?.title === "string" ? legacyBrief.title : "Migrated subagent";
  const legacyPrompt = legacyBrief ? [
    typeof legacyBrief.role === "string" ? `Role: ${legacyBrief.role}` : "",
    typeof legacyBrief.title === "string" ? `Task: ${legacyBrief.title}` : "",
    Array.isArray(legacyBrief.intendedSteps)
      ? `Intended steps:\n${legacyBrief.intendedSteps.map((step, index) => `${index + 1}. ${String(step)}`).join("\n")}`
      : "",
    typeof legacyBrief.outputSchema === "string" ? `Required output schema:\n${legacyBrief.outputSchema}` : "",
  ].filter(Boolean).join("\n\n") : "";
  const prompt = typeof rawInput?.prompt === "string" ? rawInput.prompt : legacyPrompt || description;
  const specialistId = typeof rawInput?.specialistId === "string"
    ? rawInput.specialistId
    : typeof value.specialistId === "string" ? value.specialistId : undefined;
  let brief: SubagentBrief | undefined;
  try {
    const version = persistedBriefVersion(rawInput?.brief);
    brief = normalizeSubagentBrief(rawInput?.brief, version ? { version } : {});
  } catch {
    brief = undefined;
  }
  let inputSources: SubagentInput["inputSources"];
  try { inputSources = normalizeSubagentInputSources(rawInput?.inputSources); } catch { inputSources = undefined; }
  let analysisFields: ReturnType<typeof normalizeSubagentAnalysisFields> = {};
  let invalidAnalysisFields = false;
  try { analysisFields = normalizeSubagentAnalysisFields(rawInput); } catch { invalidAnalysisFields = true; }
  const input: SubagentInput = {
    ...analysisFields,
    ...(brief ? { brief } : {}),
    description,
    ...(Array.isArray(rawInput?.inputPaths)
      ? { inputPaths: rawInput.inputPaths.filter((item): item is string => typeof item === "string") }
      : {}),
    ...(inputSources?.length ? { inputSources } : {}),
    prompt,
    ...(specialistId ? { specialistId } : {}),
    subagentType: typeof rawInput?.subagentType === "string" ? rawInput.subagentType : "general-purpose",
    ...(Array.isArray(rawInput?.tools)
      ? { tools: rawInput.tools.filter((tool): tool is string => typeof tool === "string") }
      : rawInput?.tools === null ? { tools: null } : {}),
  };
  const persistedStatus = invalidAnalysisFields ? "failed" : ["cancelled", "completed", "failed", "running", "timed_out"].includes(String(value.status))
    ? value.status as Subagent["status"]
    : "failed";
  const interrupted = persistedStatus === "running";
  const recoveredAt = interrupted ? new Date().toISOString() : undefined;
  const status: Subagent["status"] = interrupted ? "failed" : persistedStatus;
  const error = typeof value.error === "string"
    ? value.error
    : invalidAnalysisFields ? "Invalid retained analysis preflight fields" : interrupted ? SUBAGENT_RESTART_LOAD_PLACEHOLDER_ERROR : undefined;
  // A record left `running` by a dead API never reported an outcome, and neither
  // did one an earlier build already closed for the same reason: both carry a
  // placeholder status that a later continuation is allowed to replace.
  const interruptedByRestart = interrupted
    || value.interruptedByRestart === true
    || (error !== undefined && INTERRUPTION_PLACEHOLDER_ERRORS.has(error));
  const finishedAt = typeof value.finishedAt === "string" ? value.finishedAt : recoveredAt;
  const rawHandoff = isRecord(value.handoff) ? value.handoff : undefined;
  const parentSnapshot = normalizeParentSnapshot(rawHandoff?.parentSnapshot);
  const bundle = rawHandoff?.analysisBundle;
  const analysisBundle = isRecord(bundle) && typeof bundle.checkpointId === "string" && /^[a-f0-9-]{36}$/.test(bundle.checkpointId)
    && typeof bundle.digest === "string" && /^sha256:[a-f0-9]{64}$/.test(bundle.digest)
    && Array.isArray(bundle.paths) && bundle.paths.length > 0 && bundle.paths.length <= 50
    && bundle.paths.every((path): path is string => typeof path === "string" && path.length > 0 && path.length <= 2000)
    ? { checkpointId: bundle.checkpointId, digest: bundle.digest, paths: [...bundle.paths] } : undefined;
  const handoff = rawHandoff
    && Array.isArray(rawHandoff.inputPaths)
    && typeof rawHandoff.manifestPath === "string"
    && typeof rawHandoff.privateWorkspacePath === "string"
    ? {
        ...(analysisBundle ? { analysisBundle } : {}),
        ...(parentSnapshot ? { parentSnapshot } : {}),
        inputPaths: rawHandoff.inputPaths.filter((item): item is string => typeof item === "string"),
        manifestPath: rawHandoff.manifestPath,
        privateWorkspacePath: rawHandoff.privateWorkspacePath,
        ...(typeof rawHandoff.workspaceId === "string" ? { workspaceId: rawHandoff.workspaceId } : {}),
        ...(Array.isArray(rawHandoff.sourceSnapshots) ? {
          sourceSnapshots: rawHandoff.sourceSnapshots.flatMap(normalizeSourceSnapshot),
        } : {}),
        ...(Array.isArray(rawHandoff.skippedInputPaths) ? {
          skippedInputPaths: rawHandoff.skippedInputPaths.flatMap((item) => {
            if (!isRecord(item) || typeof item.path !== "string" || typeof item.reason !== "string") return [];
            return [{
              path: item.path,
              reason: item.reason,
              ...(typeof item.size === "number" ? { size: item.size } : {}),
            }];
          }),
        } : {}),
      }
    : undefined;
  const rawSteps = Array.isArray(value.steps) ? value.steps : Array.isArray(value.transcript) ? value.transcript : [];
  const model = isRecord(value.model)
    && typeof value.model.id === "string"
    && typeof value.model.model === "string"
    && typeof value.model.name === "string"
    ? value.model as unknown as ModelRunInfo
    : undefined;
  const rawUsage = isRecord(value.usage) ? value.usage : undefined;
  const rawResultValidation = isRecord(value.resultValidation) ? value.resultValidation : undefined;
  const resultValidation = rawResultValidation
    && ["failed", "passed", "skipped"].includes(String(rawResultValidation.status))
    && Array.isArray(rawResultValidation.errors)
    ? {
        errors: rawResultValidation.errors.filter((item): item is string => typeof item === "string"),
        ...(isRecord(rawResultValidation.schema) ? { schema: structuredClone(rawResultValidation.schema) } : {}),
        status: rawResultValidation.status as SubagentResultValidation["status"],
        validatedAt: typeof rawResultValidation.validatedAt === "string" ? rawResultValidation.validatedAt : new Date().toISOString(),
      }
    : undefined;
  const usage = rawUsage
    && typeof rawUsage.inputTokens === "number"
    && typeof rawUsage.outputTokens === "number"
    && typeof rawUsage.totalTokens === "number"
    ? {
        inputTokens: rawUsage.inputTokens,
        outputTokens: rawUsage.outputTokens,
        totalTokens: rawUsage.totalTokens,
      }
    : undefined;
  const stopReason = typeof value.stopReason === "string"
    && (SUBAGENT_STOP_REASONS as readonly string[]).includes(value.stopReason)
    ? value.stopReason as SubagentStopReason
    : undefined;
  return {
    createdAt: typeof value.createdAt === "string" ? value.createdAt : new Date().toISOString(),
    ...(isRecord(value.contextRef) && value.contextRef.pool === "agent-state"
      && typeof value.contextRef.digest === "string" && /^sha256:[a-f0-9]{64}$/.test(value.contextRef.digest)
      && typeof value.contextRef.size === "number" && typeof value.contextRef.mediaType === "string"
      ? { contextRef: value.contextRef as unknown as NonNullable<Subagent["contextRef"]> } : {}),
    // The bound the engine enforced has to survive the reload this normalizer is
    // the only reader for, or a ceiling stop reverts to the configured budget in
    // the handoff and the classifier (#1113 review F3).
    ...(typeof value.effectiveMaxTurns === "number" && value.effectiveMaxTurns > 0
      ? { effectiveMaxTurns: value.effectiveMaxTurns } : {}),
    ...(error ? { error } : {}),
    ...(finishedAt ? { finishedAt } : {}),
    ...(handoff ? { handoff } : {}),
    id: typeof value.id === "string" ? value.id : randomUUID(),
    input,
    ...(interruptedByRestart ? { interruptedByRestart: true } : {}),
    maxTurns: typeof value.maxTurns === "number" && value.maxTurns > 0 ? value.maxTurns : DEFAULT_SUBAGENT_MAX_TURNS,
    ...(model ? { model } : {}),
    parentTurnId: typeof value.parentTurnId === "string" ? value.parentTurnId : "migrated",
    ...(typeof value.rawStructuredResult === "string" ? { rawStructuredResult: value.rawStructuredResult } : {}),
    ...(resultValidation ? { resultValidation } : {}),
    ...(hasOwn(value, "structuredResult") ? { structuredResult: structuredClone(value.structuredResult) } : {}),
    sessionId: typeof value.sessionId === "string" ? value.sessionId : "",
    ...(specialistId ? { specialistId } : {}),
    ...(typeof value.specialistConfigHash === "string" ? { specialistConfigHash: value.specialistConfigHash } : {}),
    ...(typeof value.runtimeSessionId === "string" ? { runtimeSessionId: value.runtimeSessionId } : {}),
    ...(isRecord(value.runtimeDiagnostics) ? { runtimeDiagnostics: value.runtimeDiagnostics as unknown as NonNullable<Subagent["runtimeDiagnostics"]> } : {}),
    ...(isRecord(value.runtimeOptions) && ["codex", "claude-code", "acp"].includes(String(value.runtimeOptions.kind)) ? { runtimeOptions: value.runtimeOptions as unknown as NonNullable<Subagent["runtimeOptions"]> } : {}),
    ...(isRecord(value.runtimeInput) && typeof value.runtimeInput.id === "string" && ["codex", "claude-code", "acp"].includes(String(value.runtimeInput.runtime))
      && (value.runtimeInput.state === "pending" || value.runtimeInput.state === "configured")
      ? { runtimeInput: { id: value.runtimeInput.id, runtime: value.runtimeInput.runtime as "codex" | "claude-code" | "acp", state: value.runtimeInput.state } } : {}),
    status,
    ...(stopReason ? { stopReason } : {}),
    steps: rawSteps as Subagent["steps"],
    timeoutSeconds: typeof value.timeoutSeconds === "number" && value.timeoutSeconds > 0 ? value.timeoutSeconds : DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
    turnCount: typeof value.turnCount === "number" && value.turnCount >= 0 ? value.turnCount : 0,
    ...(usage ? { usage } : {}),
  };
}

export function normalizeSubagentInputPaths(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error("Subagent input paths must be an array");
  const paths = [...new Set(value.map((item) => {
    if (typeof item !== "string") throw new Error("Subagent input paths must contain strings");
    const path = item.trim().replace(/^\.\/+/, "");
    if (!path || path.includes("\0") || path.includes("\n") || path.length > 2_000) {
      throw new Error("Subagent input paths must be non-empty workspace-relative paths");
    }
    return path;
  }))];
  if (paths.length > 50) throw new Error("Subagent handoff supports at most 50 input paths");
  return paths.length ? paths : undefined;
}

export function normalizeSubagentInputSources(value: unknown): SubagentInput["inputSources"] {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > 8) throw new Error("Subagent input sources must contain at most 8 tasks");
  let count = 0;
  const ids = new Set<string>();
  return value.map((source) => {
    if (!isRecord(source) || typeof source.subagentId !== "string" || !source.subagentId.trim()
      || source.subagentId.length > 128) throw new Error("Subagent input source requires a task ID");
    const subagentId = source.subagentId.trim();
    if (ids.has(subagentId)) throw new Error("Duplicate subagent input source");
    ids.add(subagentId);
    const paths = normalizeSubagentInputPaths(source.paths);
    if (!paths?.length) throw new Error("Subagent input source requires explicit file paths");
    count += paths.length;
    if (count > 50) throw new Error("Subagent input sources support at most 50 files");
    const snapshotFromTaskId = source.snapshotFromTaskId;
    if (snapshotFromTaskId !== undefined && (typeof snapshotFromTaskId !== "string"
      || !snapshotFromTaskId.trim() || snapshotFromTaskId.length > 128)) {
      throw new Error("Snapshot source requires a finished task ID");
    }
    const checkpointId = source.checkpointId;
    if (checkpointId !== undefined && (typeof checkpointId !== "string" || !checkpointId.trim() || checkpointId.length > 128)) {
      throw new Error("Checkpoint source requires a checkpoint ID");
    }
    if (checkpointId !== undefined && snapshotFromTaskId !== undefined) throw new Error("Choose either a checkpoint or a snapshot task");
    return { subagentId, paths, ...(typeof snapshotFromTaskId === "string" ? { snapshotFromTaskId: snapshotFromTaskId.trim() } : {}),
      ...(typeof checkpointId === "string" ? { checkpointId: checkpointId.trim() } : {}) };
  });
}

export function normalizeSubagentAnalysisFields(value: unknown): Pick<SubagentInput, "analysisPhase" | "planTaskId" | "planReviewTaskId" | "inputSnapshotFromTaskId"> {
  if (!isRecord(value)) return {};
  const phase = value.analysisPhase;
  if (phase !== undefined && phase !== "plan" && phase !== "review-plan" && phase !== "implement") throw new Error("Invalid analysisPhase");
  const result: Pick<SubagentInput, "analysisPhase" | "planTaskId" | "planReviewTaskId" | "inputSnapshotFromTaskId"> = phase === undefined ? {} : { analysisPhase: phase };
  for (const name of ["planTaskId", "planReviewTaskId", "inputSnapshotFromTaskId"] as const) {
    const id = value[name];
    if (id === undefined) continue;
    if (typeof id !== "string" || !id.trim() || id.length > 128) throw new Error(`Invalid ${name}`);
    result[name] = id.trim();
  }
  return result;
}

/** Persisted receipts are host metadata; malformed entries cannot grant snapshot access. */
function normalizeParentSnapshot(value: unknown): NonNullable<Subagent["handoff"]>["parentSnapshot"] {
  if (!isRecord(value) || typeof value.workspaceId !== "string" || !value.workspaceId || !isRecord(value.snapshot)
    || value.snapshot.pool !== "agent-state" || !isSnapshotDigest(value.snapshot.digest)
    || typeof value.snapshot.size !== "number" || !Number.isSafeInteger(value.snapshot.size) || value.snapshot.size < 0
    || typeof value.snapshot.mediaType !== "string" || !Array.isArray(value.paths)
    || !value.paths.length || !value.paths.every((path): path is string => typeof path === "string" && !!path)) return undefined;
  return { workspaceId: value.workspaceId, paths: value.paths,
    snapshot: { pool: "agent-state", digest: value.snapshot.digest,
      size: value.snapshot.size, mediaType: value.snapshot.mediaType },
    ...(typeof value.snapshotFromTaskId === "string" ? { snapshotFromTaskId: value.snapshotFromTaskId } : {}) };
}

function normalizeSourceSnapshot(value: unknown): NonNullable<NonNullable<Subagent["handoff"]>["sourceSnapshots"]> {
  if (!isRecord(value) || typeof value.subagentId !== "string" || !value.subagentId) return [];
  const receipt = normalizeParentSnapshot(value);
  if (!receipt) return [];
  return [{ ...receipt, subagentId: value.subagentId,
    ...(typeof value.checkpointId === "string" ? { checkpointId: value.checkpointId } : {}) }];
}

function isSnapshotDigest(value: unknown): value is `sha256:${string}` {
  return typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
}
