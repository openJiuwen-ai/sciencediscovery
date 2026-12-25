// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { CopyOwners, sameCopyAccount } from "../src/app/copy-owner.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

class Memory {
  readonly entries = new Map<string, string>();
  failWrite = false;
  getItem(key: string) { return this.entries.get(key) ?? null; }
  setItem(key: string, value: string) {
    if (this.failWrite) throw new Error("quota");
    this.entries.set(key, value);
  }
  removeItem(key: string) { this.entries.delete(key); }
}

function fixture() {
  const shared = new Memory();
  const tab = new Memory();
  let serial = 0;
  const issue = () => "00000000-0000-4000-8000-" + String(++serial).padStart(12, "0");
  const open = (page = tab) => new CopyOwners(() => shared, () => page, issue);
  return { shared, tab, open, issue };
}

test("a reload consumes its own one-use handoff, including in a local-only workspace", () => {
  for (const mode of ["local", "account"] as const) {
    const { shared, tab, open } = fixture();
    const first = open();
    const current = first.start(mode, false);
    assert.ok(current.owner);
    assert.equal(current.resumed, false);
    assert.equal(first.start(mode, false), current, "effect replay is not a login");
    assert.equal(tab.entries.size, 0, "a live tab offers no ticket to a cloned tab");
    first.leave();
    const saved = [...tab.entries.values()][0];
    assert.ok(saved);
    const epoch = [...shared.entries.values()][0];
    assert.ok(epoch && epoch !== current.owner);
    assert.equal(saved, epoch + ":" + current.owner);
    const second = open();
    assert.equal(second.start(mode, true).owner, current.owner);
    assert.equal(second.check().resumed, true);
    assert.equal(second.rotate(mode).resumed, false);
    assert.equal(tab.entries.size, 0);
    assert.notEqual(open().start(mode, true).owner, current.owner, "never consume the same ticket twice");
  }
});

test("same-account renewals keep the owner, explicit re-login and token acceptance each replace it", () => {
  const { open } = fixture();
  const page = open();
  const before = page.start("account", false);
  const person = { userId: 1, openId: "synthetic" };
  assert.ok(sameCopyAccount(person, { ...person }));
  assert.ok(!sameCopyAccount(person, { ...person, userId: 2 }));
  assert.ok(!sameCopyAccount(person, { ...person, openId: "other" }));
  assert.ok(!sameCopyAccount(person, undefined));
  assert.equal(page.check(), before);
  const next = page.rotate("account");
  const token = page.rotate("account");
  const signedOut = page.rotate("local");
  const signedInAgain = page.rotate("account");
  assert.equal(new Set([before.owner, next.owner, token.owner, signedOut.owner, signedInAgain.owner]).size, 5);
  const rejected = page.rotate();
  assert.equal(rejected.owner, undefined);
  page.leave();
  assert.notEqual(open().start("account", true).owner, signedInAgain.owner);
});

test("new navigations, missing login, changed mode and malformed tickets cannot resume", () => {
  for (const entry of ["navigation", "signed-out", "unknown", "malformed"] as const) {
    const { tab, open } = fixture();
    const page = open();
    const original = page.start("account", false);
    page.leave();
    if (entry === "malformed") {
      for (const [key, value] of tab.entries) tab.entries.set(key, value + ":other");
    }
    const next = open().start(entry === "unknown" ? undefined : entry === "signed-out" ? "local" : "account", entry !== "navigation");
    assert.notEqual(next.owner, original.owner);
    assert.equal(tab.entries.size, 0);
  }
});

test("a different tab has an independent owner and can invalidate a sleeping tab or a pending reload", () => {
  const { shared, open } = fixture();
  const first = open();
  const other = open(new Memory());
  const owner = first.start("account", false);
  assert.notEqual(other.start("account", false).owner, owner.owner);
  assert.equal(first.changed("unrelated"), undefined);
  assert.equal(first.check(), owner);
  first.leave();
  other.rotate("account");
  assert.notEqual(open().start("account", true).owner, owner.owner);
  const key = [...shared.entries.keys()][0];
  assert.ok(key);
  const stale = first.changed(key);
  assert.ok(stale && stale.generation > owner.generation && stale.owner === undefined);
  const login = first.rotate();
  other.rotate("local");
  assert.notEqual(first.check(), login, "a stale sign-in cannot finish after an intervening login");
});

test("a change outside the window clears a live ticket without broadcasting another change", () => {
  const { open, shared, tab } = fixture();
  const page = open();
  const active = page.start("local", false);
  const epochs = [...shared.entries];
  page.leave();
  const isolated = page.detach();
  assert.equal(isolated.owner, undefined);
  assert.ok(isolated.generation > active.generation);
  assert.deepEqual([...shared.entries], epochs);
  assert.equal(tab.entries.size, 0);
  page.leave();
  assert.notEqual(open().start("local", true).owner, active.owner);
});

test("denied storage still changes the in-memory generation at every boundary", () => {
  const { shared, tab, issue } = fixture();
  const denied = () => { throw new Error("unavailable"); };
  for (const page of [new CopyOwners(denied, () => tab, issue), new CopyOwners(() => shared, denied, issue)]) {
    const states = [page.start("local", true), page.rotate(), page.rotate("account"), page.rotate("local"), page.detach()];
    assert.deepEqual(states.map(s => s.owner), [undefined, undefined, undefined, undefined, undefined]);
    assert.deepEqual(states.map(s => s.generation), [1, 2, 3, 4, 5]);
    page.leave();
    assert.equal(tab.entries.size, 0);
  }
});

test("unchecked writes or missing secure randomness never restore an old owner", () => {
  const { shared, tab, open } = fixture();
  const first = open();
  const old = first.start("account", false);
  tab.failWrite = true;
  first.leave();
  assert.equal(first.check().owner, undefined);
  tab.failWrite = false;
  const next = open();
  assert.notEqual(next.start("account", true).owner, old.owner);
  next.leave();
  shared.failWrite = true;
  assert.equal(next.rotate("account").owner, undefined);
  assert.equal(shared.entries.size, 0);
  assert.equal(tab.entries.size, 0);
  shared.failWrite = false;
  const invalid = new CopyOwners(() => shared, () => tab, () => "invalid");
  assert.equal(invalid.start("account", true).owner, undefined);
});
