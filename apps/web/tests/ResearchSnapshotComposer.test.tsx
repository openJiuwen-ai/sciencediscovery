// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createElement, type ComponentProps, type ReactNode } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { ApiClient } from "../src/api.js";
import type { ResearchSnapshot } from "@sciencediscovery/schema";
import { LocaleProvider } from "../src/i18n/index.js";
import { ResearchContinuationContext } from "../src/research-package/ResearchContinuationTasks.js";
import { ResearchSnapshotComposer } from "../src/research-package/ResearchSnapshotComposer.js";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const client = {} as unknown as ApiClient;
/** The composer's Continue action needs the application's task manager, exactly
 *  as the running app supplies it; the manager itself is not under test. */
const context = { manager: { start: () => undefined }, tasks: [] } as unknown as ComponentProps<typeof ResearchContinuationContext.Provider>["value"];

const snapshot = (overrides: Partial<ResearchSnapshot> = {}): ResearchSnapshot => ({
  operationId: "op-1",
  packageChecksum: "sha256:package",
  role: "imported_snapshot",
  state: "ready",
  sessionIds: ["session-1"],
  createdAt: "2026-01-01T00:00:00.000Z",
  continuationAvailable: true,
  ...overrides,
});

function textOf(node: ReactNode): string {
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(" ");
  const children = (node as { children?: ReactNode[] } | null)?.children;
  return children ? children.map(textOf).join(" ") : "";
}

function continueButton(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.find((item) => item.type === "button"
    && item.children.join("") === "Continue research in a new session");
}

async function render(snapshotValue: ResearchSnapshot | undefined, locale: "en" | "zh-CN" = "en"): Promise<ReactTestRenderer> {
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(createElement(LocaleProvider, { initialLocale: locale },
      createElement(ResearchContinuationContext.Provider, { value: context },
        createElement(ResearchSnapshotComposer, {
          client,
          onCreated: async () => undefined,
          sessionId: "session-1",
          snapshot: snapshotValue,
        }))));
  });
  return renderer!;
}

test("a degraded imported copy says what is missing instead of claiming nothing was lost", async () => {
  const missing = ["version:sha256:aaaa:missing object", "cas:sha256:bbbb:unavailable source object"];
  const renderer = await render(snapshot({ continuationDowngraded: true, missingImmutableEvidence: missing }));
  try {
    const text = textOf(renderer.toJSON());
    // #1532: the sentence the composer printed before this fix asserted the
    // opposite of the degraded copy, so it may not appear at all.
    assert.doesNotMatch(text, /preserved as imported/);
    assert.match(text, /Some immutable evidence is missing \(2 items\): this copy can still be continued, but results are not reproducible\./);
    const rows = renderer.root.findAll((item) => item.type === "li");
    assert.deepEqual(rows.map((row) => row.children.join("")), missing, "every missing object is named, in the order the receipt gave them");
    const list = renderer.root.findByProps({ className: "research-package-degraded-list" });
    assert.equal(list.props.tabIndex, 0, "a bounded list is reachable from the keyboard");
    assert.equal(list.props["aria-label"], "Some immutable evidence is missing (2 items): this copy can still be continued, but results are not reproducible.");
    assert.equal(continueButton(renderer).props.disabled, false, "a degraded copy can still be continued");
  } finally {
    await act(async () => renderer.unmount());
  }
});

test("the degraded statement is localized while the missing objects stay verbatim", async () => {
  const missing = ["version:sha256:aaaa:missing object"];
  const renderer = await render(snapshot({ continuationDowngraded: true, missingImmutableEvidence: missing }), "zh-CN");
  try {
    const text = textOf(renderer.toJSON());
    assert.match(text, /缺少 1 项不可恢复的证据：这份副本仍可继续研究，但结果无法复现。/);
    assert.match(text, /version:sha256:aaaa:missing object/, "a package address is data, not copy");
    assert.doesNotMatch(text, /保留为导入时的状态/);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test("a degraded copy that cannot be continued never promises a continuation", async () => {
  const missing = ["cas:sha256:dddd:unavailable source object"];
  const renderer = await render(snapshot({ continuationAvailable: false, continuationDowngraded: true, missingImmutableEvidence: missing }));
  try {
    const text = textOf(renderer.toJSON());
    // #1559 review F1: the composer prints snapshotNoContinuation and disables
    // Continue, so the degraded statement must not say the copy can continue.
    assert.doesNotMatch(text, /can still be continued/);
    assert.match(text, /Some immutable evidence is missing \(1 item\): results from this copy are not reproducible\./);
    assert.match(text, /This evidence package lacks the data needed to create a research copy\./);
    assert.equal(renderer.root.findAll((item) => item.type === "li").map((row) => row.children.join("")).join("|"), missing.join("|"));
    assert.equal(continueButton(renderer).props.disabled, true);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test("a single missing object reads as one item, not one items", async () => {
  const renderer = await render(snapshot({ continuationDowngraded: true, missingImmutableEvidence: ["version:sha256:eeee:missing object"] }));
  try {
    const text = textOf(renderer.toJSON());
    // #1559 review F2: the English message hardcoded the plural noun.
    assert.match(text, /Some immutable evidence is missing \(1 item\): this copy can still be continued, but results are not reproducible\./);
    assert.doesNotMatch(text, /1 items/);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test("a whole copy still renders the ready sentence and no degraded statement", async () => {
  const renderer = await render(snapshot({
    sessionIds: ["session-1", "session-2"],
    historyLimited: true,
    continuationDowngraded: false,
    missingImmutableEvidence: [],
  }));
  try {
    const text = textOf(renderer.toJSON());
    assert.match(text, /Sessions, artifacts, provenance and scientific memory are preserved as imported\./);
    assert.match(text, /All 2 related sessions will be copied\./, "the rest of the composer is unchanged");
    assert.match(text, /This snapshot has a reduced research history\./);
    assert.doesNotMatch(text, /Some immutable evidence is missing/);
    assert.equal(renderer.root.findAllByProps({ className: "research-package-degraded-list" }).length, 0);
    assert.equal(continueButton(renderer).props.disabled, false);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test("a snapshot written before the degradation fields existed renders exactly as before", async () => {
  const renderer = await render(snapshot());
  try {
    const text = textOf(renderer.toJSON());
    assert.match(text, /Sessions, artifacts, provenance and scientific memory are preserved as imported\./);
    assert.doesNotMatch(text, /Some immutable evidence is missing/);
    assert.equal(renderer.root.findAllByProps({ className: "research-package-degraded-list" }).length, 0);
    assert.equal(continueButton(renderer).props.disabled, false);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test("271 missing objects stay in one bounded disclosure with Continue still reachable", async () => {
  const missing = Array.from({ length: 271 }, (_, index) => `version:sha256:${String(index).padStart(4, "0")}:unavailable source object`);
  const renderer = await render(snapshot({ continuationDowngraded: true, missingImmutableEvidence: missing }));
  try {
    const list = renderer.root.findByProps({ className: "research-package-degraded-list" });
    const rows = list.findAll((item) => item.type === "li");
    assert.equal(rows.length, 271, "the disclosure still names every missing object");
    assert.equal(rows[0]!.children.join(""), missing[0]);
    assert.equal(rows.at(-1)!.children.join(""), missing.at(-1));
    assert.match(textOf(renderer.toJSON()), /\(271 items\)/);
    // The list is its own scroll area (.research-package-degraded-list is
    // max-height: min(40vh, 320px); overflow-y: auto), so the action sits
    // outside it and the composer does not grow by 271 rows.
    assert.equal(list.props.tabIndex, 0);
    assert.equal(list.parent?.props.className, "research-package-degraded");
    assert.equal(continueButton(renderer).props.disabled, false);
  } finally {
    await act(async () => renderer.unmount());
  }
});
