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

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ApiClient } from "../api/client.js";
import {
  createSchedule,
  deleteSchedule,
  listScheduleHistory,
  listSchedules,
  updateSchedule,
  type ScheduleDelivery,
  type ScheduleTarget,
  type ScheduleTask,
  type ScheduleTimingRequest,
} from "../api/schedules.js";
import {
  formatInterval,
  localTimeZone,
  scheduleDeliveryLabel,
  scheduleLastDeliveryLabel,
  scheduleStateLabel,
  scheduleTargetLabel,
  scheduleTimingLabel,
} from "../app/schedules.js";
import { formatStamp, TEXT } from "../text.js";

interface Props {
  client: ApiClient;
  sessionId?: string;
  sessionTitle?: string;
  onClose: () => void;
}

type ViewMode = "list" | "new" | "edit";
type EditorTab = "rules" | "history";
type IntervalUnit = "minutes" | "hours" | "days";
type RepeatKind = "interval" | "daily" | "cron" | "weekly";
type TargetMode = "related" | "independent";

interface FormState {
  title: string;
  prompt: string;
  targetMode: TargetMode;
  independentTarget: "new_once" | "new";
  kind: RepeatKind;
  intervalValue: string;
  intervalUnit: IntervalUnit;
  dailyTime: string;
  weeklyDay: string;
  weeklyTime: string;
  cron: string;
  timezone: string;
}

const UNIT_SECONDS: Record<IntervalUnit, number> = { minutes: 60, hours: 3_600, days: 86_400 };
const DELETE_ARM_MS = 3_000;

function emptyForm(): FormState {
  return {
    title: "",
    prompt: "",
    targetMode: "related",
    independentTarget: "new_once",
    kind: "interval",
    intervalValue: "1",
    intervalUnit: "days",
    dailyTime: "08:30",
    weeklyDay: "1",
    weeklyTime: "08:30",
    cron: "0 8 * * *",
    timezone: localTimeZone(),
  };
}

function inferUnit(seconds: number): { value: string; unit: IntervalUnit } {
  if (seconds % 86_400 === 0) return { value: String(seconds / 86_400), unit: "days" };
  if (seconds % 3_600 === 0) return { value: String(seconds / 3_600), unit: "hours" };
  return { value: String(Math.max(1, Math.round(seconds / 60))), unit: "minutes" };
}

function clockParts(hhmm: string): { hour: number; minute: number } | undefined {
  const match = /^(\d{1,2}):(\d{2})$/u.exec(hhmm.trim());
  if (!match) return undefined;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return undefined;
  return { hour, minute };
}

function formFromTask(task: ScheduleTask): FormState {
  const base = emptyForm();
  const interval = task.timing.intervalSeconds ?? Number(task.timing.expression);
  const unit = inferUnit(Number.isFinite(interval) && interval > 0 ? interval : 86_400);
  const form: FormState = {
    ...base,
    title: task.title,
    prompt: task.prompt,
    targetMode: task.target === "this_session" ? "related" : "independent",
    independentTarget: task.target === "new" ? "new" : "new_once",
    timezone: task.timing.timezone ?? base.timezone,
  };
  if (task.timing.kind === "cron") {
    const parts = task.timing.expression.trim().split(/\s+/u);
    if (parts.length === 5 && /^\d+$/u.test(parts[0]!) && /^\d+$/u.test(parts[1]!) && parts[2] === "*" && parts[3] === "*" && parts[4] === "*") {
      form.kind = "daily";
      form.dailyTime = `${parts[1]!.padStart(2, "0")}:${parts[0]!.padStart(2, "0")}`;
    } else if (parts.length === 5 && /^\d+$/u.test(parts[0]!) && /^\d+$/u.test(parts[1]!) && parts[2] === "*" && parts[3] === "*" && /^\d+$/u.test(parts[4]!)) {
      form.kind = "weekly";
      form.weeklyDay = String(Number(parts[4]) % 7);
      form.weeklyTime = `${parts[1]!.padStart(2, "0")}:${parts[0]!.padStart(2, "0")}`;
    } else {
      form.kind = "cron";
      form.cron = task.timing.expression;
    }
  } else if (task.timing.kind === "rrule") {
    const lines = task.timing.expression.split(/\r?\n/u).map((line) => line.trim().toUpperCase());
    const rule = lines.find((line) => line.startsWith("RRULE:")) ?? "";
    const dtstart = lines.find((line) => line.startsWith("DTSTART")) ?? "";
    const timeMatch = /T(\d{2})(\d{2})/u.exec(dtstart);
    const time = timeMatch ? `${timeMatch[1]}:${timeMatch[2]}` : base.dailyTime;
    if (rule.includes("FREQ=WEEKLY")) {
      const dayMatch = /BYDAY=([A-Z,]+)/u.exec(rule);
      const days = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
      const first = dayMatch?.[1]?.split(",")[0];
      form.kind = "weekly";
      form.weeklyDay = String(Math.max(0, days.indexOf(first ?? "MO")));
      form.weeklyTime = time;
    } else {
      form.kind = "daily";
      form.dailyTime = time;
    }
  } else {
    form.kind = "interval";
    form.intervalValue = unit.value;
    form.intervalUnit = unit.unit;
  }
  return form;
}

function timingFromForm(form: FormState): { timing?: ScheduleTimingRequest; error?: string } {
  if (form.kind === "interval") {
    const value = Number(form.intervalValue);
    if (!Number.isFinite(value) || value <= 0) return { error: TEXT.automation.errors.intervalRequired };
    const seconds = Math.round(value * UNIT_SECONDS[form.intervalUnit]);
    if (seconds <= 0) return { error: TEXT.automation.errors.intervalRequired };
    return { timing: { kind: "every", seconds } };
  }
  const timezone = form.timezone.trim();
  if (!timezone) return { error: TEXT.automation.errors.timezoneRequired };
  if (form.kind === "cron") {
    const expression = form.cron.trim();
    if (!expression) return { error: TEXT.automation.errors.cronRequired };
    return { timing: { kind: "cron", expression, timezone } };
  }
  if (form.kind === "daily") {
    const clock = clockParts(form.dailyTime);
    if (!clock) return { error: TEXT.automation.errors.timeRequired };
    return { timing: { kind: "cron", expression: `${clock.minute} ${clock.hour} * * *`, timezone } };
  }
  const clock = clockParts(form.weeklyTime);
  if (!clock) return { error: TEXT.automation.errors.timeRequired };
  return { timing: { kind: "cron", expression: `${clock.minute} ${clock.hour} * * ${Number(form.weeklyDay)}`, timezone } };
}

function timingPreview(form: FormState): string {
  if (form.kind === "interval") {
    const seconds = Math.max(1, Number(form.intervalValue) || 1) * UNIT_SECONDS[form.intervalUnit];
    return TEXT.automation.timing.every(formatInterval(seconds));
  }
  if (form.kind === "daily") return TEXT.automation.timing.daily(form.dailyTime);
  if (form.kind === "weekly") return TEXT.automation.timing.weekly((TEXT.automation.weekday as Record<string, string>)[form.weeklyDay] ?? form.weeklyDay, form.weeklyTime);
  return TEXT.automation.timing.cron(form.cron.trim() || "…", form.timezone.trim() || "UTC");
}

function formatTime(value: string | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : formatStamp(date);
}

function errorMessage(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message.trim() ? reason.message : fallback;
}

function targetOf(form: FormState): ScheduleTarget {
  return form.targetMode === "related" ? "this_session" : form.independentTarget;
}

export function AutomationPage({ client, sessionId, sessionTitle, onClose }: Props) {
  const [schedules, setSchedules] = useState<ScheduleTask[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [selectedId, setSelectedId] = useState<string>();
  const [mode, setMode] = useState<ViewMode>("list");
  const [tab, setTab] = useState<EditorTab>("rules");
  const [form, setForm] = useState<FormState>(emptyForm);
  const [saving, setSaving] = useState(false);
  const [pendingAction, setPendingAction] = useState<string>();
  const [armedDelete, setArmedDelete] = useState<string>();
  const [deliveries, setDeliveries] = useState<ScheduleDelivery[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const deleteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const selected = useMemo(() => schedules.find((task) => task.id === selectedId), [schedules, selectedId]);

  const load = useCallback(async (signal?: AbortSignal) => {
    if (!sessionId) { setSchedules([]); setLoading(false); return; }
    setLoading(true);
    try {
      const result = await listSchedules(client, sessionId, signal);
      setSchedules(result.schedules);
    } catch (reason) {
      if (!signal?.aborted) setError(errorMessage(reason, TEXT.automation.errors.load));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [client, sessionId]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    if (mode !== "list" || sessionId === undefined) return undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => { void load(controller.signal); }, 2_000);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [load, mode, schedules, sessionId]);

  useEffect(() => () => { if (deleteTimer.current) clearTimeout(deleteTimer.current); }, []);
  useEffect(() => {
    if (armedDelete === undefined) return undefined;
    deleteTimer.current = setTimeout(() => setArmedDelete(undefined), DELETE_ARM_MS);
    return () => { if (deleteTimer.current) clearTimeout(deleteTimer.current); };
  }, [armedDelete]);

  useEffect(() => {
    if (mode === "list" || tab !== "history" || selectedId === undefined || !sessionId) return undefined;
    const controller = new AbortController();
    setHistoryLoading(true);
    setError(undefined);
    void listScheduleHistory(client, sessionId, selectedId)
      .then((result) => { if (!controller.signal.aborted) setDeliveries(result.deliveries); })
      .catch((reason: unknown) => { if (!controller.signal.aborted) setError(errorMessage(reason, TEXT.automation.errors.history)); })
      .finally(() => { if (!controller.signal.aborted) setHistoryLoading(false); });
    return () => controller.abort();
  }, [client, mode, selectedId, sessionId, tab]);

  const openList = () => {
    setMode("list");
    setSelectedId(undefined);
    setError(undefined);
    setTab("rules");
  };

  const openNew = () => {
    setMode("new");
    setSelectedId(undefined);
    setForm(emptyForm());
    setTab("rules");
    setError(undefined);
    setDeliveries([]);
  };

  const openTask = (task: ScheduleTask) => {
    setMode("edit");
    setSelectedId(task.id);
    setForm(formFromTask(task));
    setTab("rules");
    setError(undefined);
    setDeliveries([]);
  };

  const updateForm = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
  };

  const save = async () => {
    if (!sessionId || saving) return;
    const title = form.title.trim();
    if (!title) { setError(TEXT.automation.errors.titleRequired); return; }
    const prompt = form.prompt.trim();
    if (!prompt) { setError(TEXT.automation.errors.promptRequired); return; }
    const { timing, error: timingError } = timingFromForm(form);
    if (!timing) { setError(timingError); return; }
    setSaving(true);
    setError(undefined);
    try {
      if (mode === "new") {
        const created = await createSchedule(client, sessionId, { title, prompt, timing, target: targetOf(form) });
        setSchedules((current) => [created, ...current.filter((task) => task.id !== created.id)]);
        openList();
      } else if (selected) {
        await updateSchedule(client, sessionId, selected.id, {
          title, prompt, timing, target: targetOf(form), action: "update", expectedUpdatedAt: selected.updatedAt,
        });
        await load();
        openList();
      }
    } catch (reason) {
      setError(errorMessage(reason, TEXT.automation.errors.save));
    } finally {
      setSaving(false);
    }
  };

  const togglePause = async (task: ScheduleTask) => {
    if (!sessionId || pendingAction !== undefined) return;
    setPendingAction(task.id);
    setError(undefined);
    try {
      await updateSchedule(client, sessionId, task.id, {
        action: task.state === "active" ? "pause" : "resume",
        expectedUpdatedAt: task.updatedAt,
      });
      await load();
    } catch (reason) {
      setError(errorMessage(reason, task.state === "active" ? TEXT.automation.errors.pause : TEXT.automation.errors.resume));
    } finally {
      setPendingAction(undefined);
    }
  };

  const remove = async (task: ScheduleTask) => {
    if (!sessionId || pendingAction !== undefined) return;
    if (armedDelete !== task.id) { setArmedDelete(task.id); setError(undefined); return; }
    setArmedDelete(undefined);
    setPendingAction(task.id);
    setError(undefined);
    try {
      await deleteSchedule(client, sessionId, task.id, task.updatedAt);
      setSchedules((current) => current.filter((entry) => entry.id !== task.id));
    } catch (reason) {
      setError(errorMessage(reason, TEXT.automation.errors.delete));
    } finally {
      setPendingAction(undefined);
    }
  };

  const title = sessionTitle?.trim() || TEXT.automation.sessionUntitled;
  const editing = mode !== "list";

  return (
    <aside aria-label={TEXT.automation.title} className="automation-panel" role="complementary">
      <header className="automation-panel-head">
        <button className="automation-panel-title" onClick={openList} title={TEXT.automation.title} type="button">
          {TEXT.automation.title}
        </button>
        <button aria-label={TEXT.automation.newTask} className="automation-add" disabled={!sessionId} onClick={openNew} title={TEXT.automation.newTask} type="button">
          <svg aria-hidden="true" fill="none" height="18" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" viewBox="0 0 24 24" width="18">
            <path d="M12 5v14M5 12h14" />
          </svg>
        </button>
      </header>

      {!editing ? (
        <div className="automation-panel-body">
          {!sessionId ? (
            <div className="automation-hint">{TEXT.automation.noSession}</div>
          ) : (
            <>
              {error ? <div className="automation-error" role="alert">{error}</div> : null}
              {sessionTitle ? <div className="automation-context">{TEXT.automation.sessionContext(title)}</div> : null}
              {loading && schedules.length === 0 ? <div className="automation-hint">{TEXT.automation.loading}</div> : null}
              {!loading && schedules.length === 0 ? (
                <div className="automation-hint">{TEXT.automation.emptyHint}</div>
              ) : null}
              <div className="automation-cards">
                {schedules.map((task) => (
                  <article className={`automation-card is-${task.state}`} key={task.id}>
                    <div className="automation-card-head">
                      <h2>{task.title}</h2>
                      <span className={`automation-state is-${task.state}`}>{scheduleStateLabel(task.state)}</span>
                    </div>
                    <div className="automation-card-line">
                      <svg aria-hidden="true" fill="none" height="13" stroke="currentColor" strokeLinecap="round" strokeWidth="1.5" viewBox="0 0 24 24" width="13">
                        <circle cx="12" cy="12" r="8" /><path d="M12 7.5V12l3 2" />
                      </svg>
                      <span>{scheduleTimingLabel(task.timing)}</span>
                    </div>
                    <div className="automation-card-line">
                      <span>{task.nextAt ? TEXT.automation.nextRun(formatTime(task.nextAt)) : TEXT.automation.nextRunNone}</span>
                    </div>
                    <div className="automation-card-line">
                      <span>{TEXT.automation.lastRun(scheduleLastDeliveryLabel(task.lastDelivery))}</span>
                    </div>
                    <div className="automation-card-actions">
                      <button className="automation-link" disabled={pendingAction !== undefined} onClick={() => openTask(task)} type="button">{TEXT.automation.actions.edit}</button>
                      {task.state !== "ended" ? (
                        <button className="automation-link" disabled={pendingAction !== undefined} onClick={() => void togglePause(task)} type="button">
                          {task.state === "active" ? TEXT.automation.actions.pause : TEXT.automation.actions.resume}
                        </button>
                      ) : null}
                      <button
                        className={`automation-link is-danger${armedDelete === task.id ? " is-armed" : ""}`}
                        disabled={pendingAction !== undefined}
                        onClick={() => void remove(task)}
                        type="button"
                      >
                        {armedDelete === task.id ? TEXT.automation.actions.deleteConfirm(task.title) : TEXT.automation.actions.delete}
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            </>
          )}
        </div>
      ) : (
        <>
          <div className="automation-tabs" role="tablist">
            <button aria-selected={tab === "rules"} className={tab === "rules" ? "is-active" : ""} onClick={() => setTab("rules")} role="tab" type="button">
              {TEXT.automation.tabs.rules}
            </button>
            <button
              aria-selected={tab === "history"}
              className={tab === "history" ? "is-active" : ""}
              disabled={mode === "new"}
              onClick={() => setTab("history")}
              role="tab"
              type="button"
            >
              {TEXT.automation.tabs.history}
            </button>
          </div>
          <div className="automation-panel-body is-editor">
            {error ? <div className="automation-error" role="alert">{error}</div> : null}
            {tab === "history" && mode === "edit" ? (
              <div className="automation-history">
                {historyLoading ? <div className="automation-hint">{TEXT.automation.history.loading}</div> : null}
                {!historyLoading && deliveries.length === 0 ? <div className="automation-hint">{TEXT.automation.history.empty}</div> : null}
                {deliveries.map((delivery) => (
                  <div className="automation-history-row" key={delivery.id}>
                    <div>
                      <strong>{formatTime(delivery.deliveredAt)}</strong>
                      <span className={delivery.state === "delivered" ? "is-delivered" : "is-failed"}>{scheduleDeliveryLabel(delivery.state)}</span>
                    </div>
                    <div className="automation-history-meta">{scheduleTargetLabel(delivery.target)} · {formatTime(delivery.dueAt)}</div>
                    {delivery.error ? <div className="automation-delivery-error">{delivery.error}</div> : null}
                  </div>
                ))}
              </div>
            ) : (
              <div className="automation-form">
                <label className="automation-field">
                  <span>{TEXT.automation.fields.title}</span>
                  <input onChange={(event) => updateForm("title", event.target.value)} placeholder={TEXT.automation.fields.titlePlaceholder} value={form.title} />
                </label>
                <label className="automation-field">
                  <span>{TEXT.automation.fields.prompt}</span>
                  <textarea
                    onChange={(event) => updateForm("prompt", event.target.value)}
                    placeholder={TEXT.automation.fields.promptPlaceholder}
                    rows={3}
                    value={form.prompt}
                  />
                </label>
                <div className="automation-field">
                  <span>{TEXT.automation.fields.target}</span>
                  <div className="automation-segment" role="group">
                    {(["related", "independent"] as const).map((targetMode) => (
                      <button
                        aria-pressed={form.targetMode === targetMode}
                        className={form.targetMode === targetMode ? "is-active" : ""}
                        key={targetMode}
                        onClick={() => updateForm("targetMode", targetMode)}
                        type="button"
                      >
                        {TEXT.automation.targetMode[targetMode]}
                      </button>
                    ))}
                  </div>
                  {form.targetMode === "related" ? (
                    <div className="automation-target-card">
                      <span>{TEXT.automation.fields.relatedSession}</span>
                      <strong>{title}</strong>
                    </div>
                  ) : (
                    <select onChange={(event) => updateForm("independentTarget", event.target.value as "new_once" | "new")} value={form.independentTarget}>
                      <option value="new_once">{scheduleTargetLabel("new_once")}</option>
                      <option value="new">{scheduleTargetLabel("new")}</option>
                    </select>
                  )}
                </div>
                <div className="automation-field">
                  <span>{TEXT.automation.fields.timingKind}</span>
                  <div className="automation-segment" role="group">
                    {(["interval", "daily", "cron", "weekly"] as const).map((kind) => (
                      <button
                        aria-pressed={form.kind === kind}
                        className={form.kind === kind ? "is-active" : ""}
                        key={kind}
                        onClick={() => updateForm("kind", kind)}
                        type="button"
                      >
                        {TEXT.automation.timingKind[kind]}
                      </button>
                    ))}
                  </div>
                </div>
                {form.kind === "interval" ? (
                  <div className="automation-field">
                    <span>{TEXT.automation.fields.interval}</span>
                    <div className="automation-repeat-row">
                      <input
                        min={1}
                        onChange={(event) => updateForm("intervalValue", event.target.value)}
                        step={1}
                        type="number"
                        value={form.intervalValue}
                      />
                      <select onChange={(event) => updateForm("intervalUnit", event.target.value as IntervalUnit)} value={form.intervalUnit}>
                        {(["minutes", "hours", "days"] as const).map((unit) => (
                          <option key={unit} value={unit}>{TEXT.automation.units[unit]}</option>
                        ))}
                      </select>
                      <span className="automation-repeat-label">{TEXT.automation.fields.intervalCycle}</span>
                    </div>
                  </div>
                ) : null}
                {form.kind === "daily" ? (
                  <label className="automation-field">
                    <span>{TEXT.automation.fields.time}</span>
                    <input onChange={(event) => updateForm("dailyTime", event.target.value)} placeholder="08:30" value={form.dailyTime} />
                  </label>
                ) : null}
                {form.kind === "weekly" ? (
                  <div className="automation-field-row">
                    <label className="automation-field">
                      <span>{TEXT.automation.fields.weekday}</span>
                      <select onChange={(event) => updateForm("weeklyDay", event.target.value)} value={form.weeklyDay}>
                        {["0", "1", "2", "3", "4", "5", "6"].map((day) => (
                          <option key={day} value={day}>{(TEXT.automation.weekday as Record<string, string>)[day]}</option>
                        ))}
                      </select>
                    </label>
                    <label className="automation-field">
                      <span>{TEXT.automation.fields.time}</span>
                      <input onChange={(event) => updateForm("weeklyTime", event.target.value)} placeholder="08:30" value={form.weeklyTime} />
                    </label>
                  </div>
                ) : null}
                {form.kind === "cron" ? (
                  <label className="automation-field">
                    <span>{TEXT.automation.fields.cron}</span>
                    <input
                      onChange={(event) => updateForm("cron", event.target.value)}
                      placeholder={TEXT.automation.fields.cronPlaceholder}
                      value={form.cron}
                    />
                  </label>
                ) : null}
                <label className="automation-field">
                  <span>{TEXT.automation.fields.timezone}</span>
                  <input
                    onChange={(event) => updateForm("timezone", event.target.value)}
                    placeholder={TEXT.automation.fields.timezonePlaceholder}
                    value={form.timezone}
                  />
                </label>
                <div className="automation-preview-text">{timingPreview(form)}</div>
                {selected ? (
                  <div className="automation-preview-text">
                    {selected.nextAt ? TEXT.automation.nextRun(formatTime(selected.nextAt)) : TEXT.automation.nextRunNone}
                  </div>
                ) : null}
              </div>
            )}
          </div>
          {tab === "rules" ? (
            <footer className="automation-panel-foot">
              <button className="automation-discard" disabled={saving} onClick={openList} type="button">{TEXT.automation.actions.cancel}</button>
              <button className="automation-save" disabled={saving} onClick={() => void save()} type="button">
                {saving ? TEXT.automation.actions.saving : mode === "new" ? TEXT.automation.actions.create : TEXT.automation.actions.save}
              </button>
            </footer>
          ) : null}
        </>
      )}
    </aside>
  );
}
