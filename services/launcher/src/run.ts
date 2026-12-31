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
 * `ScienceDiscovery run`: drive an agent run via a running `serve`, as the
 * command-line twin of the Desktop client. Connects to the control plane the browser
 * uses, so behavior stays identical (zero backend customization).
 *
 * Output:
 *  - text mode (default when stdout is a TTY, or selected with --output text):
 *    answer text streams to stdout, status and progress go to stderr.
 *    Redirecting stdout requires --auto-approve because it is non-interactive.
 *  - jsonl mode (default when stdout is piped or redirected): every event is
 *    one JSON line on stdout, including errors (mapped from the backend's
 *    `run.failed`). Downstream `jq` never sees a non-JSON line.
 */
import { createInterface } from "node:readline/promises";

import { AUTH_TOKEN_FILE, resolveBootstrapToken } from "./bootstrap-tokens.js";
import type { RunSettings, ThinkingSwitch } from "./cli-options.js";
import {
  ApiRequestError,
  ControlPlaneClient,
  isTerminalRunStatus,
  type RunStreamEvent,
  type SessionRun,
  type SessionThinkingControls,
} from "./control-plane-client.js";
import { type LocalApiPayload, type LocalService, startLocalApi } from "./local-service.js";
import type { ServeSettings } from "./serve.js";

export interface RunContext {
  settings: ServeSettings;
  runSettings: RunSettings;
  baseEnv: NodeJS.ProcessEnv;
  /** The runtime payload, when the launcher resolved one. `--serve` starts the API out of it. */
  payload?: LocalApiPayload;
}

export interface RunResult {
  exitCode: number;
}

/** How long `run` waits for the backend to report a terminal status after asking it to cancel. The API itself waits at most 3s for executions to stop. */
export const CANCEL_CONFIRM_TIMEOUT_MS = 10_000;

export interface CancellationOutcome {
  /** The backend reported a terminal status, so no further model request can be made for this Run. */
  confirmed: boolean;
  /** The terminal status the backend reported, or the last one seen when `confirmed` is false. */
  finalStatus: string | null;
  /** Why the wait was abandoned, when it was. */
  reason?: string;
}

/**
 * Ask the backend to cancel and wait until it confirms the Run has stopped.
 *
 * `POST /cancel` is only a request: it answers 202 while the Run is still
 * `running`, and the CLI has already dropped its event stream by the time it
 * cancels, so the `run.cancelled` event never arrives. Polling the Run until it
 * is terminal is the one signal the caller can rely on.
 */
export async function confirmCancellation(
  client: Pick<ControlPlaneClient, "cancelRun" | "waitForTerminalRun">,
  sessionId: string,
  runId: string,
  { timeoutMs = CANCEL_CONFIRM_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<CancellationOutcome> {
  // One budget for the whole confirmation: whatever the cancel request leaves
  // over is all the polling gets, so a slow-but-answering cancel cannot push
  // the total to twice `timeoutMs`.
  const deadline = Date.now() + timeoutMs;
  try {
    const acknowledged = await client.cancelRun(sessionId, runId, { requestTimeoutMs: timeoutMs });
    const status = typeof acknowledged?.status === "string" ? acknowledged.status : null;
    if (status !== null && isTerminalRunStatus(status)) return { confirmed: true, finalStatus: status };
    const remaining = Math.max(0, deadline - Date.now());
    const terminal = await client.waitForTerminalRun(sessionId, runId, { timeoutMs: remaining });
    return { confirmed: true, finalStatus: terminal.status };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { confirmed: false, finalStatus: null, reason: message };
  }
}

interface ResolvedInput {
  content: string;
  references?: unknown[];
  modelId?: string;
  enabledSkillIds?: string[];
  enabledConnectorIds?: string[];
  approvalMode?: string;
  reviewMode?: string;
  sessionId?: string;
  projectId?: string;
  /** `modelCallPolicy` from a JSON input object; a CLI flag overrides it. */
  modelCallPolicy?: Record<string, unknown>;
  /** Per-run main-Agent limits carried in a JSON input object (#3168). */
  agentLimits?: Record<string, unknown>;
}

async function readRawInput(runSettings: RunSettings): Promise<string> {
  if (runSettings.stdin) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  }
  if (runSettings.input !== undefined) return runSettings.input;
  if (runSettings.positional !== undefined) return runSettings.positional;
  return "";
}

async function resolveInput(runSettings: RunSettings): Promise<ResolvedInput> {
  const raw = await readRawInput(runSettings);
  if (!raw) return { content: "" };
  const trimmed = raw.trim();
  // 合法 JSON → 完整输入;否则整串当问题正文
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Partial<ResolvedInput>;
      if (typeof parsed.content === "string") return { ...parsed, content: parsed.content };
    } catch {
      // 不是合法 JSON,fallback 当正文
    }
  }
  return { content: raw };
}

function splitList(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  const items = value.split(",").map((s) => s.trim()).filter(Boolean);
  return items.length ? items : undefined;
}

/** Per-run inference endpoint override (Issue #3167). CLI flags win over the
 *  `SCIENCE_DISCOVERY_INFERENCE_*` environment variables; an empty/absent set
 *  returns undefined so the run keeps the session model's endpoint. */
export function buildInferenceOverride(
  runSettings: Pick<RunSettings, "inferenceUrl" | "inferenceModel" | "inferenceToken">,
  env: NodeJS.ProcessEnv,
): { baseUrl: string; model?: string; apiToken?: string } | undefined {
  const baseUrl = (runSettings.inferenceUrl ?? env.SCIENCE_DISCOVERY_INFERENCE_URL ?? "").trim();
  if (!baseUrl) return undefined;
  const model = (runSettings.inferenceModel ?? env.SCIENCE_DISCOVERY_INFERENCE_MODEL ?? "").trim() || undefined;
  const apiToken = (runSettings.inferenceToken ?? env.SCIENCE_DISCOVERY_INFERENCE_TOKEN ?? "").trim() || undefined;
  return { baseUrl, ...(model ? { model } : {}), ...(apiToken ? { apiToken } : {}) };
}

/** Assemble the per-run main-Agent limits from the CLI flags (#3168). */
export function buildAgentLimits(
  runSettings: Pick<RunSettings, "maxTurns" | "allowedTools" | "noSubagents" | "noHumanInput" | "stdin">,
  input: Pick<ResolvedInput, "agentLimits">,
): Record<string, unknown> | undefined {
  const limits: Record<string, unknown> = {};
  if (runSettings.maxTurns !== undefined) limits.maxModelTurns = runSettings.maxTurns;
  const tools = splitList(runSettings.allowedTools);
  if (tools) limits.allowedToolNames = tools;
  if (runSettings.noSubagents) limits.disableSubagents = true;
  if (runSettings.noHumanInput) limits.disableHumanInput = true;
  // JSON input may carry agentLimits too; the explicit flags win.
  const fromInput = input.agentLimits;
  if (fromInput && typeof fromInput === "object" && !Array.isArray(fromInput)) {
    for (const key of ["maxModelTurns", "allowedToolNames", "disableSubagents", "disableHumanInput"] as const) {
      if (limits[key] === undefined && fromInput[key] !== undefined) limits[key] = fromInput[key];
    }
  }
  return Object.keys(limits).length ? limits : undefined;
}

function buildSessionBody(input: ResolvedInput, approvalMode: string, runSettings: RunSettings): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const modelId = runSettings.modelId ?? input.modelId;
  if (modelId) body.modelId = modelId;
  const settingsOverrides: Record<string, unknown> = {};
  if (modelId) settingsOverrides.modelId = modelId;
  const skills = splitList(runSettings.skills) ?? input.enabledSkillIds;
  if (skills) settingsOverrides.enabledSkillIds = skills;
  const connectors = splitList(runSettings.connectors) ?? input.enabledConnectorIds;
  if (connectors) settingsOverrides.enabledConnectorIds = connectors;
  if (Object.keys(settingsOverrides).length) body.settingsOverrides = settingsOverrides;
  body.approvalMode = approvalMode;
  const review = runSettings.review ?? input.reviewMode;
  if (review) body.reviewMode = review;
  return body;
}

function buildSettingsOverrides(runSettings: RunSettings, input: ResolvedInput): Record<string, unknown> {
  const overrides: Record<string, unknown> = {};
  const modelId = runSettings.modelId ?? input.modelId;
  if (modelId) overrides.modelId = modelId;
  const skills = splitList(runSettings.skills) ?? input.enabledSkillIds;
  if (skills) overrides.enabledSkillIds = skills;
  const connectors = splitList(runSettings.connectors) ?? input.enabledConnectorIds;
  if (connectors) overrides.enabledConnectorIds = connectors;
  return overrides;
}

/** The Project a `run` without `--project` puts its Session in. */
const CLI_PROJECT_NAME = "cli";
const THINKING_MODE: Record<ThinkingSwitch, string> = { auto: "auto", off: "disabled", on: "enabled" };
const THINKING_SWITCH: Record<string, ThinkingSwitch> = { auto: "auto", disabled: "off", enabled: "on" };

/**
 * Why the session's model cannot honor `--thinking`/`--effort`, or undefined
 * when it can. The accepted choices are the composer's for the same model, so
 * a value is refused here instead of being narrowed silently by the server.
 */
export function thinkingRefusal(
  controls: SessionThinkingControls,
  { effort, thinking }: Pick<RunSettings, "effort" | "thinking">,
): string | undefined {
  if (!controls.modelId) return "--thinking and --effort need a model; choose one with --model";
  const model = `Model "${controls.modelName ?? controls.modelId}"`;
  if (!controls.supported) return `${model} has no thinking control, so --thinking and --effort cannot be applied`;
  const requested = effort ? "on" : thinking!;
  if (!controls.modes.includes(THINKING_MODE[requested])) {
    const accepted = controls.modes.map((mode) => THINKING_SWITCH[mode] ?? mode).join(", ");
    return `${model} does not accept --thinking ${requested}${effort ? ` (implied by --effort)` : ""}; it accepts ${accepted}`;
  }
  if (effort && !controls.efforts.length) return `${model} has no effort levels; use --thinking on instead of --effort`;
  if (effort && !controls.efforts.includes(effort)) {
    return `${model} does not accept --effort ${effort}; it accepts ${controls.efforts.join(", ")}`;
  }
  return undefined;
}

/** The session change `--thinking`/`--effort` make; an effort turns thinking on, as in the composer. */
export function thinkingChanges({ effort, thinking }: Pick<RunSettings, "effort" | "thinking">): Record<string, string> {
  return effort ? { thinkingEffort: effort, thinkingMode: "enabled" } : { thinkingMode: THINKING_MODE[thinking!] };
}

function emitJsonlError(payload: { message: string; code?: string; runId?: string; sessionId?: string; [field: string]: unknown }): void {
  process.stdout.write(JSON.stringify({ type: "error", ...payload }) + "\n");
}

export async function runCommand(context: RunContext, log: (message: string) => void): Promise<RunResult> {
  const { settings, runSettings, baseEnv, payload } = context;

  // 1. 解析输入
  const input = await resolveInput(runSettings);
  if (!input.content || input.content.trim() === "") {
    throw new Error("run requires a problem text. Provide it as a positional argument, --content, or --stdin.");
  }

  // 2. token + baseUrl
  const token = runSettings.token
    || resolveBootstrapToken(settings.dataDir, AUTH_TOKEN_FILE, baseEnv.SCIENCE_AGENT_AUTH_TOKEN).token;
  const host = settings.host === "0.0.0.0" ? "127.0.0.1" : settings.host;
  const baseUrl = `http://${host}:${settings.port}`;

  // 3. 输出模式 + 交互性
  const isTty = Boolean(process.stdout.isTTY);
  const outputMode = runSettings.output ?? (isTty ? "text" : "jsonl");
  const autoApprove =
    runSettings.autoApprove || runSettings.approval === "always_allow" || input.approvalMode === "always_allow";
  const approvalMode = autoApprove
    ? "always_allow"
    : (runSettings.approval ?? input.approvalMode ?? "ask_for_dangerous");
  const interactive = isTty && !autoApprove;

  // 非交互式 + 无 auto-approve 拒启. `--no-human-input` means the run never
  // waits on a person (permission prompts are auto-denied), so it needs no
  // approval flag to run non-interactively (#3168).
  if (!interactive && !autoApprove && !runSettings.noHumanInput) {
    const msg = "run in non-interactive mode requires --auto-approve (or --approval always_allow); otherwise the task would block on a permission prompt with no one to answer it.";
    if (outputMode === "text") process.stderr.write(`${msg}\n`);
    else emitJsonlError({ message: msg, code: "NON_INTERACTIVE_NO_AUTO_APPROVE" });
    return { exitCode: 1 };
  }

  const client = new ControlPlaneClient({ baseUrl, token });

  // 4. 探活。--serve: nothing listening is not an error but a request to start
  // the control API here and stop it on the way out.
  //
  // The local service, once started, is stopped on every exit path: everything
  // below runs inside the try/finally that owns `stopLocalService`. Signals
  // are handled for the whole lifetime of that block too, so a Ctrl-C or
  // SIGTERM during startup, session setup, confirmation or the final summary
  // still stops the child API instead of orphaning it.
  let localService: LocalService | undefined;
  const stopLocalService = async (): Promise<void> => {
    await localService?.stop();
    localService = undefined;
  };
  // Until a Run exists a signal has nothing to cancel. The handler aborts the
  // setup request in flight and records the interrupt; the setup code returns,
  // the finally stops the API, and the exit code is the shell's for a signal.
  let interrupted = false;
  let signalExitCode = 0;
  const setupAbort = new AbortController();
  const onEarlySignal = (exitCode: number) => (): void => {
    interrupted = true;
    signalExitCode = exitCode;
    setupAbort.abort();
  };
  // jsonl callers get one error line like any other failure, so they can tell an
  // interrupt from a setup error without parsing stderr. When the interrupt
  // landed after a Run had been created, the line carries the same stop fields
  // as a `result` record, because the CLI asks the backend to cancel first.
  const reportInterrupted = (stop?: CancellationOutcome): void => {
    if (outputMode === "text") {
      process.stderr.write(stop
        ? `[run] interrupted; ${stop.confirmed ? `the backend reports ${stop.finalStatus}` : `the backend did not confirm the stop${stop.reason ? ` (${stop.reason})` : ""}`}\n`
        : "[run] interrupted\n");
      return;
    }
    emitJsonlError({
      message: "run interrupted",
      code: "INTERRUPTED",
      ...(stop ? { stopConfirmed: stop.confirmed, finalStatus: stop.finalStatus, ...(stop.reason ? { stopConfirmReason: stop.reason } : {}) } : {}),
    });
  };
  const onEarlySigInt = onEarlySignal(130);
  const onEarlySigTerm = onEarlySignal(143);
  // Swapped for the Run-aware handler once a Run exists; `finally` removes
  // whichever is installed.
  let runSignalHandler: (() => void) | undefined;
  if (runSettings.serve) {
    process.on("SIGINT", onEarlySigInt);
    process.on("SIGTERM", onEarlySigTerm);
  }
  try {
  if (!(await client.health({ signal: setupAbort.signal })) && runSettings.serve) {
    // The probe answers false when a signal cut it short; nothing is started then.
    if (interrupted) {
      reportInterrupted();
      return { exitCode: signalExitCode };
    }
    try {
      localService = await startLocalApi(settings, baseEnv, token, (message) => log(`[serve] ${message}`), payload, { signal: setupAbort.signal });
      // A signal while the API is still booting must not wait out the whole
      // health budget: the finally stops the child as soon as this returns.
      await Promise.race([
        localService.ready,
        new Promise<never>((_, reject) => {
          // `abort` does not fire for a signal that was already aborted.
          if (setupAbort.signal.aborted) return reject(new Error("interrupted"));
          setupAbort.signal.addEventListener("abort", () => reject(new Error("interrupted")), { once: true });
        }),
      ]);
    } catch (error) {
      if (interrupted) {
        reportInterrupted();
        return { exitCode: signalExitCode };
      }
      const msg = `--serve could not start the local service at ${baseUrl}: ${error instanceof Error ? error.message : String(error)}`;
      if (outputMode === "text") process.stderr.write(`${msg}\n`);
      else emitJsonlError({ message: msg, code: "LOCAL_SERVICE_START_FAILED" });
      return { exitCode: 1 };
    }
  }
  if (interrupted) {
    reportInterrupted();
    return { exitCode: signalExitCode };
  }
  const healthy = await client.health({ signal: setupAbort.signal });
  // The probe answers false when a signal cut it short; that is an interruption, not an unreachable service.
  if (interrupted) {
    reportInterrupted();
    return { exitCode: signalExitCode };
  }
  if (!healthy) {
    const hint = runSettings.serve
      ? `--serve started a local service but it did not answer at ${baseUrl}.`
      : `Could not reach ScienceDiscovery serve at ${baseUrl}. Start it with: ScienceDiscovery serve, or pass --serve to start one for this run.`;
    if (outputMode === "text") process.stderr.write(`${hint}\n`);
    else emitJsonlError({ message: hint, code: "ECONNREFUSED" });
    return { exitCode: 1 };
  }

  const explicitApproval = autoApprove || runSettings.approval || input.approvalMode;
  const approvalSummary = (runSettings.sessionId ?? input.sessionId) && !explicitApproval ? "preserve_session" : approvalMode;

  // 元信息行
  if (outputMode === "text") {
    log(`[run] serve=${baseUrl} approval=${approvalSummary} interactive=${interactive}`);
  } else {
    process.stdout.write(JSON.stringify({ type: "meta", baseUrl, approvalMode: approvalSummary, interactive }) + "\n");
  }

  // 5. 建/复用项目与会话
  // A signal during startup or health waiting has nothing to cancel; stop here
  // so the finally stops the API and the exit code reports the interrupt.
  if (interrupted) {
    reportInterrupted();
    return { exitCode: signalExitCode };
  }
  let projectId = runSettings.projectId ?? input.projectId;
  let sessionId = runSettings.sessionId ?? input.sessionId;
  let createdFirstSession = false;

  // A setup failure (a missing `--session`, a rejected payload) is reported
  // the same way a Run failure is, instead of escaping to the process-level
  // handler: the local API is stopped by the finally either way, but the
  // caller still gets one JSON error line and exit code 1.
  try {
    if (!projectId && !sessionId) {
      // A second `run` in the same install belongs where the first one did:
      // Project names are unique, so asking for "cli" again is a 409 rather than
      // a second column the user cannot tell from the first. Reusing it keeps
      // every CLI run in one 项目, with one 会话 per invocation.
      const existing = await client.listProjects(setupAbort.signal)
        .then((projects) => projects.find((project) => project.name === CLI_PROJECT_NAME))
        .catch(() => undefined);
      const existingId = existing?.id;
      if (typeof existingId === "string" && existingId !== "") {
        projectId = existingId;
      } else {
        const created = await client.createProject({ name: CLI_PROJECT_NAME }, setupAbort.signal);
        projectId = String(created.id ?? created.project?.id ?? "");
        sessionId = String(created.firstSession?.id ?? "");
        createdFirstSession = Boolean(sessionId);
      }
    }
    if (!sessionId && projectId) {
      const session = await client.createSession(projectId, buildSessionBody(input, approvalMode, runSettings), setupAbort.signal);
      sessionId = session.id;
    } else if (sessionId) {
      // 复用已有会话:分次写设置(approvalMode 必须单独 PATCH,后端既有约束)
      const overrides = buildSettingsOverrides(runSettings, input);
      if (Object.keys(overrides).length) {
        await client.replaceSessionSettings(sessionId, overrides, setupAbort.signal);
      }
      // A first Session created for this invocation must honor CLI intent, not saved defaults.
      if (createdFirstSession || explicitApproval) {
        await client.updateSession(sessionId, { approvalMode }, setupAbort.signal);
      }
      const review = runSettings.review ?? input.reviewMode;
      if (review) {
        await client.updateSession(sessionId, { reviewMode: review }, setupAbort.signal);
      }
    }
    if (!sessionId) throw new Error("internal: failed to resolve session");

    // Thinking is checked against the model the run will use (after --model was
    // applied) and only then saved on the session, like the other overrides.
    if (runSettings.effort || runSettings.thinking) {
      const refusal = thinkingRefusal(await client.getSessionThinkingControls(sessionId, setupAbort.signal), runSettings);
      if (refusal) {
        if (outputMode === "text") process.stderr.write(`${refusal}\n`);
        else emitJsonlError({ message: refusal, code: "THINKING_NOT_ACCEPTED", sessionId });
        return { exitCode: 1 };
      }
      await client.updateSession(sessionId, thinkingChanges(runSettings), setupAbort.signal);
    }
  } catch (error) {
    if (interrupted) {
      reportInterrupted();
      return { exitCode: signalExitCode };
    }
    const msg = error instanceof Error ? error.message : String(error);
    const code = error instanceof ApiRequestError ? (error.code ?? `API_${error.status}`) : "SETUP_ERROR";
    if (outputMode === "text") process.stderr.write(`[error] ${msg}\n`);
    else emitJsonlError({ message: msg, code, ...(sessionId ? { sessionId } : {}) });
    return { exitCode: 1 };
  }

  if (outputMode === "text") {
    log(`[run] project=${projectId ?? "—"} session=${sessionId}`);
  } else {
    process.stdout.write(JSON.stringify({ type: "session", sessionId, projectId: projectId ?? null }) + "\n");
  }

  // 6. 发任务
  // #3170: a CLI flag wins over the JSON input object; the API validates the
  // combined policy (unknown fields, retries out of range) and answers 400.
  const modelCallPolicy: Record<string, unknown> = { ...(input.modelCallPolicy ?? {}) };
  if (runSettings.noAuxiliaryCalls) modelCallPolicy.disableAuxiliaryCalls = true;
  if (runSettings.modelRetries !== undefined) modelCallPolicy.modelRequestRetries = runSettings.modelRetries;
  // Issue #3167: --inference-* (or SCIENCE_DISCOVERY_INFERENCE_*) builds a
  // per-run override. It travels in the run request only, so concurrent
  // samples can each target their own gateway path without touching Session
  // settings or the model catalog.
  const inferenceOverride = buildInferenceOverride(runSettings, baseEnv);
  // `createRun` is still part of setup: a signal while `POST /runs` is in
  // flight must abort the request (and the child API) instead of being
  // forgotten once the run handlers are swapped in below.
  let run: SessionRun;
  try {
    const agentLimits = buildAgentLimits(runSettings, input);
    run = await client.createRun(sessionId, {
      content: input.content,
      references: input.references ?? [],
      ...(Object.keys(modelCallPolicy).length ? { modelCallPolicy } : {}),
      ...(inferenceOverride ? { inferenceOverride } : {}),
      ...(agentLimits ? { agentLimits } : {}),
    }, setupAbort.signal);
  } catch (err) {
    if (interrupted) {
      reportInterrupted();
      return { exitCode: signalExitCode };
    }
    const msg = err instanceof Error ? err.message : String(err);
    const code = err instanceof ApiRequestError ? err.code : undefined;
    if (outputMode === "text") {
      process.stderr.write(`[error] ${msg}\n`);
    } else {
      emitJsonlError({ message: msg, code: code ?? "CREATE_RUN_ERROR", sessionId });
    }
    return { exitCode: 1 };
  }
  // The request may have completed just before the signal arrived; the early
  // handler is about to be swapped, so honour the interrupt here instead of
  // letting the run start and stream normally. The Run exists on the server
  // now: ask it to stop through the same bounded confirmation a Ctrl-C during
  // the stream uses, so it does not keep executing after this process exits
  // (the handlers are installed for `--serve` even when the API was already
  // listening and no child will be stopped).
  if (interrupted) {
    reportInterrupted(await confirmCancellation(client, sessionId, run.id));
    return { exitCode: signalExitCode };
  }
  if (outputMode === "text") {
    log(`[run] run=${run.id} status=${run.status}`);
  } else {
    process.stdout.write(JSON.stringify({ type: "run", runId: run.id, sessionId, status: run.status }) + "\n");
  }

  // 7. 接收事件流
  let exitCode = 0;
  let finalStatus = run.status;
  let sawTerminal = false;
  let lastSequence = 0;
  let finalError: string | undefined;
  let finalFiles: unknown[] | undefined;
  let finalMessageContent: string | undefined;
  // Why the run stopped and the main agent's last-turn reply, both read from
  // the terminal event. Declared here rather than imported from
  // `@sciencediscovery/schema`: the launcher is bundled on its own and must
  // not depend on the workspace packages (see `control-plane-client.ts`).
  let finalStopReason: string | undefined;
  let finalReplyText: string | undefined;
  const readStopFields = (event: Record<string, unknown>) => {
    if (typeof event.stopReason === "string") finalStopReason = event.stopReason;
    const reply = event.finalReply as { text?: unknown } | null | undefined;
    finalReplyText = reply && typeof reply.text === "string" ? reply.text : undefined;
  };
  /**
   * The `stopReason` for the `result` record. A run the CLI itself gave up on
   * is `timeout` whatever the backend last said. An older backend that sends
   * no `stopReason` is mapped from the status so the field is never empty.
   */
  const resolveStopReason = (): string => {
    if (timedOut) return "timeout";
    if (finalStopReason) return finalStopReason;
    return finalStatus === "completed" ? "completed" : finalStatus === "cancelled" ? "cancelled" : "failure";
  };
  let hasStreamedDelta = false;
  let timedOut = false;
  const abortController = new AbortController();
  // Set by whichever of the timeout / SIGINT handlers asks for the cancel; the
  // outcome is awaited after the stream loop so the `result` record can say
  // whether the backend really stopped the Run.
  let cancellation: Promise<CancellationOutcome> | undefined;
  const requestCancel = (): void => {
    abortController.abort();
    cancellation ??= confirmCancellation(client, sessionId!, run.id);
  };

  const timeoutTimer = runSettings.timeout
    ? setTimeout(() => {
        timedOut = true;
        requestCancel();
      }, runSettings.timeout)
    : undefined;

  // SIGINT/SIGTERM → cancel: 先本地置位 finalStatus,让汇总走 cancelled 分支(exit 130),
  // 否则 SSE 连接一断、后端 run.cancelled 事件收不到,会卡在初态导致 exitCode 0。
  // The early handlers installed before the local service started are swapped
  // for this one once a Run exists, and stay until the service has stopped, so
  // a signal during confirmation or the final summary is not lost either.
  const onSigInt = () => {
    finalStatus = "cancelled";
    requestCancel();
  };
  if (runSettings.serve) {
    process.off("SIGINT", onEarlySigInt);
    process.off("SIGTERM", onEarlySigTerm);
    process.on("SIGTERM", onSigInt);
  }
  process.on("SIGINT", onSigInt);
  runSignalHandler = onSigInt;

  // text 模式的权限交互(交互式才会走到这)
  const permissionPrompt = async (request: { id: string; [key: string]: unknown }): Promise<void> => {
    if (!interactive) return;
    const action = String(request.action ?? request.tool ?? "this action");
    const resource = String(request.resource ?? "");
    process.stderr.write(`\n[permission] ${action}${resource ? ` on ${resource}` : ""}\n`);
    process.stderr.write(`  1) allow once\n  2) allow and remember this session\n  3) deny\n`);
    let decision: "allow_once" | "allow_matching" | "deny" = "deny";
    try {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      rl.once("SIGINT", onSigInt);
      try {
        const answer = await rl.question("Choose [1-3]: ", { signal: abortController.signal });
        if (answer.trim() === "1") decision = "allow_once";
        else if (answer.trim() === "2") decision = "allow_matching";
        else decision = "deny";
      } finally {
        rl.off("SIGINT", onSigInt);
        rl.close();
      }
    } catch {
      // stdin 不可读(被管道占用等)→ 默认拒绝
    }
    if (!abortController.signal.aborted) await client.decidePermissionRequest(request.id, decision);
  };

  const handleEvent = (event: RunStreamEvent): void => {
    switch (event.type) {
      case "run.queued":
      case "run.started":
        if (outputMode === "text") log(`[status] ${event.type}`);
        else process.stdout.write(JSON.stringify(event) + "\n");
        break;
      case "run.status":
        if (outputMode === "text") {
          log(`[status] ${String(event.status)}${event.reason ? ` (${String(event.reason)})` : ""}`);
        } else {
          process.stdout.write(JSON.stringify(event) + "\n");
        }
        break;
      case "agent.phase":
        if (outputMode === "text") log(`[phase] ${String(event.phase)} turn ${Number(event.turn)}`);
        else process.stdout.write(JSON.stringify(event) + "\n");
        break;
      case "assistant.delta":
        if (outputMode === "text") {
          process.stdout.write(String(event.delta));
          hasStreamedDelta = true;
        } else {
          process.stdout.write(JSON.stringify(event) + "\n");
        }
        break;
      case "assistant.snapshot":
        // text 模式靠 delta 流式 + run.completed 兜底,这里不重复
        if (outputMode !== "text") process.stdout.write(JSON.stringify(event) + "\n");
        break;
      case "assistant.thinking.delta":
      case "assistant.thinking.snapshot":
      case "assistant.response.started":
      case "assistant.response.settled":
        if (outputMode !== "text") process.stdout.write(JSON.stringify(event) + "\n");
        break;
      case "tool.started":
        if (outputMode === "text") {
          log(`[tool] ${String((event.trace as { name?: string })?.name ?? "started")}`);
        } else {
          process.stdout.write(JSON.stringify(event) + "\n");
        }
        break;
      case "tool.completed":
        if (outputMode === "text") log(`[tool] done`);
        else process.stdout.write(JSON.stringify(event) + "\n");
        break;
      case "tool.output":
        if (outputMode === "text") {
          // Progress can repeat the final result; text mode keeps its final-output contract.
          if (!event.progress) process.stderr.write(`${String(event.chunk)}`);
        }
        else process.stdout.write(JSON.stringify(event) + "\n");
        break;
      case "artifact.upserted":
        if (outputMode === "text") {
          log(`[artifact] ${String((event.artifact as { logicalName?: string })?.logicalName ?? "upserted")}`);
        } else {
          process.stdout.write(JSON.stringify(event) + "\n");
        }
        break;
      case "workspace.changed":
        if (outputMode === "text") {
          log(`[workspace] ${Array.isArray(event.changedPaths) ? (event.changedPaths as string[]).length : 0} files`);
        } else {
          process.stdout.write(JSON.stringify(event) + "\n");
        }
        break;
      case "permission.required":
        if (outputMode === "text") {
          // 异步弹选择;不阻塞事件循环的返回
          void permissionPrompt(event.request as { id: string; [key: string]: unknown });
        } else {
          // jsonl 非交互式不应进这(auto-approve);若进了,透传
          process.stdout.write(JSON.stringify(event) + "\n");
        }
        break;
      case "permission.resolved":
        if (outputMode !== "text") process.stdout.write(JSON.stringify(event) + "\n");
        break;
      case "run.history.truncated":
        if (outputMode === "text") {
          log(`[warn] history truncated, ${Number(event.droppedEvents)} events dropped`);
        } else {
          process.stdout.write(JSON.stringify(event) + "\n");
        }
        break;
      case "run.completed":
        sawTerminal = true;
        finalStatus = "completed";
        finalFiles = event.files as unknown[];
        finalMessageContent = (event.message as { content?: string } | undefined)?.content;
        readStopFields(event);
        if (outputMode !== "text") process.stdout.write(JSON.stringify(event) + "\n");
        break;
      case "run.failed":
        sawTerminal = true;
        finalStatus = "failed";
        finalError = String(event.error);
        readStopFields(event);
        if (outputMode === "text") {
          // 汇总阶段输出
        } else {
          // jsonl:映射为 error 事件(§5.2 错误统一 type)
          process.stdout.write(
            JSON.stringify({ type: "error", message: event.error, code: event.errorCode, runId: run.id, sessionId }) + "\n",
          );
        }
        break;
      case "run.cancelled":
        sawTerminal = true;
        finalStatus = "cancelled";
        readStopFields(event);
        if (outputMode !== "text") process.stdout.write(JSON.stringify(event) + "\n");
        break;
      default:
        if (outputMode !== "text") process.stdout.write(JSON.stringify(event) + "\n");
        break;
    }
  };

  const subscribe = (signal: AbortSignal) => client.subscribeRunEvents(sessionId, run.id, lastSequence, (event, sequence) => {
    if (sequence !== undefined && sequence > lastSequence) lastSequence = sequence;
    handleEvent(event);
  }, signal);

  /**
   * Replay the persisted event history of a finished run and hand it to the
   * normal event path, so the structured terminal event (`stopReason`,
   * `finalReply`) is what the `result` record is built from. Returns whether a
   * terminal event was seen; any replay failure is left to the caller's
   * synthetic fallback.
   *
   * The replay resumes from `lastSequence`, not from the start: the frames
   * before it were already printed by the live subscription, and re-emitting
   * them would duplicate the partial assistant answer and status lines.
   *
   * An empty live stream (`lastSequence === 0`) is replayed from its own
   * cursor all the same: it only means the first subscription delivered no
   * frame — an SSE request that failed outright delivers none — not that no
   * history was persisted, and the `sequence <= lastSequence` guard already
   * keeps the printed frames from repeating.
   */
  const replayTerminal = async (signal: AbortSignal): Promise<boolean> => {
    try {
      await client.subscribeRunEvents(sessionId, run.id, lastSequence, (event, sequence) => {
        if (sequence !== undefined && sequence <= lastSequence) return;
        if (sequence !== undefined) lastSequence = sequence;
        handleEvent(event);
      }, signal);
    } catch {
      // A replay that delivered the terminal frame and then broke off (a
      // connection reset, the recovery deadline) has done its job. Reporting
      // `false` here would make the caller synthesise a second terminal event
      // on top of the one already printed, duplicating the line and dropping
      // the structured outcome it carried.
    }
    return sawTerminal;
  };

  const reconcile = async () => {
    // The status endpoint confirms failures/cancellations but does not carry
    // the answer or files. Replay events to recover a completed result.
    const recoverySignal = AbortSignal.any([abortController.signal, AbortSignal.timeout(5_000)]);
    const persisted = await client.getRun(sessionId, run.id, recoverySignal);
    if (persisted.status === "failed" || persisted.status === "interrupted" || persisted.status === "cancelled") {
      // The persisted terminal event carries the structured outcome (`stopReason`,
      // `finalReply`) for all three endings: a bare synthetic failure would report
      // every failure as `failure`, and a synthetic cancellation would drop the
      // reply the model had produced before the cancel. Replay the finite history
      // first and synthesise only if it yields no terminal event.
      if (!(await replayTerminal(recoverySignal))) {
        handleEvent(persisted.status === "cancelled"
          ? { type: "run.cancelled" }
          : { type: "run.failed", error: persisted.error ?? `Run ${persisted.status}` });
      }
    } else {
      // Completed Runs have only a finite replay. A live reconnected Run has
      // the same CLI deadline as the first subscription.
      await subscribe(persisted.status === "completed" ? recoverySignal : abortController.signal);
      if (!sawTerminal && !abortController.signal.aborted) {
        throw new Error(`Run ${run.id} event stream ended without a final result (last known status: ${persisted.status}).`);
      }
    }
  };

  let streamFailure: { error: unknown } | undefined;
  try {
    try {
      await subscribe(abortController.signal);
    } catch (error) {
      streamFailure = { error };
    }
    if (!sawTerminal && !abortController.signal.aborted) await reconcile();
  } catch (recoveryError) {
    if (!sawTerminal && !abortController.signal.aborted) {
      // If recovery confirms no outcome, keep the error that cut off the stream.
      const err = streamFailure ? streamFailure.error : recoveryError;
      const msg = err instanceof Error ? err.message : String(err);
      if (outputMode === "text") {
        process.stderr.write(`[error] ${msg}\n`);
      } else {
        emitJsonlError({
          message: msg,
          code: err instanceof ApiRequestError ? err.code : "STREAM_ERROR",
          runId: run.id,
          sessionId,
        });
      }
      finalStatus = "failed";
      finalError = msg;
    }
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }

  // The stream is gone; now find out whether the backend actually stopped the Run.
  const stop = cancellation ? await cancellation : undefined;

  // 8. 取 usage(后端 SSE 不含,§5.2 汇总行另取)——走 Web 同一条用量接口 /api/sessions/:id/usage
  let usage: unknown = null;
  if (finalStatus === "completed" || finalStatus === "failed" || finalStatus === "cancelled") {
    try {
      usage = await client.getSessionUsage(sessionId);
    } catch {
      // 用量取不到不阻塞
    }
  }

  // 9. 输出汇总 + 退出码
  if (outputMode === "text") {
    if (finalStatus === "completed") {
      if (!hasStreamedDelta && finalMessageContent) {
        process.stdout.write(`${finalMessageContent}\n`);
      }
      log(`[run] completed`);
    } else if (finalStatus === "failed") {
      process.stderr.write(`[run] failed: ${finalError ?? "unknown error"}\n`);
      exitCode = 1;
    } else if (finalStatus === "cancelled") {
      log(stop?.confirmed ? `[run] cancelled; the backend reports ${stop.finalStatus}` : `[run] cancelled; the backend did not confirm the stop${stop?.reason ? ` (${stop.reason})` : ""}`);
      exitCode = 130;
    } else if (timedOut) {
      log(stop?.confirmed ? `[run] timed out; the backend reports ${stop.finalStatus}` : `[run] timed out; the backend did not confirm the stop${stop?.reason ? ` (${stop.reason})` : ""}`);
      exitCode = 1;
    }
  } else {
    process.stdout.write(
      JSON.stringify({
        type: "result",
        runId: run.id,
        sessionId,
        status: timedOut ? "timed_out" : finalStatus,
        stopReason: resolveStopReason(),
        finalReply: finalReplyText ?? null,
        // The whole run's assistant text. A later turn's answer and an earlier
        // turn's draft are in here together, and when the model never answered
        // this is a system notice, so read `finalReply` for the answer.
        content: finalMessageContent ?? null,
        files: finalFiles ?? null,
        error: finalError ?? null,
        usage,
        // Present only when this invocation asked the backend to cancel. A
        // caller that needs to know the Run makes no further inference request
        // trusts `stopConfirmed`, not `status`.
        ...(stop ? { stopConfirmed: stop.confirmed, finalStatus: stop.finalStatus, ...(stop.reason ? { stopConfirmReason: stop.reason } : {}) } : {}),
      }) + "\n",
    );
    if (finalStatus === "failed") exitCode = 1;
    else if (finalStatus === "cancelled") exitCode = 130;
    else if (timedOut) exitCode = 1;
  }

  return { exitCode };
  } finally {
    // Stop the child API before the signal handlers go away: a signal arriving
    // while it shuts down must still land somewhere that owns the cleanup.
    try {
      await stopLocalService();
    } finally {
      if (runSettings.serve) {
        process.off("SIGINT", onEarlySigInt);
        process.off("SIGTERM", onEarlySigTerm);
      }
      if (runSignalHandler) {
        process.off("SIGINT", runSignalHandler);
        if (runSettings.serve) process.off("SIGTERM", runSignalHandler);
      }
    }
  }
}
