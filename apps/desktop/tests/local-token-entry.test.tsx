// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
// The test runner compiles JSX with the classic runtime.
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { TEXT } from "../src/text.js";
import { LoginPage } from "../src/views/LoginPage.js";

/**
 * A browser that holds no credential: the state the Linux binary serves. The
 * page reads `window.location` and `localStorage` on mount, so both have to
 * exist before it renders.
 */
async function withEmptyBrowser(run: () => Promise<void>): Promise<void> {
  const globals = globalThis as {
    window?: unknown;
    localStorage?: unknown;
    IS_REACT_ACT_ENVIRONMENT?: boolean;
  };
  const saved = { window: globals.window, localStorage: globals.localStorage, act: globals.IS_REACT_ACT_ENVIRONMENT };
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  };
  globals.window = {
    localStorage,
    location: { hash: "", pathname: "/", origin: "http://render.example.test" },
    history: { replaceState: () => {} },
  };
  globals.localStorage = localStorage;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await run();
  } finally {
    globals.window = saved.window;
    globals.localStorage = saved.localStorage;
    globals.IS_REACT_ACT_ENVIRONMENT = saved.act;
  }
}

function buttonNamed(renderer: ReactTestRenderer, label: string) {
  const found = renderer.root.findAllByType("button")
    .filter((node) => Array.isArray(node.children) && node.children.includes(label));
  assert.equal(found.length, 1, `expected one ${label} button`);
  return found[0]!;
}

test("pasting a local token hands the trimmed value to the caller", async () => {
  await withEmptyBrowser(async () => {
    const tokens: string[] = [];
    let renderer: ReactTestRenderer | undefined;
    try {
      await act(async () => {
        renderer = create(
          <LoginPage onAuthenticated={() => {}} onLocalToken={(token) => { tokens.push(token); }} offerLocalToken />,
        );
      });
      await act(async () => { buttonNamed(renderer!, TEXT.login.localTokenLink).props.onClick(); });
      const input = renderer!.root.findByType("input");
      await act(async () => { input.props.onChange({ target: { value: "  local-secret  " } }); });
      await act(async () => {
        renderer!.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
      });
      assert.deepEqual(tokens, ["local-secret"]);
    } finally {
      await act(async () => { renderer?.unmount(); });
    }
  });
});

test("a refused token remounts on the form and shows the refusal without a click", async () => {
  await withEmptyBrowser(async () => {
    let renderer: ReactTestRenderer | undefined;
    try {
      await act(async () => {
        renderer = create(
          <LoginPage onAuthenticated={() => {}} onLocalToken={() => {}} offerLocalToken tokenRejected />,
        );
      });
      // The 401 cleared the token and remounted the page: the reader lands on
      // the token form, with the refusal already visible.
      assert.equal(renderer!.root.findAllByType("input").length, 1);
      const refusal = renderer!.root.findAll(
        (node) => String(node.props.className ?? "").split(" ").includes("login-token-rejected"),
      );
      assert.equal(refusal.length, 1, "the refusal is not on the page the token was refused from");
    } finally {
      await act(async () => { renderer?.unmount(); });
    }
  });
});
