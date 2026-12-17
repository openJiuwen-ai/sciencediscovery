// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestInstance } from "react-test-renderer";

import type { IdeaTreeGraph, IdeaTreeNode } from "@sciencediscovery/schema";
import {
  IDEA_TREE_ZOOM_MAX,
  IDEA_TREE_ZOOM_MIN,
  IdeaNodeDetail,
  IdeaTreeView,
  drawerHeadingText,
  formatStructuredProse,
  ideaDisplayScore,
  ideaNodeStages,
  ideaScoreText,
  ideaTreeFitScale,
  ideaTreeContainScale,
  ideaTreeAutoFit,
  ideaTreeLayout,
  ideaTreeRows,
  ideaTreeScrollAfterZoom,
  ideaTreeWheelScale,
  ideaTreeZoomScale,
} from "../src/views/idea/IdeaTree.js";
import { TEXT } from "../src/text.js";

const t = TEXT.ideaTree.detail;

function node(patch: Partial<IdeaTreeNode> & { id: string }): IdeaTreeNode {
  return {
    activeExecutionId: null, artifactRefs: [], attemptCount: 0, childrenIds: [], completedResultHandle: null,
    createdAt: "2026-11-18T00:00:00Z", depth: 0, hypothesis: "假设", id: patch.id, insight: null,
    lastExecutionId: null, parentId: null, priority: 0, pruneReason: null, result: null, score: null,
    searchStatus: "active", status: "pending", updatedAt: "2026-11-18T00:00:00Z", ...patch,
  };
}

function graph(nodes: IdeaTreeNode[]): IdeaTreeGraph {
  return { edges: [], nodes, objective: "目标", revision: 1, treeId: "tree-1", updatedAt: "2026-11-18T00:00:00Z" };
}

test("stages are read from the node's stage map, not from design/assessments fields", () => {
  const stages = ideaNodeStages(node({
    id: "n1",
    stages: {
      design: { text: "设计方案" },
      assessor_a: { text: "评估 A", score: 0.4 },
      aggregate: { text: "汇总", score: 0.5 },
    },
  }));
  assert.equal(stages.design?.text, "设计方案");
  assert.equal(stages.aggregate?.score, 0.5);
  assert.deepEqual(stages.assessments.map((entry) => entry.stage), ["assessor_a"]);
});

test("a missing score is unavailable while a reported 0 is a score", () => {
  assert.equal(ideaScoreText(null), t.unavailable);
  assert.equal(ideaScoreText(0), "0");
});

test("rows put every parent before its children, and keep an orphan", () => {
  const rows = ideaTreeRows(graph([
    node({ id: "child", parentId: "root", depth: 1 }),
    node({ id: "root", childrenIds: ["child"] }),
    node({ id: "orphan", parentId: "missing" }),
  ]));
  assert.deepEqual(rows.map((row) => [row.node.id, row.depth]), [["root", 0], ["child", 1], ["orphan", 0]]);
});

test("node detail shows none / -- for what the engine did not report", () => {
  const html = renderToStaticMarkup(React.createElement(IdeaNodeDetail, { node: node({ id: "n1" }) }));
  assert.ok(html.includes(t.none), "missing design/insight/artifacts show 暂无");
  assert.ok(html.includes("--"), "missing score/priority show -- instead of 0");
  assert.equal(html.includes("0 ·"), false, "a missing stage score is not 0");
  assert.ok(html.includes(t.search.queued), "pending node shows 排队中 exploration status");
});

test("selecting a node in the tree calls back with that node", async () => {
  const picked: string[] = [];
  let view!: ReturnType<typeof create>;
  await act(async () => {
    view = create(React.createElement(IdeaTreeView, {
      graph: graph([node({ id: "n1", hypothesis: "可检验的假设", score: 0.3, status: "done", searchStatus: "pruned" })]),
      onSelect: (selected) => picked.push(selected.id),
    }));
  });
  // The zoom controls are buttons too, so pick the node's own button out.
  const button = view.root.findAll((item) => item.type === "button" && String(item.props.className).includes("idea-tree-node-button"))[0]!;
  await act(async () => { button.props.onClick(); });
  assert.deepEqual(picked, ["n1"]);
  const html = JSON.stringify(view.toJSON());
  assert.match(html, /可检验的假设/);
  assert.match(html, /0\.3/);
  view.unmount();
});

test("the layout puts a parent over the middle of its children, one row per depth", () => {
  const layout = ideaTreeLayout(graph([
    node({ id: "root", kind: "direction", childrenIds: ["a", "b"] }),
    node({ id: "a", parentId: "root", depth: 1, kind: "candidate" }),
    node({ id: "b", parentId: "root", depth: 1, kind: "candidate" }),
  ]));
  const byId = new Map(layout.nodes.map((placed) => [placed.node.id, placed]));
  const root = byId.get("root")!;
  const a = byId.get("a")!;
  const b = byId.get("b")!;
  assert.equal(root.x, (a.x + b.x) / 2, "the parent is centred over its children");
  assert.ok(a.y > root.y && a.y === b.y, "one row per depth");
  assert.equal(layout.edges.length, 2);
  // Two leaves, so the drawing is one node wide per leaf plus the gaps.
  assert.ok(layout.width > 2 * 176, "the drawing is as wide as the fan-out, not the column");
});

test("a node whose parent did not list it is still drawn as a child", () => {
  const layout = ideaTreeLayout(graph([
    node({ id: "root", childrenIds: [] }),
    node({ id: "forgotten", parentId: "root", depth: 1 }),
  ]));
  assert.equal(layout.edges.length, 1);
  assert.equal(layout.edges[0]!.to.node.id, "forgotten");
});

test("a parent cycle does not hang the layout", () => {
  const layout = ideaTreeLayout(graph([
    node({ id: "a", parentId: "b", childrenIds: ["b"] }),
    node({ id: "b", parentId: "a", childrenIds: ["a"] }),
  ]));
  assert.equal(layout.nodes.length, 2);
});

test("the fit never magnifies and never goes below the readable scale", () => {
  assert.equal(ideaTreeFitScale(200, 410), 1, "a narrow drawing is not blown up past its own size");
  assert.equal(ideaTreeFitScale(1000, 410), 0.6, "a wide drawing stops at the readable floor");
  assert.equal(ideaTreeFitScale(500, 410), 0.8, "between the two it takes the column's width");
});

test("the contain fit shrinks to the height when that is the tighter bound", () => {
  // Width fits at 1 (or 2) but the height does not: contain must take the height ratio.
  assert.equal(ideaTreeContainScale(200, 300, 410, 250), 0.8, "a tall drawing is shrunk to the height");
  // Both fit: never magnify.
  assert.equal(ideaTreeContainScale(200, 200, 410, 410), 1, "nothing is blown up past its own size");
  // Height fits but width does not: the width ratio is the answer, same as width mode.
  assert.equal(ideaTreeContainScale(500, 200, 410, 410), 0.8, "the width ratio still applies");
  // Both bounds would go below the readable floor: clamp to it and scroll instead.
  assert.equal(ideaTreeContainScale(2000, 2000, 410, 210), 0.6, "the readable floor is the hard lower bound");
});

test("hand zoom stops at the limits the buttons share", () => {
  assert.equal(ideaTreeZoomScale(1, 2), IDEA_TREE_ZOOM_MAX);
  assert.equal(ideaTreeZoomScale(0.5, 0.5), IDEA_TREE_ZOOM_MIN);
  assert.equal(ideaTreeZoomScale(1, 1.2), 1.2);
});

test("a wheel asks for a scale, and says so when it cannot move the one it has", () => {
  // Up is closer, down is further; the sign is the only thing a device agrees on.
  assert.ok(ideaTreeWheelScale(1, -120, 0, 400) > 1, "a wheel up magnifies");
  assert.ok(ideaTreeWheelScale(1, 120, 0, 400) < 1, "a wheel down shrinks");
  // Lines are 16px and a page is the scrollport, so the same notch moves the
  // same amount of drawing whatever unit the platform reports.
  assert.equal(ideaTreeWheelScale(1, 3, 1, 400), ideaTreeWheelScale(1, 48, 0, 400));
  assert.equal(ideaTreeWheelScale(1, 1, 2, 400), ideaTreeWheelScale(1, 400, 0, 400));
  // Both ends of the range, and a gesture with no vertical delta at all, return
  // the scale unchanged: that is how the listener tells a zoom from a scroll and
  // leaves the event to the box instead of swallowing it.
  assert.equal(ideaTreeWheelScale(IDEA_TREE_ZOOM_MAX, -120, 0, 400), IDEA_TREE_ZOOM_MAX);
  assert.equal(ideaTreeWheelScale(IDEA_TREE_ZOOM_MIN, 120, 0, 400), IDEA_TREE_ZOOM_MIN);
  assert.equal(ideaTreeWheelScale(1, 0, 0, 400), 1);
});

test("the tree zooms from the keyboard and a double click, and both go back to the fit", async () => {
  let view!: ReturnType<typeof create>;
  await act(async () => {
    view = create(React.createElement(IdeaTreeView, { graph: graph([node({ id: "root" })]) }));
  });
  const planeScale = (): string =>
    String(view.root.findAll((item) => item.props.className === "idea-tree-plane")[0]!.props.style.transform);
  const treeProps = () => view.root.findAll((item) => item.props.className === "idea-tree")[0]!.props;
  const press = async (key: string) => {
    // The handler only acts when the key came from the region itself.
    const host = {};
    await act(async () => { treeProps().onKeyDown({ key, preventDefault: () => undefined, target: host, currentTarget: host }); });
  };

  await press("+");
  assert.match(planeScale(), /scale\(1\.2\)/);
  await press("-");
  assert.match(planeScale(), /scale\(1\)/);
  await press("+");
  await press("+");
  await press("0");
  assert.match(planeScale(), /scale\(1\)/, "0 is the fit");

  const doubleClick = async () => {
    await act(async () => { treeProps().onDoubleClick({ target: { closest: () => null } }); });
  };
  await doubleClick();
  assert.match(planeScale(), /scale\(1\.5\)/, "a double click moves further than one button press");
  await doubleClick();
  assert.match(planeScale(), /scale\(1\)/, "the second double click is the way back");
  view.unmount();
});

test("a double click on a node is that node's, not the canvas's", async () => {
  const picked: string[] = [];
  let view!: ReturnType<typeof create>;
  await act(async () => {
    view = create(React.createElement(IdeaTreeView, {
      graph: graph([node({ id: "n1" })]),
      onSelect: (selected) => picked.push(selected.id),
    }));
  });
  const treeProps = () => view.root.findAll((item) => item.props.className === "idea-tree")[0]!.props;
  await act(async () => { treeProps().onDoubleClick({ target: { closest: () => ({}) } }); });
  const planeScale = String(view.root.findAll((item) => item.props.className === "idea-tree-plane")[0]!.props.style.transform);
  assert.match(planeScale, /scale\(1\)/, "a double click on a node does not zoom the canvas");
  assert.deepEqual(picked, []);
  view.unmount();
});

test("an automatic fit leaves a hand-set scale alone", () => {
  assert.equal(ideaTreeAutoFit(true, 0.7), undefined, "new data must not take the reader's scale back");
  assert.equal(ideaTreeAutoFit(false, 0.7), 0.7, "before any hand zoom the fit still tracks the column");
});

test("zooming keeps the middle of the viewport over the same part of the drawing", () => {
  const scroll = { left: 100, top: 50 };
  const area = { height: 300, width: 400 };
  const after = ideaTreeScrollAfterZoom(scroll, area, 2);
  const centreBefore = (scroll.left + area.width / 2) / 1;
  const centreAfter = (after.left + area.width / 2) / 2;
  assert.equal(centreAfter, centreBefore, "the same drawing column stays under the viewport's middle");
  assert.equal(after.left, 400);
  assert.equal(after.top, 250);
  assert.deepEqual(ideaTreeScrollAfterZoom({ left: 0, top: 0 }, area, 0.5), { left: 0, top: 0 });
});

test("the tree can be zoomed by hand and keeps that scale when new nodes arrive", async () => {
  const zoom = t.zoom;
  const planeScale = (view: ReturnType<typeof create>): string =>
    String(view.root.findAll((item) => item.props.className === "idea-tree-plane")[0]!.props.style.transform);
  const press = async (view: ReturnType<typeof create>, label: string) => {
    const button = view.root.findAll((item) => item.type === "button" && item.props["aria-label"] === label)[0]!;
    await act(async () => { button.props.onClick(); });
  };

  let view!: ReturnType<typeof create>;
  await act(async () => {
    view = create(React.createElement(IdeaTreeView, { graph: graph([node({ id: "root", childrenIds: ["a"] }), node({ id: "a", parentId: "root", depth: 1 })]) }));
  });
  assert.match(planeScale(view), /scale\(1\)/);
  await press(view, zoom.in);
  assert.match(planeScale(view), /scale\(1\.2\)/);
  await press(view, zoom.in);
  assert.match(planeScale(view), /scale\(1\.44\)/);

  // A running research pushes a new graph on every event: the scale the reader
  // chose must survive it, or a live tree cannot be zoomed at all.
  await act(async () => {
    view.update(React.createElement(IdeaTreeView, {
      graph: graph([
        node({ id: "root", childrenIds: ["a", "b"] }),
        node({ id: "a", parentId: "root", depth: 1 }),
        node({ id: "b", parentId: "root", depth: 1 }),
      ]),
    }));
  });
  assert.match(planeScale(view), /scale\(1\.44\)/);

  // A different tree is a different drawing and opens at its own scale.
  await act(async () => {
    view.update(React.createElement(IdeaTreeView, {
      graph: { ...graph([node({ id: "root" })]), treeId: "tree-2" },
    }));
  });
  assert.match(planeScale(view), /scale\(1\)/);
  view.unmount();
});

test("a direction node shows no status and no score, while a candidate still does", () => {
  const directionOnly = renderToStaticMarkup(
    React.createElement(IdeaTreeView, { graph: graph([node({ id: "d", kind: "direction", hypothesis: "方向：提升通量" })]), onSelect: () => undefined }),
  );
  assert.doesNotMatch(directionOnly, new RegExp(t.pendingHint), "a direction is never pending hint");
  assert.doesNotMatch(directionOnly, new RegExp(t.score), "and carries no score label");
  assert.match(directionOnly, /方向：提升通量/u, "its hypothesis is still drawn");

  const candidateOnly = renderToStaticMarkup(
    React.createElement(IdeaTreeView, { graph: graph([node({ id: "c", kind: "candidate", hypothesis: "候选：方案 A" })]), onSelect: () => undefined }),
  );
  assert.match(candidateOnly, new RegExp(t.pendingHint), "a pending candidate shows its queued status copy");
  assert.match(candidateOnly, /--/, "and its -- score placeholder");

  // A legacy node has no kind at all and renders as a candidate card.
  const legacyOnly = renderToStaticMarkup(
    React.createElement(IdeaTreeView, { graph: graph([node({ id: "l", hypothesis: "旧节点" })]), onSelect: () => undefined }),
  );
  assert.match(legacyOnly, new RegExp(t.pendingHint), "a node without a kind keeps its pending hint");
  assert.match(legacyOnly, /--/, "and its score placeholder");
});

test("the detail panel leaves the execution status badge and score tile out for a direction only", () => {
  const direction = renderToStaticMarkup(React.createElement(IdeaNodeDetail, { node: node({ id: "d", kind: "direction" }) }));
  assert.doesNotMatch(direction, /idea-drawer-status-dot/, "no execution status badge for a direction");
  assert.doesNotMatch(direction, new RegExp(t.score), "no 评分 tile for a direction");

  const candidate = renderToStaticMarkup(React.createElement(IdeaNodeDetail, { node: node({ id: "c", kind: "candidate" }) }));
  assert.match(candidate, /idea-drawer-status-dot/, "a candidate keeps the execution status badge");
  assert.match(candidate, new RegExp(t.score), "and the 评分 tile");

  const legacy = renderToStaticMarkup(React.createElement(IdeaNodeDetail, { node: node({ id: "l" }) }));
  assert.match(legacy, /idea-drawer-status-dot/, "a node without a kind keeps both");
  assert.match(legacy, new RegExp(t.score));
});

test("a direction node left in status=pending is never drawn as queued, on its edge, card, or drawer", () => {
  const direction = node({
    id: "d",
    kind: "direction",
    status: "pending",
    parentId: "root",
    depth: 1,
    hypothesis: "方向：提升通量",
  });
  const treeHtml = renderToStaticMarkup(React.createElement(IdeaTreeView, {
    graph: graph([
      node({ id: "root", kind: "direction", status: "done", childrenIds: ["d"], hypothesis: "根方向" }),
      direction,
    ]),
    onSelect: () => undefined,
  }));
  assert.equal(treeHtml.includes("is-pruned"), false, "the edge into a pending direction is solid");
  assert.doesNotMatch(treeHtml, new RegExp(t.pendingHint), "a direction card has no pending hint");
  assert.match(treeHtml, /方向：提升通量/u);

  const detailHtml = renderToStaticMarkup(React.createElement(IdeaNodeDetail, { node: direction }));
  assert.doesNotMatch(detailHtml, /idea-drawer-status-dot/, "a direction has no execution status badge");
  assert.doesNotMatch(detailHtml, new RegExp(t.search.queued), "and is not described as queued");
  assert.doesNotMatch(detailHtml, new RegExp(t.score), "nor shown with a score tile");
  assert.match(detailHtml, /方向：提升通量/u);

  // The gate is specific to direction nodes: a pending candidate is still dashed.
  const candidateHtml = renderToStaticMarkup(React.createElement(IdeaTreeView, {
    graph: graph([
      node({ id: "root", kind: "direction", status: "done", childrenIds: ["c"], hypothesis: "根方向" }),
      node({ id: "c", kind: "candidate", status: "pending", parentId: "root", depth: 1, hypothesis: "候选方案" }),
    ]),
    onSelect: () => undefined,
  }));
  assert.match(candidateHtml, /idea-tree-edge is-pruned/u, "a pending candidate keeps its dashed edge");
});

test("scores and priorities are shown with their full precision", () => {
  assert.equal(ideaDisplayScore(0.8125), "0.8125");
  assert.equal(ideaDisplayScore(0.4567), "0.4567");
  assert.equal(ideaDisplayScore(0), "0");
  assert.equal(ideaDisplayScore(null), "--");
  assert.equal(ideaDisplayScore(Number.NaN), "--");

  const candidate = node({
    id: "c",
    kind: "candidate",
    status: "done",
    hypothesis: "候选：方案 A",
    score: 0.8125,
    priority: 0.4567,
    stages: {
      aggregate: { text: "汇总", score: 0.4567 },
      assessor_a: { text: "评估 A", score: 0.4567 },
    },
  });
  const treeHtml = renderToStaticMarkup(React.createElement(IdeaTreeView, {
    graph: graph([candidate]),
    onSelect: () => undefined,
  }));
  assert.ok(treeHtml.includes(">0.8125<"), "the card prints the full score");
  assert.equal(treeHtml.includes(">0.81<"), false, "the card does not round the score to two decimals");

  const detailHtml = renderToStaticMarkup(React.createElement(IdeaNodeDetail, { node: candidate }));
  assert.ok(detailHtml.includes(">0.8125<"), "the score tile prints the full score");
  assert.ok(detailHtml.includes(">0.4567<"), "the priority tile prints the full priority");
  assert.match(detailHtml, /汇总[\s\S]*0\.4567/u, "the aggregate stage score keeps its precision");
  assert.match(detailHtml, /0\.4567<\/span>[\s\S]*评估 A/u, "an assessment score keeps its precision");
  assert.equal(detailHtml.includes("0.46"), false, "no score is rounded to two decimals");
});

test("a stage section opens when an update first gives it content, but not after the reader collapsed it", async () => {
  const renderedText = (item: ReactTestInstance): string =>
    item.findAll(() => true)
      .flatMap((child) => child.children.filter((value): value is string => typeof value === "string"))
      .join(" ");
  let view!: ReturnType<typeof create>;
  await act(async () => {
    view = create(React.createElement(IdeaNodeDetail, {
      node: node({ id: "n1", kind: "candidate", status: "done", stages: { design: { text: "设计正文" } } }),
    }));
  });
  const aggregateHead = () => view.root.findAll((item) =>
    item.type === "button"
    && String(item.props.className ?? "").includes("idea-drawer-section-head")
    && renderedText(item).includes(t.aggregate))[0]!;
  assert.equal(aggregateHead().props["aria-expanded"], false, "an empty aggregate section starts collapsed");

  await act(async () => {
    view.update(React.createElement(IdeaNodeDetail, {
      node: node({
        id: "n1", kind: "candidate", status: "done",
        stages: { design: { text: "设计正文" }, aggregate: { text: "新汇总", score: 0.8125 } },
      }),
    }));
  });
  assert.equal(aggregateHead().props["aria-expanded"], true, "the section opens when its content first arrives");
  assert.match(JSON.stringify(view.toJSON()), /新汇总/u);

  // The reader collapses it by hand; a later live update must respect that.
  await act(async () => { aggregateHead().props.onClick(); });
  assert.equal(aggregateHead().props["aria-expanded"], false);
  await act(async () => {
    view.update(React.createElement(IdeaNodeDetail, {
      node: node({
        id: "n1", kind: "candidate", status: "done",
        stages: { design: { text: "设计正文" }, aggregate: { text: "更新后的汇总", score: 0.9 } },
      }),
    }));
  });
  assert.equal(aggregateHead().props["aria-expanded"], false, "a hand-collapsed section stays collapsed");
  view.unmount();
});

test("formatStructuredProse splits dense structured clauses and separates bracketed section headers", () => {
  assert.equal(formatStructuredProse("   \r\n  "), "", "blank input normalizes to empty string");

  const dense = "【核心假设】亲水接枝可抑制膜污染；推断机理：界面水化层降低蛋白吸附；（1）通量保持率提升；（2）清洗周期延长；Gate 0：先验证截留率不降。";
  const singleParagraphs = formatStructuredProse(dense).split("\n\n");
  assert.deepEqual(singleParagraphs, [
    "【核心假设】",
    "亲水接枝可抑制膜污染；",
    "推断机理：界面水化层降低蛋白吸附；",
    "（1）通量保持率提升；",
    "（2）清洗周期延长；",
    "Gate 0：先验证截留率不降。",
  ], "dense single-line clauses split into readable paragraphs");

  const multiline = "### 综述\r\n【第一阶段】构建亲水表层\r\n【第二阶段】开展长周期通量测试";
  const formattedMulti = formatStructuredProse(multiline);
  assert.match(formattedMulti, /^### 综述\n\n【第一阶段】\n\n构建亲水表层\n\n【第二阶段】\n\n开展长周期通量测试$/u,
    "existing Markdown stays intact while line-leading 【section】 markers break cleanly onto their own paragraphs");

  const inlineAndFence = [
    "第一段。",
    "第二段【注意】继续说明，并保留【已验证】与【1】引用。",
    "```text",
    "【代码块内】不应被拆分",
    "```",
  ].join("\n");
  assert.equal(
    formatStructuredProse(inlineAndFence),
    inlineAndFence,
    "inline 【...】 annotations/citations and fenced code blocks are never split",
  );
});

test("drawerHeadingText shortens long hypotheses while IdeaNodeDetail keeps the full text in title", async () => {
  assert.equal(
    drawerHeadingText("【方向一】采用两性离子刷修饰聚醚砜膜表面以降低蛋白吸附。后续将评估高盐条件下的长期稳定性。"),
    "采用两性离子刷修饰聚醚砜膜表面以降低蛋白吸附",
    "leading bracket tag is stripped and the first sentence is extracted",
  );
  const longHypothesis = "【候选A】通过在聚醚砜超滤膜表面引入高密度两性离子聚合物刷并协同调控孔径分布以在复杂高蛋白水体中实现持续高通量与低不可逆污染";
  const heading = drawerHeadingText(longHypothesis);
  assert.equal(heading.length, 48, "overlong heading is capped at 48 characters");
  assert.ok(heading.endsWith("…"), "truncated heading ends with an ellipsis");
  assert.equal(heading.startsWith("【"), false, "leading bracket prefix is stripped before truncation");

  let view!: ReturnType<typeof create>;
  await act(async () => {
    view = create(React.createElement(IdeaNodeDetail, {
      node: node({ id: "long-1", kind: "candidate", status: "done", hypothesis: longHypothesis }),
    }));
  });
  try {
    const h3 = view.root.findAll((item) => item.type === "h3"
      && String(item.props.className ?? "").includes("idea-node-hypothesis"))[0]!;
    assert.equal(h3.props.children, heading, "drawer header displays the concise heading");
    assert.equal(h3.props.title, longHypothesis, "hover title preserves the full original hypothesis");
  } finally {
    view.unmount();
  }
});

test("DrawerProse renders Markdown formatting in IdeaNodeDetail and leaves short prose unfolded", () => {
  const html = renderToStaticMarkup(React.createElement(IdeaNodeDetail, {
    node: node({
      id: "md-1",
      kind: "candidate",
      status: "done",
      hypothesis: "短假设：提升亲水性",
      stages: {
        design: { text: "### 实验要点\n\n- **核心策略**：接枝两性离子\n- 降低蛋白吸附" },
      },
    }),
  }));
  assert.match(html, /<h3>实验要点<\/h3>/u, "Markdown heading is rendered");
  assert.match(html, /<ul>[\s\S]*<li><strong>核心策略<\/strong>：接枝两性离子<\/li>/u, "Markdown list and bold text are rendered");
  assert.equal(html.includes("idea-drawer-fold-toggle"), false, "short prose does not render a fold toggle");
  assert.equal(html.includes("is-clamped"), false, "short prose is not clamped");
});

test("DrawerProse folds long prose by default and toggles aria-expanded and clamped state on click", async () => {
  const longHypothesis = "通过界面聚合与表面接枝两性离子聚合物刷协同改性超滤膜，在维持高截留率的同时显著抑制蛋白质与天然有机物的不可逆吸附。".repeat(6);
  let view!: ReturnType<typeof create>;
  await act(async () => {
    view = create(React.createElement(IdeaNodeDetail, {
      node: node({ id: "fold-1", kind: "candidate", status: "done", hypothesis: longHypothesis }),
    }));
  });
  try {
    const markdownBox = () => view.root.findAll((item) =>
      item.type === "div" && String(item.props.className ?? "").includes("idea-drawer-description"))[0]!;
    const toggle = () => view.root.findAll((item) =>
      item.type === "button" && String(item.props.className ?? "").includes("idea-drawer-fold-toggle"))[0]!;

    assert.match(String(markdownBox().props.className), /is-clamped/u, "long prose starts folded");
    assert.equal(toggle().props["aria-expanded"], false, "toggle starts collapsed");
    assert.equal(toggle().props.children, TEXT.ideaTree.objectiveExpand, "collapsed toggle offers expand");

    await act(async () => { toggle().props.onClick(); });
    assert.doesNotMatch(String(markdownBox().props.className), /is-clamped/u, "clicking expands the prose");
    assert.equal(toggle().props["aria-expanded"], true, "aria-expanded becomes true");
    assert.equal(toggle().props.children, TEXT.ideaTree.objectiveCollapse, "expanded toggle offers collapse");

    await act(async () => { toggle().props.onClick(); });
    assert.match(String(markdownBox().props.className), /is-clamped/u, "clicking again folds the prose back");
    assert.equal(toggle().props["aria-expanded"], false, "aria-expanded returns to false");
  } finally {
    view.unmount();
  }
});
