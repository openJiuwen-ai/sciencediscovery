// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

/**
 * Test-only renderer harness for the real AccountPage. It installs no account
 * state: every read and write still travels through the page's production
 * fetch calls, while the test can supply owned HTTP responses and inspect the
 * rendered tree without a browser.
 */

import React from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";

import type { UserSession } from "../../src/auth/session.js";
import { AccountPage } from "../../src/views/AccountPage.js";

export interface MountedAccountPage {
  root: ReactTestRenderer;
  changes: UserSession[];
  readonly signOuts: number;
  settle: (rounds?: number) => Promise<void>;
  update: (next: UserSession, handlers?: { onAccountChange?: (account: UserSession) => void; onSignOut?: () => void }) => Promise<void>;
  unmount: () => Promise<void>;
}

export async function mountAccountPage(
  initial: UserSession,
  handlers: { onAccountChange?: (account: UserSession) => void; onSignOut?: () => void } = {},
): Promise<MountedAccountPage> {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let account = initial;
  let onAccountChange = handlers.onAccountChange;
  let onSignOut = handlers.onSignOut;
  const changes: UserSession[] = [];
  let signOuts = 0;
  let renderer: ReactTestRenderer | undefined;
  const element = () => React.createElement(AccountPage, {
    account,
    onAccountChange: (next: UserSession) => {
      changes.push(next);
      onAccountChange?.(next);
    },
    onSignOut: () => {
      signOuts += 1;
      onSignOut?.();
    },
  });

  await act(async () => { renderer = create(element()); });
  const settle = async (rounds = 12): Promise<void> => {
    for (let i = 0; i < rounds; i += 1) {
      await act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
    }
  };
  await settle();
  return {
    root: renderer!,
    changes,
    get signOuts() { return signOuts; },
    settle,
    update: async (next, nextHandlers) => {
      account = next;
      if (nextHandlers?.onAccountChange) onAccountChange = nextHandlers.onAccountChange;
      if (nextHandlers?.onSignOut) onSignOut = nextHandlers.onSignOut;
      await act(async () => { renderer!.update(element()); });
    },
    unmount: async () => { await act(async () => { renderer?.unmount(); }); },
  };
}

/** Text under a test-renderer node, with adjacent expression whitespace preserved. */
export function textOf(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(textOf).join("");
  if (value && typeof value === "object" && "children" in value) {
    return textOf((value as { children?: unknown }).children);
  }
  return "";
}

export function nodesWithClass(root: ReactTestInstance, className: string): ReactTestInstance[] {
  return root.findAll((node) => typeof node.type === "string" && String(node.props.className ?? "").split(/\s+/u).includes(className));
}

export function compact(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}
