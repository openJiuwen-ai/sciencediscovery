// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
// Classic JSX runtime under tsx, so React has to be in scope here.
import React from "react";

import { TEXT } from "../src/text.js";
import { ResearchPackage } from "../src/views/ResearchPackage.js";
import { act, create } from "./support/dom-renderer.js";

const t = TEXT.researchPackage;

// The renderer only silences its act() warning when the environment says so.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A client that answers only the reads this panel performs. */
function client(detail: unknown) {
  return {
    request: async (path: string) => path.startsWith("/api/sessions/") ? detail : {},
  } as never;
}

/** The panel installs a focus trap, which reaches for the DOM; there is no DOM
 *  here (tests/TEST-PLAN.md), so the few calls it makes are answered minimally. */
function stubDocument(): () => void {
  const globals = globalThis as unknown as { document?: unknown };
  const previous = globals.document;
  globals.document = {
    activeElement: null,
    addEventListener: () => undefined,
    querySelector: () => null,
    querySelectorAll: () => [],
    removeEventListener: () => undefined,
  };
  return () => { globals.document = previous; };
}

const props = { onOpen: () => undefined, onRefresh: async () => undefined, projects: [] };

async function withView(
  context: { mock: { timers: { enable(options: { apis: string[] }): void; reset(): void } } },
  element: React.ReactElement,
  body: (view: ReturnType<typeof create>) => void | Promise<void>,
): Promise<void> {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const restoreDocument = stubDocument();
  let view!: ReturnType<typeof create>;
  act(() => { view = create(element); });
  try {
    await act(async () => { await Promise.resolve(); });
    await body(view);
  } finally {
    act(() => { view.unmount(); });
    restoreDocument();
    context.mock.timers.reset();
  }
}

const rendered = (view: ReturnType<typeof create>) => JSON.stringify(view.toJSON());

/** The read-only strip renders exactly one button; its JSON slice is the place to read it. */
function readOnlyStrip(view: ReturnType<typeof create>): string {
  const markup = JSON.stringify(view.toJSON());
  const index = markup.indexOf("research-package-resume");
  return index < 0 ? "" : markup.slice(index);
}

const declared = "version:agent-state:sha256:" + "9a".repeat(32) + ":unavailable source object";

test("a degraded read-only copy says what it lost and stays continuable", async (context) => {
  // #1532: the package declared a lost version object. The copy may still be
  // continued, but the panel must not read as a clean import.
  const snapshot = {
    operationId: "op", packageChecksum: "sum", role: "imported_snapshot", state: "ready",
    sessionIds: ["s1"], createdAt: "2026-12-01T00:00:00.000Z",
    continuationAvailable: true, continuationDowngraded: true, missingImmutableEvidence: [declared],
  };
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: client({ id: "s1", messages: [], researchSnapshot: snapshot, title: "Session" }),
    detail: { id: "s1", messages: [], researchSnapshot: snapshot, title: "Session" } as never,
    request: undefined,
  } as never), (view) => {
    const markup = rendered(view);
    assert.ok(markup.includes(t.continuationDowngraded(1)), "the panel names the loss instead of reading as whole");
    assert.ok(markup.includes(t.omissionText.family.version), "the missing version object is listed by family");
    assert.ok(markup.includes("research-package-degraded-list"), "the missing items are listed, not just counted");
    assert.ok(readOnlyStrip(view).includes('\"disabled\":false'), "a degraded copy is still a base for continuing");
  });
});

test("a whole read-only copy shows no degraded notice", async (context) => {
  const snapshot = {
    operationId: "op", packageChecksum: "sum", role: "imported_snapshot", state: "ready",
    sessionIds: ["s1"], createdAt: "2026-12-01T00:00:00.000Z", continuationAvailable: true,
  };
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: client({ id: "s1", messages: [], researchSnapshot: snapshot, title: "Session" }),
    detail: { id: "s1", messages: [], researchSnapshot: snapshot, title: "Session" } as never,
    request: undefined,
  } as never), (view) => {
    const markup = rendered(view);
    assert.equal(markup.includes(t.continuationDowngraded(1)), false, "nothing was lost, so nothing is announced");
    assert.equal(markup.includes("research-package-degraded-list"), false, "no degraded list either");
    assert.ok(markup.includes(t.readOnly), "the plain read-only sentence still renders");
  });
});
