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
 * Event snapshots and bounded delivery-recovery decisions for the packaged
 * Windows BiomniBench L5 spec.
 *
 * Deliberately dependency-free so the event classification, single-repair
 * bound and repair timeout can be unit-tested under node:test without
 * Playwright or Electron.
 */

export const DECLARE_ARTIFACT_TOOL = "declare_artifact";
export const DELIVERY_REPAIR_TIMEOUT_ENV = "E2E_BIOMNI_REPAIR_TIMEOUT_MS";
/** Hard upper bound for the one bounded repair request, in milliseconds. */
export const MAX_DELIVERY_REPAIR_TIMEOUT_MS = 600_000;
export const DEFAULT_DELIVERY_REPAIR_TIMEOUT_MS = MAX_DELIVERY_REPAIR_TIMEOUT_MS;
export const MAX_DELIVERY_REPAIR_ATTEMPTS = 1;

export interface EventSnapshotRun {
  id: string;
}

export interface EventSnapshotChild {
  id: string;
}

export interface CollectEventSnapshotsOptions {
  prefix: string;
  runs: ReadonlyArray<EventSnapshotRun>;
  children: ReadonlyArray<EventSnapshotChild>;
  api: (path: string) => Promise<unknown>;
}

/**
 * Collect per-run and per-subagent event snapshots. A failed request is kept
 * as `{ error }` under the same key so diagnostics never lose the failure.
 */
export async function collectEventSnapshots({
  prefix,
  runs,
  children,
  api,
}: CollectEventSnapshotsOptions): Promise<Record<string, unknown>> {
  const eventSnapshots: Record<string, unknown> = {};
  for (const run of runs) {
    try {
      eventSnapshots[run.id] = await api(`${prefix}/runs/${run.id}/events`);
    } catch (error) {
      eventSnapshots[run.id] = { error: error instanceof Error ? error.message : String(error) };
    }
    for (const child of children) {
      const key = `${run.id}/subagent-${child.id}`;
      try {
        eventSnapshots[key] = await api(
          `${prefix}/runs/${run.id}/streams/${encodeURIComponent(`subagent-${child.id}`)}/events`,
        );
      } catch (error) {
        eventSnapshots[key] = { error: error instanceof Error ? error.message : String(error) };
      }
    }
  }
  return eventSnapshots;
}

export type DeclareArtifactCallOutcome =
  | "completed"
  | "running"
  | "tool-unavailable"
  | "permission-denied"
  | "tool-error";

export type DeclareArtifactClassification =
  | "declared-without-required-files"
  | "model-non-invocation"
  | "tool-unavailable"
  | "permission-denied"
  | "tool-error";

export interface PermissionDenialRecord {
  action?: string;
  decision?: string;
  requestId?: string;
  resource?: string;
  state: string;
  summary?: string;
  toolCallId?: string;
  toolName?: string;
}

export interface DeclareArtifactFailedItem {
  code?: string;
  error?: string;
  path?: string;
}

export interface DeclareArtifactCall {
  details?: unknown;
  error?: string;
  failedItems?: DeclareArtifactFailedItem[];
  failedPaths?: string[];
  id: string;
  name: string;
  outcome: DeclareArtifactCallOutcome;
  output?: string;
  permissionDenied?: PermissionDenialRecord;
  status?: string;
  stream: string;
}

export interface DeclareArtifactDiagnostics {
  calls: DeclareArtifactCall[];
  classification: DeclareArtifactClassification;
  failures: DeclareArtifactCall[];
  invoked: boolean;
  permissionDenials: PermissionDenialRecord[];
  primaryFailure?: DeclareArtifactCall;
  snapshotErrors: Array<{ error: string; key: string }>;
  toolAvailable?: boolean;
}

interface MutableCall {
  details?: unknown;
  errorText?: string;
  id: string;
  name: string;
  order: number;
  outputText?: string;
  permissionDenied?: PermissionDenialRecord;
  status?: string;
  stream: string;
}

interface DetailsIssue {
  code?: string;
  disposition?: string;
  errorText?: string;
  message?: string;
  path?: string;
  phase?: string;
}

interface DetailsInfo {
  code?: string;
  disposition?: string;
  errorText?: string;
  hasError: boolean;
  issues: DetailsIssue[];
  message?: string;
  phase?: string;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const text = stringOf(value);
    if (text !== undefined) return text;
  }
  return undefined;
}

function unwrapEvent(record: unknown): Record<string, unknown> | undefined {
  const carrier = asObject(record);
  if (!carrier) return undefined;
  return asObject(carrier.event) ?? carrier;
}

const FAILURE_DISPOSITIONS = new Set(["validation_rejected", "permission_rejected", "outcome_unknown"]);

function failureDisposition(value: unknown): string | undefined {
  const disposition = firstString(value);
  return disposition !== undefined && FAILURE_DISPOSITIONS.has(disposition) ? disposition : undefined;
}

function readIssue(source: unknown, inheritedPath?: string, depth = 0): DetailsIssue | undefined {
  const object = asObject(source);
  if (!object) {
    const text = stringOf(source);
    if (!text) return undefined;
    return { ...(inheritedPath ? { path: inheritedPath } : {}), errorText: text };
  }
  if (depth > 3) return undefined;
  const path = firstString(object.path) ?? inheritedPath;
  const directCode = firstString(object.code);
  const directMessage = firstString(object.message);
  const directErrorText = typeof object.error === "string"
    ? stringOf(object.error)
    : typeof object.errorDetails === "string"
      ? stringOf(object.errorDetails)
      : typeof object.failure === "string"
        ? stringOf(object.failure)
        : undefined;
  const directPhase = firstString(object.phase);
  const directDisposition = failureDisposition(object.disposition);
  let nested: DetailsIssue | undefined;
  for (const candidateSource of [object.error, object.errorDetails, object.failure, object.cause]) {
    if (!candidateSource || typeof candidateSource !== "object") continue;
    const candidate = readIssue(candidateSource, path, depth + 1);
    if (candidate && (candidate.code || candidate.message || candidate.errorText
      || candidate.phase || candidate.disposition)) {
      nested = candidate;
      break;
    }
  }
  const code = directCode ?? nested?.code;
  const message = directMessage ?? nested?.message;
  const errorText = directErrorText ?? nested?.errorText;
  const phase = directPhase ?? nested?.phase;
  const disposition = directDisposition ?? nested?.disposition;
  if (!code && !message && !errorText && !phase && !disposition) return undefined;
  return {
    ...(code ? { code } : {}),
    ...(disposition ? { disposition } : {}),
    ...(errorText ? { errorText } : {}),
    ...(message ? { message } : {}),
    ...(path ? { path } : {}),
    ...(phase ? { phase } : {}),
  };
}

function analyzeDetails(details: unknown): DetailsInfo {
  const object = asObject(details);
  if (!object) {
    const text = stringOf(details);
    return { hasError: false, issues: [], ...(text ? { errorText: text } : {}) };
  }
  const topIssue = readIssue(object);
  const issues: DetailsIssue[] = [];
  if (Array.isArray(object.artifacts)) {
    for (const entry of object.artifacts) {
      const item = asObject(entry);
      if (!item) continue;
      const explicitFailure = item.ok === false || firstString(item.status) === "failed";
      const issue = readIssue(item);
      const hasFailureField = item.error !== undefined || item.errorDetails !== undefined
        || item.failure !== undefined || item.code !== undefined || item.message !== undefined;
      if (explicitFailure || (item.ok !== true && (issue !== undefined || hasFailureField))) {
        const path = firstString(item.path) ?? issue?.path;
        issues.push(issue ?? {
          ...(path ? { path } : {}),
          message: "declare_artifact batch item failed",
        });
      }
    }
  }
  const errorFieldPresent = object.error !== undefined && object.error !== null
    && object.error !== false && object.error !== "";
  return {
    ...(topIssue?.code ? { code: topIssue.code } : {}),
    ...(topIssue?.disposition ? { disposition: topIssue.disposition } : {}),
    ...(topIssue?.errorText ? { errorText: topIssue.errorText } : {}),
    hasError: object.ok === false || errorFieldPresent || topIssue !== undefined || issues.length > 0,
    issues,
    ...(topIssue?.message ? { message: topIssue.message } : {}),
    ...(topIssue?.phase ? { phase: topIssue.phase } : {}),
  };
}

const UNAVAILABLE_CODES = new Set([
  "DEFERRED_TOOL_NOT_PROMOTED",
  "RETIRED_TOOL",
  "TOOL_NOT_AVAILABLE",
  "TOOL_NOT_FOUND",
  "TOOL_UNAVAILABLE",
  "UNKNOWN_TOOL",
]);

const UNAVAILABLE_PATTERN = new RegExp(
  [
    "unknown tool",
    "tool not found",
    "no such tool",
    "not available under the current run capability policy",
    "tool ['\"`]?declare_artifact['\"`]? is not available",
    "declare_artifact (?:is )?(?:not available|unavailable|not offered)",
  ].join("|"),
  "iu",
);

const PERMISSION_DENIED_PATTERN = /denied by (?:the )?user|user (?:has )?denied|user denied|permission (?:request )?(?:was )?denied|approval denied|the user declined/iu;

function issueList(details: DetailsInfo): DetailsIssue[] {
  const top: DetailsIssue | undefined = details.code || details.message || details.errorText
    || details.phase || details.disposition
    ? {
      ...(details.code ? { code: details.code } : {}),
      ...(details.disposition ? { disposition: details.disposition } : {}),
      ...(details.errorText ? { errorText: details.errorText } : {}),
      ...(details.message ? { message: details.message } : {}),
      ...(details.phase ? { phase: details.phase } : {}),
    }
    : undefined;
  return top ? [top, ...details.issues] : details.issues;
}

function isUnavailable(details: DetailsInfo, text: string | undefined): boolean {
  const issues = issueList(details);
  if (issues.some(issue => issue.code !== undefined && UNAVAILABLE_CODES.has(issue.code))) return true;
  const haystack = [
    details.message,
    details.errorText,
    text,
    ...issues.flatMap(issue => [issue.message, issue.errorText, issue.code]),
  ].filter(Boolean).join("\n");
  return UNAVAILABLE_PATTERN.test(haystack);
}

function isPermissionDenied(details: DetailsInfo, text: string | undefined): boolean {
  const issues = issueList(details);
  if (issues.some(issue => issue.code === "PERMISSION_DENIED" || issue.phase === "permission"
    || issue.disposition === "permission_rejected")) {
    return true;
  }
  return PERMISSION_DENIED_PATTERN.test([
    details.message,
    details.errorText,
    text,
    ...issues.flatMap(issue => [issue.message, issue.errorText]),
  ].filter(Boolean).join("\n"));
}

function permissionDenialRecord(request: Record<string, unknown>): PermissionDenialRecord | undefined {
  const state = firstString(request.state);
  const decision = firstString(request.decision);
  if (state !== "denied" && decision !== "denied") return undefined;
  const description = asObject(request.description);
  const toolCallId = firstString(request.toolCallId);
  const toolName = firstString(description?.toolName, request.toolName);
  const record: PermissionDenialRecord = {
    ...(firstString(request.action) ? { action: firstString(request.action) } : {}),
    ...(decision ? { decision } : {}),
    ...(firstString(request.id) ? { requestId: firstString(request.id) } : {}),
    ...(firstString(request.resource) ? { resource: firstString(request.resource) } : {}),
    state: state ?? decision ?? "denied",
    ...(firstString(request.summary) ? { summary: firstString(request.summary) } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    ...(toolName ? { toolName } : {}),
  };
  return record;
}

function callKey(stream: string, id: string): string {
  return `${stream}\u0000${id}`;
}

function updateCall(calls: Map<string, MutableCall>, next: MutableCall): void {
  const key = callKey(next.stream, next.id);
  const existing = calls.get(key);
  if (!existing) {
    calls.set(key, next);
    return;
  }
  // A completed/failed record replaces a running snapshot, while details and
  // output from an earlier record remain evidence when the later one omits them.
  const nextIsTerminal = next.status !== "running";
  calls.set(key, {
    ...existing,
    ...(next.details !== undefined ? { details: next.details } : {}),
    ...(next.errorText !== undefined ? { errorText: next.errorText } : {}),
    ...(next.outputText !== undefined ? { outputText: next.outputText } : {}),
    ...(next.permissionDenied !== undefined ? { permissionDenied: next.permissionDenied } : {}),
    ...(next.status !== undefined && (nextIsTerminal || existing.status === undefined)
      ? { status: next.status }
      : {}),
  });
}

/**
 * Extract declare_artifact executions from main-run and subagent event streams
 * and classify whether the tool was unavailable, failed, was permission-denied
 * or was simply never invoked by the model.
 */
export function analyzeDeclareArtifactEvents(
  eventSnapshots: Record<string, unknown> | ReadonlyArray<unknown> | null | undefined,
): DeclareArtifactDiagnostics {
  const calls = new Map<string, MutableCall>();
  const denials: PermissionDenialRecord[] = [];
  const relevantDenials: PermissionDenialRecord[] = [];
  const snapshotErrors: Array<{ error: string; key: string }> = [];
  const snapshots: Record<string, unknown> = Array.isArray(eventSnapshots)
    ? { main: eventSnapshots }
    : eventSnapshots && typeof eventSnapshots === "object"
      ? eventSnapshots as Record<string, unknown>
      : {};
  let order = 0;

  for (const [key, value] of Object.entries(snapshots)) {
    if (!Array.isArray(value)) {
      const object = asObject(value);
      const error = firstString(object?.error);
      if (error) snapshotErrors.push({ error, key });
      continue;
    }
    for (const record of value) {
      const event = unwrapEvent(record);
      if (!event) continue;
      const type = firstString(event.type);
      if (type === "permission.resolved") {
        const request = asObject(event.request);
        if (!request) continue;
        const denial = permissionDenialRecord(request);
        if (denial) denials.push(denial);
        continue;
      }
      if (type === "tool.started" || type === "tool.completed") {
        const trace = asObject(event.trace);
        if (!trace || trace.name !== DECLARE_ARTIFACT_TOOL) continue;
        const id = firstString(trace.id) ?? `main-${order}`;
        const status = firstString(trace.status) ?? (type === "tool.started" ? "running" : "completed");
        updateCall(calls, {
          ...(trace.details !== undefined ? { details: trace.details } : {}),
          id,
          name: DECLARE_ARTIFACT_TOOL,
          order: order++,
          outputText: firstString(trace.output, trace.preview, trace.summary),
          status,
          stream: key,
        });
        continue;
      }
      if (type === "subagent.step") {
        const step = asObject(event.step);
        if (!step || step.kind !== "tool" || step.toolName !== DECLARE_ARTIFACT_TOOL) continue;
        const id = firstString(step.toolCallId, step.id) ?? `subagent-${order}`;
        const status = firstString(step.status) ?? "completed";
        updateCall(calls, {
          ...(step.details !== undefined ? { details: step.details } : {}),
          id,
          name: DECLARE_ARTIFACT_TOOL,
          order: order++,
          outputText: status === "running" ? undefined : firstString(step.content, step.progress),
          status,
          stream: key,
        });
      }
    }
  }

  const mutableCalls = [...calls.values()].sort((left, right) => left.order - right.order);
  for (const denial of denials) {
    if (denial.toolName && denial.toolName !== DECLARE_ARTIFACT_TOOL) continue;
    const matches = mutableCalls.filter(call =>
      (denial.toolCallId !== undefined && call.id === denial.toolCallId)
      || (denial.toolCallId === undefined && denial.toolName === DECLARE_ARTIFACT_TOOL));
    if (matches.length) {
      for (const call of matches) call.permissionDenied = denial;
      relevantDenials.push(denial);
      continue;
    }
    if (denial.toolName === DECLARE_ARTIFACT_TOOL || denial.toolCallId) {
      const text = [denial.summary, denial.resource].filter(Boolean).join(" ");
      if (denial.toolName === DECLARE_ARTIFACT_TOOL || /declare_artifact/u.test(text)) {
        mutableCalls.push({
          id: denial.toolCallId ?? `permission-${order++}`,
          name: DECLARE_ARTIFACT_TOOL,
          order: order++,
          permissionDenied: denial,
          status: "failed",
          stream: "permission.resolved",
        });
        relevantDenials.push(denial);
      }
    }
  }
  mutableCalls.sort((left, right) => left.order - right.order);

  const analyzed: DeclareArtifactCall[] = mutableCalls.map((call) => {
    const details = analyzeDetails(call.details);
    const text = firstString(details.message, details.errorText, call.outputText, call.errorText);
    const unavailable = isUnavailable(details, text);
    const permission = call.permissionDenied !== undefined || isPermissionDenied(details, text);
    const failed = call.status === "failed" || details.hasError || unavailable || permission
      || details.disposition === "validation_rejected" || details.disposition === "permission_rejected"
      || details.disposition === "outcome_unknown";
    let outcome: DeclareArtifactCallOutcome;
    if (unavailable) outcome = "tool-unavailable";
    else if (permission) outcome = "permission-denied";
    else if (failed) outcome = "tool-error";
    else if (call.status === "running") outcome = "running";
    else outcome = "completed";
    const denial = call.permissionDenied;
    const fallbackPermission = denial
      ? firstString(denial.summary, denial.resource, denial.action, denial.state)
      : undefined;
    const failedItems: DeclareArtifactFailedItem[] = details.issues.map((issue) => {
      const errorText = firstString(issue.message, issue.errorText, issue.code);
      return {
        ...(issue.code ? { code: issue.code } : {}),
        ...(errorText ? { error: errorText } : {}),
        ...(issue.path ? { path: issue.path } : {}),
      };
    });
    const failedPaths = [...new Set(failedItems
      .map(item => item.path)
      .filter((path): path is string => typeof path === "string" && path.length > 0))];
    const failedItemText = details.issues.map((issue) => {
      const errorText = firstString(issue.message, issue.errorText, issue.code, "declare_artifact item failed");
      return issue.path ? `${issue.path}: ${errorText}` : errorText;
    }).join("; ");
    const error = outcome === "completed" || outcome === "running"
      ? undefined
      : firstString(
        failedItemText,
        details.message,
        details.errorText,
        text,
        fallbackPermission,
        details.code,
        outcome,
      );
    return {
      ...(call.details !== undefined ? { details: call.details } : {}),
      ...(error ? { error } : {}),
      ...(failedItems.length ? { failedItems } : {}),
      ...(failedPaths.length ? { failedPaths } : {}),
      id: call.id,
      name: call.name,
      outcome,
      ...(call.outputText !== undefined ? { output: call.outputText } : {}),
      ...(denial ? { permissionDenied: denial } : {}),
      ...(call.status !== undefined ? { status: call.status } : {}),
      stream: call.stream,
    };
  });

  const failures = analyzed.filter(call =>
    call.outcome === "tool-unavailable" || call.outcome === "permission-denied" || call.outcome === "tool-error");
  const primaryFailure = failures[0];
  const classification: DeclareArtifactClassification = primaryFailure
    ? primaryFailure.outcome as Exclude<DeclareArtifactCallOutcome, "completed" | "running">
    : analyzed.length > 0
      ? "declared-without-required-files"
      : "model-non-invocation";
  const hasUnavailable = analyzed.some(call => call.outcome === "tool-unavailable");
  const observedAvailable = analyzed.some(call =>
    call.outcome === "completed" || call.outcome === "tool-error" || call.outcome === "permission-denied");
  const toolAvailable = hasUnavailable ? false : observedAvailable ? true : undefined;
  return {
    calls: analyzed,
    classification,
    failures,
    invoked: analyzed.length > 0,
    permissionDenials: relevantDenials,
    ...(primaryFailure ? { primaryFailure } : {}),
    snapshotErrors,
    ...(toolAvailable !== undefined ? { toolAvailable } : {}),
  };
}

export function resolveDeliveryRepairTimeoutMs(
  value: string | number | undefined = undefined,
  fallback: number = DEFAULT_DELIVERY_REPAIR_TIMEOUT_MS,
): number {
  const fallbackValue = Number.isFinite(fallback) && fallback > 0
    ? Math.min(Math.trunc(fallback), MAX_DELIVERY_REPAIR_TIMEOUT_MS)
    : DEFAULT_DELIVERY_REPAIR_TIMEOUT_MS;
  const parsed = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim().length > 0
      ? Number(value)
      : Number.NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) return fallbackValue;
  return Math.min(Math.trunc(parsed), MAX_DELIVERY_REPAIR_TIMEOUT_MS);
}

export function buildArtifactRepairPrompt(missing: ReadonlyArray<string>): string {
  const names = [...new Set(missing.filter(name => typeof name === "string" && name.length > 0))];
  if (!names.length) return "All required artifacts are already declared.";
  const instructions = names
    .map(name => `- publish "${name}" with declare_artifact using path "${name}" and exact logical name "${name}"`)
    .join("\n");
  return `The previous run ended without declaring these required artifacts: ${names.join(", ")}.\n`
    + "Do not redo already completed analysis. Ensure every missing file exists and is non-empty in the workspace, then declare it:\n"
    + `${instructions}\n`
    + "Finish only after every missing required artifact has been declared.";
}

export interface DecideDeliveryRecoveryOptions {
  diagnostics: DeclareArtifactDiagnostics;
  maxRepairAttempts?: number;
  missing: ReadonlyArray<string>;
  repairAttempts?: number;
}

export interface DeliveryRecoveryDecision {
  action: "delivered" | "repair" | "fail";
  attempt?: number;
  call?: DeclareArtifactCall;
  exhausted?: boolean;
  prompt?: string;
  reason: string;
}

/**
 * Decide between an immediate evidence-cited failure and at most one bounded
 * repair request. Missing artifacts are never accepted without declaration.
 */
export function decideDeliveryRecovery({
  diagnostics,
  maxRepairAttempts = MAX_DELIVERY_REPAIR_ATTEMPTS,
  missing,
  repairAttempts = 0,
}: DecideDeliveryRecoveryOptions): DeliveryRecoveryDecision {
  if (!missing.length) {
    return { action: "delivered", reason: "All required artifacts were declared" };
  }
  if (diagnostics.primaryFailure) {
    const call = diagnostics.primaryFailure;
    return {
      action: "fail",
      call,
      reason: `declare_artifact ${call.outcome} at call ${call.id} (${call.name}): ${call.error ?? "no error detail"}`,
    };
  }
  if (repairAttempts >= maxRepairAttempts) {
    return {
      action: "fail",
      exhausted: true,
      reason: `required artifacts are still missing after ${repairAttempts} bounded repair request(s): ${missing.join(", ")}`,
    };
  }
  const attempt = repairAttempts + 1;
  const reason = diagnostics.invoked
    ? `declare_artifact completed without declaring the required artifacts (${missing.join(", ")}); sending one bounded repair request`
    : `declare_artifact was not invoked (${missing.join(", ")} missing); sending one bounded repair request`;
  return {
    action: "repair",
    attempt,
    prompt: buildArtifactRepairPrompt(missing),
    reason,
  };
}

export interface RepairRequestOptions {
  content: string;
  fetchImpl?: typeof fetch;
  headers: Record<string, string>;
  timeoutMs: number;
  url: string;
}

export interface RepairRequestResult {
  error?: string;
  ok: boolean;
  runId?: string;
  status?: number;
  timedOut?: boolean;
}

/**
 * POST at most one repair message with a hard timeout. The server attaches the
 * new run id to the response headers and continues the run even when this
 * client stops reading the event stream.
 */
export async function postBoundedRepairMessage({
  content,
  fetchImpl = globalThis.fetch,
  headers,
  timeoutMs,
  url,
}: RepairRequestOptions): Promise<RepairRequestResult> {
  if (typeof fetchImpl !== "function") {
    return { error: "A fetch implementation is required for the repair request", ok: false };
  }
  const boundedTimeout = resolveDeliveryRepairTimeoutMs(timeoutMs);
  const controller = new AbortController();
  let timedOut = false;
  const timeoutError = new Error(`Repair request timed out after ${boundedTimeout}ms`);
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(timeoutError);
  }, boundedTimeout);
  try {
    const response = await fetchImpl(url, {
      body: JSON.stringify({ content }),
      headers: { "content-type": "application/json", ...headers },
      method: "POST",
      signal: controller.signal,
    });
    const runId = response.headers.get("x-sciencediscovery-run-id") ?? undefined;
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      return {
        ...(runId ? { runId } : {}),
        error: `Repair request failed: HTTP ${response.status}${text ? `: ${text.slice(0, 500)}` : ""}`,
        ok: false,
        status: response.status,
      };
    }
    if (response.body) await response.body.cancel().catch(() => undefined);
    return { ok: true, ...(runId ? { runId } : {}), status: response.status };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...(timedOut ? { timedOut: true } : {}),
      error: timedOut ? timeoutError.message : message,
      ok: false,
    };
  } finally {
    clearTimeout(timer);
  }
}
