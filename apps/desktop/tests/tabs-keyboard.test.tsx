// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React from "react";

import { act, create } from "./support/dom-renderer.js";
import type { ReactTestRenderer } from "./support/dom-renderer.js";
import { SpecialistSourceTabs } from "../src/views/settings/system/SpecialistParts.js";
import { tabElementId, tabListKeyDown, tabPanelId, tabsProps } from "../src/views/use-tabs.js";

function key(keyName: string) {
  const event = {
    defaultPrevented: false,
    key: keyName,
    preventDefault() {
      event.defaultPrevented = true;
    },
    stopped: false,
    stopPropagation() {
      event.stopped = true;
    },
  };
  return event;
}

test("the arrow keys move one tab, wrap at the ends, and Home/End jump", () => {
  const seen: string[] = [];
  const spec = { idBase: "t", onChange: (value: string) => seen.push(value), value: "b", values: ["a", "b", "c"] as const };

  let event = key("ArrowRight");
  tabListKeyDown(spec, event);
  assert.deepEqual(seen, ["c"], "ArrowRight moves to the next tab");
  assert.equal(event.defaultPrevented, true, "the key is the tablist's");
  assert.equal(event.stopped, true, "and does not reach the panel's own arrow handling");

  event = key("ArrowRight");
  tabListKeyDown({ ...spec, value: "c" }, event);
  assert.equal(seen.at(-1), "a", "the right end wraps");

  event = key("ArrowLeft");
  tabListKeyDown(spec, event);
  assert.equal(seen.at(-1), "a", "ArrowLeft moves back");

  event = key("Home");
  tabListKeyDown({ ...spec, value: "c" }, event);
  assert.equal(seen.at(-1), "a", "Home goes to the first tab");

  event = key("End");
  tabListKeyDown(spec, event);
  assert.equal(seen.at(-1), "c", "End goes to the last");

  event = key("Enter");
  tabListKeyDown(spec, event);
  assert.equal(event.defaultPrevented, false, "other keys are left alone");
});

test("only the selected tab is in the tab order, and the ids line up", () => {
  const tabs = tabsProps({ idBase: "pane", onChange: () => {}, value: "b", values: ["a", "b"] as const });
  assert.equal(tabs.tabProps("a").tabIndex, -1, "an unselected tab is out of the tab order");
  assert.equal(tabs.tabProps("b").tabIndex, 0, "the selected one is in it");
  assert.equal(tabs.tabProps("a")["aria-selected"], false);
  assert.equal(tabs.tabProps("b")["aria-selected"], true);
  assert.equal(tabs.tabProps("a").id, tabElementId("pane", "a"));
  assert.equal(tabs.tabProps("a")["aria-controls"], tabPanelId("pane", "a"));
  assert.equal(tabs.panelProps("a")["aria-labelledby"], tabElementId("pane", "a"));
  assert.equal(tabs.panelProps("a").id, tabPanelId("pane", "a"));
  assert.equal(tabs.panelProps("a").role, "tabpanel");

  const shared = tabsProps({ idBase: "filter", onChange: () => {}, sharedPanelId: "list", value: "a", values: ["a", "b"] as const });
  assert.equal(shared.tabProps("b")["aria-controls"], "list", "one panel serves every filter tab");
  assert.equal(shared.panelProps("b").id, "list");

  const none = tabsProps({ idBase: "filter", onChange: () => {}, panel: "none", value: "a", values: ["a", "b"] as const });
  assert.equal(none.tabProps("a")["aria-controls"], undefined, "a row with no panel names none");
});

test("a selection that is not in the list leaves the first tab in the tab order", () => {
  // The workspace panel keeps one active tab id across two groups. A group
  // switch, or a close falling back to a neighbour, can leave it naming a tab
  // this list does not render; the tablist must still be reachable, and nothing
  // may claim to be selected (#1855 review).
  const tabs = tabsProps({ idBase: "doc", onChange: () => {}, value: "file-1", values: ["artifact-1", "artifact-2"] as const });

  assert.equal(tabs.tabProps("artifact-1").tabIndex, 0, "the first rendered tab is the Tab stop");
  assert.equal(tabs.tabProps("artifact-2").tabIndex, -1, "and the rest stay out of the order");
  assert.equal(tabs.tabProps("artifact-1")["aria-selected"], false, "nothing is selected, because the selection is elsewhere");
  assert.equal(tabs.tabProps("artifact-2")["aria-selected"], false);
  assert.equal(tabs.panelProps("file-1")["aria-labelledby"], undefined, "the panel does not name a tab that is not rendered");
  assert.equal(tabs.panelProps("artifact-1")["aria-labelledby"], tabElementId("doc", "artifact-1"), "a rendered tab is still named");

  // From no selection the arrows start at the ends, not at a neighbour of an
  // index that does not exist.
  const seen: string[] = [];
  const spec = { idBase: "doc", onChange: (value: string) => seen.push(value), value: "file-1", values: ["artifact-1", "artifact-2"] as const };
  let event = key("ArrowRight");
  tabListKeyDown(spec, event);
  assert.equal(seen.at(-1), "artifact-1", "ArrowRight starts at the first tab");
  assert.equal(event.defaultPrevented, true, "and the tablist takes the key");
  event = key("ArrowLeft");
  tabListKeyDown(spec, event);
  assert.equal(seen.at(-1), "artifact-2", "ArrowLeft starts at the last tab");
});

test("the MCP tabs' aria-controls resolves in the empty catalog", () => {
  // An empty catalog used to render only a message, so every tab's
  // aria-controls named an id that was not in the document. The panel element is
  // rendered in both branches now; the id it carries is the one tabProps names.
  const source = readFileSync(new URL("../src/views/settings/system/McpServers.tsx", import.meta.url), "utf8");
  const emptyAt = source.indexOf("page.custom.length === 0 && page.builtins.length === 0");
  assert.ok(emptyAt > 0, "the empty branch is still there");
  const branch = source.slice(emptyAt, source.indexOf(") : (", emptyAt));
  assert.match(branch, /categoryTabs\.panelProps\(category\)/, "the empty state renders the panel element the tabs point at");
  assert.match(branch, /settings-empty/, "with the message inside it");

  const tabs = tabsProps({ idBase: "mcp", onChange: () => {}, sharedPanelId: "mcp-server-list", value: "all", values: ["all", "mine", "official"] as const });
  assert.equal(tabs.tabProps("mine")["aria-controls"], "mcp-server-list", "every tab names the shared panel");
  assert.equal(tabs.panelProps("mine").id, "mcp-server-list", "which is the element the empty branch now renders");
});

test("the specialists' filter row answers the arrow keys and keeps one tab in the tab order", async () => {
  const moved: string[] = [];
  let view!: ReactTestRenderer;
  const render = (value: "all" | "mine" | "official") =>
    React.createElement(SpecialistSourceTabs, { onChange: (next: string) => moved.push(next), value });
  await act(async () => {
    view = create(render("all"));
  });
  try {
    const tabButtons = () => view.root.findAll((node) => node.type === "button" && node.props["role"] === "tab");
    assert.deepEqual(tabButtons().map((node) => node.props["tabIndex"]), [0, -1, -1], "one tab in the order");

    // The tablist owns the key: the browser delivers it to the focused tab and
    // it bubbles to the row, which is where the hook listens.
    await act(async () => {
      view.root.find((node) => node.props["role"] === "tablist").props["onKeyDown"]({
        key: "ArrowRight",
        preventDefault() {},
        stopPropagation() {},
      });
    });
    assert.deepEqual(moved, ["mine"], "ArrowRight asks for the next filter");

    await act(async () => {
      view.update(render("mine"));
    });
    assert.deepEqual(tabButtons().map((node) => node.props["tabIndex"]), [-1, 0, -1], "and the order follows the selection");
    assert.equal(tabButtons()[1]!.props["aria-selected"], true);
  } finally {
    await act(async () => view.unmount());
  }
});

test("a filter row with a panel names it, and the roving tab order is unchanged", async () => {
  // F2: the specialists list is the panel the row switches. With `panelId` the
  // tabs point at it; without one they name nothing, which is only right when
  // the list lives where this component cannot reach.
  const withPanel = tabsProps({
    idBase: "specialist-source",
    onChange: () => {},
    panel: "own",
    sharedPanelId: "specialist-list",
    value: "all",
    values: ["all", "mine", "official"] as const,
  });
  assert.equal(withPanel.tabProps("mine")["aria-controls"], "specialist-list");
  assert.equal(withPanel.panelProps("mine").id, "specialist-list");

  const withoutPanel = tabsProps({
    idBase: "specialist-source",
    onChange: () => {},
    panel: "none",
    value: "all",
    values: ["all", "mine", "official"] as const,
  });
  assert.equal(withoutPanel.tabProps("mine")["aria-controls"], undefined);
});

test("every converted tablist asks the shared hook for the same three things", () => {
  // F6: the hook cannot be bypassed at a call site without someone noticing.
  // Each surface must spread the list props and give every tab its props; the
  // ones that switch a panel must also spread the panel's.
  const surfaces = [
    ["feedback/FeedbackDialog.tsx", true],
    ["views/DocumentPreview.tsx", true],
    ["views/WorkspacePanel.tsx", true],
    ["views/settings/SkillsSettings.tsx", true],
    ["views/settings/SkillDetailView.tsx", true],
    ["views/settings/system/McpServers.tsx", true],
    // The row itself names no panel: the list it filters is rendered by
    // `Specialists.tsx`, which is asserted below.
    ["views/settings/system/SpecialistParts.tsx", false],
  ] as const;
  for (const [path, hasPanel] of surfaces) {
    const source = readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
    assert.match(source, /tabListProps/u, `${path} spreads the tablist props`);
    assert.match(source, /tabProps\(/u, `${path} gives every tab its props`);
    if (hasPanel) assert.match(source, /panelProps\(/u, `${path} names its panel`);
  }

  const specialists = readFileSync(new URL("../src/views/settings/system/Specialists.tsx", import.meta.url), "utf8");
  assert.match(specialists, /role="tabpanel"/u, "the specialists list is the panel");
  assert.match(specialists, /id="specialist-list"/u, "with the id the row names");
});
