// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { ScheduleError } from "./errors.js";
import { nextOccurrenceAfter, parseStoredTiming, parseTiming } from "./timing.js";

const iso = (instant: number) => new Date(instant).toISOString().replace(".000Z", "Z");
const at = (text: string) => Date.parse(text);

function expectCode(run: () => unknown, code: string, pattern?: RegExp) {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ScheduleError, error instanceof Error ? error.message : String(error));
    assert.equal(error.code, code);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

test("after and every enforce the 60 second floor and compute anchor-based occurrences", () => {
  const anchor = at("2026-01-01T00:00:00Z");
  expectCode(() => parseTiming({ kind: "after", seconds: 59 }), "SCHEDULE_INTERVAL_TOO_SHORT");
  expectCode(() => parseTiming({ kind: "every", seconds: 0 }), "SCHEDULE_INTERVAL_TOO_SHORT");
  expectCode(() => parseTiming({ kind: "every", seconds: -60 }), "SCHEDULE_INTERVAL_TOO_SHORT");
  expectCode(() => parseTiming({ kind: "after", seconds: 61.5 }), "SCHEDULE_INVALID_TIMING");

  const after = parseStoredTiming(parseTiming({ kind: "after", seconds: 60 }).timing);
  assert.deepEqual(nextOccurrenceAfter(after, anchor, anchor), { at: at("2026-01-01T00:01:00Z") });
  assert.equal(nextOccurrenceAfter(after, at("2026-01-01T00:01:00Z"), anchor), undefined, "one-shot after is exhausted once due");

  const every = parseStoredTiming(parseTiming({ kind: "every", seconds: 300 }).timing);
  assert.equal(every.timing.expression, "300");
  assert.equal(every.timing.intervalSeconds, 300);
  assert.equal(iso(nextOccurrenceAfter(every, anchor, anchor)!.at), "2026-01-01T00:05:00Z");
  assert.equal(iso(nextOccurrenceAfter(every, at("2026-01-01T00:05:00Z"), anchor)!.at), "2026-01-01T00:10:00Z");
  // Missed occurrences skip to the next future slot on the same cadence.
  assert.equal(iso(nextOccurrenceAfter(every, at("2026-01-01T00:16:00Z"), anchor)!.at), "2026-01-01T00:20:00Z");
  assert.equal(nextOccurrenceAfter(every, at("2026-01-01T00:05:00Z"), at("2026-01-01T00:05:00Z"))!.at, at("2026-01-01T00:10:00Z"));
});

test("cron uses an explicit IANA timezone and crosses DST boundaries", () => {
  const shanghai = parseStoredTiming(parseTiming({ kind: "cron", expression: "0 9 * * *", timezone: "Asia/Shanghai" }).timing);
  assert.equal(shanghai.timing.timezone, "Asia/Shanghai");
  assert.equal(iso(nextOccurrenceAfter(shanghai, at("2026-01-01T00:30:00Z"), 0)!.at), "2026-01-01T01:00:00Z");
  assert.equal(iso(nextOccurrenceAfter(shanghai, at("2026-01-01T01:00:00Z"), 0)!.at), "2026-01-02T01:00:00Z");

  const newYork = parseStoredTiming(parseTiming({ kind: "cron", expression: "30 9 * * *", timezone: "America/New_York" }).timing);
  // 2026-03-08 is the US spring-forward day: 09:30 local is EDT (UTC-4).
  assert.equal(iso(nextOccurrenceAfter(newYork, at("2026-03-07T15:00:00Z"), 0)!.at), "2026-03-08T13:30:00Z");
  // 2026-11-01 is the fall-back day: 09:30 local is EST (UTC-5).
  assert.equal(iso(nextOccurrenceAfter(newYork, at("2026-10-31T15:00:00Z"), 0)!.at), "2026-11-01T14:30:00Z");

  const nonexistent = parseStoredTiming(parseTiming({ kind: "cron", expression: "30 2 * * *", timezone: "America/New_York" }).timing);
  assert.equal(iso(nextOccurrenceAfter(nonexistent, at("2026-03-08T00:00:00Z"), 0)!.at), "2026-03-09T06:30:00Z");

  const stepped = parseStoredTiming(parseTiming({ kind: "cron", expression: "*/15   * * * *", timezone: "UTC" }).timing);
  assert.equal(stepped.timing.expression, "*/15 * * * *");
  assert.equal(iso(nextOccurrenceAfter(stepped, at("2026-01-01T00:07:00Z"), 0)!.at), "2026-01-01T00:15:00Z");

  const weekend = parseStoredTiming(parseTiming({ kind: "cron", expression: "0 8 * * 1-5", timezone: "UTC" }).timing);
  // 2026-01-03 is Saturday; next weekday is Monday 2026-01-05.
  assert.equal(iso(nextOccurrenceAfter(weekend, at("2026-01-03T00:00:00Z"), 0)!.at), "2026-01-05T08:00:00Z");

  expectCode(() => parseTiming({ kind: "cron", expression: "0 9 * *", timezone: "UTC" }), "SCHEDULE_INVALID_TIMING", /five fields/);
  expectCode(() => parseTiming({ kind: "cron", expression: "0 25 * * *", timezone: "UTC" }), "SCHEDULE_INVALID_TIMING", /out of range/);
  expectCode(() => parseTiming({ kind: "cron", expression: "0 9 * * *", timezone: "local" }), "SCHEDULE_INVALID_TIMING", /IANA timezone/);
  expectCode(() => parseTiming({ kind: "cron", expression: "0 9 * * *", timezone: "Mars/Olympus" }), "SCHEDULE_INVALID_TIMING", /recognized/);
  expectCode(() => parseTiming({ kind: "cron", expression: "0 9 * * *" }), "SCHEDULE_INVALID_TIMING", /IANA timezone/);
});

test("a rrule needs DTSTART plus RRULE, bounds COUNT and UNTIL, and respects timezones", () => {
  const daily = parseTiming({
    kind: "rrule",
    rrule: "DTSTART;TZID=Asia/Shanghai:20260101T090000\nRRULE:FREQ=DAILY;COUNT=3",
  });
  assert.equal(daily.timezone, "Asia/Shanghai");
  assert.equal(daily.timing.expression, "DTSTART;TZID=Asia/Shanghai:20260101T090000\nRRULE:FREQ=DAILY;COUNT=3");
  const stored = parseStoredTiming(daily.timing);
  const first = nextOccurrenceAfter(stored, at("2025-12-31T00:00:00Z"), 0)!;
  assert.equal(iso(first.at), "2026-01-01T01:00:00Z");
  assert.equal(first.rruleIndex, 0);
  const second = nextOccurrenceAfter(stored, first.at, 0, 1)!;
  assert.equal(iso(second.at), "2026-01-02T01:00:00Z");
  assert.equal(second.rruleIndex, 1);
  const third = nextOccurrenceAfter(stored, second.at, 0, 2)!;
  assert.equal(iso(third.at), "2026-01-03T01:00:00Z");
  assert.equal(third.rruleIndex, 2);
  assert.equal(nextOccurrenceAfter(stored, third.at, 0, 3), undefined, "COUNT is exhausted");
  // A rule created after some occurrences still skips them and keeps the COUNT.
  const late = nextOccurrenceAfter(stored, at("2026-01-02T12:00:00Z"), 0)!;
  assert.equal(iso(late.at), "2026-01-03T01:00:00Z");
  assert.equal(late.rruleIndex, 2);
  assert.equal(nextOccurrenceAfter(stored, late.at, 0, late.rruleIndex + 1), undefined);

  const weekly = parseStoredTiming(parseTiming({
    kind: "rrule", rrule: "DTSTART:20260107T090000Z\nRRULE:FREQ=WEEKLY;BYDAY=MO,WE",
  }).timing);
  const wednesday = nextOccurrenceAfter(weekly, at("2026-01-05T00:00:00Z"), 0)!;
  assert.equal(iso(wednesday.at), "2026-01-07T09:00:00Z");
  assert.equal(wednesday.rruleIndex, 0);
  assert.equal(iso(nextOccurrenceAfter(weekly, wednesday.at, 0, 1)!.at), "2026-01-12T09:00:00Z");

  const monthly = parseStoredTiming(parseTiming({
    kind: "rrule", rrule: "DTSTART:20260130T100000Z\nRRULE:FREQ=MONTHLY;BYDAY=-1FR;COUNT=2",
  }).timing);
  const january = nextOccurrenceAfter(monthly, at("2026-01-01T00:00:00Z"), 0)!;
  assert.equal(iso(january.at), "2026-01-30T10:00:00Z");
  assert.equal(iso(nextOccurrenceAfter(monthly, january.at, 0, 1)!.at), "2026-02-27T10:00:00Z");
  assert.equal(nextOccurrenceAfter(monthly, at("2026-02-27T10:00:00Z"), 0, 2), undefined);

  const until = parseStoredTiming(parseTiming({
    kind: "rrule", rrule: "DTSTART:20260101T090000Z\nRRULE:FREQ=DAILY;UNTIL=20260102T090000Z",
  }).timing);
  const firstUntil = nextOccurrenceAfter(until, at("2026-01-01T00:00:00Z"), 0)!;
  assert.equal(iso(firstUntil.at), "2026-01-01T09:00:00Z");
  assert.equal(iso(nextOccurrenceAfter(until, firstUntil.at, 0, 1)!.at), "2026-01-02T09:00:00Z");
  assert.equal(nextOccurrenceAfter(until, at("2026-01-02T09:00:00Z"), 0, 2), undefined);

  expectCode(() => parseTiming({ kind: "rrule", rrule: "RRULE:FREQ=DAILY" }), "SCHEDULE_INVALID_TIMING", /DTSTART/);
  expectCode(() => parseTiming({ kind: "rrule", rrule: "DTSTART:20260101T090000Z" }), "SCHEDULE_INVALID_TIMING", /RRULE/);
  expectCode(() => parseTiming({ kind: "rrule", rrule: "DTSTART:20260101T090000\nRRULE:FREQ=DAILY" }), "SCHEDULE_INVALID_TIMING", /timezone/);
  expectCode(() => parseTiming({ kind: "rrule", rrule: "DTSTART:20260101T090000Z\nRRULE:FREQ=SECONDLY" }), "SCHEDULE_INVALID_TIMING", /not supported/);
  expectCode(() => parseTiming({ kind: "rrule", rrule: "DTSTART:20260101T090000Z\nRRULE:FREQ=DAILY;COUNT=2;UNTIL=20260102T090000Z" }), "SCHEDULE_INVALID_TIMING", /cannot be combined/);
  expectCode(() => parseTiming({ kind: "rrule", rrule: "DTSTART:20260101T090000Z\nRRULE:FREQ=DAILY;BYDAY=1MO" }), "SCHEDULE_INVALID_TIMING", /ordinals/);
  expectCode(() => parseTiming({ kind: "rrule", rrule: "DTSTART:20260101T090000Z\nRRULE:FREQ=WEEKLY;BYMONTHDAY=13" }), "SCHEDULE_INVALID_TIMING", /BYMONTHDAY.*WEEKLY/);
  expectCode(() => parseTiming({ kind: "rrule", rrule: "DTSTART:20260101T090000Z\nRRULE:FREQ=DAILY;BYSECOND=0" }), "SCHEDULE_INVALID_TIMING", /not supported/);
  expectCode(() => parseTiming({ kind: "rrule", rrule: "DTSTART;TZID=Asia/Shanghai:20260230T090000\nRRULE:FREQ=DAILY" }), "SCHEDULE_INVALID_TIMING", /valid timestamp/);
  expectCode(() => parseTiming({ kind: "rrule", rrule: "DTSTART:20260101T090000Z\nRRULE:FREQ=DAILY", timezone: "Asia/Shanghai" }), "SCHEDULE_INVALID_TIMING", /conflicts/);
  expectCode(() => parseTiming({ kind: "rrule", rrule: "DTSTART:20260101T090000Z\nRRULE:FREQ=DAILY;COUNT=10001" }), "SCHEDULE_INVALID_TIMING", /COUNT/);
});

test("rrule reports an exhausted rule as no future occurrence", () => {
  const past = parseStoredTiming(parseTiming({
    kind: "rrule", rrule: "DTSTART:20200101T090000Z\nRRULE:FREQ=DAILY;COUNT=2",
  }).timing);
  assert.equal(nextOccurrenceAfter(past, at("2026-01-01T00:00:00Z"), 0), undefined);
});
