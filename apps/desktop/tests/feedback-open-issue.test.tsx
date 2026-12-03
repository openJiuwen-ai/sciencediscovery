// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

// #1827: "Open GitHub issue instead" must reach the system default browser in
// the desktop shell (sdShell.openExternal) and keep the about:blank + rewrite
// popup in a plain browser. Both paths are exercised on the same mounted
// dialog so the fallback cannot be lost while the shell path is added.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";

import React from "react";

import { FeedbackDialog } from "../src/feedback/FeedbackDialog.js";
import { openFeedback } from "../src/feedback/open.js";
import { setLanguage, TEXT } from "../src/text.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

type PopupStub = {
  closed: boolean;
  document: { write: (html: string) => void };
  location: { replace: (url: string) => void };
  opener: unknown;
};

type Surface = {
  opened: string[];
  popups: Array<{ args: unknown[]; popup: PopupStub }>;
  restored: () => void;
};

/**
 * The browser pieces the dialog touches: storage, a window (with or without the
 * desktop bridge), a document for the Escape listener, and a fetch that fails
 * so the dialog lands on its failure view — the view that offers the issue
 * draft. Node exposes some of these as getters, so every install goes through a
 * descriptor and is taken back the same way.
 */
function installSurface(options: { shell: boolean } = { shell: false }): Surface {
  const globals = globalThis as unknown as Record<string, unknown>;
  const keys = ["window", "document", "navigator", "localStorage", "fetch"] as const;
  const previous = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown): void => {
    if (!previous.has(key)) previous.set(key, Object.getOwnPropertyDescriptor(globals, key));
    Object.defineProperty(globals, key, { configurable: true, value, writable: true });
  };

  const stored = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => stored.get(key) ?? null,
    removeItem: (key: string) => { stored.delete(key); },
    setItem: (key: string, value: string) => { stored.set(key, String(value)); },
  };
  const opened: string[] = [];
  const popups: Surface["popups"] = [];

  const createPopup = (): PopupStub => {
    const written: string[] = [];
    return {
      closed: false,
      document: { write: (html: string) => { written.push(html); } },
      location: { replace: (url: string) => { opened.push(url); } },
      opener: "not-cleared",
    };
  };
  const windowStub: Record<string, unknown> = {
    localStorage,
    location: { origin: "http://127.0.0.1:5173" },
    open: (...args: unknown[]) => {
      const popup = createPopup();
      popups.push({ args, popup });
      return popup;
    },
  };
  if (options.shell) {
    windowStub.sdShell = {
      openExternal: async (url: string) => { opened.push(url); return true; },
    };
  }

  install("window", windowStub);
  install("document", {
    addEventListener: () => {},
    body: { appendChild: () => {} },
    createElement: () => ({ remove: () => {}, select: () => {}, style: {} }),
    documentElement: { lang: "" },
    execCommand: () => true,
    removeEventListener: () => {},
  });
  install("navigator", { platform: "linux", userAgent: "desktop-test" });
  install("localStorage", localStorage);
  install("fetch", async () => { throw new Error("offline in this test"); });

  return {
    opened,
    popups,
    restored: () => {
      for (const key of keys) {
        const descriptor = previous.get(key);
        if (descriptor) Object.defineProperty(globals, key, descriptor);
        else delete globals[key];
      }
    },
  };
}

function textOf(node: ReactTestInstance | string): string {
  return typeof node === "string" ? node : node.children.map((child) => textOf(child)).join("");
}

function button(view: ReactTestRenderer, label: string): ReactTestInstance {
  const found = view.root.findAll((node) => node.type === "button" && textOf(node).trim() === label);
  assert.ok(found.length > 0, `no button labelled ${label}`);
  return found[0]!;
}

async function flush(times = 12): Promise<void> {
  for (let index = 0; index < times; index += 1) await Promise.resolve();
}

/** Mount the dialog, open it on an idea (no triage fields), submit it and wait
 *  for the offered failure view. */
async function openFailureView(): Promise<ReactTestRenderer> {
  setLanguage("en");
  let view!: ReactTestRenderer;
  await act(async () => { view = create(<FeedbackDialog />); });
  await act(async () => {
    openFeedback({ kind: "idea", body: "The desktop app opened the link in a new window." });
  });
  await act(async () => {
    button(view, TEXT.feedback.submit).props.onClick();
    await flush();
  });
  button(view, TEXT.feedback.failure.openIssue);
  return view;
}

describe("the feedback dialog's issue draft (#1827)", () => {
  it("hands the draft URL to the desktop shell instead of opening a window", async () => {
    const surface = installSurface({ shell: true });
    try {
      const view = await openFailureView();
      await act(async () => { button(view, TEXT.feedback.failure.openIssue).props.onClick(); });

      assert.deepEqual(surface.popups, [], "no in-app window may open when the shell bridge exists");
      assert.equal(surface.opened.length, 1, "the draft is requested exactly once");
      const url = surface.opened[0]!;
      assert.match(url, /^https:\/\/github\.com\/openJiuwen-ai\/sciencediscovery\/issues\/new\?/);
      assert.match(new URL(url).searchParams.get("body") ?? "", /The desktop app opened the link in a new window\./);
      assert.match(new URL(url).searchParams.get("title") ?? "", /The desktop app opened the link in a new window\./);
      await act(async () => { view.unmount(); });
    } finally {
      surface.restored();
    }
  });

  it("keeps the about:blank + rewrite popup in a plain browser", async () => {
    const surface = installSurface({ shell: false });
    try {
      const view = await openFailureView();
      await act(async () => { button(view, TEXT.feedback.failure.openIssue).props.onClick(); });

      assert.equal(surface.popups.length, 1, "a browser keeps the popup path");
      assert.deepEqual(surface.popups[0]!.args, ["about:blank", "_blank"]);
      assert.equal(surface.popups[0]!.popup.opener, null, "opener is cleared before the navigation");
      assert.equal(surface.opened.length, 1);
      assert.match(surface.opened[0]!, /^https:\/\/github\.com\/openJiuwen-ai\/sciencediscovery\/issues\/new\?/);
      await act(async () => { view.unmount(); });
    } finally {
      surface.restored();
    }
  });
});
