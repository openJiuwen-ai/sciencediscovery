// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { test } from "node:test";
import assert from "node:assert/strict";

import { openIssueDraft } from "../src/feedback/FeedbackDialog.js";

const URL = "https://github.com/openJiuwen-ai/sciencediscovery/issues/new?title=t&body=b";

type FakeWindow = {
  sdShell?: { openExternal?: (url: string) => Promise<boolean> };
  open?: (...args: unknown[]) => unknown;
};

function withWindow<T>(win: FakeWindow, run: () => T): T {
  const previous = globalThis.window;
  Object.assign(globalThis, { window: win });
  try {
    return run();
  } finally {
    Object.assign(globalThis, { window: previous });
  }
}

test("the issue draft goes through the shell when the bridge exists", () => {
  const external: string[] = [];
  const windows: unknown[] = [];
  withWindow({
    sdShell: { openExternal: async (url) => { external.push(url); return true; } },
    open: (...args) => { windows.push(args); return null; },
  }, () => openIssueDraft(URL));
  assert.deepEqual(external, [URL]);
  assert.equal(windows.length, 0, "no in-app window or module-created popup");
});

test("a plain browser keeps the about:blank tab with the referrer meta", () => {
  const replaced: string[] = [];
  const written: string[] = [];
  let opener: unknown = "opener";
  const popup = {
    set opener(value: unknown) { opener = value; },
    get opener() { return opener; },
    closed: false,
    document: { write: (text: string) => { written.push(text); } },
    location: { replace: (url: string) => { replaced.push(url); } },
  };
  const opened: unknown[][] = [];
  withWindow({
    open: (...args) => { opened.push(args); return popup; },
  }, () => openIssueDraft(URL));

  assert.equal(opened.length, 1);
  assert.deepEqual(opened[0], ["about:blank", "_blank"]);
  assert.equal(opener, null);
  assert.deepEqual(written, ['<meta name="referrer" content="no-referrer">']);
  assert.deepEqual(replaced, [URL]);
});
