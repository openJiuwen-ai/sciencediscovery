// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { ScheduleError } from "./errors.js";

export type ScheduleTimingKind = "after" | "every" | "cron" | "rrule";

export type ScheduleTimingInput =
  | { kind: "after"; seconds: number }
  | { kind: "every"; seconds: number }
  | { kind: "cron"; expression: string; timezone: string }
  | { kind: "rrule"; rrule: string; timezone?: string };

/** Timing fields persisted with a task and returned by the HTTP API. */
export interface ScheduleTiming {
  kind: ScheduleTimingKind;
  /** Canonical expression: seconds for after/every, five fields for cron,
   *  DTSTART + RRULE lines for rrule. */
  expression: string;
  timezone?: string;
  intervalSeconds?: number;
}

export const MIN_SCHEDULE_INTERVAL_SECONDS = 60;
export const MAX_SCHEDULE_INTERVAL_SECONDS = 10 * 366 * 24 * 60 * 60;
export const MAX_RRULE_COUNT = 10_000;
export const MAX_RRULE_INTERVAL = 10_000;
export const MAX_RRULE_SEARCH_DAYS = 10 * 366;
const MAX_RRULE_PERIOD_ITERATIONS = 200_000;

const DAY_MS = 86_400_000;

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

interface CronFields {
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
  domWildcard: boolean;
  dowWildcard: boolean;
}

interface ByDayPart {
  weekday: number;
  nth?: number;
}

interface ParsedRrule {
  timezone: string;
  dtstart: LocalParts;
  dtstartAt: number;
  freq: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
  interval: number;
  count?: number;
  until?: number;
  byDay?: ByDayPart[];
  byHour?: number[];
  byMinute?: number[];
  byMonthDay?: number[];
  byMonth?: number[];
  expression: string;
}

export interface ParsedTiming {
  timing: ScheduleTiming;
  kind: ScheduleTimingKind;
  seconds?: number;
  timezone?: string;
  cron?: CronFields;
  rrule?: ParsedRrule;
}

const WEEKDAY_NUMBERS: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
const WEEKDAY_NAMES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function timingError(message: string): never {
  throw new ScheduleError("SCHEDULE_INVALID_TIMING", message, 400);
}

function intervalError(message: string): never {
  throw new ScheduleError("SCHEDULE_INTERVAL_TOO_SHORT", message, 400);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function integerValue(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) timingError(`${name} must be an integer`);
  return value;
}

export function normalizeTimezone(value: unknown, name = "timezone"): string {
  if (typeof value !== "string") timingError(`${name} must be an explicit IANA timezone such as Asia/Shanghai or UTC`);
  const timezone = value.trim();
  if (!timezone || timezone.length > 64) timingError(`${name} must be an explicit IANA timezone such as Asia/Shanghai or UTC`);
  if (!/^(?:UTC|GMT|[A-Za-z_][A-Za-z0-9_+\-]*(?:\/[A-Za-z0-9_+\-]+)+)$/u.test(timezone)) {
    timingError(`${name} must be an explicit IANA timezone such as Asia/Shanghai or UTC`);
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(0);
  } catch {
    timingError(`${name} is not a recognized IANA timezone: ${timezone}`);
  }
  return timezone;
}

function formatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatterCache.set(timezone, formatter);
  }
  return formatter;
}

/** Wall-clock fields at a UTC instant in the given timezone. */
function zonedParts(timezone: string, instant: number): LocalParts {
  const parts = formatterFor(timezone).formatToParts(new Date(instant));
  const values: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== "literal") values[part.type] = Number(part.value);
  }
  const hour = values.hour === 24 ? 0 : values.hour ?? 0;
  return {
    year: values.year ?? 0,
    month: values.month ?? 0,
    day: values.day ?? 0,
    hour,
    minute: values.minute ?? 0,
    second: values.second ?? 0,
  };
}

/** A UTC timestamp built from calendar fields without the Date.UTC 0-99
 *  year mapping (year 50 would otherwise become 1950). */
function fieldsToUtcMs(parts: LocalParts): number {
  const date = new Date(0);
  date.setUTCFullYear(parts.year, parts.month - 1, parts.day);
  date.setUTCHours(parts.hour, parts.minute, parts.second, 0);
  return date.getTime();
}

function offsetMs(timezone: string, instant: number): number {
  const truncated = Math.trunc(instant / 1000) * 1000;
  const local = zonedParts(timezone, truncated);
  return fieldsToUtcMs(local) - truncated;
}

/** Every UTC instant that displays as this wall time in the timezone. Empty
 *  during a DST jump; two entries during a fall-back overlap. */
function localToUtcCandidates(timezone: string, parts: LocalParts): number[] {
  const desired = fieldsToUtcMs(parts);
  const candidates = new Set<number>();
  for (const guess of [desired - offsetMs(timezone, desired), desired - offsetMs(timezone, desired - offsetMs(timezone, desired))]) {
    const check = zonedParts(timezone, guess);
    if (check.year === parts.year && check.month === parts.month && check.day === parts.day
      && check.hour === parts.hour && check.minute === parts.minute && check.second === parts.second) {
      candidates.add(guess);
    }
  }
  return [...candidates].sort((left, right) => left - right);
}

function daysInMonth(year: number, month: number): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month, 0);
  date.setUTCHours(0, 0, 0, 0);
  return date.getUTCDate();
}

function isCalendarDate(year: number, month: number, day: number): boolean {
  return Number.isInteger(year) && Number.isInteger(month) && Number.isInteger(day)
    && year >= 1 && year <= 9999 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

function localKey(parts: LocalParts): number {
  return fieldsToUtcMs({ ...parts, hour: parts.hour, minute: parts.minute, second: parts.second });
}

function parseDateParts(yearText: string, monthText: string, dayText: string, hourText: string, minuteText: string, secondText: string, label: string): LocalParts {
  const parts: LocalParts = {
    year: Number(yearText), month: Number(monthText), day: Number(dayText),
    hour: Number(hourText), minute: Number(minuteText), second: Number(secondText),
  };
  if (!isCalendarDate(parts.year, parts.month, parts.day)
    || parts.hour > 23 || parts.minute > 59 || parts.second > 59) {
    timingError(`${label} is not a valid timestamp`);
  }
  return parts;
}

function parseDateTimeValue(value: string, label: string, options: { allowDateOnly?: boolean } = {}): { parts: LocalParts; utc: boolean } {
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/u.exec(value);
  if (dateOnly) {
    if (!options.allowDateOnly) timingError(`${label} must include a time`);
    return { parts: parseDateParts(dateOnly[1]!, dateOnly[2]!, dateOnly[3]!, "23", "59", "59", label), utc: false };
  }
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/u.exec(value);
  if (!match) timingError(`${label} must use YYYYMMDDTHHMMSS[Z]`);
  return {
    parts: parseDateParts(match[1]!, match[2]!, match[3]!, match[4]!, match[5]!, match[6]!, label),
    utc: match[7] === "Z",
  };
}

function parseIntegerList(text: string, label: string, minimum: number, maximum: number, allowNegative: boolean): number[] {
  const values = new Set<number>();
  for (const token of text.split(",")) {
    if (!token) timingError(`${label} contains an empty value`);
    if (!/^-?\d+$/u.test(token)) timingError(`${label} must contain integers: ${token}`);
    const value = Number(token);
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum || (!allowNegative && value < 0) || value === 0 && minimum < 0) {
      timingError(`${label} value out of range: ${token}`);
    }
    values.add(value);
  }
  return [...values].sort((left, right) => left - right);
}

// ---------------------------------------------------------------------------
// cron (five fields, numeric only)

const CRON_FIELD_RANGES = [
  { name: "minute", minimum: 0, maximum: 59 },
  { name: "hour", minimum: 0, maximum: 23 },
  { name: "day-of-month", minimum: 1, maximum: 31 },
  { name: "month", minimum: 1, maximum: 12 },
  { name: "day-of-week", minimum: 0, maximum: 7 },
] as const;

function parseCronField(text: string, field: (typeof CRON_FIELD_RANGES)[number]): { values: number[]; wildcard: boolean } {
  if (!text) timingError(`cron ${field.name} field is empty`);
  const values = new Set<number>();
  const rangeSpan = field.maximum - field.minimum + 1;
  for (const item of text.split(",")) {
    if (!item) timingError(`cron ${field.name} field contains an empty list item`);
    const [base = "", stepText, extra] = item.split("/");
    if (extra !== undefined) timingError(`cron ${field.name} field has too many '/' segments: ${item}`);
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/u.test(stepText)) timingError(`cron ${field.name} step must be a positive integer`);
      step = Number(stepText);
      if (!Number.isSafeInteger(step) || step < 1 || step > rangeSpan) timingError(`cron ${field.name} step out of range: ${stepText}`);
    }
    let start: number;
    let end: number;
    if (base === "*") {
      if (stepText === undefined) { for (let value = field.minimum; value <= field.maximum; value++) values.add(value); continue; }
      start = field.minimum;
      end = field.maximum;
    } else {
      const range = /^(\d+)(?:-(\d+))?$/u.exec(base);
      if (!range) timingError(`cron ${field.name} field is invalid: ${item}`);
      start = Number(range[1]);
      end = range[2] === undefined ? (stepText === undefined ? start : field.maximum) : Number(range[2]);
      if (range[2] === undefined && stepText !== undefined) { start = Number(range[1]); end = field.maximum; }
      const low = field.minimum;
      const high = field.maximum;
      if (start < low || start > high || end < low || end > high || start > end) {
        timingError(`cron ${field.name} value out of range: ${item}`);
      }
    }
    for (let value = start; value <= end; value += step) values.add(value);
  }
  const normalized = [...values].map((value) => field.name === "day-of-week" && value === 7 ? 0 : value)
    .filter((value, index, list) => list.indexOf(value) === index)
    .sort((left, right) => left - right);
  return { values: normalized, wildcard: text === "*" };
}

function parseCron(expression: unknown): { expression: string; fields: CronFields } {
  if (typeof expression !== "string") timingError("cron expression must be a string");
  const normalized = expression.trim().replace(/\s+/gu, " ");
  if (!normalized) timingError("cron expression must contain five fields");
  const parts = normalized.split(" ");
  if (parts.length !== 5) timingError("cron expression must contain exactly five fields: minute hour day-of-month month day-of-week");
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts as [string, string, string, string, string];
  const minutes = parseCronField(minute, CRON_FIELD_RANGES[0]);
  const hours = parseCronField(hour, CRON_FIELD_RANGES[1]);
  const dom = parseCronField(dayOfMonth, CRON_FIELD_RANGES[2]);
  const months = parseCronField(month, CRON_FIELD_RANGES[3]);
  const dow = parseCronField(dayOfWeek, CRON_FIELD_RANGES[4]);
  if (dow.values.length === 0 || minutes.values.length === 0 || hours.values.length === 0) timingError("cron expression has no runnable times");
  return {
    expression: normalized,
    fields: {
      minutes: minutes.values, hours: hours.values, daysOfMonth: dom.values, months: months.values,
      daysOfWeek: dow.values, domWildcard: dom.wildcard, dowWildcard: dow.wildcard,
    },
  };
}

function calendarDateAddDays(date: { year: number; month: number; day: number }, days: number) {
  const instant = fieldsToUtcMs({ year: date.year, month: date.month, day: date.day, hour: 0, minute: 0, second: 0 }) + days * DAY_MS;
  const shifted = new Date(instant);
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

function compareDates(left: { year: number; month: number; day: number }, right: { year: number; month: number; day: number }): number {
  if (left.year !== right.year) return left.year - right.year;
  if (left.month !== right.month) return left.month - right.month;
  return left.day - right.day;
}

function dayOfWeek(date: { year: number; month: number; day: number }): number {
  return new Date(fieldsToUtcMs({ ...date, hour: 0, minute: 0, second: 0 })).getUTCDay();
}

function cronDayMatches(date: { year: number; month: number; day: number }, fields: CronFields): boolean {
  if (!fields.months.includes(date.month)) return false;
  const domMatch = fields.daysOfMonth.includes(date.day);
  const dowMatch = fields.daysOfWeek.includes(dayOfWeek(date));
  if (!fields.domWildcard && !fields.dowWildcard) return domMatch || dowMatch;
  if (!fields.domWildcard) return domMatch;
  if (!fields.dowWildcard) return dowMatch;
  return true;
}

function nextCron(expression: string, timezone: string, afterMs: number): number | undefined {
  const { fields } = parseCron(expression);
  const nowLocal = zonedParts(timezone, afterMs);
  let date = { year: nowLocal.year, month: nowLocal.month, day: nowLocal.day };
  const limit = calendarDateAddDays(date, MAX_RRULE_SEARCH_DAYS);
  for (let scanned = 0; compareDates(date, limit) <= 0 && scanned <= MAX_RRULE_SEARCH_DAYS + 2; scanned++) {
    if (cronDayMatches(date, fields)) {
      for (const hour of fields.hours) {
        for (const minute of fields.minutes) {
          const candidates = localToUtcCandidates(timezone, {
            year: date.year, month: date.month, day: date.day, hour, minute, second: 0,
          });
          const next = candidates.find((candidate) => candidate > afterMs);
          if (next !== undefined) return next;
        }
      }
    }
    date = calendarDateAddDays(date, 1);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// RRULE + DTSTART (bounded RFC 5545 subset)

function formatLocal(parts: LocalParts): string {
  const pad = (value: number, size = 2) => String(value).padStart(size, "0");
  return `${pad(parts.year, 4)}${pad(parts.month)}${pad(parts.day)}T${pad(parts.hour)}${pad(parts.minute)}${pad(parts.second)}`;
}

function formatUtcStamp(instant: number): string {
  const date = new Date(instant);
  return `${String(date.getUTCFullYear()).padStart(4, "0")}${String(date.getUTCMonth() + 1).padStart(2, "0")}${String(date.getUTCDate()).padStart(2, "0")}T${String(date.getUTCHours()).padStart(2, "0")}${String(date.getUTCMinutes()).padStart(2, "0")}${String(date.getUTCSeconds()).padStart(2, "0")}Z`;
}

function parseByDay(text: string, freq: string): ByDayPart[] {
  const result: ByDayPart[] = [];
  const seen = new Set<string>();
  for (const token of text.split(",")) {
    const match = /^([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)$/u.exec(token);
    if (!match) timingError(`RRULE BYDAY value is invalid: ${token}`);
    let nth: number | undefined;
    if (match[1] !== undefined) {
      nth = Number(match[1]);
      if (!Number.isSafeInteger(nth) || nth === 0 || Math.abs(nth) > 53) timingError(`RRULE BYDAY ordinal is out of range: ${token}`);
      if (freq === "DAILY" || freq === "WEEKLY") timingError(`RRULE BYDAY ordinals are not supported with FREQ=${freq}`);
    }
    const weekday = WEEKDAY_NUMBERS[match[2]!]!;
    const key = `${weekday}:${nth ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(nth === undefined ? { weekday } : { weekday, nth });
  }
  if (!result.length) timingError("RRULE BYDAY must contain at least one weekday");
  return result.sort((left, right) => left.weekday - right.weekday || (left.nth ?? 0) - (right.nth ?? 0));
}

function parseRruleInput(input: string, timezoneOption?: unknown): ParsedRrule {
  if (typeof input !== "string") timingError("rrule must be a string");
  if (!input.trim()) timingError("rrule must include DTSTART and RRULE");
  if (input.length > 4_000) timingError("rrule is too long");
  const lines = input.trim().replace(/\s+(RRULE:)/u, "\n$1").split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  let dtstartLine: string | undefined;
  let rruleLine: string | undefined;
  for (const line of lines) {
    if (line.startsWith("DTSTART")) {
      if (dtstartLine !== undefined) timingError("rrule may contain only one DTSTART line");
      dtstartLine = line;
    } else if (line.startsWith("RRULE:")) {
      if (rruleLine !== undefined) timingError("rrule may contain only one RRULE line");
      rruleLine = line;
    } else {
      timingError(`rrule contains an unsupported line: ${line.slice(0, 40)}`);
    }
  }
  if (!dtstartLine) timingError("rrule requires a DTSTART line");
  if (!rruleLine) timingError("rrule requires an RRULE line");

  const dtMatch = /^DTSTART(?:;TZID=([^:;]+))?:(\d{8}T\d{6})(Z?)$/u.exec(dtstartLine);
  if (!dtMatch) timingError("DTSTART must be DTSTART[;TZID=Area/City]:YYYYMMDDTHHMMSS[Z]");
  if (dtMatch[1] && dtMatch[3]) timingError("DTSTART cannot combine TZID with a trailing Z");
  const dtParsed = parseDateTimeValue(dtMatch[2]!, "DTSTART");
  const optionTimezone = timezoneOption === undefined || timezoneOption === null || timezoneOption === ""
    ? undefined : normalizeTimezone(timezoneOption);
  let timezone: string;
  if (dtMatch[3]) {
    timezone = "UTC";
    if (optionTimezone !== undefined && optionTimezone !== "UTC" && optionTimezone !== "GMT") {
      timingError(`timezone ${optionTimezone} conflicts with a UTC DTSTART`);
    }
  } else if (dtMatch[1]) {
    timezone = normalizeTimezone(dtMatch[1], "DTSTART TZID");
    if (optionTimezone !== undefined && optionTimezone !== timezone) {
      timingError(`timezone ${optionTimezone} conflicts with DTSTART TZID=${timezone}`);
    }
  } else {
    if (!optionTimezone) timingError("rrule requires an explicit timezone: use DTSTART;TZID=Area/City, a Z DTSTART, or a timezone argument");
    timezone = optionTimezone;
  }
  const dtCandidates = localToUtcCandidates(timezone, dtParsed.parts);
  if (!dtCandidates.length) timingError("DTSTART is not a valid local time in the selected timezone");

  const ruleText = rruleLine.slice("RRULE:".length);
  if (!ruleText) timingError("RRULE is empty");
  const parts = new Map<string, string>();
  for (const segment of ruleText.split(";")) {
    if (!segment) timingError("RRULE contains an empty segment");
    const index = segment.indexOf("=");
    if (index <= 0) timingError(`RRULE segment is invalid: ${segment}`);
    const key = segment.slice(0, index).toUpperCase();
    const value = segment.slice(index + 1).toUpperCase();
    if (!value) timingError(`RRULE ${key} has an empty value`);
    if (parts.has(key)) timingError(`RRULE repeats ${key}`);
    parts.set(key, value);
  }
  const allowedKeys = new Set(["FREQ", "INTERVAL", "COUNT", "UNTIL", "BYDAY", "BYHOUR", "BYMINUTE", "BYMONTHDAY", "BYMONTH"]);
  for (const key of parts.keys()) {
    if (!allowedKeys.has(key)) timingError(`RRULE part ${key} is not supported`);
  }
  const freqText = parts.get("FREQ");
  if (!freqText) timingError("RRULE requires FREQ");
  if (!["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(freqText)) {
    timingError(`RRULE FREQ=${freqText} is not supported; use DAILY, WEEKLY, MONTHLY or YEARLY`);
  }
  const freq = freqText as ParsedRrule["freq"];
  let interval = 1;
  if (parts.has("INTERVAL")) {
    const value = parts.get("INTERVAL")!;
    if (!/^\d+$/u.test(value)) timingError("RRULE INTERVAL must be a positive integer");
    interval = Number(value);
    if (!Number.isSafeInteger(interval) || interval < 1 || interval > MAX_RRULE_INTERVAL) {
      timingError(`RRULE INTERVAL must be between 1 and ${MAX_RRULE_INTERVAL}`);
    }
  }
  let count: number | undefined;
  if (parts.has("COUNT")) {
    const value = parts.get("COUNT")!;
    if (!/^\d+$/u.test(value)) timingError("RRULE COUNT must be a positive integer");
    count = Number(value);
    if (!Number.isSafeInteger(count) || count < 1 || count > MAX_RRULE_COUNT) {
      timingError(`RRULE COUNT must be between 1 and ${MAX_RRULE_COUNT}`);
    }
  }
  let until: number | undefined;
  if (parts.has("UNTIL")) {
    const untilParsed = parseDateTimeValue(parts.get("UNTIL")!, "RRULE UNTIL", { allowDateOnly: true });
    if (untilParsed.utc) {
      until = fieldsToUtcMs(untilParsed.parts);
    } else {
      const candidates = localToUtcCandidates(timezone, untilParsed.parts);
      if (!candidates.length) timingError("RRULE UNTIL is not a valid local time in the selected timezone");
      until = candidates[0];
    }
  }
  if (count !== undefined && until !== undefined) timingError("RRULE COUNT and UNTIL cannot be combined");
  const byDay = parts.has("BYDAY") ? parseByDay(parts.get("BYDAY")!, freq) : undefined;
  if (freq === "YEARLY" && byDay?.some((entry) => entry.nth !== undefined) && !parts.has("BYMONTH")) {
    timingError("RRULE BYDAY ordinals for YEARLY require BYMONTH");
  }
  const byHour = parts.has("BYHOUR") ? parseIntegerList(parts.get("BYHOUR")!, "RRULE BYHOUR", 0, 23, false) : undefined;
  const byMinute = parts.has("BYMINUTE") ? parseIntegerList(parts.get("BYMINUTE")!, "RRULE BYMINUTE", 0, 59, false) : undefined;
  const byMonthDay = parts.has("BYMONTHDAY") ? parseIntegerList(parts.get("BYMONTHDAY")!, "RRULE BYMONTHDAY", -31, 31, true) : undefined;
  if (byMonthDay?.includes(0)) timingError("RRULE BYMONTHDAY cannot contain 0");
  if (freq === "WEEKLY" && byMonthDay) timingError("RRULE BYMONTHDAY is not supported with FREQ=WEEKLY");
  const byMonth = parts.has("BYMONTH") ? parseIntegerList(parts.get("BYMONTH")!, "RRULE BYMONTH", 1, 12, false) : undefined;

  const canonicalRule = [
    `FREQ=${freq}`,
    ...(interval !== 1 ? [`INTERVAL=${interval}`] : []),
    ...(count !== undefined ? [`COUNT=${count}`] : []),
    ...(until !== undefined ? [`UNTIL=${formatUtcStamp(until)}`] : []),
    ...(byMonth ? [`BYMONTH=${byMonth.join(",")}`] : []),
    ...(byMonthDay ? [`BYMONTHDAY=${byMonthDay.join(",")}`] : []),
    ...(byDay ? [`BYDAY=${byDay.map((entry) => `${entry.nth ?? ""}${WEEKDAY_NAMES[entry.weekday]}`).join(",")}`] : []),
    ...(byHour ? [`BYHOUR=${byHour.join(",")}`] : []),
    ...(byMinute ? [`BYMINUTE=${byMinute.join(",")}`] : []),
  ].join(";");
  const canonicalDtstart = timezone === "UTC"
    ? `DTSTART:${formatLocal(dtParsed.parts)}Z`
    : `DTSTART;TZID=${timezone}:${formatLocal(dtParsed.parts)}`;
  return {
    timezone, dtstart: dtParsed.parts, dtstartAt: dtCandidates[0]!, freq, interval,
    ...(count !== undefined ? { count } : {}), ...(until !== undefined ? { until } : {}),
    ...(byDay ? { byDay } : {}), ...(byHour ? { byHour } : {}), ...(byMinute ? { byMinute } : {}),
    ...(byMonthDay ? { byMonthDay } : {}), ...(byMonth ? { byMonth } : {}),
    expression: `${canonicalDtstart}\nRRULE:${canonicalRule}`,
  };
}

interface Occurrence {
  at: number;
  index: number;
}

function weekdayOffsetFromMonday(weekday: number): number {
  return (weekday + 6) % 7;
}

function monthDaysForRule(rule: ParsedRrule, year: number, month: number): number[] {
  const dim = daysInMonth(year, month);
  let byMonthDayDays: number[] | undefined;
  if (rule.byMonthDay) {
    const days = new Set<number>();
    for (const value of rule.byMonthDay) {
      const day = value > 0 ? value : dim + value + 1;
      if (day >= 1 && day <= dim) days.add(day);
    }
    byMonthDayDays = [...days].sort((left, right) => left - right);
  }
  let byDayDays: number[] | undefined;
  if (rule.byDay) {
    const days = new Set<number>();
    for (const entry of rule.byDay) {
      if (entry.nth === undefined) {
        for (let day = 1; day <= dim; day++) {
          const date = { year, month, day };
          if (dayOfWeek(date) === entry.weekday) days.add(day);
        }
      } else {
        const matching: number[] = [];
        for (let day = 1; day <= dim; day++) {
          if (dayOfWeek({ year, month, day }) === entry.weekday) matching.push(day);
        }
        const index = entry.nth > 0 ? entry.nth - 1 : matching.length + entry.nth;
        if (index >= 0 && index < matching.length) days.add(matching[index]!);
      }
    }
    byDayDays = [...days].sort((left, right) => left - right);
  }
  if (byMonthDayDays && byDayDays) {
    const byDaySet = new Set(byDayDays);
    return byMonthDayDays.filter((day) => byDaySet.has(day));
  }
  if (byMonthDayDays) return byMonthDayDays;
  if (byDayDays) return byDayDays;
  return rule.dtstart.day <= dim ? [rule.dtstart.day] : [];
}

function periodAnchorDate(rule: ParsedRrule, k: number): { year: number; month: number; day: number } {
  const dtDate = { year: rule.dtstart.year, month: rule.dtstart.month, day: rule.dtstart.day };
  if (rule.freq === "DAILY") return calendarDateAddDays(dtDate, k * rule.interval);
  if (rule.freq === "WEEKLY") {
    const monday = calendarDateAddDays(dtDate, -weekdayOffsetFromMonday(dayOfWeek(dtDate)));
    return calendarDateAddDays(monday, k * rule.interval * 7);
  }
  if (rule.freq === "MONTHLY") {
    const monthIndex = rule.dtstart.year * 12 + (rule.dtstart.month - 1) + k * rule.interval;
    return { year: Math.floor(monthIndex / 12), month: (monthIndex % 12) + 1, day: 1 };
  }
  return { year: rule.dtstart.year + k * rule.interval, month: 1, day: 1 };
}

function periodLocalCandidates(rule: ParsedRrule, k: number): LocalParts[] {
  const hours = rule.byHour ?? [rule.dtstart.hour];
  const minutes = rule.byMinute ?? [rule.dtstart.minute];
  const times: Array<{ hour: number; minute: number }> = [];
  for (const hour of hours) for (const minute of minutes) times.push({ hour, minute });
  const dates: Array<{ year: number; month: number; day: number }> = [];
  if (rule.freq === "DAILY") {
    const date = periodAnchorDate(rule, k);
    if (rule.byMonth && !rule.byMonth.includes(date.month)) return [];
    if (rule.byDay && !rule.byDay.some((entry) => entry.weekday === dayOfWeek(date))) return [];
    if (rule.byMonthDay) {
      const dim = daysInMonth(date.year, date.month);
      const matches = rule.byMonthDay.some((value) => (value > 0 ? value : dim + value + 1) === date.day);
      if (!matches) return [];
    }
    dates.push(date);
  } else if (rule.freq === "WEEKLY") {
    const weekStart = periodAnchorDate(rule, k);
    const weekdays = rule.byDay
      ? [...new Set(rule.byDay.map((entry) => entry.weekday))].sort((left, right) => weekdayOffsetFromMonday(left) - weekdayOffsetFromMonday(right))
      : [dayOfWeek(rule.dtstart)];
    for (const weekday of weekdays) {
      const date = calendarDateAddDays(weekStart, weekdayOffsetFromMonday(weekday));
      if (rule.byMonth && !rule.byMonth.includes(date.month)) continue;
      dates.push(date);
    }
  } else if (rule.freq === "MONTHLY") {
    const monthIndex = rule.dtstart.year * 12 + (rule.dtstart.month - 1) + k * rule.interval;
    const year = Math.floor(monthIndex / 12);
    const month = (monthIndex % 12) + 1;
    if (rule.byMonth && !rule.byMonth.includes(month)) return [];
    for (const day of monthDaysForRule(rule, year, month)) dates.push({ year, month, day });
  } else {
    const year = rule.dtstart.year + k * rule.interval;
    const months = rule.byMonth
      ?? (rule.byDay && !rule.byMonthDay ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] : [rule.dtstart.month]);
    for (const month of months) {
      if (month < 1 || month > 12) continue;
      for (const day of monthDaysForRule(rule, year, month)) dates.push({ year, month, day });
    }
  }
  const candidates: LocalParts[] = [];
  for (const date of dates) {
    for (const time of times) {
      candidates.push({ ...date, hour: time.hour, minute: time.minute, second: rule.dtstart.second });
    }
  }
  return candidates.sort((left, right) => localKey(left) - localKey(right));
}

function* rruleOccurrences(rule: ParsedRrule, options: { fromMs: number }): Generator<Occurrence> {
  const timezone = rule.timezone;
  const dtstartLocalKey = localKey(rule.dtstart);
  const skip = rule.count === undefined;
  let k = 0;
  if (skip) {
    const fromLocal = zonedParts(timezone, options.fromMs);
    const dtDate = { year: rule.dtstart.year, month: rule.dtstart.month, day: rule.dtstart.day };
    const fromDate = { year: fromLocal.year, month: fromLocal.month, day: fromLocal.day };
    if (rule.freq === "DAILY") {
      const diffDays = Math.floor((fieldsToUtcMs({ ...fromDate, hour: 0, minute: 0, second: 0 })
        - fieldsToUtcMs({ ...dtDate, hour: 0, minute: 0, second: 0 })) / DAY_MS);
      k = Math.max(0, Math.floor(diffDays / rule.interval));
    } else if (rule.freq === "WEEKLY") {
      const dtMonday = calendarDateAddDays(dtDate, -weekdayOffsetFromMonday(dayOfWeek(dtDate)));
      const fromMonday = calendarDateAddDays(fromDate, -weekdayOffsetFromMonday(dayOfWeek(fromDate)));
      const diffWeeks = Math.floor((fieldsToUtcMs({ ...fromMonday, hour: 0, minute: 0, second: 0 })
        - fieldsToUtcMs({ ...dtMonday, hour: 0, minute: 0, second: 0 })) / (7 * DAY_MS));
      k = Math.max(0, Math.floor(diffWeeks / rule.interval));
    } else if (rule.freq === "MONTHLY") {
      const diffMonths = (fromLocal.year - rule.dtstart.year) * 12 + (fromLocal.month - rule.dtstart.month);
      k = Math.max(0, Math.floor(diffMonths / rule.interval));
    } else {
      k = Math.max(0, Math.floor((fromLocal.year - rule.dtstart.year) / rule.interval));
    }
  }
  const periodDays = rule.freq === "DAILY" ? 1 : rule.freq === "WEEKLY" ? 7 : rule.freq === "MONTHLY" ? 31 : 366;
  const reference = zonedParts(timezone, Math.max(rule.dtstartAt, options.fromMs));
  const limitDate = calendarDateAddDays({ year: reference.year, month: reference.month, day: reference.day },
    Math.max(MAX_RRULE_SEARCH_DAYS, rule.interval * periodDays * 2));
  let index = 0;
  let iterations = 0;
  while (iterations < MAX_RRULE_PERIOD_ITERATIONS) {
    iterations += 1;
    if (compareDates(periodAnchorDate(rule, k), limitDate) > 0) break;
    let stop = false;
    for (const candidate of periodLocalCandidates(rule, k)) {
      if (localKey(candidate) < dtstartLocalKey) continue;
      const utcCandidates = localToUtcCandidates(timezone, candidate);
      if (!utcCandidates.length) continue;
      const at = utcCandidates[0]!;
      if (at < rule.dtstartAt) continue;
      if (rule.until !== undefined && at > rule.until) { stop = true; break; }
      if (rule.count !== undefined && index >= rule.count) { stop = true; break; }
      const occurrence: Occurrence = { at, index };
      index += 1;
      if (!skip && at <= options.fromMs) {
        if (rule.count !== undefined && index >= rule.count) { stop = true; break; }
        continue;
      }
      if (skip && at <= options.fromMs) continue;
      yield occurrence;
      if (rule.count !== undefined && index >= rule.count) { stop = true; break; }
    }
    if (stop) break;
    k += 1;
  }
}

/** Next RRULE occurrence strictly after `fromMs`, whose occurrence index is at
 *  least `minimumIndex`. `minimumIndex` is the pending ordinal for paused or
 *  delivered rules; occurrences passed over still consume COUNT. */
export function nextRruleAt(rule: ParsedRrule, fromMs: number, minimumIndex = 0): { at: number; index: number } | undefined {
  const minimum = rule.count === undefined ? 0 : minimumIndex;
  for (const occurrence of rruleOccurrences(rule, { fromMs })) {
    if (occurrence.index < minimum) continue;
    if (occurrence.at > fromMs) return { at: occurrence.at, index: occurrence.index };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// input parsing and next-occurrence helpers

export function parseTiming(input: unknown): ParsedTiming {
  if (!isRecord(input)) timingError("timing must be an object with kind and expression fields");
  const kind = input.kind;
  if (kind === "after" || kind === "every") {
    const rawSeconds = input.seconds ?? (kind === "every" ? input.intervalSeconds : undefined);
    const seconds = integerValue(rawSeconds, kind === "every" ? "every.seconds" : "after.seconds");
    if (seconds < MIN_SCHEDULE_INTERVAL_SECONDS) {
      intervalError(`${kind} interval must be at least ${MIN_SCHEDULE_INTERVAL_SECONDS} seconds`);
    }
    if (seconds > MAX_SCHEDULE_INTERVAL_SECONDS) timingError(`${kind} interval is too long`);
    return {
      kind,
      seconds,
      timing: { kind, expression: String(seconds), ...(kind === "every" ? { intervalSeconds: seconds } : {}) },
    };
  }
  if (kind === "cron") {
    const { expression, fields } = parseCron(input.expression);
    const timezone = normalizeTimezone(input.timezone);
    return { kind: "cron", timezone, cron: fields, timing: { kind: "cron", expression, timezone } };
  }
  if (kind === "rrule") {
    const rrule = parseRruleInput(input.rrule as string, input.timezone);
    return { kind: "rrule", timezone: rrule.timezone, rrule, timing: { kind: "rrule", expression: rrule.expression, timezone: rrule.timezone } };
  }
  timingError("timing.kind must be after, every, cron or rrule");
}

/** Re-parse stored columns. Used on delivery and resume so the persisted form
 *  must be self-describing. */
export function parseStoredTiming(timing: ScheduleTiming): ParsedTiming {
  if (timing.kind === "after" || timing.kind === "every") {
    return parseTiming({ kind: timing.kind, seconds: Number(timing.expression) });
  }
  if (timing.kind === "cron") {
    return parseTiming({ kind: "cron", expression: timing.expression, timezone: timing.timezone });
  }
  return parseTiming({ kind: "rrule", rrule: timing.expression, timezone: timing.timezone });
}

/** First occurrence strictly after `fromMs`. For after/every `anchorAt` is the
 *  creation instant; cron and rrule derive their calendar from their own
 *  expression. */
export function nextOccurrenceAfter(parsed: ParsedTiming, fromMs: number, anchorAt: number, rruleMinimumIndex = 0): { at: number; rruleIndex?: number } | undefined {
  if (parsed.kind === "after") return anchorAt + parsed.seconds! * 1000 > fromMs ? { at: anchorAt + parsed.seconds! * 1000 } : undefined;
  if (parsed.kind === "every") {
    const intervalMs = parsed.seconds! * 1000;
    const steps = Math.floor((fromMs - anchorAt) / intervalMs) + 1;
    return { at: anchorAt + Math.max(1, steps) * intervalMs };
  }
  if (parsed.kind === "cron") {
    const at = nextCron(parsed.timing.expression, parsed.timezone!, fromMs);
    return at === undefined ? undefined : { at };
  }
  const next = nextRruleAt(parsed.rrule!, fromMs, rruleMinimumIndex);
  return next === undefined ? undefined : { at: next.at, rruleIndex: next.index };
}
