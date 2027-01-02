// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { ScheduleError } from "./errors.js";
import {
  MAX_RRULE_COUNT,
  MAX_RRULE_INTERVAL,
  MAX_SCHEDULE_INTERVAL_SECONDS,
  nextOccurrenceAfter,
  parseStoredTiming,
  parseTiming,
} from "./timing.js";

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


// M14 gap scan 2026-12-30: B1 rule/API boundaries, B3 DST and calendar edges.
// Each case below is deterministic at the timing layer; the HTTP/service
// counterparts live in service.test.ts and schedule-routes.st.test.ts.

test("B1: after/every enforce the 10-year upper bound and reject non-integer or non-finite intervals", () => {
  assert.equal(MAX_SCHEDULE_INTERVAL_SECONDS, 10 * 366 * 24 * 60 * 60);
  for (const kind of ["after", "every"] as const) {
    const boundary = parseTiming({ kind, seconds: MAX_SCHEDULE_INTERVAL_SECONDS });
    assert.equal(boundary.timing.expression, String(MAX_SCHEDULE_INTERVAL_SECONDS));
    expectCode(() => parseTiming({ kind, seconds: MAX_SCHEDULE_INTERVAL_SECONDS + 1 }), "SCHEDULE_INVALID_TIMING", /too long/);
    expectCode(() => parseTiming({ kind, seconds: Number.MAX_SAFE_INTEGER + 1 }), "SCHEDULE_INVALID_TIMING", /integer/);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 60.5, "60", null]) {
      expectCode(() => parseTiming({ kind, seconds: bad }), "SCHEDULE_INVALID_TIMING", /integer/);
    }
  }
});

test("B1: cron covers month ends, leap years, year rollover and weekday 0/7 equivalence", () => {
  const cron = (expression: string, timezone = "UTC") =>
    parseStoredTiming(parseTiming({ kind: "cron", expression, timezone }).timing);
  const leapDay = cron("0 0 29 2 *");
  assert.equal(iso(nextOccurrenceAfter(leapDay, at("2026-01-01T00:00:00Z"), 0)!.at), "2028-02-29T00:00:00Z");
  assert.equal(iso(nextOccurrenceAfter(leapDay, at("2028-02-29T00:00:00Z"), 0)!.at), "2032-02-29T00:00:00Z");
  const monthEnd = cron("0 0 31 * *");
  assert.equal(iso(nextOccurrenceAfter(monthEnd, at("2026-04-01T00:00:00Z"), 0)!.at), "2026-05-31T00:00:00Z");
  assert.equal(iso(nextOccurrenceAfter(monthEnd, at("2026-12-31T00:00:00Z"), 0)!.at), "2027-01-31T00:00:00Z");
  const newYear = cron("0 0 1 1 *");
  assert.equal(iso(nextOccurrenceAfter(newYear, at("2026-01-01T00:00:00Z"), 0)!.at), "2027-01-01T00:00:00Z");
  const sundayZero = cron("0 0 * * 0");
  const sundaySeven = cron("0 0 * * 7");
  assert.equal(sundayZero.timing.expression, "0 0 * * 0");
  assert.equal(sundaySeven.timing.expression, "0 0 * * 7", "the stored cron keeps its canonical five-field text");
  assert.equal(iso(nextOccurrenceAfter(sundayZero, at("2026-01-04T00:00:00Z"), 0)!.at), "2026-01-11T00:00:00Z");
  assert.equal(
    nextOccurrenceAfter(sundayZero, at("2026-01-04T00:00:00Z"), 0)!.at,
    nextOccurrenceAfter(sundaySeven, at("2026-01-04T00:00:00Z"), 0)!.at,
  );
  for (const bad of ["*/0 * * * *", "0 0 * * 8", "0, * * * *", "1-2-3 * * * *", "0 9 * * * *"]) {
    expectCode(() => parseTiming({ kind: "cron", expression: bad, timezone: "UTC" }), "SCHEDULE_INVALID_TIMING");
  }
});

test("B1: rrule bounds INTERVAL/COUNT and rejects malformed DTSTART/TZID/BYDAY/BYMONTHDAY combinations", () => {
  assert.equal(MAX_RRULE_INTERVAL, 10_000);
  assert.equal(MAX_RRULE_COUNT, 10_000);
  const base = "DTSTART:20260101T090000Z\nRRULE:FREQ=DAILY";
  for (const accepted of [`${base};INTERVAL=${MAX_RRULE_INTERVAL}`, `${base};COUNT=${MAX_RRULE_COUNT}`]) {
    assert.equal(parseTiming({ kind: "rrule", rrule: accepted }).timing.kind, "rrule");
  }
  for (const rejected of [
    `${base};INTERVAL=0`,
    `${base};INTERVAL=${MAX_RRULE_INTERVAL + 1}`,
    `${base};INTERVAL=1.5`,
    `${base};COUNT=0`,
    `${base};COUNT=${MAX_RRULE_COUNT + 1}`,
    `${base};BYMONTHDAY=0`,
    `${base};BYMONTHDAY=32`,
    `${base};BYMONTHDAY=-32`,
    `${base};BYMONTH=13`,
    `${base};BYDAY=0MO`,
    `${base};BYDAY=XX`,
    `${base};BYHOUR=24`,
    `${base};BYMINUTE=60`,
    "DTSTART;TZID=Not/AZone:20260101T090000\nRRULE:FREQ=DAILY",
    "DTSTART;TZID=:20260101T090000\nRRULE:FREQ=DAILY",
    "DTSTART;TZID=America/New_York:20260101T090000Z\nRRULE:FREQ=DAILY",
    "DTSTART:20260101T240000Z\nRRULE:FREQ=DAILY",
    "DTSTART:20261301T090000Z\nRRULE:FREQ=DAILY",
    "DTSTART:20260101T090000Z\nDTSTART:20260102T090000Z\nRRULE:FREQ=DAILY",
    "DTSTART:20260101T090000Z\nRRULE:FREQ=YEARLY;BYDAY=1MO",
    "DTSTART:20260101T090000Z\nRRULE:FREQ=DAILY\nEXDATE:20260102T090000Z",
  ]) {
    expectCode(() => parseTiming({ kind: "rrule", rrule: rejected }), "SCHEDULE_INVALID_TIMING");
  }

  const lastDay = parseStoredTiming(parseTiming({
    kind: "rrule", rrule: "DTSTART:20260101T000000Z\nRRULE:FREQ=MONTHLY;BYMONTHDAY=31;COUNT=4",
  }).timing);
  let from = at("2025-12-01T00:00:00Z");
  const monthEnds: string[] = [];
  for (let index = 0; index < 4; index += 1) {
    const next = nextOccurrenceAfter(lastDay, from, 0, index)!;
    monthEnds.push(iso(next.at));
    from = next.at;
  }
  assert.deepEqual(monthEnds, ["2026-01-31T00:00:00Z", "2026-03-31T00:00:00Z", "2026-05-31T00:00:00Z", "2026-07-31T00:00:00Z"],
    "months without a 31st are skipped");

  const intersection = parseStoredTiming(parseTiming({
    kind: "rrule", rrule: "DTSTART:20260101T000000Z\nRRULE:FREQ=MONTHLY;BYMONTHDAY=1,15;BYDAY=MO;COUNT=3",
  }).timing);
  from = at("2025-12-01T00:00:00Z");
  const mondays: string[] = [];
  for (let index = 0; index < 3; index += 1) {
    const next = nextOccurrenceAfter(intersection, from, 0, index)!;
    mondays.push(iso(next.at));
    from = next.at;
  }
  assert.deepEqual(mondays, ["2026-06-01T00:00:00Z", "2026-06-15T00:00:00Z", "2027-02-01T00:00:00Z"],
    "BYMONTHDAY and BYDAY intersect for MONTHLY");
});

test("B3: DST fall-back and spring-forward resolve once per wall time for cron and rrule", () => {
  const cron = (expression: string, timezone: string) =>
    parseStoredTiming(parseTiming({ kind: "cron", expression, timezone }).timing);
  // 2026-11-01 01:30 happens twice in America/New_York; the next occurrence is
  // the following day's 01:30 EST, not the repeated wall time on the same day.
  const fallCron = cron("30 1 * * *", "America/New_York");
  const firstFall = nextOccurrenceAfter(fallCron, at("2026-11-01T04:00:00Z"), 0)!;
  assert.equal(iso(firstFall.at), "2026-11-01T05:30:00Z");
  assert.equal(iso(nextOccurrenceAfter(fallCron, firstFall.at, 0)!.at), "2026-11-02T06:30:00Z");

  // 2026-03-08 02:30 does not exist in America/New_York; the day is skipped.
  const springCron = cron("30 2 * * *", "America/New_York");
  assert.equal(iso(nextOccurrenceAfter(springCron, at("2026-03-08T00:00:00Z"), 0)!.at), "2026-03-09T06:30:00Z");
  assert.equal(iso(nextOccurrenceAfter(springCron, at("2026-03-09T06:30:00Z"), 0)!.at), "2026-03-10T06:30:00Z");

  const rrule = (expression: string) => parseStoredTiming(parseTiming({ kind: "rrule", rrule: expression }).timing);
  const fallRule = rrule("DTSTART;TZID=America/New_York:20261101T013000\nRRULE:FREQ=DAILY;COUNT=3");
  assert.equal(iso(nextOccurrenceAfter(fallRule, at("2026-11-01T04:00:00Z"), 0)!.at), "2026-11-01T05:30:00Z");
  assert.equal(iso(nextOccurrenceAfter(fallRule, at("2026-11-01T05:30:00Z"), 0, 1)!.at), "2026-11-02T06:30:00Z");
  assert.equal(iso(nextOccurrenceAfter(fallRule, at("2026-11-02T06:30:00Z"), 0, 2)!.at), "2026-11-03T06:30:00Z");

  const springRule = rrule("DTSTART;TZID=America/New_York:20260307T023000\nRRULE:FREQ=DAILY;COUNT=3");
  assert.equal(iso(nextOccurrenceAfter(springRule, at("2026-03-07T00:00:00Z"), 0)!.at), "2026-03-07T07:30:00Z");
  assert.equal(iso(nextOccurrenceAfter(springRule, at("2026-03-07T08:00:00Z"), 0, 1)!.at), "2026-03-09T06:30:00Z",
    "the nonexistent 02:30 on 2026-03-08 is skipped, not shifted");
  assert.equal(iso(nextOccurrenceAfter(springRule, at("2026-03-09T06:30:00Z"), 0, 2)!.at), "2026-03-10T06:30:00Z");
});
