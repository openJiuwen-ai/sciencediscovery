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
  type ScheduleTimingKind,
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
  /** The session whose schedules are listed; schedules are owned by a Session. */
  sessionId?: string;
  sessionTitle?: string;
  onClose: () => void;
}

type EditorMode = "none" | "new" | "edit";
type EditorTab = "rules" | "history";
type IntervalUnit = "minutes" | "hours" | "days";

interface FormState {
  title: string;
  prompt: string;
  target: ScheduleTarget;
  kind: ScheduleTimingKind;
  intervalValue: string;
  intervalUnit: IntervalUnit;
  timezone: string;
  cron: string;
  rrule: string;
}

const UNIT_SECONDS: Record<IntervalUnit, number> = { minutes: 60, hours: 3_600, days: 86_400 };
const DELETE_ARM_MS = 3_000;

function emptyForm(): FormState {
  return {
    title: "",
    prompt: "",
    target: "this_session",
    kind: "every",
    intervalValue: "5",
    intervalUnit: "minutes",
    timezone: localTimeZone(),
    cron: "*/5 * * * *",
    rrule: "",
  };
}

function inferUnit(seconds: number): { value: string; unit: IntervalUnit } {
  if (seconds % 86_400 === 0) return { value: String(seconds / 86_400), unit: "days" };
  if (seconds % 3_600 === 0) return { value: String(seconds / 3_600), unit: "hours" };
  return { value: String(Math.max(1, Math.round(seconds / 60))), unit: "minutes" };
}

function formFromTask(task: ScheduleTask): FormState {
  const base = emptyForm();
  const interval = task.timing.intervalSeconds ?? Number(task.timing.expression);
  const unit = inferUnit(Number.isFinite(interval) ? interval : 300);
  return {
    ...base,
    title: task.title,
    prompt: task.prompt,
    target: task.target,
    kind: task.timing.kind,
    intervalValue: task.timing.kind === "every" || task.timing.kind === "after" ? unit.value : base.intervalValue,
    intervalUnit: task.timing.kind === "every" || task.timing.kind === "after" ? unit.unit : base.intervalUnit,
    timezone: task.timing.timezone ?? base.timezone,
    cron: task.timing.kind === "cron" ? task.timing.expression : base.cron,
    rrule: task.timing.kind === "rrule"
      ? task.timing.expression
      : base.rrule,
  };
}

function timingFromForm(form: FormState): { timing?: ScheduleTimingRequest; error?: string } {
  if (form.kind === "every" || form.kind === "after") {
    const value = Number(form.intervalValue);
    if (!Number.isFinite(value) || value <= 0) return { error: TEXT.automation.errors.intervalRequired };
    const seconds = Math.round(value * UNIT_SECONDS[form.intervalUnit]);
    if (seconds <= 0) return { error: TEXT.automation.errors.intervalRequired };
    return { timing: { kind: form.kind, seconds } };
  }
  if (form.kind === "cron") {
    const expression = form.cron.trim();
    if (!expression) return { error: TEXT.automation.errors.cronRequired };
    const timezone = form.timezone.trim();
    if (!timezone) return { error: TEXT.automation.errors.timezoneRequired };
    return { timing: { kind: "cron", expression, timezone } };
  }
  const rrule = form.rrule.trim();
  if (!rrule) return { error: TEXT.automation.errors.rruleRequired };
  const timezone = form.timezone.trim();
  return { timing: { kind: "rrule", rrule, ...(timezone ? { timezone } : {}) } };
}

function formatTime(value: string | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : formatStamp(date);
}

function formPreview(form: FormState): string {
  if (form.kind === "every" || form.kind === "after") {
    const seconds = Math.max(1, Number(form.intervalValue) || 1) * UNIT_SECONDS[form.intervalUnit];
    const interval = formatInterval(seconds);
    return form.kind === "every" ? TEXT.automation.timing.every(interval) : TEXT.automation.timing.after(interval);
  }
  if (form.kind === "cron") {
    return TEXT.automation.timing.cron(form.cron.trim() || "…", form.timezone.trim() || "UTC");
  }
  return TEXT.automation.timing.rrule(form.rrule.trim().replace(/\s+/gu, " ") || "…");
}

function errorMessage(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message.trim() ? reason.message : fallback;
}

export function AutomationPage({ client, sessionId, sessionTitle, onClose }: Props) {
  const [schedules, setSchedules] = useState<ScheduleTask[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [selectedId, setSelectedId] = useState<string>();
  const [mode, setMode] = useState<EditorMode>("none");
  const [tab, setTab] = useState<EditorTab>("rules");
  const [form, setForm] = useState<FormState>(emptyForm);
  const [saving, setSaving] = useState(false);
  const [pendingAction, setPendingAction] = useState<string>();
  const [armedDelete, setArmedDelete] = useState<string>();
  const [deliveries, setDeliveries] = useState<ScheduleDelivery[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string>();
  const deleteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [refreshTick, setRefreshTick] = useState(0);

  const selected = useMemo(() => schedules.find((task) => task.id === selectedId), [schedules, selectedId]);

  const load = useCallback(async (signal?: AbortSignal) => {
    if (!sessionId) { setSchedules([]); setLoading(false); return; }
    setLoading(true);
    setLoadError(undefined);
    try {
      const result = await listSchedules(client, sessionId, signal);
      setSchedules(result.schedules);
      setSelectedId((current) => current !== undefined && result.schedules.some((task) => task.id === current) ? current : undefined);
    } catch (reason) {
      if (signal?.aborted) return;
      setLoadError(errorMessage(reason, TEXT.automation.errors.load));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [client, sessionId]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, refreshTick]);

  useEffect(() => () => { if (deleteTimer.current) clearTimeout(deleteTimer.current); }, []);

  useEffect(() => {
    if (armedDelete === undefined) return undefined;
    deleteTimer.current = setTimeout(() => setArmedDelete(undefined), DELETE_ARM_MS);
    return () => { if (deleteTimer.current) clearTimeout(deleteTimer.current); };
  }, [armedDelete]);

  const loadHistory = useCallback(async (id: string, signal?: AbortSignal) => {
    if (!sessionId) return;
    setHistoryLoading(true);
    setHistoryError(undefined);
    try {
      const result = await listScheduleHistory(client, sessionId, id);
      if (!signal?.aborted) setDeliveries(result.deliveries);
    } catch (reason) {
      if (!signal?.aborted) setHistoryError(errorMessage(reason, TEXT.automation.errors.history));
    } finally {
      if (!signal?.aborted) setHistoryLoading(false);
    }
  }, [client, sessionId]);

  useEffect(() => {
    if (tab !== "history" || selectedId === undefined) return undefined;
    const controller = new AbortController();
    void loadHistory(selectedId, controller.signal);
    return () => controller.abort();
  }, [loadHistory, selectedId, tab]);

  const openNew = () => {
    setMode("new");
    setSelectedId(undefined);
    setForm(emptyForm());
    setTab("rules");
    setActionError(undefined);
    setDeliveries([]);
  };

  const openTask = (task: ScheduleTask) => {
    setMode("edit");
    setSelectedId(task.id);
    setForm(formFromTask(task));
    setTab("rules");
    setActionError(undefined);
    setDeliveries([]);
  };

  const closeEditor = () => {
    setMode("none");
    setSelectedId(undefined);
    setActionError(undefined);
  };

  const updateForm = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
  };

  const save = async () => {
    if (!sessionId || saving) return;
    const title = form.title.trim();
    if (!title) { setActionError(TEXT.automation.errors.titleRequired); return; }
    const prompt = form.prompt.trim();
    if (!prompt) { setActionError(TEXT.automation.errors.promptRequired); return; }
    const { timing, error } = timingFromForm(form);
    if (!timing) { setActionError(error); return; }
    setSaving(true);
    setActionError(undefined);
    try {
      if (mode === "new") {
        const created = await createSchedule(client, sessionId, { title, prompt, timing, target: form.target });
        setSchedules((current) => [created, ...current.filter((task) => task.id !== created.id)]);
        setSelectedId(created.id);
        setMode("edit");
        setForm(formFromTask(created));
      } else if (selected) {
        const updated = await updateSchedule(client, sessionId, selected.id, {
          title, prompt, timing, target: form.target, action: "update", expectedUpdatedAt: selected.updatedAt,
        });
        setSchedules((current) => current.map((task) => task.id === updated.id ? updated : task));
        setForm(formFromTask(updated));
      }
    } catch (reason) {
      setActionError(errorMessage(reason, TEXT.automation.errors.save));
    } finally {
      setSaving(false);
    }
  };

  const togglePause = async (task: ScheduleTask) => {
    if (!sessionId || pendingAction !== undefined) return;
    setPendingAction(task.id);
    setActionError(undefined);
    try {
      const updated = await updateSchedule(client, sessionId, task.id, {
        action: task.state === "active" ? "pause" : "resume",
        expectedUpdatedAt: task.updatedAt,
      });
      setSchedules((current) => current.map((entry) => entry.id === updated.id ? updated : entry));
      if (selectedId === updated.id) setForm(formFromTask(updated));
    } catch (reason) {
      setActionError(errorMessage(reason, task.state === "active" ? TEXT.automation.errors.pause : TEXT.automation.errors.resume));
    } finally {
      setPendingAction(undefined);
    }
  };

  const remove = async (task: ScheduleTask) => {
    if (!sessionId || pendingAction !== undefined) return;
    if (armedDelete !== task.id) {
      setArmedDelete(task.id);
      setActionError(undefined);
      return;
    }
    setArmedDelete(undefined);
    setPendingAction(task.id);
    setActionError(undefined);
    try {
      await deleteSchedule(client, sessionId, task.id, task.updatedAt);
      setSchedules((current) => current.filter((entry) => entry.id !== task.id));
      if (selectedId === task.id) closeEditor();
    } catch (reason) {
      setActionError(errorMessage(reason, TEXT.automation.errors.delete));
    } finally {
      setPendingAction(undefined);
    }
  };

  const title = sessionTitle?.trim() || TEXT.automation.sessionUntitled;
  const editing = mode !== "none";

  return (
    <div aria-label={TEXT.automation.title} className="automation-page" role="region">
      <div className="automation-topbar">
        <button className="automation-back" onClick={onClose} type="button">{TEXT.automation.back}</button>
        <div className="automation-heading">
          <h1>{TEXT.automation.title}</h1>
          {sessionId ? <span className="automation-session">{TEXT.automation.sessionContext(title)}</span> : null}
        </div>
        <div className="automation-top-actions">
          <button className="automation-secondary" disabled={loading || !sessionId} onClick={() => setRefreshTick((tick) => tick + 1)} type="button">
            {TEXT.automation.refresh}
          </button>
          <button className="automation-primary" disabled={!sessionId} onClick={openNew} type="button">
            {TEXT.automation.newTask}
          </button>
        </div>
      </div>
      <div className="automation-scroll">
        {!sessionId ? (
          <div className="automation-empty">
            <h2>{TEXT.automation.emptyTitle}</h2>
            <p>{TEXT.automation.noSession}</p>
          </div>
        ) : (
          <div className="automation-layout">
            <section aria-label={TEXT.automation.listTitle} className="automation-list-pane">
              <p className="automation-subtitle">{TEXT.automation.subtitle}</p>
              {loadError ? <div className="automation-error" role="alert">{loadError}</div> : null}
              {actionError && !editing ? <div className="automation-error" role="alert">{actionError}</div> : null}
              {loading && schedules.length === 0 ? (
                <div className="automation-placeholder">{TEXT.automation.loading}</div>
              ) : schedules.length === 0 ? (
                <div className="automation-empty">
                  <h2>{TEXT.automation.emptyTitle}</h2>
                  <p>{TEXT.automation.emptyHint}</p>
                </div>
              ) : (
                <ul className="automation-list">
                  {schedules.map((task) => (
                    <li key={task.id}>
                      <div className={`automation-card${selectedId === task.id ? " is-selected" : ""}`}>
                        <button className="automation-card-main" onClick={() => openTask(task)} type="button">
                          <span className="automation-card-head">
                            <strong>{task.title}</strong>
                            <span className={`automation-state is-${task.state}`}>{scheduleStateLabel(task.state)}</span>
                          </span>
                          <span className="automation-card-prompt">{task.prompt}</span>
                          <span className="automation-card-meta">
                            <span>{scheduleTimingLabel(task.timing)}</span>
                            <span>{scheduleTargetLabel(task.target)}</span>
                          </span>
                          <span className="automation-card-foot">
                            <span>{task.nextAt ? TEXT.automation.nextRun(formatTime(task.nextAt)) : TEXT.automation.nextRunNone}</span>
                            <span>{TEXT.automation.lastRun(scheduleLastDeliveryLabel(task.lastDelivery))}</span>
                          </span>
                        </button>
                        <div className="automation-card-actions">
                          {task.state !== "ended" ? (
                            <button
                              className="automation-link"
                              disabled={pendingAction !== undefined}
                              onClick={() => void togglePause(task)}
                              type="button"
                            >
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
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {editing ? (
              <section aria-label={mode === "new" ? TEXT.automation.editorTitleNew : TEXT.automation.editorTitleEdit} className="automation-editor">
                <div className="automation-editor-head">
                  <h2>{mode === "new" ? TEXT.automation.editorTitleNew : TEXT.automation.editorTitleEdit}</h2>
                  <button className="automation-link" onClick={closeEditor} type="button">{TEXT.automation.actions.close}</button>
                </div>
                {mode === "edit" ? (
                  <div className="automation-tabs" role="tablist">
                    <button
                      aria-selected={tab === "rules"}
                      className={tab === "rules" ? "is-active" : ""}
                      onClick={() => setTab("rules")}
                      role="tab"
                      type="button"
                    >
                      {TEXT.automation.tabs.rules}
                    </button>
                    <button
                      aria-selected={tab === "history"}
                      className={tab === "history" ? "is-active" : ""}
                      onClick={() => setTab("history")}
                      role="tab"
                      type="button"
                    >
                      {TEXT.automation.tabs.history}
                    </button>
                  </div>
                ) : null}
                {actionError && editing ? <div className="automation-error" role="alert">{actionError}</div> : null}
                {tab === "history" && mode === "edit" ? (
                  <div className="automation-history">
                    {historyLoading ? <div className="automation-placeholder">{TEXT.automation.history.loading}</div> : null}
                    {historyError ? <div className="automation-error" role="alert">{historyError}</div> : null}
                    {!historyLoading && deliveries.length === 0 ? (
                      <div className="automation-placeholder">{TEXT.automation.history.empty}</div>
                    ) : (
                      <table className="automation-history-table">
                        <thead>
                          <tr>
                            <th>{TEXT.automation.history.dueAt}</th>
                            <th>{TEXT.automation.history.deliveredAt}</th>
                            <th>{TEXT.automation.history.state}</th>
                            <th>{TEXT.automation.history.target}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {deliveries.map((delivery) => (
                            <tr key={delivery.id}>
                              <td>{formatTime(delivery.dueAt)}</td>
                              <td>{formatTime(delivery.deliveredAt)}</td>
                              <td>
                                <span className={`automation-delivery is-${delivery.state}`}>{scheduleDeliveryLabel(delivery.state)}</span>
                                {delivery.error ? <span className="automation-delivery-error">{delivery.error}</span> : null}
                              </td>
                              <td>{scheduleTargetLabel(delivery.target)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                ) : (
                  <div className="automation-form">
                    <label className="automation-field">
                      <span>{TEXT.automation.fields.title}</span>
                      <input
                        onChange={(event) => updateForm("title", event.target.value)}
                        placeholder={TEXT.automation.fields.titlePlaceholder}
                        value={form.title}
                      />
                    </label>
                    <label className="automation-field">
                      <span>{TEXT.automation.fields.prompt}</span>
                      <textarea
                        onChange={(event) => updateForm("prompt", event.target.value)}
                        placeholder={TEXT.automation.fields.promptPlaceholder}
                        rows={4}
                        value={form.prompt}
                      />
                    </label>
                    <label className="automation-field">
                      <span>{TEXT.automation.fields.target}</span>
                      <select onChange={(event) => updateForm("target", event.target.value as ScheduleTarget)} value={form.target}>
                        {(["this_session", "new_once", "new"] as const).map((target) => (
                          <option key={target} value={target}>{scheduleTargetLabel(target)}</option>
                        ))}
                      </select>
                    </label>
                    <div className="automation-field-row">
                      <label className="automation-field">
                        <span>{TEXT.automation.fields.timingKind}</span>
                        <select onChange={(event) => updateForm("kind", event.target.value as ScheduleTimingKind)} value={form.kind}>
                          {(["every", "after", "cron", "rrule"] as const).map((kind) => (
                            <option key={kind} value={kind}>{TEXT.automation.timingKind[kind]}</option>
                          ))}
                        </select>
                      </label>
                      {form.kind === "every" || form.kind === "after" ? (
                        <label className="automation-field">
                          <span>{TEXT.automation.fields.interval}</span>
                          <span className="automation-interval">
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
                          </span>
                        </label>
                      ) : null}
                    </div>
                    {form.kind === "cron" ? (
                      <div className="automation-field-row">
                        <label className="automation-field">
                          <span>{TEXT.automation.fields.cron}</span>
                          <input
                            onChange={(event) => updateForm("cron", event.target.value)}
                            placeholder={TEXT.automation.fields.cronPlaceholder}
                            value={form.cron}
                          />
                        </label>
                        <label className="automation-field">
                          <span>{TEXT.automation.fields.timezone}</span>
                          <input
                            onChange={(event) => updateForm("timezone", event.target.value)}
                            placeholder={TEXT.automation.fields.timezonePlaceholder}
                            value={form.timezone}
                          />
                        </label>
                      </div>
                    ) : null}
                    {form.kind === "rrule" ? (
                      <>
                        <label className="automation-field">
                          <span>{TEXT.automation.fields.rrule}</span>
                          <textarea
                            onChange={(event) => updateForm("rrule", event.target.value)}
                            placeholder={TEXT.automation.fields.rrulePlaceholder}
                            rows={3}
                            value={form.rrule}
                          />
                        </label>
                        <label className="automation-field">
                          <span>{TEXT.automation.fields.timezone}</span>
                          <input
                            onChange={(event) => updateForm("timezone", event.target.value)}
                            placeholder={TEXT.automation.fields.timezonePlaceholder}
                            value={form.timezone}
                          />
                        </label>
                      </>
                    ) : null}
                    <p className="automation-preview">{formPreview(form)}</p>
                    {selected ? (
                      <div className="automation-editor-meta">
                        <span>{selected.nextAt ? TEXT.automation.nextRun(formatTime(selected.nextAt)) : TEXT.automation.nextRunNone}</span>
                      </div>
                    ) : null}
                    <div className="automation-form-actions">
                      <button className="automation-secondary" onClick={closeEditor} type="button">{TEXT.automation.actions.cancel}</button>
                      <button className="automation-primary" disabled={saving} onClick={() => void save()} type="button">
                        {saving ? TEXT.automation.actions.saving : mode === "new" ? TEXT.automation.actions.create : TEXT.automation.actions.save}
                      </button>
                    </div>
                  </div>
                )}
              </section>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
