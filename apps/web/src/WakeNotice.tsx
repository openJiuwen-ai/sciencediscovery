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

import type { RuntimeNotice, RuntimeNoticeRecord } from "@sciencediscovery/schema";
import { useLocale, type MessageKey } from "./i18n/index.js";
import { InfoIcon } from "./icons.js";

/** Where a notice record lives in the activity panel. */
export interface ActivityRecordTarget {
  id: string;
  kind: "executions" | "timers";
}

const STATE_KEYS: Record<NonNullable<RuntimeNoticeRecord["state"]>, MessageKey> = {
  cancelled: "chat.wakeNoticeState.cancelled",
  completed: "chat.wakeNoticeState.completed",
  failed: "chat.wakeNoticeState.failed",
  queued: "chat.wakeNoticeState.running",
  running: "chat.wakeNoticeState.running",
  unknown: "chat.wakeNoticeState.unknown",
};

/** A turn the client sent to carry an unattended evolve design forward, from an
 *  automatic checkpoint card or from a turn that ended with nothing to press.
 *  The model input is the same sentence, but nobody typed it: drawing it with
 *  the researcher's role would put those words in their mouth. It is the same
 *  system record as a wake notice, deliberately never `.message.user`, and the
 *  turn stays out of the Prompt picker and the Session's research goal
 *  (server-side: only `kind === "message"` counts as user-authored). */
export function ClientContinuationNotice({ content }: { content: string }) {
  const { t } = useLocale();
  return (
    <article aria-label={t("app.roleClientContinuation")} className="message wake-notice client-continuation">
      <div className="avatar"><InfoIcon size={16} /></div>
      <div>
        <span className="message-role">{t("app.roleClientContinuation")}</span>
        <p className="wake-notice-summary">{content}</p>
      </div>
    </article>
  );
}

/** A turn the runtime started for itself after background work finished. It is
 * shown as a system record, never as something the researcher typed. The body
 * is what finished and how, each entry opening the matching activity record;
 * the model-facing prompt is diagnostic data and stays out of the transcript. */
export function WakeNotice({ agentLabel, notice, onOpenRecord }: {
  /** Human name for an owner id; the main Agent and a SubAgent's description, never a raw id. */
  agentLabel?: (agentId: string) => string;
  notice: RuntimeNotice;
  onOpenRecord?: (target: ActivityRecordTarget) => void;
}) {
  const { t } = useLocale();
  const ownerLabel = (agentId: string) => agentId === "main" ? t("chat.wakeNoticeMainAgent") : agentLabel?.(agentId) ?? agentId;
  const summary = notice.executions && notice.timers
    ? t("chat.wakeNoticeBoth", { executions: notice.executions, timers: notice.timers })
    : notice.timers
      ? t("chat.wakeNoticeTimers", { count: notice.timers })
      : t("chat.wakeNoticeExecutions", { count: notice.executions });
  const records = notice.records ?? [];
  const executions = records.filter((record) => record.kind === "execution");
  // `cancelled` is its own bucket and not part of "unconfirmed": the record below
  // already badges it, and an outcome the researcher chose is not unknown. The
  // unconfirmed bucket keeps only the states with no terminal outcome (queued,
  // running, unknown), which is what the word means.
  // A command that ran and exited non-zero is a completed execution whose work
  // failed (#2058). It is filed with the failures — the runner did its job, but
  // what was asked for did not get done — and its own record says which it was.
  const commandFailed = (record: RuntimeNoticeRecord) => record.kind === "execution" && record.outcome === "command-failed";
  const failed = (record: RuntimeNoticeRecord) => record.state === "failed" || commandFailed(record);
  const unconfirmed = (record: RuntimeNoticeRecord) =>
    record.state !== "completed" && record.state !== "failed" && record.state !== "cancelled";
  const outcomes = [
    [executions.filter((record) => record.state === "completed" && !commandFailed(record)).length, "chat.wakeNoticeCompleted"],
    [executions.filter(failed).length, "chat.wakeNoticeFailed"],
    [executions.filter((record) => record.state === "cancelled").length, "chat.wakeNoticeCancelled"],
    [executions.filter(unconfirmed).length, "chat.wakeNoticeUnconfirmed"],
  ] as const;
  const outcome = outcomes.filter(([count]) => count > 0).map(([count, key]) => t(key, { count })).join(" · ");
  return (
    // Deliberately not `.message.assistant`: this is a system record, so it must
    // not join the conversation's assistant turns for styling or selection.
    <article aria-label={t("app.roleRuntimeNotice")} className="message wake-notice">
      <div className="avatar"><InfoIcon size={16} /></div>
      <div>
        <span className="message-role">{t("app.roleRuntimeNotice")}</span>
        <p className="wake-notice-summary">{summary}{outcome ? <span className="wake-notice-outcome">{outcome}</span> : null}</p>
        {notice.wakeAfterRunId ? <div className="wake-notice-interruption">
          <p>{t("chat.wakeNoticeInterruptedResume", { attempt: notice.wakeAttempt ?? 2 })}</p>
          <p className="wake-notice-interrupted-run">{t("chat.wakeNoticeInterruptedRun", { runId: notice.wakeAfterRunId })}</p>
        </div> : null}
        {records.length ? <ul className="wake-notice-records">
          {records.map((record) => {
            const target: ActivityRecordTarget = { id: record.sourceId, kind: record.kind === "execution" ? "executions" : "timers" };
            const state = record.kind === "timer" ? "fired" : failed(record) ? "failed" : record.state ?? "unknown";
            return <li key={`${record.kind}:${record.sourceId}`}>
              <span className={`activity-badge ${state}`}>{t(record.kind === "timer" ? "chat.wakeNoticeState.fired"
                : commandFailed(record) ? "chat.wakeNoticeState.command-failed" : STATE_KEYS[record.state ?? "unknown"])}</span>
              <span className="wake-notice-record-label">{record.kind === "timer"
                ? t("chat.wakeNoticeTimerLabel", { message: record.message ?? "" })
                : t("chat.wakeNoticeExecutionLabel", { agent: ownerLabel(record.agentId), runner: record.runnerId ?? "?" })}</span>
              {onOpenRecord ? <button className="wake-notice-open" type="button" onClick={() => onOpenRecord(target)}>
                {t(record.kind === "timer" ? "chat.wakeNoticeOpenTimer" : "chat.wakeNoticeOpenExecution")}
              </button> : null}
            </li>;
          })}
        </ul> : null}
      </div>
    </article>
  );
}
