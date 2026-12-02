// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { creditTotals, rewardProgress, stripStreak } from "../src/views/AccountPage.js";

test("a sign-in already in the ledger highlights the day it paid for", () => {
  // Four consecutive days, today's among them.
  const progress = rewardProgress(4, true);
  assert.equal(progress.doneDays, 4);
  assert.equal(progress.todaySlot, 3);
  assert.equal(progress.remaining, 3);
  // The hint and the highlighted slot have to agree on the same week.
  assert.equal(progress.todaySlot + 1 + progress.remaining, 7);
});

test("before today's check-in the next claimable day is the one to mark", () => {
  const progress = rewardProgress(4, false);
  assert.equal(progress.doneDays, 4);
  assert.equal(progress.todaySlot, 4);
  assert.equal(progress.remaining, 2);
  // Today is day five; days six and seven follow it.
  assert.equal(progress.todaySlot + 1 + progress.remaining, 7);
});

test("a completed seventh day highlights the last slot, and the next cycle starts at one", () => {
  const paid = rewardProgress(7, true);
  assert.equal(paid.doneDays, 7);
  assert.equal(paid.todaySlot, 6);
  assert.equal(paid.remaining, 7);
});

test("day one is today's slot, so six more days complete the week", () => {
  // Starting from nothing, today is day one; days two to seven are still ahead.
  const fresh = rewardProgress(0, false);
  assert.equal(fresh.doneDays, 0);
  assert.equal(fresh.todaySlot, 0);
  assert.equal(fresh.remaining, 6);

  // Checking in today pays day one, leaving six more days.
  const first = rewardProgress(1, true);
  assert.equal(first.doneDays, 1);
  assert.equal(first.todaySlot, 0);
  assert.equal(first.remaining, 6);

  // One day paid and today still pending: today is day two, five days follow.
  const second = rewardProgress(1, false);
  assert.equal(second.doneDays, 1);
  assert.equal(second.todaySlot, 1);
  assert.equal(second.remaining, 5);
});

test("a run that ended before yesterday restarts the seven-day strip", () => {
  // The service's streak belongs to the old run; the next check-in starts over.
  const summary = { total: 9, lastDate: "2026-11-30", streak: 4 };
  const streak = stripStreak(summary, "2026-12-02", "2026-12-01", 0);
  assert.equal(streak, 0);
  const progress = rewardProgress(streak, false);
  assert.equal(progress.doneDays, 0);
  assert.equal(progress.todaySlot, 0);
  assert.equal(progress.remaining, 6);
});

test("yesterday still extends the run; an older service falls back to its total", () => {
  assert.equal(stripStreak({ total: 9, lastDate: "2026-12-01", streak: 4 }, "2026-12-02", "2026-12-01", 0), 4);
  assert.equal(stripStreak({ total: 9, lastDate: "2026-11-30" }, "2026-12-02", "2026-12-01", 0), 9);
  assert.equal(stripStreak(undefined, "2026-12-02", "2026-12-01", 3), 3);
});

test("the credit summary adds up: available + spent = earned, to the milli-credit", () => {
  // The 0.4.0 report's account: a fractional balance and a longer spent history.
  const totals = creditTotals(598_891, 1_000_999);
  assert.equal(totals.available, 598.891);
  assert.equal(totals.earned, 1_000.999);
  assert.equal(totals.spent, 402.108);
  assert.equal(
    Math.round((totals.available + totals.spent) * 1000) / 1000,
    totals.earned,
  );

  // An in-flight hold subtracts from the balance without a ledger row; the
  // summary still adds up because the spend is derived from the same pair.
  const held = creditTotals(590_000, 1_000_000);
  assert.equal(held.available + held.spent, held.earned);

  // No grant, no spend: the initial account.
  assert.deepEqual(creditTotals(0, 0), { available: 0, earned: 0, spent: 0 });
});
