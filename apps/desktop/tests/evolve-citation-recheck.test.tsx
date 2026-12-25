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
 * Session citation recheck from the history "Check again" control.
 *
 * The open continue panel must drop stale preview and receipt citations, then
 * re-read the current child receipt. Recheck is GET-only. Late replies and
 * other sessions must not write back.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import React from "react";
import type { EvolveRun } from "@sciencediscovery/schema";

import type { EvolveContinuePlan } from "../src/api/evolve.js";
import { setLanguage, TEXT } from "../src/text.js";
import { HistoryChannelStatus } from "../src/views/HistoryChannelStatus.js";
import { EvolveMemoryCard } from "../src/views/evolve/EvolveMemoryCard.js";
import { EvolveContinuePanel } from "../src/views/evolve/EvolveContinuePanel.js";
import { requestSessionCitationRecheck, subscribeSessionCitationRecheck } from "../src/views/session-citation-recheck.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

async function flush(): Promise<void> {
  await act(async () => { await Promise.resolve(); });
}

function textOf(node: ReactTestInstance | string | null | undefined): string {
  if (node == null) return "";
  if (typeof node === "string") return node;
  return (node.children ?? []).map((child) => textOf(child as ReactTestInstance | string)).join("");
}

const budget = {
  candidateTimeoutSeconds: 60,
  expansions: 2,
  maxCostCents: 500,
  maxSeconds: 1800,
  maxTokens: 200_000,
  maxTokensPerCall: 16_000,
  workers: 1,
};

function run(over: Partial<EvolveRun> = {}): EvolveRun {
  return {
    algorithm: "puct",
    candidates: 1,
    costCents: 0,
    createdAt: "2026-12-22T00:00:00.000Z",
    goal: {
      algorithm: "puct",
      budget,
      engine: "stub",
      frozen: [],
      modelId: "model-1",
      scorecard: { hash: "sha256:card" },
      schemaVersion: 2,
      statement: "synthetic continue",
    },
    id: "run-1",
    lastSeq: 4,
    sessionId: "session-1",
    status: "succeeded",
    tokens: 10,
    ...over,
  } as unknown as EvolveRun;
}

const historyStatus = {
  scopeId: "snapshot:copy-1",
  generation: 1,
  nativeVerified: false,
  channels: [
    { channel: "sequence" as const, status: "unavailable" as const, reason: "native MMseqs2 is unverified" },
    { channel: "structure" as const, status: "unavailable" as const, reason: "native Foldseek is unverified" },
  ],
};

const child = run({
  id: "run-2",
  sessionId: "session-1",
  resumedFromRunId: "run-1",
  lastSeq: 6,
});

const childPlan: EvolveContinuePlan = {
  runId: "run-2",
  sessionId: "session-1",
  parentRunId: "run-1",
  researchScopeId: null,
  origin: null,
  canContinue: true,
  reason: null,
  lastRound: {
    engineRound: 2,
    commitId: "c2",
    items: [{
      itemId: "A",
      inputDigest: "digest-A",
      programVersion: "prog-1",
      modelVersion: "model-1",
      configDigest: "cfg-1",
      randomness: "seed-0",
      dependsOn: [],
    }],
  },
};

const parentPlan: EvolveContinuePlan = {
  ...childPlan,
  runId: "run-1",
  parentRunId: null,
  lastRound: { ...childPlan.lastRound!, engineRound: 1, commitId: "c1" },
};

const retrieval = {
  enabled: true,
  called: true,
  elapsedMs: 1,
  nativeVerified: false,
  source: "synthetic-adapter" as const,
  channels: [{ channel: "sequence" as const, called: true, status: "hits", hits: 1 }],
  hits: [{
    caseId: "case-old",
    citations: [{ name: "old-row.csv", version: 1, sha256: "old-hash", versionId: "e-v1" }],
    channels: [],
  }],
};

const childReceipt = {
  parentRunId: "run-1",
  childRun: child,
  reused: ["A", "B"],
  recomputed: ["n3"],
  requestId: "q1",
  retrieval,
};

const emptyChildReceipt = {
  ...childReceipt,
  retrieval: {
    ...retrieval,
    channels: [{ channel: "sequence" as const, called: true, status: "hits", hits: 0 }],
    hits: [],
  },
};

const postedReceipt = {
  parentRunId: "run-1",
  childRun: child,
  reused: ["A"],
  recomputed: ["n3"],
  requestId: "q1",
  retrieval,
};

async function settle(view: ReactTestRenderer, ready: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 24; attempt += 1) {
    await flush();
    if (ready()) return;
  }
  assert.fail("session citation recheck did not settle");
}

function resultText(view: ReactTestRenderer): string {
  return textOf(view.root.findAll((node) => node.props?.className === "evolve-continue-result")[0]);
}

function clickControl(control: ReactTestInstance | undefined): void {
  const click = control?.props.onClick;
  assert.ok(typeof click === "function");
  click();
}

function retryButton(view: ReactTestRenderer) {
  return view.root.findAll((node) =>
    node.type === "button" && String(node.props.children) === TEXT.researchHistory.retry)[0];
}

describe("session citation recheck from history Check again", () => {
  it("re-reads the open child receipt after sources are revoked", async () => {
    setLanguage("zh-CN");
    let revoked = false;
    let posts = 0;
    const reads: string[] = [];
    const client = {
      request: async (path: string, init?: { method?: string }) => {
        if (path.endsWith("/research-history")) return historyStatus;
        if (path.endsWith("/artifacts")) return [];
        if (path.endsWith("/round")) return childPlan;
        if (path.endsWith("/continue")) {
          if (init?.method === "POST") {
            posts += 1;
            throw new Error("recheck must not post continue");
          }
          reads.push(path);
          return revoked ? emptyChildReceipt : childReceipt;
        }
        throw new Error(`unexpected ${path}`);
      },
    };
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(
        <>
          <HistoryChannelStatus client={client as never} sessionId="session-1" />
          <EvolveContinuePanel client={client as never} onError={() => {}} onRunChanged={() => {}} run={child} />
        </>,
      );
    });
    try {
      await settle(view, () => resultText(view).includes("old-hash") && Boolean(retryButton(view)));
      revoked = true;
      const getsBefore = reads.length;
      await act(async () => { clickControl(retryButton(view)); });
      await settle(view, () => reads.length > getsBefore && !resultText(view).includes("old-hash"));
      const after = resultText(view);
      assert.equal(after.includes("old-hash"), false, "recheck kept a revoked citation");
      assert.equal(after.includes("case-old"), false);
      assert.ok(after.includes("n3"), "recheck dropped still-confirmable counts");
      assert.equal(posts, 0, "recheck submitted continue");
      assert.ok(reads.some((path) => path.includes("/run-2/continue")), "recheck did not re-read the child receipt");
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("re-reads the posted child receipt while the parent panel stays open", async () => {
    setLanguage("zh-CN");
    let revoked = false;
    let posts = 0;
    let requestId = "";
    const reads: string[] = [];
    const client = {
      request: async (path: string, init?: { method?: string; body?: string }) => {
        if (path.endsWith("/research-history")) return historyStatus;
        if (path.endsWith("/artifacts")) return [];
        if (path.endsWith("/round")) return parentPlan;
        if (path.endsWith("/continue")) {
          if (init?.method === "POST") {
            posts += 1;
            requestId = JSON.parse(init.body!).requestId as string;
            return { ...postedReceipt, requestId };
          }
          reads.push(path);
          return revoked
            ? { ...postedReceipt, requestId, retrieval: { ...retrieval, hits: [], channels: [] } }
            : { ...postedReceipt, requestId };
        }
        throw new Error(`unexpected ${path}`);
      },
    };
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(
        <>
          <HistoryChannelStatus client={client as never} sessionId="session-1" />
          <EvolveContinuePanel
            client={client as never}
            onError={() => {}}
            onRunChanged={() => {}}
            run={run({ id: "run-1", sessionId: "session-1" })}
          />
        </>,
      );
    });
    try {
      await settle(view, () => Boolean(view.root.findAll((node) =>
        node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue && !node.props.disabled)[0]));
      await act(async () => {
        clickControl(view.root.findAll((node) =>
          node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue)[0]);
      });
      await settle(view, () => resultText(view).includes("old-hash") && resultText(view).includes("run-2"));
      assert.equal(posts, 1);
      revoked = true;
      const getsBefore = reads.length;
      await act(async () => { clickControl(retryButton(view)); });
      await settle(view, () => reads.length > getsBefore && !resultText(view).includes("old-hash"));
      const after = resultText(view);
      assert.equal(posts, 1, "parent recheck submitted continue again");
      assert.ok(reads.some((path) => path.includes("/run-2/continue")), "parent recheck skipped the posted child");
      assert.equal(after.includes("old-hash"), false, "parent recheck kept a revoked citation");
      assert.ok(after.includes("n3"), "parent recheck dropped still-confirmable counts");
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("does not show old citations as verified while recheck is in flight or after failure", async () => {
    setLanguage("zh-CN");
    let fail = false;
    let hold: Promise<void> | undefined;
    let release!: () => void;
    const client = {
      request: async (path: string, init?: { method?: string }) => {
        if (path.endsWith("/research-history")) return historyStatus;
        if (path.endsWith("/artifacts")) return [];
        if (path.endsWith("/round")) return childPlan;
        if (path.endsWith("/continue")) {
          if (init?.method === "POST") throw new Error("recheck must not post continue");
          if (hold) await hold;
          if (fail) throw new Error("receipt recheck failed");
          return childReceipt;
        }
        throw new Error(`unexpected ${path}`);
      },
    };
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(
        <>
          <HistoryChannelStatus client={client as never} sessionId="session-1" />
          <EvolveContinuePanel client={client as never} onError={() => {}} onRunChanged={() => {}} run={child} />
        </>,
      );
    });
    try {
      await settle(view, () => resultText(view).includes("old-hash"));
      hold = new Promise<void>((resolve) => { release = resolve; });
      await act(async () => { clickControl(retryButton(view)); });
      await flush();
      const during = resultText(view);
      assert.equal(during.includes("old-hash"), false, "in-flight recheck still showed old citations as verified");
      assert.ok(during.includes("n3"), "in-flight recheck dropped execution facts");
      fail = true;
      await act(async () => { release(); });
      await settle(view, () => !resultText(view).includes("old-hash"));
      const failed = resultText(view);
      assert.equal(failed.includes("old-hash"), false, "failed recheck restored old citations");
      assert.ok(failed.includes("n3"), "failed recheck dropped execution facts");
    } finally {
      release?.();
      await act(async () => view.unmount());
    }
  });

  it("ignores a late receipt after recheck and a recheck from another session", async () => {
    setLanguage("zh-CN");
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let gets = 0;
    let posts = 0;
    const client = {
      request: async (path: string, init?: { method?: string }) => {
        if (path.endsWith("/research-history")) return historyStatus;
        if (path.endsWith("/artifacts")) return [];
        if (path.endsWith("/round")) return childPlan;
        if (path.endsWith("/continue")) {
          if (init?.method === "POST") {
            posts += 1;
            throw new Error("recheck must not post continue");
          }
          gets += 1;
          if (gets === 1) {
            await held;
            return childReceipt;
          }
          return emptyChildReceipt;
        }
        throw new Error(`unexpected ${path}`);
      },
    };
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(
        <>
          <HistoryChannelStatus client={client as never} sessionId="session-1" />
          <EvolveContinuePanel client={client as never} onError={() => {}} onRunChanged={() => {}} run={child} />
        </>,
      );
    });
    try {
      await settle(view, () => gets === 1);
      await act(async () => { clickControl(retryButton(view)); });
      await settle(view, () => gets >= 2);
      await act(async () => { release(); });
      for (let attempt = 0; attempt < 8; attempt += 1) await flush();
      assert.equal(resultText(view).includes("old-hash"), false, "late receipt restored revoked citations");
      assert.equal(posts, 0);
      await act(async () => {
        view.update(
          <>
            <HistoryChannelStatus client={client as never} sessionId="session-1" />
            <EvolveContinuePanel client={client as never} onError={() => {}} onRunChanged={() => {}} run={child} />
          </>,
        );
      });
    } finally {
      release();
      await act(async () => view.unmount());
    }

    let otherGets = 0;
    const other = {
      request: async (path: string, init?: { method?: string }) => {
        if (path.endsWith("/research-history")) return historyStatus;
        if (path.endsWith("/artifacts")) return [];
        if (path.endsWith("/round")) return childPlan;
        if (path.endsWith("/continue")) {
          if (init?.method === "POST") throw new Error("recheck must not post continue");
          otherGets += 1;
          return childReceipt;
        }
        throw new Error(`unexpected ${path}`);
      },
    };
    let otherView!: ReactTestRenderer;
    await act(async () => {
      otherView = create(
        <EvolveContinuePanel client={other as never} onError={() => {}} onRunChanged={() => {}} run={child} />,
      );
    });
    try {
      await settle(otherView, () => resultText(otherView).includes("old-hash"));
      const before = otherGets;
      await act(async () => { requestSessionCitationRecheck("session-elsewhere"); });
      for (let attempt = 0; attempt < 6; attempt += 1) await flush();
      assert.equal(otherGets, before, "another session's recheck re-read this receipt");
      assert.ok(resultText(otherView).includes("old-hash"), "another session's recheck cleared this receipt");
    } finally {
      await act(async () => otherView.unmount());
    }
  });

  it("clears the continue preview when Check again is clicked", async () => {
    setLanguage("zh-CN");
    const client = {
      request: async (path: string, init?: { method?: string; body?: string }) => {
        if (path.endsWith("/research-history")) return historyStatus;
        if (path.endsWith("/artifacts")) return [{ id: "one", logicalName: "input.txt", name: "input.txt" }];
        if (path.endsWith("/versions")) return [{ id: "e-v1", artifactId: "one", version: 1 }];
        if (path.endsWith("/query")) {
          return {
            scopeId: "snapshot:copy-1",
            object: { versionId: "e-v1" },
            nativeVerified: false,
            hits: [{
              caseId: "case-preview",
              citations: [{ name: "preview.csv", version: 1, sha256: "preview-hash", versionId: "e-v1" }],
              channels: [],
            }],
            channels: [
              { channel: "sequence", status: "hits", hits: [], rejected: 0 },
              { channel: "structure", status: "closed", hits: [], rejected: 0 },
            ],
          };
        }
        if (path.endsWith("/round")) return childPlan;
        if (path.endsWith("/continue")) {
          if (init?.method === "POST") throw new Error("recheck must not post continue");
          return emptyChildReceipt;
        }
        throw new Error(`unexpected ${path}`);
      },
    };
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(
        <>
          <HistoryChannelStatus client={client as never} sessionId="session-1" />
          <EvolveContinuePanel client={client as never} onError={() => {}} onRunChanged={() => {}} run={child} />
        </>,
      );
    });
    try {
      await settle(view, () => Boolean(view.root.findAll((node) =>
        node.type === "input" && node.props.type === "checkbox")[0]));
      await act(async () => {
        const change = view.root.findAll((node) => node.type === "input" && node.props.type === "checkbox")[0]?.props.onChange;
        assert.ok(typeof change === "function");
        change({ target: { checked: true } });
      });
      await settle(view, () => Boolean(view.root.findAll((node) =>
        node.type === "button" && node.props.children === TEXT.evolve.continueRound.preview)[0]));
      await act(async () => {
        clickControl(view.root.findAll((node) =>
          node.type === "button" && node.props.children === TEXT.evolve.continueRound.preview)[0]);
      });
      await settle(view, () => JSON.stringify(view.toJSON()).includes("preview-hash"));
      await act(async () => { clickControl(retryButton(view)); });
      await settle(view, () => !JSON.stringify(view.toJSON()).includes("preview-hash"));
      assert.equal(JSON.stringify(view.toJSON()).includes("preview-hash"), false, "recheck kept the old preview");
    } finally {
      await act(async () => view.unmount());
    }
  });
});

describe("in-flight continue POST overlapping citation recheck", () => {
  const parent = run({ id: "run-1", sessionId: "session-1" });
  const postedChild = child;

  function continueButton(view: ReactTestRenderer) {
    return view.root.findAll((node) =>
      node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue && !node.props.disabled)[0];
  }

  function panelRecheckButton(view: ReactTestRenderer) {
    return view.root.findAll((node) =>
      node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.recheckCitations)[0];
  }

  async function mountParent(client: { request: (path: string, init?: { method?: string; body?: string }) => Promise<unknown> }) {
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(
        <>
          <HistoryChannelStatus client={client as never} sessionId="session-1" />
          <EvolveContinuePanel client={client as never} onError={() => {}} onRunChanged={() => {}} run={parent} />
        </>,
      );
    });
    await settle(view, () => Boolean(continueButton(view)));
    return view;
  }

  for (const entry of ["history", "panel"] as const) {
    for (const mode of ["revoked", "still-valid", "unreachable"] as const) {
      it(`${entry} recheck during in-flight POST then ${mode} child receipt`, async () => {
        setLanguage("zh-CN");
        let releasePost!: () => void;
        const heldPost = new Promise<void>((resolve) => { releasePost = resolve; });
        let releaseGet!: () => void;
        const heldGet = new Promise<void>((resolve) => { releaseGet = resolve; });
        let holdGet = false;
        let posts = 0;
        let requestId = "";
        const reads: string[] = [];
        const client = {
          request: async (path: string, init?: { method?: string; body?: string }) => {
            if (path.endsWith("/research-history")) return historyStatus;
            if (path.endsWith("/artifacts")) return [];
            if (path.endsWith("/round")) return parentPlan;
            if (path.endsWith("/continue")) {
              if (init?.method === "POST") {
                posts += 1;
                requestId = JSON.parse(init.body!).requestId as string;
                await heldPost;
                return { ...postedReceipt, requestId, childRun: postedChild };
              }
              reads.push(path);
              if (holdGet) await heldGet;
              if (mode === "unreachable") throw new Error("offline");
              if (mode === "still-valid") return { ...postedReceipt, requestId, childRun: postedChild };
              return {
                ...postedReceipt,
                requestId,
                childRun: postedChild,
                retrieval: { ...retrieval, hits: [], channels: [] },
              };
            }
            throw new Error(`unexpected ${path}`);
          },
        };
        const view = await mountParent(client);
        try {
          await act(async () => { clickControl(continueButton(view)); });
          await settle(view, () => posts === 1);
          await act(async () => {
            if (entry === "history") clickControl(retryButton(view));
            else clickControl(panelRecheckButton(view));
          });
          holdGet = true;
          await act(async () => { releasePost(); });
          await settle(view, () => resultText(view).includes("run-2") && resultText(view).includes("n3"));
          const pending = resultText(view);
          assert.equal(pending.includes("old-hash"), false, `${entry} ${mode} flashed POST citations before re-read`);
          assert.ok(pending.includes("run-2") && pending.includes("n3"), `${entry} ${mode} dropped execution facts`);
          await act(async () => { releaseGet(); });
          await settle(view, () => reads.some((path) => path.includes("/run-2/continue")));
          const after = resultText(view);
          assert.equal(posts, 1, `${entry} ${mode} submitted continue again`);
          assert.ok(reads.some((path) => path.includes("/run-2/continue")), `${entry} ${mode} skipped the child receipt GET`);
          assert.ok(after.includes("run-2") && after.includes("n3"), `${entry} ${mode} lost the legal child`);
          if (mode === "still-valid") {
            assert.ok(after.includes("old-hash"), `${entry} dropped still-valid rechecked citations`);
          } else {
            assert.equal(after.includes("old-hash"), false, `${entry} ${mode} kept unverified citations`);
          }
        } finally {
          releasePost();
          releaseGet();
          await act(async () => view.unmount());
        }
      });
    }
  }

  it("keeps one continue POST across consecutive rechecks while the POST is in flight", async () => {
    setLanguage("zh-CN");
    let releasePost!: () => void;
    const heldPost = new Promise<void>((resolve) => { releasePost = resolve; });
    let posts = 0;
    let requestId = "";
    const reads: string[] = [];
    const client = {
      request: async (path: string, init?: { method?: string; body?: string }) => {
        if (path.endsWith("/research-history")) return historyStatus;
        if (path.endsWith("/artifacts")) return [];
        if (path.endsWith("/round")) return parentPlan;
        if (path.endsWith("/continue")) {
          if (init?.method === "POST") {
            posts += 1;
            requestId = JSON.parse(init.body!).requestId as string;
            await heldPost;
            return { ...postedReceipt, requestId, childRun: postedChild };
          }
          reads.push(path);
          return {
            ...postedReceipt,
            requestId,
            childRun: postedChild,
            retrieval: { ...retrieval, hits: [], channels: [] },
          };
        }
        throw new Error(`unexpected ${path}`);
      },
    };
    const view = await mountParent(client);
    try {
      await act(async () => { clickControl(continueButton(view)); });
      await settle(view, () => posts === 1);
      await act(async () => { clickControl(retryButton(view)); });
      await act(async () => { clickControl(panelRecheckButton(view)); });
      await act(async () => { releasePost(); });
      await settle(view, () => reads.some((path) => path.includes("/run-2/continue")) && resultText(view).includes("n3"));
      const after = resultText(view);
      assert.equal(posts, 1, "consecutive rechecks submitted continue again");
      assert.equal(after.includes("old-hash"), false, "consecutive rechecks kept unverified citations");
      assert.ok(after.includes("run-2") && after.includes("n3"), "consecutive rechecks dropped execution facts");
    } finally {
      releasePost();
      await act(async () => view.unmount());
    }
  });

  it("does not write a late in-flight POST into another session", async () => {
    setLanguage("zh-CN");
    let releasePost!: () => void;
    const heldPost = new Promise<void>((resolve) => { releasePost = resolve; });
    let posts = 0;
    const reads: string[] = [];
    const client = {
      request: async (path: string, init?: { method?: string; body?: string }) => {
        if (path.endsWith("/research-history")) return historyStatus;
        if (path.endsWith("/artifacts")) return [];
        if (path.endsWith("/round")) return parentPlan;
        if (path.endsWith("/continue")) {
          if (init?.method === "POST") {
            posts += 1;
            await heldPost;
            const requestId = JSON.parse(init.body!).requestId as string;
            return { ...postedReceipt, requestId, childRun: postedChild };
          }
          reads.push(path);
          return postedReceipt;
        }
        throw new Error(`unexpected ${path}`);
      },
    };
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(
        <>
          <HistoryChannelStatus client={client as never} sessionId="session-1" />
          <EvolveContinuePanel client={client as never} onError={() => {}} onRunChanged={() => {}} run={parent} />
        </>,
      );
    });
    try {
      await settle(view, () => Boolean(continueButton(view)));
      await act(async () => { clickControl(continueButton(view)); });
      await settle(view, () => posts === 1);
      await act(async () => { clickControl(retryButton(view)); });
      await act(async () => {
        view.update(
          <>
            <HistoryChannelStatus client={client as never} sessionId="session-2" />
            <EvolveContinuePanel
              client={client as never}
              onError={() => {}}
              onRunChanged={() => {}}
              run={run({ id: "run-9", sessionId: "session-2" })}
            />
          </>,
        );
      });
      await act(async () => { releasePost(); });
      for (let attempt = 0; attempt < 8; attempt += 1) await flush();
      const after = JSON.stringify(view.toJSON());
      assert.equal(after.includes("old-hash"), false, "late POST wrote citations into another session");
      assert.equal(after.includes("run-2"), false, "late POST wrote the previous child into another session");
      assert.equal(posts, 1);
    } finally {
      releasePost();
      await act(async () => view.unmount());
    }
  });
});

describe("right card and mounted child receipt", () => {
  it("revocation during a pending recheck retains execution counts, without submitting or replaying a stale action", async () => {
    setLanguage("zh-CN");
    const late = Promise.withResolvers<typeof emptyChildReceipt>();
    let receipts = 0;
    let statusReads = 0;
    let posts = 0;
    const events: string[] = [];
    const stop = subscribeSessionCitationRecheck(id => events.push(id));
    const client = {
      async request(path: string, init?: RequestInit) {
        if (init?.method === "POST") { posts++; throw new Error("unexpected write"); }
        if (path.endsWith("/research-cases/index")) return {
          scopeId: historyStatus.scopeId, counts: { pending: 0, building: 0, failed: 0, ready: 1 }, entries: [],
        };
        if (path.endsWith("/research-history")) { statusReads++; return historyStatus; }
        if (path.endsWith("/artifacts")) return [];
        if (path.endsWith("/round")) return childPlan;
        if (path.endsWith("/continue")) return ++receipts === 1 ? childReceipt : late.promise;
        throw new Error("unexpected " + path);
      },
    };
    let view!: ReactTestRenderer;
    const toggle = async () => {
      const click = view.root.findByProps({ className: "evolve-memory-toggle" }).props.onClick;
      assert.ok(typeof click === "function");
      await act(async () => { click(); });
    };
    try {
      await act(async () => { view = create(<>
        <EvolveMemoryCard client={client as never} readOnly sessionId="session-1" refreshToken={0} />
        <EvolveContinuePanel client={client as never} onError={() => {}} onRunChanged={() => {}} run={child} />
      </>); });
      await settle(view, () => resultText(view).includes("old-hash"));
      assert.equal(statusReads, 0);
      await toggle();
      const recheck = retryButton(view)?.props.onClick;
      assert.ok(typeof recheck === "function");
      await act(async () => { recheck(); recheck(); });
      await settle(view, () => receipts > 1);
      assert.deepEqual(events, ["session-1"]);
      assert.equal(statusReads, 2);
      assert.ok(!resultText(view).includes("old-hash"));
      assert.ok(resultText(view).includes("n3"));
      await toggle();
      await act(async () => { recheck(); });
      assert.deepEqual(events, ["session-1"]);
      assert.equal(statusReads, 2);
      await act(async () => { late.resolve(emptyChildReceipt); });
      assert.equal(receipts, 2);
      assert.equal(posts, 0);
      assert.ok(resultText(view).includes("n3"));
      assert.ok(!resultText(view).includes("old-hash"));
      assert.equal(view.root.findAllByProps({ className: "evolve-memory-body" }).length, 0);
    } finally {
      stop();
      await act(async () => { view?.unmount(); });
    }
  });
});
