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

import type { TimeoutKind } from "@sciencediscovery/schema";

import type { ChatMessage } from "./api/types.js";
import type { RunStreamState } from "./run-stream/model.js";
import type { RunReplay } from "./run-stream/replay.js";

import { TEXT } from "./text.js";

type FailureTimeout = { kind: TimeoutKind; timeoutMs: number };

function isRunFailureCode(code: string | undefined): code is keyof typeof TEXT.runFailure.titles {
  return code !== undefined && Object.hasOwn(TEXT.runFailure.titles, code);
}


/**
 * The failures a second send can plausibly clear: the service or the wire
 * failed, the model was rate-limited or ran out of time, the answer stopped on
 * something unexpected, or the model wrote a tool call the parser rejected.
 *
 * The two stream classes are retryable for the same reason the sentences above
 * them say so: a stream that broke or a response that could not be read is
 * transient by nature, and the gateway already replayed it to its bound before
 * reporting. Leaving them out would draw a card that advises a retry while
 * withholding the control.
 *
 * A rejected credential is here because the card's own sentence sends the
 * reader to refresh the key first; once that is done, re-sending is the action
 * they came back for. A missing credential is not, and neither is a deleted
 * Session model: nothing has been configured yet, so the same send would fail
 * the same way, and the deleted-model class is not even this card — the
 * transcript draws its own guidance for it.
 */
const RETRYABLE_RUN_FAILURES: ReadonlySet<string> = new Set([
  "timeout",
  "rate-limited",
  "semantic-error",
  "server-error",
  "stream-dropped",
  "stream-unreadable",
  "transport-error",
  "invalid-tool-call",
  "unauthorized",
]);

/** Whether this failure is one where re-sending the same message is worth
 *  offering. Unknown codes are not: the card still explains the failure. */
export function isRetryableRunFailure(code: string | undefined): boolean {
  return code !== undefined && RETRYABLE_RUN_FAILURES.has(code);
}

/** The Desktop settings panes a failure can send the reader to. Each is a real
 *  pane the settings dialog opens directly, so the guide is a place, not a
 *  guessed URL. */
export type RunFailureSettings = "hyperbot" | "models" | "proxies" | "timeouts";

/**
 * The pane that can clear this failure, or `undefined` when no setting is the
 * next step.
 *
 * Read from the reason rather than chosen per surface: the card's own sentence
 * already names the place ("到 设置 › 模型 补上", "检查网络、代理设置", "检查对应
 * 的超时设置"), and this is the same decision made once so the button cannot
 * disagree with the words above it. Classes whose sentence names no in-app
 * place — a provider quota, the technical details, a plain retry — stay here
 * with no entry, because a button that opens an unrelated pane is worse than no
 * button. The same rule keeps the classes that say "switch models" out: the
 * chooser is the composer's model pill, not the profile registry the Settings
 * pane manages, and opening that pane cannot complete the sentence's step.
 */
const SETTINGS_GROUP_BY_RUN_FAILURE: Readonly<Record<string, RunFailureSettings>> = {
  "hyperbot-unconfigured": "hyperbot",
  "model-credential-missing": "models",
  timeout: "timeouts",
  "transport-error": "proxies",
  unauthorized: "models",
};

/** The settings pane to open for a failure, when one is the next step. */
export function settingsGroupForRunFailure(code: string | undefined): RunFailureSettings | undefined {
  return code !== undefined && Object.hasOwn(SETTINGS_GROUP_BY_RUN_FAILURE, code)
    ? SETTINGS_GROUP_BY_RUN_FAILURE[code]
    : undefined;
}

/** The live error frame carries no timeout metadata. Recognize only the
 * stable producer diagnostics; other timeout messages get generic guidance. */
function timeoutFromDiagnostic(message: string): FailureTimeout | undefined {
  const patterns: Array<[TimeoutKind, RegExp]> = [
    ["gateway_idle", /\bno gateway progress for (\d+) ms\b/i],
    ["gateway_turn", /\bgateway turn exceeded (\d+) ms\b/i],
    ["permission_wait", /\bpermission wait timed out after (\d+) ms\b/i],
    ["runner_exec", /\b(?:execution|evaluation) timed out after (\d+) ms\b/i],
    ["kernel_idle", /\bkernel idle timeout after (\d+) ms\b/i],
  ];
  for (const [kind, pattern] of patterns) {
    const match = pattern.exec(message);
    if (match) return { kind, timeoutMs: Number(match[1]) };
  }
  return undefined;
}

type FailureScope = "run" | "notice";

/** Includes historical empty-turn errors; a bare mention is not provider evidence. */
function isContentFiltered(message: string): boolean {
  return /\bfinishReason=content_filter(?:\s|\])/.test(message);
}

/**
 * The gateway's own account of the model stream that ended the run, when the backend
 * appended it to the fixed string the upstream round handler produces.
 *
 * The backend cannot know the interface language, so it writes a stable token
 * (`model stream <class>; gateway request <id>`) and this reads it back into a
 * sentence in the active language — the same arrangement `toolDiagnostics` uses for
 * tool results. Only the classes that map to a cause phrase are recognised; anything
 * else leaves the technical details showing the raw text alone rather than guessing.
 */
export function streamCauseFromDiagnostic(message: string): string | undefined {
  const appended = /\bmodel stream ([a-z_]+);/u.exec(message);
  if (!appended) return undefined;
  const code = STREAM_CAUSE_BY_CLASS[appended[1] ?? ""];
  return code === undefined ? undefined : TEXT.runFailure.streamCause[code];
}

/** The classes the gateway reports as one of the two stream failure codes. Kept in
 *  step with `codeForStreamFailure` in `services/api/src/run-failure.ts`: the backend
 *  decides the code, and this only decides which sentence accompanies it.
 *  `aborted` is absent on purpose — it is the reader stopping the run, so there is
 *  no fault to explain and the run is not shown as a failure at all. */
const STREAM_CAUSE_BY_CLASS: Readonly<Record<string, keyof typeof TEXT.runFailure.streamCause>> = {
  network: "stream-dropped",
  timeout: "stream-dropped",
  parse: "stream-unreadable",
  invalid_response: "stream-unreadable",
  empty_completion: "stream-unreadable",
  reasoning_only: "stream-unreadable",
};

export function formatRunFailureTitle(
  code: string | undefined,
  message = "",
  timeout?: FailureTimeout,
  scope: FailureScope = "run",
): string {
  if (isContentFiltered(message)) return TEXT.runFailure.contentFilterTitle;
  if (code === "timeout") {
    const detail = timeout ?? timeoutFromDiagnostic(message);
    if (detail && Object.hasOwn(TEXT.runFailure.timeoutTitles, detail.kind)) {
      return TEXT.runFailure.timeoutTitles[detail.kind];
    }
    if (scope === "notice") return TEXT.runFailure.timeoutNoticeTitle;
  }
  return isRunFailureCode(code) ? TEXT.runFailure.titles[code] : TEXT.runFailure.title;
}

/** Read the active language at render time. Prefer persisted timeout metadata
 * over diagnostics and never invent a duration for unknown/malformed errors. */
export function formatRunFailure(
  code: string | undefined,
  message = "",
  timeout?: FailureTimeout,
  scope: FailureScope = "run",
): string {
  if (isContentFiltered(message)) return TEXT.runFailure.contentFilter;
  if (code === "timeout") {
    const detail = timeout ?? timeoutFromDiagnostic(message);
    if (detail && Number.isFinite(detail.timeoutMs) && detail.timeoutMs > 0 &&
      Object.hasOwn(TEXT.runFailure.timeouts, detail.kind)) {
      return TEXT.runFailure.timeouts[detail.kind](detail.timeoutMs / 1000);
    }
    if (scope === "notice") return TEXT.runFailure.timeoutNotice;
  }
  return isRunFailureCode(code) ? TEXT.runFailure[code] : TEXT.runFailure.unknown;
}

/** Old timeout messages have no run id. Only merge when both the originating
 * user turn and the diagnostic agree with exactly one displayed failure.
 * Unmatched/ambiguous notices remain visible; all merged diagnostics survive. */
export function coalesceTimeoutNotices(
  messages: readonly ChatMessage[],
  replays: readonly RunReplay[],
  run: RunStreamState,
): { hiddenNoticeIds: ReadonlySet<string>; replays: RunReplay[]; run: RunStreamState } {
  const candidates = replays.map(replay => ({ anchor: replay.userMessageId, state: replay.state }));
  if (run.error && !replays.some(replay => replay.runId === run.runId)) {
    const anchor = messages.findLast(message => message.role === "user" &&
      (run.startedAt === undefined || Date.parse(message.createdAt) <= run.startedAt));
    candidates.push({ anchor: anchor?.id, state: run });
  }
  const hiddenNoticeIds = new Set<string>();
  const diagnostics = new Map<RunStreamState, { messages: string[]; timeout?: ChatMessage["timeout"] }>();
  let anchor: string | undefined;
  for (const message of messages) {
    if (message.role === "user") anchor = message.id;
    if (message.kind !== "timeout_notice" || anchor === undefined) continue;
    const matching = candidates.filter(candidate => {
      if (candidate.anchor !== anchor || !candidate.state.error) return false;
      const raw = candidate.state.error.message.trim();
      const reason = message.timeout?.reason.trim();
      return reason ? raw.includes(reason) : raw.length > 0 && message.content.includes(raw);
    });
    if (matching.length !== 1) continue;
    const state = matching[0]?.state;
    if (!state) continue;
    hiddenNoticeIds.add(message.id);
    const entries = diagnostics.get(state) ?? { messages: [], timeout: undefined };
    entries.messages.push(message.content);
    entries.timeout ??= message.timeout;
    diagnostics.set(state, entries);
  }
  const merge = (state: RunStreamState): RunStreamState => {
    const entries = diagnostics.get(state);
    if (!entries || !state.error) return state;
    const messages = [...new Set([state.error.message, ...entries.messages])];
    return { ...state, error: { ...state.error, message: messages.join("\n\n"), timeout: state.error.timeout ?? entries.timeout } };
  };
  return {
    hiddenNoticeIds,
    replays: replays.map(replay => ({ ...replay, state: merge(replay.state) })),
    run: merge(run),
  };
}
