// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import type { IdeaTreeGraph, IdeaTreeNode } from "@sciencediscovery/schema";

import { LocaleProvider } from "../src/i18n/index.js";
import {
  centerIdeaTreeViewport,
  chooseIdeaTreeOrientation,
  fitIdeaTreeViewport,
  IDEA_TREE_STATUS_COLORS,
  IDEA_TREE_ZOOM_MAX,
  IDEA_TREE_ZOOM_MIN,
  IdeaTreeCanvas,
  layoutIdeaTree,
  zoomIdeaTreeViewport,
} from "../src/IdeaTreeCanvas.js";
import { IdeaTreeExplorer } from "../src/IdeaTreeExplorer.js";
import { sameIdeaTreeGraphSnapshot } from "../src/IdeaTreeView.js";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function node(id: string, depth: number, parentId: string | null, childrenIds: string[]): IdeaTreeNode {
  return {
    activeExecutionId: null,
    artifactRefs: [],
    attemptCount: 0,
    childrenIds,
    completedResultHandle: null,
    createdAt: "2026-08-26T00:00:00.000Z",
    depth,
    hypothesis: `Hypothesis ${id}`,
    id,
    insight: null,
    lastExecutionId: null,
    parentId,
    priority: 0,
    pruneReason: null,
    result: null,
    score: null,
    searchStatus: "active",
    status: "pending",
    updatedAt: "2026-08-26T00:00:00.000Z",
  };
}

const graph: IdeaTreeGraph = {
  edges: [
    { ordinal: 0, source: "ROOT", target: "1", type: "child" },
    { ordinal: 1, source: "ROOT", target: "2", type: "child" },
    { ordinal: 0, source: "1", target: "1.1", type: "child" },
  ],
  nodes: [
    node("ROOT", 0, null, ["1", "2"]),
    node("1", 1, "ROOT", ["1.1"]),
    node("2", 1, "ROOT", []),
    node("1.1", 2, "1", []),
  ],
  objective: "Explore",
  revision: 4,
  treeId: "tree-1234567890abcdef",
  updatedAt: "2026-08-26T00:00:00.000Z",
};

test("Idea Tree layout follows depth and centers parents over their children", () => {
  const positions = layoutIdeaTree(graph);
  assert.ok(positions.get("ROOT")!.y < positions.get("1")!.y);
  assert.ok(positions.get("1")!.y < positions.get("1.1")!.y);
  assert.ok(positions.get("1")!.x < positions.get("2")!.x);
  assert.equal(
    positions.get("ROOT")!.x,
    (positions.get("1")!.x + positions.get("2")!.x) / 2,
  );
});

test("Idea Tree horizontal layout advances depth from left to right", () => {
  const positions = layoutIdeaTree(graph, "left-right");
  assert.ok(positions.get("ROOT")!.x < positions.get("1")!.x);
  assert.ok(positions.get("1")!.x < positions.get("1.1")!.x);
  assert.ok(positions.get("1")!.y < positions.get("2")!.y);
  assert.equal(
    positions.get("ROOT")!.y,
    (positions.get("1")!.y + positions.get("2")!.y) / 2,
  );
});

test("Idea Tree automatically selects the layout that keeps nodes larger", () => {
  const wideGraph: IdeaTreeGraph = {
    ...graph,
    edges: [
      ...graph.edges,
      { ordinal: 0, source: "2", target: "2.1", type: "child" },
      { ordinal: 1, source: "2", target: "2.2", type: "child" },
      { ordinal: 2, source: "2", target: "2.3", type: "child" },
      { ordinal: 3, source: "2", target: "2.4", type: "child" },
    ],
    nodes: [
      graph.nodes[0]!,
      graph.nodes[1]!,
      node("2", 1, "ROOT", ["2.1", "2.2", "2.3", "2.4"]),
      graph.nodes[3]!,
      node("2.1", 2, "2", []),
      node("2.2", 2, "2", []),
      node("2.3", 2, "2", []),
      node("2.4", 2, "2", []),
    ],
  };
  assert.equal(chooseIdeaTreeOrientation(wideGraph, { height: 680, width: 1100 }), "left-right");
  assert.equal(chooseIdeaTreeOrientation(graph, { height: 680, width: 1100 }), "top-down");
});

test("Idea Tree polling reuses an unchanged graph snapshot", () => {
  assert.equal(sameIdeaTreeGraphSnapshot(graph, structuredClone(graph)), true);
  assert.equal(sameIdeaTreeGraphSnapshot(graph, { ...graph, revision: graph.revision + 1 }), false);
  assert.equal(sameIdeaTreeGraphSnapshot(graph, { ...graph, updatedAt: "2026-08-26T00:00:01.000Z" }), false);
  assert.equal(sameIdeaTreeGraphSnapshot(graph, { ...graph, treeId: "another-tree" }), false);
});

test("Idea Tree zoom keeps the point it is asked about still", () => {
  const view = { x: 120, y: 80, zoom: 0.8 };
  const point = { x: 260, y: 210 };
  const next = zoomIdeaTreeViewport(view, point, 1.2);
  assert.ok(Math.abs(next.zoom - 0.96) < 1e-9);
  // The drawing coordinate under `point` must be the same one afterwards,
  // otherwise a wheel step over a node slides that node away from the cursor.
  const before = { x: (point.x - view.x) / view.zoom, y: (point.y - view.y) / view.zoom };
  const after = { x: (point.x - next.x) / next.zoom, y: (point.y - next.y) / next.zoom };
  assert.ok(Math.abs(before.x - after.x) < 1e-9);
  assert.ok(Math.abs(before.y - after.y) < 1e-9);
});

test("Idea Tree zoom stops at the limits the buttons and the wheel share", () => {
  assert.equal(zoomIdeaTreeViewport({ x: 0, y: 0, zoom: IDEA_TREE_ZOOM_MAX }, { x: 0, y: 0 }, 2).zoom, IDEA_TREE_ZOOM_MAX);
  assert.equal(zoomIdeaTreeViewport({ x: 0, y: 0, zoom: IDEA_TREE_ZOOM_MIN }, { x: 0, y: 0 }, 0.5).zoom, IDEA_TREE_ZOOM_MIN);
  // A step that cannot move the scale returns the same viewport, so the
  // component does not re-render on a wheel tick pressed against the stop.
  const still = { x: 10, y: 20, zoom: IDEA_TREE_ZOOM_MAX };
  assert.equal(zoomIdeaTreeViewport(still, { x: 0, y: 0 }, 1.5), still);
});

test("Idea Tree fit centres the tree inside the canvas", () => {
  const positions = layoutIdeaTree(graph);
  const size = { height: 640, width: 900 };
  const view = fitIdeaTreeViewport(positions, size);
  const xs = [...positions.values()].map((position) => position.x);
  const ys = [...positions.values()].map((position) => position.y);
  const centreX = (Math.min(...xs) + Math.max(...xs)) / 2;
  const centreY = (Math.min(...ys) + Math.max(...ys)) / 2;
  assert.ok(Math.abs(view.x + centreX * view.zoom - size.width / 2) < 1e-6);
  assert.ok(Math.abs(view.y + centreY * view.zoom - size.height / 2) < 1e-6);
  assert.ok((Math.max(...xs) - Math.min(...xs)) * view.zoom <= size.width);
  assert.ok((Math.max(...ys) - Math.min(...ys)) * view.zoom <= size.height);
});

test("Idea Tree centring puts the layout centre at the canvas centre for a zoom", () => {
  const positions = new Map([["a", { x: 10, y: 20 }], ["b", { x: 110, y: 70 }]]);
  const size = { height: 400, width: 600 };
  const view = centerIdeaTreeViewport(positions, size, 2);
  assert.equal(view.zoom, 2);
  assert.ok(Math.abs(view.x + 60 * 2 - size.width / 2) < 1e-6, `x ${view.x}`);
  assert.ok(Math.abs(view.y + 45 * 2 - size.height / 2) < 1e-6, `y ${view.y}`);
});

test("Idea Tree re-centres on a flipped layout at the reader's zoom", async () => {
  // Same tree, same size, only the layout direction differs: the canvas must keep
  // the zoom and centre the new layout, not keep the old viewport (which left the
  // drawing off-screen, #1563 F3).
  const wide = {
    ...graph,
    edges: [
      { ordinal: 0, source: "ROOT", target: "1", type: "child" as const },
      { ordinal: 0, source: "ROOT", target: "2", type: "child" as const },
      { ordinal: 1, source: "2", target: "2.1", type: "child" as const },
      { ordinal: 2, source: "2", target: "2.2", type: "child" as const },
      { ordinal: 3, source: "2", target: "2.3", type: "child" as const },
      { ordinal: 4, source: "2", target: "2.4", type: "child" as const },
    ],
    nodes: [
      graph.nodes[0]!,
      node("1", 1, "ROOT", []),
      node("2", 1, "ROOT", ["2.1", "2.2", "2.3", "2.4"]),
      node("2.1", 2, "2", []),
      node("2.2", 2, "2", []),
      node("2.3", 2, "2", []),
      node("2.4", 2, "2", []),
    ],
  };
  const size = { height: 640, width: 900 };
  assert.equal(chooseIdeaTreeOrientation(graph, size), "top-down", "the fixture starts top-down");
  assert.equal(chooseIdeaTreeOrientation(wide, size), "left-right", "the flipped fixture is left-right");

  const canvas = (value: IdeaTreeGraph) => createElement(LocaleProvider, { initialLocale: "en" as const },
    createElement(IdeaTreeCanvas, { graph: value, onSelect: () => undefined }));
  const transformOf = (renderer: ReactTestRenderer) => renderer.root
    .findAll((entry) => entry.type === "g" && typeof entry.props.transform === "string" && entry.props.transform.includes("scale("))[0]!
    .props.transform as string;
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(canvas(graph)); });
  await act(async () => {
    renderer.root.findAll((entry) => entry.type === "button" && entry.props["aria-label"] === "Zoom in")[0]!.props.onClick();
  });
  const zoomed = transformOf(renderer);
  const zoom = Number(/scale\(([0-9.]+)\)/u.exec(zoomed)![1]!);

  await act(async () => { renderer.update(canvas(wide)); });
  const expected = centerIdeaTreeViewport(layoutIdeaTree(wide, "left-right"), size, zoom);
  const actual = transformOf(renderer);
  assert.equal(actual, `translate(${expected.x} ${expected.y}) scale(${expected.zoom})`);
});

test("Idea Tree keeps the reader's zoom when new data arrives", async () => {
  const canvas = (value: IdeaTreeGraph) => createElement(LocaleProvider, { initialLocale: "en" as const },
    createElement(IdeaTreeCanvas, { graph: value, onSelect: () => undefined }));
  const viewportOf = (renderer: ReactTestRenderer) => {
    const group = renderer.root.findAll((node) => node.type === "g" && typeof node.props.transform === "string" && node.props.transform.includes("scale("));
    return group[0]!.props.transform as string;
  };
  const button = (renderer: ReactTestRenderer, label: string) => {
    const found = renderer.root.findAll((node) => node.type === "button" && node.props["aria-label"] === label);
    return found[0]!;
  };

  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(canvas(graph)); });
  const fitted = viewportOf(renderer);

  await act(async () => { button(renderer, "Zoom in").props.onClick(); });
  const zoomed = viewportOf(renderer);
  assert.notEqual(zoomed, fitted);

  // A running research pushes a new graph object on every server event. The
  // reader's scale must survive it; before this, every update re-fitted and a
  // live tree could not be zoomed at all.
  await act(async () => { renderer.update(canvas({ ...graph, revision: graph.revision + 1 })); });
  assert.equal(viewportOf(renderer), zoomed);

  // A drag is a reader choice too: the next server event must not re-fit a view
  // the reader moved, or panning a live tree is impossible (#1563 F1).
  const svg = renderer.root.findAll((node) => node.type === "svg")[0]!;
  const pointer = (type: string, clientX: number, clientY: number) => ({
    button: 0,
    clientX,
    clientY,
    currentTarget: { hasPointerCapture: () => false, releasePointerCapture: () => undefined, setPointerCapture: () => undefined },
    pointerId: 1,
    type,
  });
  await act(async () => { svg.props.onPointerDown(pointer("pointerdown", 100, 100)); });
  await act(async () => { svg.props.onPointerMove(pointer("pointermove", 140, 130)); });
  const panned = viewportOf(renderer);
  assert.notEqual(panned, zoomed);
  await act(async () => { renderer.update(canvas({ ...graph, revision: graph.revision + 2 })); });
  assert.equal(viewportOf(renderer), panned);
  await act(async () => { svg.props.onPointerUp(pointer("pointerup", 140, 130)); });

  // A different tree is a different drawing, so it opens at its own fit.
  await act(async () => { renderer.update(canvas({ ...graph, treeId: "another-tree" })); });
  assert.equal(viewportOf(renderer), fitted);

  // The fit control gives the scale back after a hand zoom.
  await act(async () => { button(renderer, "Zoom in").props.onClick(); });
  await act(async () => {
    const fitButton = renderer.root.findAll((node) => node.type === "button" && node.props.className === "idea-tree-zoom-fit");
    fitButton[0]!.props.onClick();
  });
  assert.equal(viewportOf(renderer), fitted);
});

test("Idea Tree's wheel zooms at the pointer and cancels the panel scroll", async () => {
  const canvas = (value: IdeaTreeGraph) => createElement(LocaleProvider, { initialLocale: "en" as const },
    createElement(IdeaTreeCanvas, { graph: value, onSelect: () => undefined }));
  const viewportOf = (renderer: ReactTestRenderer) => {
    const group = renderer.root.findAll((node) => node.type === "g" && typeof node.props.transform === "string" && node.props.transform.includes("scale("));
    return group[0]!.props.transform as string;
  };
  let wheel: ((event: unknown) => void) | undefined;
  const fakeSvg = {
    addEventListener: (type: string, handler: (event: unknown) => void) => { if (type === "wheel") wheel = handler; },
    clientHeight: 640,
    getBoundingClientRect: () => ({ height: 640, left: 0, top: 0, width: 900 }),
    removeEventListener: () => undefined,
  };

  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(canvas(graph), { createNodeMock: (element) => (element.type === "svg" ? fakeSvg : null) });
  });
  const fitted = viewportOf(renderer);
  assert.ok(wheel, "the canvas should attach a native wheel listener");

  // The listener is native so `preventDefault` is real: React's own wheel
  // listener is passive and the panel behind would scroll instead.
  let prevented = false;
  await act(async () => {
    wheel!({ clientX: 450, clientY: 320, deltaMode: 0, deltaY: -200, preventDefault: () => { prevented = true; } });
  });
  assert.equal(prevented, true);
  const wheeled = viewportOf(renderer);
  assert.notEqual(wheeled, fitted);

  // A new graph object does not take the wheel's scale back either.
  await act(async () => { renderer.update(canvas({ ...graph, revision: graph.revision + 1 })); });
  assert.equal(viewportOf(renderer), wheeled);
});

test("Idea Tree's buttons share one range, and both ends disable their own button", async () => {
  const canvas = (value: IdeaTreeGraph) => createElement(LocaleProvider, { initialLocale: "en" as const },
    createElement(IdeaTreeCanvas, { graph: value, onSelect: () => undefined }));
  const button = (renderer: ReactTestRenderer, label: string) =>
    renderer.root.findAll((node) => node.type === "button" && node.props["aria-label"] === label)[0]!;
  const scaleOf = (renderer: ReactTestRenderer) => {
    const group = renderer.root.findAll((node) => node.type === "g" && typeof node.props.transform === "string" && node.props.transform.includes("scale("));
    return Number(/scale\(([\d.]+)\)/u.exec(group[0]!.props.transform as string)![1]);
  };

  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(canvas(graph)); });
  const start = scaleOf(renderer);

  // Zoom out goes down, not up, and reaches the shared floor where it disables.
  await act(async () => { button(renderer, "Zoom out").props.onClick(); });
  assert.ok(scaleOf(renderer) < start);
  for (let press = 0; press < 40 && scaleOf(renderer) > IDEA_TREE_ZOOM_MIN + 1e-9; press += 1) {
    await act(async () => { button(renderer, "Zoom out").props.onClick(); });
  }
  assert.equal(scaleOf(renderer), IDEA_TREE_ZOOM_MIN);
  assert.equal(button(renderer, "Zoom out").props.disabled, true);

  // And the ceiling does the same for zoom in.
  for (let press = 0; press < 60 && scaleOf(renderer) < IDEA_TREE_ZOOM_MAX - 1e-9; press += 1) {
    await act(async () => { button(renderer, "Zoom in").props.onClick(); });
  }
  assert.equal(scaleOf(renderer), IDEA_TREE_ZOOM_MAX);
  assert.equal(button(renderer, "Zoom in").props.disabled, true);
});

test("Idea Tree loading overlay keeps the canvas mounted", () => {
  const markup = renderToStaticMarkup(createElement(IdeaTreeExplorer, {
    graph,
    loading: true,
    onClose: () => undefined,
    onSelectTree: () => undefined,
    treeIds: [graph.treeId],
  }));
  assert.match(markup, /class="idea-tree-canvas"/u);
  assert.match(markup, /class="idea-tree-loading"/u);
});

test("Idea Tree canvas covers every runtime node status", () => {
  assert.deepEqual(
    Object.keys(IDEA_TREE_STATUS_COLORS).toSorted(),
    ["done", "failed", "needs_retry", "pending", "running"],
  );
});

test("autonomous research presents stage results without legacy execution fields", () => {
  const researchGraph: IdeaTreeGraph = {...graph, nodes: graph.nodes.map(n => n.id === "ROOT" ? {
    ...n, kind: "direction", stages: {aggregate: {text: "Prefer recoverable materials; verify leaching."}},
  } : n)};
  const explorer = createElement(IdeaTreeExplorer, {
    autonomous: true, graph: researchGraph, onClose() {}, onSelectTree() {}, treeIds: [graph.treeId],
  });
  // The assessor heading follows the reader's locale rather than being fixed
  // Chinese, which is what an English-locale user used to see here.
  const english = renderToStaticMarkup(createElement(LocaleProvider, { initialLocale: "en" as const }, explorer));
  assert.match(english, /Overall assessment/);
  assert.doesNotMatch(english, /[\u4e00-\u9fff]/);
  const chinese = renderToStaticMarkup(createElement(LocaleProvider, { initialLocale: "zh-CN" as const }, explorer));
  assert.match(chinese, /综合评估/);
  assert.match(chinese, /aria-label="研究思路树 /);
  assert.ok(!chinese.includes("Idea Tree"), "the zh canvas label is not English");
  assert.match(english, /Prefer recoverable materials/);
  assert.doesNotMatch(english, /Result handle|Active execution|revision 4/);
});


test("autonomous research reuses the existing explorer with run controls", () => {
  const html = renderToStaticMarkup(createElement(IdeaTreeExplorer, {
    autonomous: true, graph, controls: createElement("button", {}, "暂停"),
    onClose() {}, onSelectTree() {}, treeIds: [graph.treeId],
  }));
  assert.match(html, /暂停/);
  assert.match(html, /role="dialog"/);
  assert.match(html, /Close Idea Tree/);
});

test("the legacy explorer follows the reader's language, not hardcoded English", () => {
  const legacyGraph: IdeaTreeGraph = {...graph, nodes: graph.nodes.map(n => n.id === "1.1" ? {
    ...n, status: "needs_retry" as const, pruneReason: "duplicate direction", result: "scored 0.12",
  } : n)};
  const explorer = createElement(IdeaTreeExplorer, {
    graph: legacyGraph, onClose() {}, onSelectTree() {}, treeIds: [graph.treeId, "older-tree"],
  });
  // English reader: field labels, section headings and status words stay English.
  const english = renderToStaticMarkup(createElement(LocaleProvider, { initialLocale: "en" as const }, explorer));
  assert.match(english, /Auto layout · click to inspect/);
  assert.match(english, /4 nodes/);
  assert.match(english, /revision 4/);
  assert.match(english, /Result handle/);
  assert.match(english, /Needs retry/);
  // Search status renders as localized words, not the raw active/pruned enum.
  assert.match(english, />Active</);
  // A zh-CN reader gets Chinese chrome: no English paragraphs or raw enum
  // tokens remain in the detail labels, the status words or the canvas hint.
  const chinese = renderToStaticMarkup(createElement(LocaleProvider, { initialLocale: "zh-CN" as const }, explorer));
  assert.match(chinese, /自动布局/);
  assert.match(chinese, /4 个节点/);
  assert.match(chinese, /第 4 版/);
  assert.match(chinese, /结果句柄/);
  assert.match(chinese, /需重试/);
  assert.match(chinese, /参与搜索/);
  assert.doesNotMatch(chinese, /Auto layout/);
  assert.doesNotMatch(chinese, /Result handle|Active execution/);
  assert.doesNotMatch(chinese, /needs_retry|>Pending<|>active</);
});
