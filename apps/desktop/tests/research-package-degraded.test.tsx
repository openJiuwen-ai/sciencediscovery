// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/**
 * An allowed copy is not a whole one (#1532, review F1/F2).
 *
 * The read-only panel is the only surface that tells a reader this copy may be
 * continued but is missing immutable evidence, so the banner itself has to be
 * asserted: present with exactly the declared items and an enabled continue
 * button on a degraded copy, absent on a whole one, and — when a package declares
 * hundreds of omissions — disclosed behind a count instead of an unbounded block,
 * while still naming every item in full once expanded.
 *
 * This lives in the UT layer on purpose: the desktop e2e layer
 * (`apps/desktop/e2e/research-package.spec.ts`) is skipped in CI, so a
 * static render is the case that actually runs on every change.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import React from "react";

import type { SessionDetail } from "../src/api/types.js";
import { TEXT } from "../src/text.js";
import { ResearchPackage } from "../src/views/ResearchPackage.js";
import { act, create } from "./support/dom-renderer.js";

const t = TEXT.researchPackage;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function snapshot(over: Record<string, unknown>): Record<string, unknown> {
  return {
    createdAt: "2026-01-01T00:00:00.000Z",
    operationId: "op-1",
    packageChecksum: "sha256:abc",
    role: "imported_snapshot",
    sessionIds: ["s1"],
    state: "ready",
    ...over,
  };
}

function detail(researchSnapshot: Record<string, unknown>): SessionDetail {
  return {
    createdAt: "2026-01-01T00:00:00.000Z",
    id: "s1",
    projectId: "inbox",
    researchSnapshot,
    title: "结构比对",
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as unknown as SessionDetail;
}

/** Renders the panel for one imported snapshot; no request, so no dialog opens. */
async function render(researchSnapshot: Record<string, unknown>): Promise<ReturnType<typeof create>> {
  let view!: ReturnType<typeof create>;
  await act(async () => {
    view = create(React.createElement(ResearchPackage, {
      client: { request: async () => ({}) } as never,
      detail: detail(researchSnapshot),
      onOpen: () => undefined,
      onRefresh: async () => undefined,
      projects: [],
    }));
  });
  await act(async () => { for (let tick = 0; tick < 8; tick += 1) await Promise.resolve(); });
  return view;
}

/**
 * The warning sentence is the live region, and only it: the disclosure that can
 * hold hundreds of identifiers sits beside it, because an assertive `role="alert"`
 * around the list would re-announce the whole banner every time it is expanded.
 */
function degradedAlert(view: ReturnType<typeof create>) {
  return view.root.findAllByProps({ role: "alert" })
    .find((node) => node.props.children === t.degradedCopy);
}

function degradedBlock(view: ReturnType<typeof create>) {
  return view.root.findByProps({ className: "research-package-degraded" });
}

function continueButton(view: ReturnType<typeof create>) {
  return view.root.findAllByType("button").find((button) => button.props.className === "primary-button");
}

test("a degraded copy says what it lost, names every declared item, and stays continuable", async () => {
  const declared = [
    "cas:sha256:4f9c:unavailable source object",
    "version:agent-state:8a1d:unavailable source object",
  ];
  const view = await render(snapshot({ continuationAvailable: true, continuationDowngraded: true, missingImmutableEvidence: declared }));
  try {
    const alerts = view.root.findAllByProps({ role: "alert" });
    assert.equal(alerts.length, 1, "the degraded copy shows exactly one alert");
    const alert = degradedAlert(view)!;
    assert.ok(alert, "the alert states that this is not a complete copy");
    assert.equal(alert.findAllByType("li").length, 0, "the live region holds no list, so expanding cannot re-announce it");
    assert.equal(alert.findAllByType("details").length, 0, "the live region holds no disclosure either");

    const block = degradedBlock(view);
    const items = block.findAllByType("li");
    assert.equal(items.length, 2, "exactly the two declared omissions are rendered");
    assert.deepEqual(items.map((item) => item.props.children), declared, "each item is named, in the order the receipt declares it");
    assert.equal(block.findAllByType("details").length, 0, "a short list stays visible instead of hiding behind a click");
    assert.ok(block.findAllByProps({ className: "research-package-notice" })
      .some((node) => node.props.children === t.degradedMissing), "the list is introduced by its own label");
    assert.equal(block.findAllByProps({ role: "alert" }).length, 1, "the warning sentence stays inside the block");

    assert.equal(continueButton(view)?.props.disabled, false, "a degraded copy may still be continued");
  } finally {
    act(() => { view.unmount(); });
  }
});

test("a whole copy shows no degraded alert", async () => {
  for (const whole of [
    snapshot({ continuationAvailable: true, continuationDowngraded: false, missingImmutableEvidence: [] }),
    // A snapshot written before the pair existed: absent is not degraded either.
    snapshot({ continuationAvailable: true }),
  ]) {
    const view = await render(whole);
    try {
      assert.equal(view.root.findAllByProps({ role: "alert" }).length, 0, `a whole copy is not warned about: ${JSON.stringify(whole)}`);
      assert.equal(continueButton(view)?.props.disabled, false, "a whole copy may be continued");
    } finally {
      act(() => { view.unmount(); });
    }
  }
});

test("hundreds of declared omissions stay disclosed and every one stays named in full", async () => {
  const declared = Array.from({ length: 271 }, (_, index) =>
    `version:agent-state:sha256:${String(index).padStart(4, "0")}:unavailable source object`);
  const view = await render(snapshot({ continuationAvailable: true, continuationDowngraded: true, missingImmutableEvidence: declared }));
  try {
    const alert = degradedAlert(view);
    assert.ok(alert, "the degraded copy is still announced, in one sentence");
    assert.equal(alert.findAllByType("li").length, 0, "expanding the disclosure does not mutate the live region");
    assert.equal(continueButton(view)?.props.disabled, false, "271 omissions do not disable the continuation");

    const details = degradedBlock(view).findAllByType("details");
    assert.equal(details.length, 1, "an unbounded block is not put in the panel");
    assert.ok(!details[0]!.props.open, "the 271-item block does not bury the panel");
    assert.deepEqual(details[0]!.findAllByType("summary")[0]!.props.children, t.degradedMissingCount(declared.length),
      "the count is what the reader sees first");

    // Disclosure is not truncation: expanding it shows every entry, unabridged.
    const items = details[0]!.findAllByType("li");
    assert.equal(items.length, declared.length, "every declared omission is in the list");
    assert.deepEqual(items.map((item) => item.props.children), declared, "each entry is named in full");
  } finally {
    act(() => { view.unmount(); });
  }
});
