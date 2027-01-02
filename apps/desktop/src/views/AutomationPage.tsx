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
  getSchedule,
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
  initialTask?: ScheduleTask;
  initialScheduleId?: string;
  sessionId?: string;
  sessionTitle?: string;
  onOpenSession?: (sessionId: string) => void;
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

function timezoneLabel(zone: string): string {
  try {
    const offsetName = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "shortOffset" }).formatToParts(new Date())
      .find((part) => part.type === "timeZoneName")?.value ?? "GMT";
    const match = /GMT([+-])(\d{1,2})(?::(\d{2}))?/u.exec(offsetName);
    let offset = "UTC+00:00";
    if (match) {
      const sign = match[1] === "-" ? "-" : "+";
      offset = `UTC${sign}${match[2]!.padStart(2, "0")}:${(match[3] ?? "00").padStart(2, "0")}`;
    } else if (/GMT|UTC/u.test(offsetName)) {
      offset = "UTC+00:00";
    }
    const name = new Intl.DateTimeFormat(TEXT.languageTag, { timeZone: zone, timeZoneName: "long" }).formatToParts(new Date())
      .find((part) => part.type === "timeZoneName")?.value;
    return name ? `${offset} · ${name}` : offset;
  } catch {
    return zone;
  }
}

function repeatChoice(form: FormState): string {
  if (form.kind === "daily") return "daily";
  if (form.kind === "weekly") return "weekly";
  if (form.kind === "cron") return "cron";
  return form.intervalUnit === "hours" ? "everyHours" : form.intervalUnit === "days" ? "everyDays" : "everyMinutes";
}

function applyRepeatChoice(form: FormState, choice: string): FormState {
  if (choice === "daily") return { ...form, kind: "daily" };
  if (choice === "weekly") return { ...form, kind: "weekly" };
  if (choice === "cron") return { ...form, kind: "cron" };
  const unit: IntervalUnit = choice === "everyHours" ? "hours" : choice === "everyDays" ? "days" : "minutes";
  return { ...form, kind: "interval", intervalUnit: unit };
}

function relativeFuture(value: string | undefined): string {
  if (!value) return "";
  const diff = Date.parse(value) - Date.now();
  if (!Number.isFinite(diff) || diff <= 0) return "";
  const seconds = Math.round(diff / 1000);
  if (seconds < 60) return TEXT.automation.nextRelative.seconds(seconds);
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return TEXT.automation.nextRelative.minutes(minutes);
  return TEXT.automation.nextRelative.hours(Math.round(minutes / 60));
}

function formatTime(value: string | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : formatStamp(date);
}

function errorMessage(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message.trim() ? reason.message : fallback;
}

function timingFields(form: FormState): string {
  return JSON.stringify({
    kind: form.kind, intervalValue: form.intervalValue, intervalUnit: form.intervalUnit,
    dailyTime: form.dailyTime, weeklyDay: form.weeklyDay, weeklyTime: form.weeklyTime,
    cron: form.cron, timezone: form.kind === "interval" ? null : form.timezone,
  });
}

function targetOf(form: FormState): ScheduleTarget {
  return form.targetMode === "related" ? "this_session" : form.independentTarget;
}

export function AutomationPage({ client, initialTask, initialScheduleId, sessionId, sessionTitle, onOpenSession, onClose }: Props) {
  const [schedules, setSchedules] = useState<ScheduleTask[]>(initialTask ? [initialTask] : []);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const initialKey = initialTask?.id ?? initialScheduleId ?? "";
  const [selectedId, setSelectedId] = useState<string | undefined>(initialTask?.id);
  const [mode, setMode] = useState<ViewMode>(initialTask || initialScheduleId ? "edit" : "list");
  const [openTabs, setOpenTabs] = useState<Array<{ key: string; isNew?: boolean }>>(() => initialKey ? [{ key: initialKey }] : []);
  const [activeTabKey, setActiveTabKey] = useState<string | undefined>(initialKey || undefined);
  const newTabSeq = useRef(1);
  const [tab, setTab] = useState<EditorTab>("rules");
  const [form, setForm] = useState<FormState>(initialTask ? formFromTask(initialTask) : emptyForm);
  const [saving, setSaving] = useState(false);
  const [pendingAction, setPendingAction] = useState<string>();
  const [armedDelete, setArmedDelete] = useState<string>();
  const [deliveries, setDeliveries] = useState<ScheduleDelivery[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [refreshEpoch, setRefreshEpoch] = useState(0);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [missing, setMissing] = useState(false);
  const deleteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** Tasks this panel has seen in a loaded list; a tab whose task later stops
   *  being listed was deleted outside this view and must not stay editable. */
  const knownTaskIds = useRef<Set<string>>(new Set(initialTask ? [initialTask.id] : []));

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
    if (initialTask !== undefined || initialScheduleId === undefined || sessionId === undefined) return undefined;
    const controller = new AbortController();
    void getSchedule(client, sessionId, initialScheduleId).then((task) => {
      if (controller.signal.aborted) return;
      setSchedules([task]);
      openTask(task);
    }).catch(() => {
      if (!controller.signal.aborted) setMissing(true);
    });
    return () => controller.abort();
  }, [client, initialScheduleId, initialTask, sessionId]);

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

  // A tab whose task was listed before and is no longer listed (deleted from
  // the list or another window) must not keep an editable stale form.
  useEffect(() => {
    const present = new Set(schedules.map((task) => task.id));
    for (const id of present) knownTaskIds.current.add(id);
    const stale = openTabs.filter((entry) => !entry.isNew && knownTaskIds.current.has(entry.key) && !present.has(entry.key));
    if (stale.length === 0) return;
    for (const entry of stale) knownTaskIds.current.delete(entry.key);
    const staleKeys = new Set(stale.map((entry) => entry.key));
    const remaining = openTabs.filter((entry) => !staleKeys.has(entry.key));
    setOpenTabs(remaining);
    if (activeTabKey === undefined || !staleKeys.has(activeTabKey)) return;
    const index = openTabs.findIndex((entry) => entry.key === activeTabKey);
    const next = remaining[Math.min(index, remaining.length - 1)];
    setActionsOpen(false);
    setTab("rules");
    setError(undefined);
    setDeliveries([]);
    if (next === undefined) {
      setActiveTabKey(undefined);
      setSelectedId(undefined);
      if (mode !== "list") onClose();
      return;
    }
    setActiveTabKey(next.key);
    if (next.isNew) {
      setMode("new");
      setSelectedId(undefined);
      setForm(emptyForm());
      return;
    }
    const task = schedules.find((entry) => entry.id === next.key);
    if (task) {
      setMode("edit");
      setSelectedId(next.key);
      setForm(formFromTask(task));
    }
  }, [activeTabKey, mode, onClose, openTabs, schedules]);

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
  }, [client, mode, refreshEpoch, selectedId, sessionId, tab]);

  const refresh = () => {
    setError(undefined);
    setRefreshEpoch((epoch) => epoch + 1);
    void load();
  };

  const openList = () => {
    setActionsOpen(false);
    setMode("list");
    setSelectedId(undefined);
    setActiveTabKey(undefined);
    setError(undefined);
    setTab("rules");
  };

  const activateTab = (tab: { key: string; isNew?: boolean }) => {
    setActionsOpen(false);
    setTab("rules");
    setError(undefined);
    setDeliveries([]);
    if (tab.isNew) {
      setActiveTabKey(tab.key);
      setMode("new");
      setSelectedId(undefined);
      setForm(emptyForm());
      return;
    }
    const task = schedules.find((entry) => entry.id === tab.key);
    if (task === undefined) {
      // The task is gone: never show the previously active task's form under
      // this tab; drop the stale tab and keep the neighbour or list.
      closeTab(tab.key);
      return;
    }
    setActiveTabKey(tab.key);
    setMode("edit");
    setSelectedId(tab.key);
    setForm(formFromTask(task));
  };

  const openNew = () => {
    const key = `new:${newTabSeq.current++}`;
    setOpenTabs((current) => [...current, { key, isNew: true }]);
    setActiveTabKey(key);
    setActionsOpen(false);
    setMode("new");
    setSelectedId(undefined);
    setForm(emptyForm());
    setTab("rules");
    setError(undefined);
    setDeliveries([]);
  };

  const openTask = (task: ScheduleTask) => {
    setOpenTabs((current) => current.some((tab) => tab.key === task.id) ? current : [...current, { key: task.id }]);
    setActiveTabKey(task.id);
    setActionsOpen(false);
    setMode("edit");
    setSelectedId(task.id);
    setForm(formFromTask(task));
    setTab("rules");
    setError(undefined);
    setDeliveries([]);
  };

  const closeTab = (key: string) => {
    const index = openTabs.findIndex((tab) => tab.key === key);
    const remaining = openTabs.filter((tab) => tab.key !== key);
    setOpenTabs(remaining);
    if (activeTabKey !== key) return;
    const next = remaining[Math.min(index, remaining.length - 1)];
    if (next) {
      activateTab(next);
    } else {
      onClose();
    }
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
        setOpenTabs((current) => current.map((tab) => tab.key === activeTabKey ? { key: created.id } : tab));
        setActiveTabKey(created.id);
        setSelectedId(created.id);
        setMode("edit");
        setForm(formFromTask(created));
      } else if (selected) {
        const baseline = formFromTask(selected);
        const target = targetOf(form);
        const updated = await updateSchedule(client, sessionId, selected.id, {
          title, prompt,
          ...(target === selected.target ? {} : { target }),
          ...(timingFields(form) === timingFields(baseline) ? {} : { timing }),
          action: "update",
          expectedUpdatedAt: selected.updatedAt,
        });
        setSchedules((current) => current.map((task) => task.id === updated.id ? updated : task));
        setSelectedId(updated.id);
        setForm(formFromTask(updated));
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
      // Close the deleted task's tab whether it was active or in the background.
      closeTab(task.id);
    } catch (reason) {
      setError(errorMessage(reason, TEXT.automation.errors.delete));
    } finally {
      setPendingAction(undefined);
    }
  };

  const title = sessionTitle?.trim() || TEXT.automation.sessionUntitled;
  const editing = mode !== "list";
  const dirty = mode === "new"
    ? form.title.trim() !== "" || form.prompt.trim() !== ""
    : selected !== undefined && JSON.stringify(form) !== JSON.stringify(formFromTask(selected));
  const timezoneChoices = useMemo(() => {
    const list = [form.timezone, "Asia/Shanghai", "Etc/GMT-8", "UTC", "Asia/Tokyo", "Europe/London", "America/New_York"];
    return [...new Set(list.filter((zone) => zone.trim() !== ""))];
  }, [form.timezone]);

  if (missing) {
    return (
      <aside aria-label={TEXT.automation.title} className="automation-panel" role="complementary">
        <div className="automation-tabstrip">
          <div className="automation-window-tab"><span>{TEXT.automation.unavailableTitle}</span></div>
        </div>
        <div className="automation-unavailable">
          <svg aria-hidden="true" fill="none" height="22" stroke="currentColor" strokeLinecap="round" strokeWidth="1.5" viewBox="0 0 24 24" width="22">
            <circle cx="12" cy="12" r="8" /><path d="M12 7.5V12l3 2" />
          </svg>
          <p>{TEXT.automation.unavailableBody}</p>
        </div>
      </aside>
    );
  }

  return (
    <aside aria-label={TEXT.automation.title} className="automation-panel" role="complementary">
      {editing ? (
        <div className="automation-tabstrip">
          {openTabs.map((tab) => {
            const task = schedules.find((entry) => entry.id === tab.key);
            const label = tab.isNew
              ? TEXT.automation.editorTitleNew
              : tab.key === activeTabKey ? (form.title.trim() || task?.title || TEXT.automation.editorTitleNew) : (task?.title ?? tab.key);
            return (
              <div className={`automation-window-tab${tab.key === activeTabKey ? " is-active" : ""}`} key={tab.key}>
                <button className="automation-tab-label" onClick={() => activateTab(tab)} type="button">
                  <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeWidth="1.6" viewBox="0 0 24 24" width="14">
                    <circle cx="12" cy="12" r="8" /><path d="M12 7.5V12l3 2" />
                  </svg>
                  <span>{label}</span>
                </button>
                <button aria-label={TEXT.automation.actions.close} className="automation-tab-close" onClick={() => closeTab(tab.key)} type="button">×</button>
              </div>
            );
          })}
          <button aria-label={TEXT.automation.newTask} className="automation-add" disabled={!sessionId} onClick={openNew} title={TEXT.automation.newTask} type="button">
            <svg aria-hidden="true" fill="none" height="16" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" viewBox="0 0 24 24" width="16">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
        </div>
      ) : (
        <header className="automation-panel-head">
          <h1 className="automation-panel-title">{TEXT.automation.title}</h1>
          <button aria-label={TEXT.automation.newTask} className="automation-add" disabled={!sessionId} onClick={openNew} title={TEXT.automation.newTask} type="button">
            <svg aria-hidden="true" fill="none" height="18" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" viewBox="0 0 24 24" width="18">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
        </header>
      )}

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
            <span className="automation-tab-icons">
              {mode === "edit" ? (
                <button aria-label={TEXT.automation.actions.backToList} onClick={openList} title={TEXT.automation.actions.backToList} type="button">
                  <svg aria-hidden="true" fill="none" height="16" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5" viewBox="0 0 24 24" width="16">
                    <path d="M15 6l-6 6 6 6" />
                  </svg>
                </button>
              ) : null}
              {mode === "edit" ? (
                <button aria-label={TEXT.automation.refresh} disabled={loading} onClick={refresh} title={TEXT.automation.refresh} type="button">
                  <svg aria-hidden="true" fill="none" height="16" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5" viewBox="0 0 24 24" width="16">
                    <path d="M20 12a8 8 0 1 1-2.3-5.6M20 4v4h-4" />
                  </svg>
                </button>
              ) : null}
              <button aria-label={TEXT.automation.subtitle} onClick={() => setInfoOpen((open) => !open)} title={TEXT.automation.subtitle} type="button">
                <svg aria-hidden="true" fill="none" height="16" stroke="currentColor" strokeLinecap="round" strokeWidth="1.5" viewBox="0 0 24 24" width="16">
                  <circle cx="12" cy="12" r="8.5" /><path d="M12 10.5v5M12 7.8v.2" />
                </svg>
              </button>
              {mode === "edit" && selected ? (
                <button aria-label={TEXT.automation.actions.more} onClick={() => setActionsOpen((open) => !open)} title={TEXT.automation.actions.more} type="button">
                  <svg aria-hidden="true" fill="currentColor" viewBox="0 0 24 24" height="16" width="16">
                    <circle cx="5" cy="12" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="19" cy="12" r="1.5" />
                  </svg>
                </button>
              ) : null}
            </span>
            {actionsOpen && selected ? (
              <div className="automation-actions-menu" role="menu">
                {selected.state !== "ended" ? (
                  <button onClick={() => { setActionsOpen(false); void togglePause(selected); }} role="menuitem" type="button">
                    {selected.state === "active" ? TEXT.automation.actions.pause : TEXT.automation.actions.resume}
                  </button>
                ) : null}
                <button
                  className="is-danger"
                  onClick={() => {
                    if (armedDelete === selected.id) setActionsOpen(false);
                    void remove(selected);
                  }}
                  role="menuitem"
                  type="button"
                >
                  {armedDelete === selected.id ? TEXT.automation.actions.deleteConfirm(selected.title) : TEXT.automation.actions.delete}
                </button>
              </div>
            ) : null}
          </div>
          {infoOpen ? <div className="automation-info-note">{TEXT.automation.subtitle}</div> : null}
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
              <div className="automation-detail">
                {selected !== undefined || mode === "edit" ? (
                  <>
                    <h1 className="automation-detail-title">{form.title.trim() || selected?.title || TEXT.automation.editorTitleNew}</h1>
                    <div className="automation-detail-subtitle">
                      {selected?.nextAt
                        ? TEXT.automation.nextRunRelative(formatTime(selected.nextAt), relativeFuture(selected.nextAt))
                        : TEXT.automation.nextRunNone}
                    </div>
                  </>
                ) : null}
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
                      rows={4}
                      value={form.prompt}
                    />
                  </label>
                  <label className="automation-setting-row">
                    <span>{TEXT.automation.fields.target}</span>
                    <select
                      aria-label={TEXT.automation.fields.target}
                      onChange={(event) => {
                        const value = event.target.value as ScheduleTarget;
                        if (value === "this_session") { updateForm("targetMode", "related"); return; }
                        updateForm("targetMode", "independent");
                        updateForm("independentTarget", value === "new" ? "new" : "new_once");
                      }}
                      value={targetOf(form)}
                    >
                      <option value="this_session">{scheduleTargetLabel("this_session")}</option>
                      <option value="new_once">{scheduleTargetLabel("new_once")}</option>
                      <option value="new">{scheduleTargetLabel("new")}</option>
                    </select>
                  </label>

                  <div className="automation-section-label">{TEXT.automation.fields.runTime}</div>
                  <div className="automation-timing-card">
                    <label className="automation-setting-row">
                      <span>{TEXT.automation.fields.repeat}</span>
                      <select
                        aria-label={TEXT.automation.fields.repeat}
                        onChange={(event) => setForm((current) => applyRepeatChoice(current, event.target.value))}
                        value={repeatChoice(form)}
                      >
                        {(["everyMinutes", "everyHours", "everyDays", "daily", "weekly", "cron"] as const).map((choice) => (
                          <option key={choice} value={choice}>{TEXT.automation.repeatChoice[choice]}</option>
                        ))}
                      </select>
                    </label>
                    {form.kind === "interval" ? (
                      <div className="automation-setting-row">
                        <label htmlFor="automation-repeat-interval">{TEXT.automation.fields.interval}</label>
                        <span className="automation-stepper">
                          <button
                            aria-label={TEXT.automation.actions.decrease}
                            onClick={() => updateForm("intervalValue", String(Math.max(1, (Number(form.intervalValue) || 1) - 1)))}
                            type="button"
                          >−</button>
                          <input
                            id="automation-repeat-interval"
                            min={1}
                            onChange={(event) => updateForm("intervalValue", event.target.value)}
                            step={1}
                            type="number"
                            value={form.intervalValue}
                          />
                          <button
                            aria-label={TEXT.automation.actions.increase}
                            onClick={() => updateForm("intervalValue", String((Number(form.intervalValue) || 0) + 1))}
                            type="button"
                          >+</button>
                        </span>
                      </div>
                    ) : null}
                    {form.kind === "daily" || form.kind === "weekly" ? (
                      <label className="automation-setting-row">
                        <span>{TEXT.automation.fields.time}</span>
                        <input
                          aria-label={TEXT.automation.fields.time}
                          onChange={(event) => updateForm(form.kind === "daily" ? "dailyTime" : "weeklyTime", event.target.value)}
                          placeholder="08:30"
                          value={form.kind === "daily" ? form.dailyTime : form.weeklyTime}
                        />
                      </label>
                    ) : null}
                    {form.kind === "weekly" ? (
                      <label className="automation-setting-row">
                        <span>{TEXT.automation.fields.weekday}</span>
                        <select
                          aria-label={TEXT.automation.fields.weekday}
                          onChange={(event) => updateForm("weeklyDay", event.target.value)}
                          value={form.weeklyDay}
                        >
                          {["0", "1", "2", "3", "4", "5", "6"].map((day) => (
                            <option key={day} value={day}>{(TEXT.automation.weekday as Record<string, string>)[day]}</option>
                          ))}
                        </select>
                      </label>
                    ) : null}
                    {form.kind === "cron" ? (
                      <label className="automation-setting-row is-stacked">
                        <span>{TEXT.automation.fields.cron}</span>
                        <input
                          onChange={(event) => updateForm("cron", event.target.value)}
                          placeholder={TEXT.automation.fields.cronPlaceholder}
                          value={form.cron}
                        />
                      </label>
                    ) : null}
                    <label className="automation-setting-row">
                      <span>{TEXT.automation.fields.timezone}</span>
                      <select
                        aria-label={TEXT.automation.fields.timezone}
                        onChange={(event) => updateForm("timezone", event.target.value)}
                        value={form.timezone}
                      >
                        {timezoneChoices.map((zone) => (
                          <option key={zone} value={zone}>{timezoneLabel(zone)}</option>
                        ))}
                      </select>
                    </label>
                  </div>

                  {form.targetMode === "related" && sessionTitle ? (
                    <div className="automation-linked-row">
                      <span>{TEXT.automation.fields.linkedSession}</span>
                      <button
                        onClick={() => {
                          if (sessionId && onOpenSession) onOpenSession(sessionId);
                          else onClose();
                        }}
                        type="button"
                      >
                        <span>{title}</span>
                        <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="14">
                          <path d="m9 6 6 6-6 6" />
                        </svg>
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>
            )}
          </div>
          {tab === "rules" ? (
            <footer className="automation-panel-foot">
              <button className="automation-discard" disabled={saving} onClick={() => { if (activeTabKey !== undefined) closeTab(activeTabKey); }} type="button">{TEXT.automation.actions.cancel}</button>
              <button className="automation-save" disabled={saving || !dirty} onClick={() => void save()} type="button">
                {saving ? TEXT.automation.actions.saving : mode === "new" ? TEXT.automation.actions.create : TEXT.automation.actions.save}
              </button>
            </footer>
          ) : null}
        </>
      )}
    </aside>
  );
}
