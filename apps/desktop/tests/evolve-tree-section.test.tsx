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
 * Client tree compatibility: ordinary search trees keep the existing list and
 * drawing, while CDR trees restore branch folding, locate-and-scroll, and
 * list/tree selection. Continue, read-only and retry stay on the same panel.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import React from "react";
import type { EvolveEventRecord, EvolveRun } from "@sciencediscovery/schema";

import type { ApiClient } from "../src/api/client.js";
import type { EvolveCandidateView } from "../src/evolve/model.js";
import {
  FOLD_THRESHOLD,
  initialExpansion,
  toggleBranch,
  visibleCdrBranches,
} from "../src/evolve/tree-expansion.js";
import { setLanguage, TEXT } from "../src/text.js";
import { CdrTree, layoutCdrTree } from "../src/views/evolve/CdrTree.js";
import { EvolveContinuePanel } from "../src/views/evolve/EvolveContinuePanel.js";
import { EvolveDetail, RoundProgress } from "../src/views/evolve/EvolveDetail.js";
import { EvolveTree } from "../src/views/evolve/EvolveTree.js";
import { EvolveTreeSection } from "../src/views/evolve/EvolveTreeSection.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });
Object.assign(globalThis, {
  window: {
    clearInterval: (timer: ReturnType<typeof setInterval>) => clearInterval(timer),
    setInterval: (callback: () => void, ms: number) => {
      const timer = setInterval(callback, ms);
      (timer as unknown as { unref?: () => void }).unref?.();
      return timer;
    },
  },
});

function candidate(over: Partial<EvolveCandidateView>): EvolveCandidateView {
  return {
    accepted: true,
    depth: 1,
    gatePassed: true,
    nodeIndex: 1,
    parentIndex: 0,
    score: 0.5,
    valid: true,
    visits: 1,
    ...over,
  };
}

function smallTree(): EvolveCandidateView[] {
  return [
    candidate({ depth: 0, nodeIndex: 0, parentIndex: null, score: 0.4 }),
    candidate({ nodeIndex: 1, parentIndex: 0, score: 0.7 }),
    candidate({ depth: 2, nodeIndex: 2, parentIndex: 1, score: 0.8 }),
  ];
}

function wideTree(count: number): EvolveCandidateView[] {
  const nodes = [candidate({ depth: 0, nodeIndex: 0, parentIndex: null, score: 0.2 })];
  for (let index = 1; index < count; index += 1) {
    nodes.push(candidate({
      depth: index === count - 1 ? 2 : 1,
      nodeIndex: index,
      parentIndex: index === count - 1 ? 1 : 0,
      score: 0.3 + index / 100,
    }));
  }
  return nodes;
}

function textOf(node: { children?: unknown } | string | null | undefined): string {
  if (node == null) return "";
  if (typeof node === "string") return node;
  const children = (node as { children?: unknown }).children;
  if (Array.isArray(children)) return children.map((child) => textOf(child as { children?: unknown } | string)).join("");
  return "";
}

function buttons(panel: ReactTestRenderer, label: string) {
  return panel.root.findAll((node) => node.type === "button" && textOf(node).includes(label));
}

const budget = {
  candidateTimeoutSeconds: 60,
  expansions: 8,
  maxCostCents: 500,
  maxSeconds: 1800,
  maxTokens: 200_000,
  maxTokensPerCall: 16_000,
  workers: 1,
};

function run(over: Partial<EvolveRun> = {}): EvolveRun {
  return {
    algorithm: "cdr",
    candidates: 3,
    costCents: 0,
    createdAt: "2026-12-22T00:00:00.000Z",
    goal: {
      algorithm: "cdr",
      budget,
      engine: "stub",
      frozen: [],
      modelId: "model-1",
      scorecard: { hash: "sha256:card" },
      schemaVersion: 2,
      statement: "synthetic tree compatibility",
    },
    id: "run-tree-1",
    lastSeq: 1,
    sessionId: "session-tree-1",
    status: "succeeded",
    tokens: 10,
    ...over,
  } as unknown as EvolveRun;
}

test("tree expansion keeps ordinary first-generation defaults and individual overrides", () => {
  assert.equal(initialExpansion(FOLD_THRESHOLD - 1).mode, "all");
  assert.equal(initialExpansion(FOLD_THRESHOLD).mode, "firstGeneration");
  const nodes = wideTree(FOLD_THRESHOLD + 1);
  const folded = visibleCdrBranches(nodes, initialExpansion(nodes.length));
  assert.equal(folded.some((branch) => branch.candidate.nodeIndex === nodes.length - 1), false);
  const opened = toggleBranch(initialExpansion(nodes.length), folded.find((branch) => branch.candidate.nodeIndex === 1)!);
  assert.equal(visibleCdrBranches(nodes, opened).some((branch) => branch.candidate.nodeIndex === nodes.length - 1), true);
  const layout = layoutCdrTree(visibleCdrBranches(smallTree()));
  assert.equal(layout.nodes.length, 3);
});

test("ordinary tree section keeps the list and drawing without CDR fold controls", async () => {
  setLanguage("zh-CN");
  let selected: number | undefined;
  let panel!: ReactTestRenderer;
  await act(async () => {
    panel = create(<EvolveTreeSection
      bestIndex={1}
      candidates={smallTree()}
      lastSequence={1}
      onSelect={(index) => { selected = index; }}
      runSequence={1}
      selectedIndex={selected}
    />);
  });
  try {
    assert.equal(panel.root.findAllByType(EvolveTree).length, 1);
    assert.equal(panel.root.findAllByType(CdrTree).length, 0);
    assert.equal(buttons(panel, TEXT.evolve.detail.expandAll).length, 0);
    assert.equal(panel.root.findAll((node) => node.props.className === "evolve-node-rank").length > 0, true);
    await act(async () => {
      panel.root.findAll((node) =>
        node.type === "button" && String(node.props.className).includes("evolve-node-row"))[1]!.props.onClick();
    });
    assert.equal(selected, 1);
  } finally {
    await act(async () => panel.unmount());
  }
});

test("CDR tree section folds branches, keeps expansion across incremental refresh, and resets on run switch", async () => {
  setLanguage("zh-CN");
  const nodes = wideTree(FOLD_THRESHOLD + 1);
  let selected: number | undefined;
  let panel!: ReactTestRenderer;
  const render = (next: EvolveCandidateView[], key: string, selectedIndex?: number) =>
    <EvolveTreeSection
      bestIndex={2}
      candidates={next}
      cdr
      key={key}
      lastSequence={2}
      onSelect={(index) => { selected = index; }}
      runSequence={1}
      selectedIndex={selectedIndex}
      stage="screen"
    />;

  await act(async () => { panel = create(render(nodes, "run-a")); });
  try {
    assert.equal(panel.root.findAllByType(CdrTree).length, 1);
    assert.equal(textOf(panel.root).includes(TEXT.evolve.detail.expandAll), true);
    assert.equal(textOf(panel.root).includes(TEXT.evolve.detail.collapseAll), true);
    assert.equal(textOf(panel.root).includes(TEXT.evolve.detail.treeStages.screen), true);
    const hidden = nodes.length - 1;
    assert.equal(panel.root.findAll((node) => textOf(node) === TEXT.evolve.detail.nodeTitle(hidden)).length, 0);

    await act(async () => { buttons(panel, TEXT.evolve.detail.expandAll)[0]!.props.onClick(); });
    assert.equal(panel.root.findAll((node) => textOf(node).includes(TEXT.evolve.detail.nodeTitle(hidden))).length > 0, true);

    await act(async () => { buttons(panel, TEXT.evolve.detail.collapseAll)[0]!.props.onClick(); });
    const rootToggle = panel.root.findAll((node) =>
      node.type === "button" && node.props.className === "evolve-node-toggle")[0]!;
    assert.equal(rootToggle.props["aria-expanded"], false);
    await act(async () => { rootToggle.props.onClick(); });
    assert.equal(panel.root.findAll((node) =>
      node.type === "button" && node.props.className === "evolve-node-toggle")[0]!.props["aria-expanded"], true);

    const grown = [...nodes, candidate({ depth: 1, nodeIndex: nodes.length, parentIndex: 0, score: 0.91 })];
    await act(async () => { panel.update(render(grown, "run-a")); });
    assert.equal(panel.root.findAll((node) =>
      node.type === "button" && node.props.className === "evolve-node-toggle")[0]!.props["aria-expanded"], true);
    assert.equal(panel.root.findAll((node) => textOf(node).includes(TEXT.evolve.detail.nodeTitle(nodes.length))).length > 0, true);

    await act(async () => {
      panel.root.findAll((node) =>
        node.type === "button" && String(node.props.className).includes("evolve-node-row"))[1]!.props.onClick();
    });
    assert.equal(selected, 1);
    await act(async () => { panel.update(render(grown, "run-a", 1)); });
    assert.equal(panel.root.findAll((node) =>
      node.type === "button" && node.props["aria-pressed"] === true).length > 0, true);

    await act(async () => {
      panel.root.findAll((node) =>
        node.type === "button" && String(node.props.className).includes("cdr-detail"))[0]!.props.onClick();
    });
    assert.equal(selected, 0);

    await act(async () => { panel.update(render(nodes, "run-b")); });
    assert.equal(panel.root.findAll((node) => textOf(node) === TEXT.evolve.detail.nodeTitle(hidden)).length, 0);
  } finally {
    await act(async () => panel.unmount());
  }

  setLanguage("en");
  await act(async () => { panel = create(render(nodes, "run-en")); });
  try {
    assert.equal(textOf(panel.root).includes("Expand all"), true);
    assert.equal(textOf(panel.root).includes("Collapse all"), true);
    assert.equal(textOf(panel.root).includes("Find best") || textOf(panel.root).includes(TEXT.evolve.detail.locateBest), true);
  } finally {
    await act(async () => panel.unmount());
    setLanguage("zh-CN");
  }
});

test("EvolveDetail keeps the continue panel beside the restored tree section", async () => {
  setLanguage("zh-CN");
  const events: EvolveEventRecord[] = [
    {
      createdAt: "2026-12-22T00:00:01.000Z",
      event: { baselineScore: 0.4, nodeIndex: 0, type: "seeded" },
      sequence: 1,
    },
    {
      createdAt: "2026-12-22T00:00:02.000Z",
      event: { depth: 1, nodeIndex: 1, parentIndex: 0, score: 0.7, type: "expanded", valid: true },
      sequence: 2,
    },
  ];
  const client = {
    fetchStream: async () => new Response(""),
    request: async (path: string) => {
      if (path.includes("/events")) return events;
      if (path.endsWith("/round")) {
        return {
          runId: "run-tree-1",
          sessionId: "session-tree-1",
          parentRunId: null,
          researchScopeId: null,
          origin: null,
          canContinue: true,
          reason: null,
          lastRound: { engineRound: 1, commitId: "c1", items: [] },
          nextItems: [{ itemId: "B" }],
        };
      }
      return [];
    },
  } as unknown as ApiClient;

  let panel!: ReactTestRenderer;
  await act(async () => {
    panel = create(<EvolveDetail
      client={client}
      onError={() => {}}
      onRunChanged={() => {}}
      run={run({ algorithm: "puct", goal: { ...run().goal, algorithm: "puct" }, lastSeq: 2 })}
    />);
  });
  try {
    await act(async () => { await Promise.resolve(); });
    assert.equal(panel.root.findAllByType(EvolveTreeSection).length, 1);
    assert.equal(panel.root.findAllByType(EvolveContinuePanel).length, 1);
    assert.equal(panel.root.findAllByType(EvolveTree).length, 1);
    assert.equal(textOf(panel.root).includes(TEXT.evolve.continueRound.continue), true);

    await act(async () => {
      panel.update(<EvolveDetail
        client={client}
        onError={() => {}}
        onRunChanged={() => {}}
        run={run({ algorithm: "cdr", id: "run-tree-2", lastSeq: 2 })}
      />);
    });
    await act(async () => { await Promise.resolve(); });
    assert.equal(panel.root.findAllByType(EvolveTreeSection).length, 1);
    assert.equal(panel.root.findAllByType(EvolveContinuePanel).length, 1);
  } finally {
    await act(async () => panel.unmount());
  }
});

function rect(top: number, height: number) {
  return {
    bottom: top + height,
    height,
    left: 0,
    right: 240,
    top,
    width: 240,
    x: 0,
    y: top,
    toJSON: () => ({}),
  };
}

class ListBox {
  clientHeight = 96;
  scrollTop = 0;
  getBoundingClientRect() { return rect(0, this.clientHeight); }
}

class BestRow {
  offsetHeight = 28;
  parentElement: ListBox;
  constructor(private readonly list: ListBox) {
    this.parentElement = list;
  }
  getBoundingClientRect() { return rect(220 - this.list.scrollTop, this.offsetHeight); }
}

class TreeViewport {
  clientHeight = 120;
  clientWidth = 220;
  scrollLeft = 0;
  scrollTop = 0;
  addEventListener() {}
  removeEventListener() {}
  scrollTo(left: number, top: number) {
    this.scrollLeft = left;
    this.scrollTop = top;
  }
}

function cdrRunEvents(): EvolveEventRecord[] {
  const events: EvolveEventRecord[] = [{
    createdAt: "2026-12-22T00:00:01.000Z",
    event: { baselineScore: 0.2, nodeIndex: 0, type: "seeded" },
    sequence: 1,
  }];
  let sequence = 1;
  const add = (event: EvolveEventRecord["event"]) => {
    sequence += 1;
    events.push({ createdAt: `2026-12-22T00:00:${String(sequence).padStart(2, "0")}.000Z`, event, sequence });
  };
  for (let index = 1; index < FOLD_THRESHOLD; index += 1) {
    add({
      depth: 1,
      gatePassed: true,
      nodeIndex: index,
      parentIndex: 0,
      score: 0.3 + index / 100,
      type: "expanded",
      valid: true,
    });
    add({ accepted: true, nodeIndex: index, reason: "kept", type: "merged" });
  }
  add({
    depth: 2,
    gatePassed: true,
    nodeIndex: FOLD_THRESHOLD,
    parentIndex: 1,
    score: 0.91,
    type: "expanded",
    valid: true,
  });
  add({ accepted: true, nodeIndex: FOLD_THRESHOLD, reason: "kept", type: "merged" });
  add({
    bestNodeIndex: FOLD_THRESHOLD,
    candidates: FOLD_THRESHOLD + 1,
    status: "succeeded",
    type: "search_finished",
  });
  return events;
}

test("selecting a node, locating the best row and scrolling stay with the continue panel", async () => {
  setLanguage("zh-CN");
  const events = cdrRunEvents();
  const list = new ListBox();
  const bestRow = new BestRow(list);
  const viewport = new TreeViewport();
  const client = {
    fetchStream: async () => new Response(""),
    request: async (path: string) => {
      if (path.includes("/events")) return events;
      if (path.endsWith("/round")) {
        return {
          runId: "run-tree-1",
          sessionId: "session-tree-1",
          parentRunId: null,
          researchScopeId: null,
          origin: null,
          canContinue: true,
          reason: null,
          lastRound: { engineRound: 1, commitId: "c1", items: [{ itemId: "A" }] },
          nextItems: [{ itemId: "B" }],
        };
      }
      return [];
    },
  } as unknown as ApiClient;

  let panel!: ReactTestRenderer;
  await act(async () => {
    panel = create(<EvolveDetail
      client={client}
      onError={() => {}}
      onRunChanged={() => {}}
      run={run({ lastSeq: 1, status: "succeeded" })}
    />, {
      createNodeMock: (node: { props: { className?: string }; type?: unknown }) => {
        const className = String(node.props.className ?? "");
        if (className.includes("cdr-viewport")) return viewport;
        if (className.includes("evolve-node-rows")) return list;
        if (node.type === "li") return bestRow;
        return null;
      },
    });
  });
  try {
    await act(async () => { await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    assert.equal(panel.root.findAllByType(EvolveContinuePanel).length, 1);
    assert.equal(textOf(panel.root).includes(TEXT.evolve.continueRound.continue), true);
    assert.equal(panel.root.findAll((node) => textOf(node) === TEXT.evolve.detail.nodeTitle(FOLD_THRESHOLD)).length, 0);

    await act(async () => {
      panel.root.findAll((node) =>
        node.type === "button" && String(node.props.className).includes("evolve-node-row"))[1]!.props.onClick();
    });
    assert.equal(panel.root.findAll((node) =>
      node.type === "button" && node.props["aria-pressed"] === true).length > 0, true);

    const locate = panel.root.findAll((node) =>
      node.type === "button" && String(node.props.className).includes("cdr-locate"))[0];
    assert.ok(locate, "the restored CDR tree still offers locate-best");
    const beforeList = list.scrollTop;
    const beforeTree = viewport.scrollTop;
    await act(async () => { locate!.props.onClick(); });
    assert.equal(panel.root.findAll((node) =>
      textOf(node).includes(TEXT.evolve.detail.nodeTitle(FOLD_THRESHOLD))).length > 0, true);
    assert.equal(list.scrollTop > beforeList, true, `list scrolled to ${list.scrollTop}`);
    assert.equal(viewport.scrollTop !== beforeTree || viewport.scrollLeft !== 0, true);
    assert.equal(panel.root.findAllByType(EvolveContinuePanel).length, 1);
    assert.equal(textOf(panel.root).includes(TEXT.evolve.continueRound.continue), true);
    assert.equal(textOf(panel.root).includes(TEXT.evolve.continueRound.recomputed("")), false);
  } finally {
    await act(async () => panel.unmount());
  }
});

test("an interrupted live round closes without inventing a continue receipt", async () => {
  setLanguage("zh-CN");
  const current = run({
    algorithm: "puct",
    goal: {
      ...run().goal,
      algorithm: "puct",
      engine: "stub",
      scorecard: {
        hash: "sha256:card",
        criteria: [{
          direction: "maximize",
          id: "score",
          measure: { kind: "npu_job", scriptCas: "sha256:script", timeoutSeconds: 120 },
          name: "Score",
          normalize: { kind: "identity" },
          weight: 1,
        }],
      },
    },
    lastSeq: 1,
    status: "running",
  });
  const events: EvolveEventRecord[] = [
    { createdAt: "2026-12-22T00:00:01.000Z", event: { baselineScore: 0.2, nodeIndex: 0, type: "seeded" }, sequence: 1 },
    { createdAt: "2026-12-22T00:00:02.000Z", event: { ancestorVisits: [{ nodeIndex: 0, visits: 1 }], nodeIndex: 0, type: "selected" }, sequence: 2 },
  ];
  const client = {
    fetchStream: async () => new Response(""),
    request: async (path: string) => {
      if (path.includes("/events")) return events;
      if (path.endsWith("/round")) {
        return {
          runId: current.id,
          sessionId: current.sessionId,
          parentRunId: null,
          researchScopeId: null,
          origin: null,
          canContinue: false,
          reason: TEXT.evolve.continueRound.noRound,
          lastRound: null,
          nextItems: [],
        };
      }
      return [];
    },
  } as unknown as ApiClient;

  let reportFailure!: () => void;
  function Harness() {
    const [status, setStatus] = React.useState(current.status);
    reportFailure = () => setStatus("failed");
    return <EvolveDetail client={client} onError={() => {}} onRunChanged={() => {}} run={{ ...current, status }} />;
  }

  let panel!: ReactTestRenderer;
  await act(async () => { panel = create(<Harness />); });
  try {
    await act(async () => { await Promise.resolve(); });
    assert.equal(panel.root.findAllByType(RoundProgress).length, 1);
    assert.equal(panel.root.findAllByType(EvolveContinuePanel).length, 1);
    assert.equal(textOf(panel.root).includes(TEXT.evolve.continueRound.continue), false);
    assert.equal(textOf(panel.root).includes("重算："), false);

    await act(async () => { reportFailure(); });
    await act(async () => { await Promise.resolve(); });
    assert.equal(panel.root.findAllByType(RoundProgress).length, 0);
    assert.equal(panel.root.findAllByProps({ className: "evolve-tree-spinner" }).length, 0);
    assert.equal(panel.root.findAllByType(EvolveContinuePanel).length, 1);
    assert.equal(textOf(panel.root).includes(TEXT.evolve.continueRound.continue), false);
    assert.equal(textOf(panel.root).includes(TEXT.evolve.continueRound.retry), false);
    assert.equal(textOf(panel.root).includes("重算："), false);
  } finally {
    await act(async () => panel.unmount());
  }
});
