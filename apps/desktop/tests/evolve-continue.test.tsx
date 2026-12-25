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
 * E03 desktop continue entry.
 *
 * Only a synthetic stub run with a committed round can continue. Production
 * engines and snapshots stay read-only. A retry reuses the same request id.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { afterEach, describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import React from "react";
import type { EvolveRun } from "@sciencediscovery/schema";

import {
  continueEvolveRun,
  getEvolveContinuePlan,
  type EvolveContinuePlan,
} from "../src/api/evolve.js";
import { setLanguage, TEXT } from "../src/text.js";
import { continueRequestId, EvolveContinuePanel } from "../src/views/evolve/EvolveContinuePanel.js";
import { StubClient, json } from "./api-stub.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

async function flush(): Promise<void> {
  await act(async () => { await Promise.resolve(); });
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => { resolve = next; });
  return { promise, resolve };
}

async function waitFor<T>(promise: Promise<T>, label: string, timeoutMs = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function actWait<T>(promise: Promise<T>, label: string): Promise<T> {
  let value!: T;
  await act(async () => {
    value = await waitFor(promise, label);
    await Promise.resolve();
  });
  return value;
}

function counted(): { done: () => void; wait: (target: number) => Promise<void>; count: () => number } {
  let n = 0;
  const waits = new Map<number, ReturnType<typeof deferred<void>>>();
  return {
    done: () => {
      n += 1;
      waits.get(n)?.resolve();
    },
    wait: (target: number) => {
      if (n >= target) return Promise.resolve();
      const pending = deferred<void>();
      waits.set(target, pending);
      return pending.promise;
    },
    count: () => n,
  };
}

function watchStub(stub: StubClient): {
  client: { request: (path: string, init?: RequestInit) => Promise<unknown> };
  reads: ReturnType<typeof counted>;
} {
  const reads = counted();
  const inner = stub.asClient();
  return {
    reads,
    client: {
      request: async (path: string, init?: RequestInit) => {
        try {
          return await inner.request(path, init);
        } finally {
          reads.done();
        }
      },
    },
  };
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

const plan = (): EvolveContinuePlan => ({
  runId: "run-1",
  sessionId: "session-1",
  parentRunId: null,
  researchScopeId: null,
  origin: null,
  canContinue: true,
  reason: null,
  lastRound: {
    engineRound: 1,
    commitId: "c1",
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
});

describe("the evolve continue panel", () => {
  it("reads the committed round and posts the existing continue entry", async () => {
    const stub = new StubClient().reply(plan()).reply({
      parentRunId: "run-1",
      childRun: { id: "run-2" },
      reused: ["A"],
      recomputed: [],
      requestId: "desktop-run-1-c1",
    });
    await getEvolveContinuePlan(stub.asClient(), "run-1");
    assert.equal(stub.calls[0]!.path, "/api/evolve/runs/run-1/round");
    await continueEvolveRun(stub.asClient(), "run-1", {
      requestId: "desktop-run-1-c1",
      sessionId: "session-1",
      engineRound: 1,
      commitId: "c1",
      items: plan().lastRound!.items,
    });
    assert.equal(stub.calls[1]!.path, "/api/evolve/runs/run-1/continue");
    assert.equal(stub.calls[1]!.init.method, "POST");
  });

  it("keeps production engines and snapshots read-only with a reason", async () => {
    setLanguage("zh-CN");
    const production = new StubClient();
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<EvolveContinuePanel
        client={production.asClient()}
        onError={() => {}}
        onRunChanged={() => {}}
        run={run({ goal: { ...run().goal, engine: undefined } })}
      />);
    });
    try {
      const html = JSON.stringify(view.toJSON());
      assert.ok(html.includes(TEXT.evolve.continueRound.production));
      assert.equal(html.includes(TEXT.evolve.continueRound.continue), false);
      assert.equal(production.calls.length, 0);
    } finally {
      await act(async () => view.unmount());
    }

    const snapshot = new StubClient();
    await act(async () => {
      view = create(<EvolveContinuePanel
        client={snapshot.asClient()}
        onError={() => {}}
        onRunChanged={() => {}}
        run={run({ origin: "snapshot" })}
      />);
    });
    try {
      const html = JSON.stringify(view.toJSON());
      assert.ok(html.includes(TEXT.evolve.continueRound.snapshot));
      assert.equal(html.includes(TEXT.evolve.continueRound.continue), false);
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("continues a stub run and shows parent, child, reuse and recompute", async () => {
    setLanguage("zh-CN");
    const stub = new StubClient().reply(plan()).reply({
      parentRunId: "run-1",
      parentEngineRound: 1,
      parentCommitId: "c1",
      childRun: { id: "run-2" },
      reused: ["A"],
      recomputed: ["C"],
      requestId: "desktop-run-1-c1",
    });
    let view!: ReactTestRenderer;
    const watched = watchStub(stub);
    const posted = deferred<void>();
    await act(async () => {
      view = create(<EvolveContinuePanel
        client={watched.client as never}
        onError={() => {}}
        onRunChanged={() => { posted.resolve(); }}
        run={run()}
      />);
    });
    try {
      await actWait(watched.reads.wait(1), "stub continue plan did not load");
      const button = view.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0];
      await act(async () => { button!.props.onClick(); });
      await actWait(posted.promise, "stub continue receipt did not arrive");
      const html = JSON.stringify(view.toJSON());
      assert.ok(html.includes(TEXT.evolve.continueRound.parent("run-1")));
      assert.ok(html.includes(TEXT.evolve.continueRound.child("run-2")));
      assert.ok(html.includes(TEXT.evolve.continueRound.reused("A")));
      assert.ok(html.includes(TEXT.evolve.continueRound.recomputed("C")));
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("reuses the same request id when a continue is retried", async () => {
    setLanguage("zh-CN");
    const stub = new StubClient()
      .reply(plan())
      .fail(new Error("offline"))
      .reply({
        parentRunId: "run-1",
        childRun: { id: "run-2" },
        reused: ["A"],
        recomputed: [],
        requestId: "desktop-run-1-c1",
      });
    let view!: ReactTestRenderer;
    const watched = watchStub(stub);
    const failed = deferred<void>();
    const posted = deferred<void>();
    await act(async () => {
      view = create(<EvolveContinuePanel
        client={watched.client as never}
        onError={() => { failed.resolve(); }}
        onRunChanged={() => { posted.resolve(); }}
        run={run()}
      />);
    });
    try {
      await actWait(watched.reads.wait(1), "retry plan did not load");
      const button = view.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0];
      await act(async () => { button!.props.onClick(); });
      await actWait(failed.promise, "retryable continue failure did not arrive");
      const retry = view.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.retry)[0];
      await act(async () => { retry!.props.onClick(); });
      await actWait(posted.promise, "retried continue receipt did not arrive");
      const posts = stub.calls.filter((call) => call.path.endsWith("/continue"));
      assert.equal(posts.length, 2);
      assert.equal((json(posts[0]!) as { requestId: string }).requestId, (json(posts[1]!) as { requestId: string }).requestId);
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("keeps a bounded stable request id for a long legal commit id", async () => {
    const short = await continueRequestId("run-1", 1, "c1");
    assert.equal(short, "desktop-run-1-c1");
    const longCommit = `c${"x".repeat(127)}`;
    const first = await continueRequestId("run-1", 1, longCommit);
    const again = await continueRequestId("run-1", 1, longCommit);
    const otherRound = await continueRequestId("run-1", 2, longCommit);
    const otherRun = await continueRequestId("run-2", 1, longCommit);
    assert.equal(first, again);
    assert.equal(first.length <= 128, true);
    assert.notEqual(first, otherRound);
    assert.notEqual(first, otherRun);
  });

  it("keeps success and retry after a parent rerender with new inline handlers", async () => {
    setLanguage("zh-CN");
    for (const mode of ["success", "failure"] as const) {
      const same = run();
      let gets = 0;
      const client = {
        request: async (path: string) => {
          if (path.endsWith("/round")) {
            gets += 1;
            return plan();
          }
          if (path.endsWith("/continue")) {
            if (mode === "failure") throw new Error("offline");
            return {
              parentRunId: "run-1",
              childRun: { id: "child-X" },
              reused: ["A"],
              recomputed: [],
              requestId: "desktop-run-1-c1",
            };
          }
          throw new Error(path);
        },
      };
      const render = () => (
        <EvolveContinuePanel
          client={client as never}
          key={same.id}
          onError={(message) => void message}
          onRunChanged={() => {}}
          run={same}
        />
      );
      let view!: ReactTestRenderer;
      await act(async () => { view = create(render()); });
      try {
        await flush();
        await act(async () => { view.root.findAll((node) => node.type === "button")[0]!.props.onClick(); });
        await flush();
        const visible = () => JSON.stringify(view.toJSON()).includes(
          mode === "success" ? "child-X" : TEXT.evolve.continueRound.retry,
        );
        assert.equal(visible(), true);
        await act(async () => { view.update(render()); });
        await flush();
        assert.equal(visible(), true);
        assert.equal(gets, 1);
      } finally {
        await act(async () => view.unmount());
      }
    }
  });
});

describe("the evolve continue panel refreshes the committed round", () => {
  function planFor(commitId: string, engineRound: number): EvolveContinuePlan {
    const base = plan();
    return { ...base, lastRound: { ...base.lastRound!, commitId, engineRound } };
  }

  it("keeps a fast success closed through a receipt recheck and accepts the next round", async () => {
    const first = {
      parentRunId: "run-1", parentCommitId: "c1", parentEngineRound: 1,
      childRun: { id: "child-1" }, reused: ["A"], recomputed: [], requestId: "desktop-run-1-c1",
    };
    const stub = new StubClient().reply(plan()).reply(first).reply(plan()).reply(first)
      .reply(planFor("c2", 2)).reply({
        ...first, parentCommitId: "c2", parentEngineRound: 2, childRun: { id: "child-2" }, requestId: "desktop-run-1-c2",
      });
    let changes = 0;
    const errors: string[] = [];
    const watched = watchStub(stub);
    let posted = deferred<void>();
    const render = (lastSeq: number) => (
      <EvolveContinuePanel client={watched.client as never} run={run({ lastSeq })} onRunChanged={() => { changes++; posted.resolve(); }} onError={(e) => errors.push(e)} />
    );
    let view!: ReactTestRenderer;
    const button = (label: string = TEXT.evolve.continueRound.continue) =>
      view.root.findAll((node) => node.type === "button" && node.props.children === label)[0]!;
    const posts = () => stub.calls.filter((call) => call.init.method === "POST");
    await act(async () => { view = create(render(4)); });
    try {
      await actWait(watched.reads.wait(1), "fast-success plan did not load");
      const click = button().props.onClick as () => void;
      await act(async () => { click(); });
      await actWait(posted.promise, "fast-success receipt did not arrive");
      assert.ok(JSON.stringify(view.toJSON()).includes("child-1"));
      assert.equal(button().props.disabled, true);
      await act(async () => { click(); });
      await act(async () => { button(TEXT.evolve.continueRound.recheckCitations).props.onClick(); });
      await actWait(watched.reads.wait(4), "fast-success receipt recheck did not finish");
      assert.ok(stub.calls.some((call) => call.path.endsWith("/child-1/continue") && (call.init.method ?? "GET") === "GET"));
      assert.equal(button().props.disabled, true);
      assert.equal(posts().length, 1);
      assert.equal(changes, 1);
      await act(async () => { view.update(render(5)); });
      await actWait(watched.reads.wait(5), "fast-success next-round plan did not load");
      assert.equal(button().props.disabled, false);
      posted = deferred<void>();
      await act(async () => { click(); });
      assert.equal(button().props.disabled, false);
      await act(async () => { button().props.onClick(); });
      await actWait(posted.promise, "fast-success next-round receipt did not arrive");
      assert.deepEqual(posts().map((call) => (json(call) as { commitId: string }).commitId), ["c1", "c2"]);
      assert.equal(changes, 2);
      assert.deepEqual(errors, []);
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("submits the round that appears after the same run finishes", async () => {
    setLanguage("zh-CN");
    let current = run({ status: "running", lastSeq: 3 });
    let ready = false;
    const posts: Array<{ commitId: string }> = [];
    const client = {
      request: async (path: string, init?: { body?: string }) => {
        if (path.endsWith("/round")) {
          if (!ready) return { ...plan(), canContinue: false, lastRound: null, reason: "no committed round" };
          return planFor(current.lastSeq === 7 ? "c2" : "c1", current.lastSeq === 7 ? 2 : 1);
        }
        posts.push(JSON.parse(init!.body!) as { commitId: string });
        return { parentRunId: current.id, childRun: { id: "child-X" }, reused: ["A"], recomputed: [] };
      },
    };
    const render = () => (
      <EvolveContinuePanel client={client as never} run={current} onRunChanged={() => {}} onError={(message) => { throw new Error(message); }} />
    );
    let view!: ReactTestRenderer;
    await act(async () => { view = create(render()); });
    try {
      await flush();
      assert.equal(view.root.findAll((node) => node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue).length, 0);
      ready = true;
      current = { ...current, status: "succeeded", lastSeq: 7 };
      await act(async () => { view.update(render()); });
      await flush();
      const button = view.root.findAll((node) => node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue)[0];
      assert.ok(button);
      await act(async () => { button.props.onClick(); });
      await flush();
      assert.equal(posts[0]?.commitId, "c2");
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("submits the newer commit after the same run advances", async () => {
    setLanguage("zh-CN");
    let current = run({ status: "succeeded", lastSeq: 3 });
    const posts: Array<{ commitId: string; requestId: string }> = [];
    const client = {
      request: async (path: string, init?: { body?: string }) => {
        if (path.endsWith("/round")) return planFor(current.lastSeq === 7 ? "c2" : "c1", current.lastSeq === 7 ? 2 : 1);
        posts.push(JSON.parse(init!.body!) as { commitId: string; requestId: string });
        return { parentRunId: current.id, childRun: { id: "child-X" }, reused: ["A"], recomputed: [] };
      },
    };
    const render = () => (
      <EvolveContinuePanel client={client as never} run={current} onRunChanged={() => {}} onError={(message) => { throw new Error(message); }} />
    );
    let view!: ReactTestRenderer;
    await act(async () => { view = create(render()); });
    try {
      await flush();
      current = { ...current, lastSeq: 7 };
      await act(async () => { view.update(render()); });
      await flush();
      await act(async () => {
        view.root.findAll((node) => node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
      });
      await flush();
      assert.equal(posts[0]?.commitId, "c2");
      assert.equal(posts[0]?.requestId, await continueRequestId("run-1", 2, "c2"));
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("ignores a late empty plan after the run has a committed round", async () => {
    setLanguage("zh-CN");
    let current = run({ status: "running", lastSeq: 3 });
    let gets = 0;
    let resolveFirst: ((value: EvolveContinuePlan) => void) | undefined;
    const first = new Promise<EvolveContinuePlan>((resolve) => { resolveFirst = resolve; });
    const posts: Array<{ commitId: string }> = [];
    const client = {
      request: async (path: string, init?: { body?: string }) => {
        if (path.endsWith("/round")) {
          gets += 1;
          if (gets === 1) return await first;
          return planFor("c2", 2);
        }
        posts.push(JSON.parse(init!.body!) as { commitId: string });
        return { parentRunId: current.id, childRun: { id: "child-X" }, reused: ["A"], recomputed: [] };
      },
    };
    const render = () => (
      <EvolveContinuePanel client={client as never} run={current} onRunChanged={() => {}} onError={(message) => { throw new Error(message); }} />
    );
    let view!: ReactTestRenderer;
    await act(async () => { view = create(render()); });
    try {
      await flush();
      current = { ...current, status: "succeeded", lastSeq: 7 };
      await act(async () => { view.update(render()); });
      await flush();
      resolveFirst!({ ...plan(), canContinue: false, lastRound: null, reason: "no committed round" });
      await flush();
      const button = view.root.findAll((node) => node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue)[0];
      assert.ok(button);
      await act(async () => { button.props.onClick(); });
      await flush();
      assert.equal(posts[0]?.commitId, "c2");
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("keeps the result and retry when the same round is read again", async () => {
    setLanguage("zh-CN");
    for (const mode of ["success", "failure"] as const) {
      let current = run({ lastSeq: 4 });
      const posts: Array<{ requestId: string }> = [];
      const client = {
        request: async (path: string, init?: { body?: string }) => {
          if (path.endsWith("/round")) return plan();
          if (!init?.body) {
            return { parentRunId: "run-1", childRun: { id: "child-X" }, reused: ["A"], recomputed: [] };
          }
          posts.push(JSON.parse(init.body) as { requestId: string });
          if (mode === "failure" && posts.length === 1) throw new Error("offline");
          return { parentRunId: "run-1", childRun: { id: "child-X" }, reused: ["A"], recomputed: [] };
        },
      };
      const render = () => (
        <EvolveContinuePanel client={client as never} run={current} onRunChanged={() => {}} onError={() => {}} />
      );
      let view!: ReactTestRenderer;
      await act(async () => { view = create(render()); });
      try {
        await flush();
        await act(async () => {
          view.root.findAll((node) => node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
        });
        await flush();
        current = { ...current, lastSeq: 5 };
        await act(async () => { view.update(render()); });
        await flush();
        const html = JSON.stringify(view.toJSON());
        assert.equal(html.includes(mode === "success" ? "child-X" : TEXT.evolve.continueRound.retry), true);
        if (mode === "failure") {
          await act(async () => {
            view.root.findAll((node) => node.type === "button" && node.props.children === TEXT.evolve.continueRound.retry)[0]!.props.onClick();
          });
          await flush();
          assert.equal(posts[0]?.requestId, posts[1]?.requestId);
        }
      } finally {
        await act(async () => view.unmount());
      }
    }
  });

  it("shows authorised history channels after a continue with retrieval on", async () => {
    setLanguage("zh-CN");
    const posts: Array<{ retrievalEnabled?: boolean; retrievalObject?: { versionId: string } }> = [];
    const client = {
      request: async (path: string, init?: { body?: string }) => {
        if (path.endsWith("/round")) return plan();
        if (path.endsWith("/artifacts")) return [{ id: "artifact-1", logicalName: "seq.fa" }];
        if (path.includes("/versions")) return [{ id: "version-1", artifactId: "artifact-1" }];
        posts.push(JSON.parse(init!.body!) as { retrievalEnabled?: boolean; retrievalObject?: { versionId: string } });
        const body = JSON.parse(init!.body!) as { requestId: string };
        return {
          parentRunId: "run-1",
          requestId: body.requestId,
          childRun: { id: "child-X", sessionId: "session-1", resumedFromRunId: "run-1" },
          reused: ["A"],
          recomputed: ["n3"],
          retrieval: {
            enabled: true,
            called: true,
            elapsedMs: 4,
            nativeVerified: false,
            source: "synthetic-adapter",
            channels: [
              { channel: "sequence", called: true, status: "hits", hits: 1 },
              { channel: "structure", called: true, status: "unavailable", reason: "synthetic structure adapter failed", hits: 0 },
            ],
            hits: [{
              caseId: "case-1",
              citations: [{ name: "seq.fa", version: 1, sha256: "abc" }],
              channels: [{ channel: "sequence", basis: { metric: "bits", value: 42, unit: "bit" } }],
            }],
          },
        };
      },
    };
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<EvolveContinuePanel client={client as never} run={run()} onRunChanged={() => {}} onError={() => {}} />);
    });
    try {
      await flush();
      const toggle = view.root.findAll((node) => node.type === "input" && node.props.type === "checkbox")[0];
      await act(async () => { toggle!.props.onChange({ target: { checked: true } }); });
      await flush();
      await flush();
      await flush();
      await flush();
      await act(async () => {
        view.root.findAll((node) => node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
      });
      await flush();
      assert.equal(posts[0]?.retrievalEnabled, true);
      assert.equal(posts[0]?.retrievalObject?.versionId, "version-1");
      const html = JSON.stringify(view.toJSON());
      assert.equal(html.includes(TEXT.evolve.continueRound.retrievalNative), true);
      assert.equal(html.includes("bits 42 bit"), true);
      assert.equal(html.includes("seq.fa"), true);
      assert.equal(html.includes("synthetic structure adapter failed"), true);
    } finally {
      await act(async () => view.unmount());
    }
  });

  for (const language of ["zh-CN", "en"] as const) {
    it(`reports preview statistics only for the current request (${language})`, async () => {
      setLanguage(language);
      const text = TEXT.evolve.continueRound;
      const sequence = { channel: "sequence", status: "empty", hits: [], rejected: 0 };
      const structure = { channel: "structure", status: "closed", hits: [], rejected: 0, called: false };
      const preview = { scopeId: "project:p1", object: { versionId: "v1" }, nativeVerified: false, hits: [] };
      const stub = new StubClient().reply(plan())
        .reply([{ id: "one", logicalName: "input.txt" }]).reply([{ id: "v1", artifactId: "one" }])
        .reply({ ...preview, elapsedMs: 5, channels: [{ ...sequence, callCount: 1 }, { ...structure, callCount: 0 }] })
        .reply({ ...preview, elapsedMs: "5", channels: [{ ...sequence, called: true, callCount: 0 }, { ...structure, callCount: -1 }] });
      const watched = watchStub(stub);
      let view!: ReactTestRenderer;
      const query = () => act(async () => {
        view.root.findAll((node) => node.type === "button" && node.props.children === text.preview)[0]!.props.onClick();
      });
      const lines = () => view.root.findByProps({ className: "evolve-continue-preview" }).findAllByType("p").map(textOf);
      await act(async () => {
        view = create(<EvolveContinuePanel client={watched.client as never} run={run()} onError={assert.fail} onRunChanged={assert.fail} />);
      });
      try {
        await actWait(watched.reads.wait(1), "preview plan did not load");
        await act(async () => { view.root.findByType("input").props.onChange({ target: { checked: true } }); });
        await actWait(watched.reads.wait(3), "preview version did not load");
        await query();
        await actWait(watched.reads.wait(4), "first preview did not finish");
        const closed = text.channelCalled(TEXT.researchHistory.structure, text.calledNo, "closed", 0);
        assert.deepEqual(lines(), [
          text.retrievalNative, text.retrievalElapsed(5),
          text.channelStatus(TEXT.researchHistory.sequence, "empty", 0) + " · " + text.channelCallCount(1),
          closed + " · " + text.channelCallCount(0),
        ]);
        await query();
        await actWait(watched.reads.wait(5), "second preview did not finish");
        assert.deepEqual(lines(), [
          text.retrievalNative, text.channelCalled(TEXT.researchHistory.sequence, text.calledYes, "empty", 0), closed,
        ]);
      } finally {
        await act(async () => view.unmount());
      }
    });

    it(`shows verified native retrieval when the preview reports nativeVerified (${language})`, async () => {
      setLanguage(language);
      const text = TEXT.evolve.continueRound;
      const stub = new StubClient().reply(plan())
        .reply([{ id: "one", logicalName: "input.txt" }]).reply([{ id: "v1", artifactId: "one" }])
        .reply({
          scopeId: "project:p1", object: { versionId: "v1" }, nativeVerified: true, hits: [],
          channels: [
            { channel: "sequence", status: "empty", hits: [], rejected: 0, called: true, callCount: 1 },
            { channel: "structure", status: "empty", hits: [], rejected: 0, called: true, callCount: 1 },
          ],
        });
      const watched = watchStub(stub);
      let view!: ReactTestRenderer;
      await act(async () => {
        view = create(<EvolveContinuePanel client={watched.client as never} run={run()} onError={assert.fail} onRunChanged={assert.fail} />);
      });
      try {
        await actWait(watched.reads.wait(1), "preview plan did not load");
        await act(async () => { view.root.findByType("input").props.onChange({ target: { checked: true } }); });
        await actWait(watched.reads.wait(3), "preview version did not load");
        await act(async () => {
          view.root.findAll((node) => node.type === "button" && node.props.children === text.preview)[0]!.props.onClick();
        });
        await actWait(watched.reads.wait(4), "verified preview did not finish");
        const html = JSON.stringify(view.toJSON());
        assert.equal(html.includes(text.retrievalNativeVerified), true);
        assert.equal(html.includes(text.retrievalNative), false);
      } finally {
        await act(async () => view.unmount());
      }
    });

    it(`shows only reported history timing and channel calls across receipt rechecks (${language})`, async () => {
      setLanguage(language);
      const text = TEXT.evolve.continueRound;
      const receipt = {
        parentRunId: "run-1", requestId: "desktop-run-1-c1",
        childRun: { id: "child-X", sessionId: "session-1", resumedFromRunId: "run-1" },
        reused: ["A"], recomputed: ["n3"],
      };
      const sequence = { channel: "sequence", status: "unavailable", reason: "offline", hits: 0 };
      const structure = { channel: "structure", status: "closed", hits: 0 };
      const facts = {
        enabled: true, called: true, hits: [], nativeVerified: false, elapsedMs: 37,
        channels: [{ ...sequence, called: true, callCount: 2 }, { ...structure, called: false, callCount: 0 }],
      };
      const legacy = { enabled: false, hits: [], channels: [sequence, structure] };
      const stub = new StubClient()
        .reply(plan()).reply({ ...receipt, retrieval: facts })
        .reply(plan()).reply({ ...receipt, retrieval: {
          ...facts, elapsedMs: 0, channels: [{ ...sequence, called: true, callCount: 1 }, { ...structure, called: false, callCount: 2 }],
        } })
        .reply(plan()).reply({ ...receipt, retrieval: legacy })
        .reply(plan()).reply({ ...receipt, retrieval: {
          ...legacy, elapsedMs: -1, channels: [{ ...sequence, called: "false" }, { ...structure, called: null }],
        } });
      let view!: ReactTestRenderer;
      let posted = deferred<void>();
      const reads = counted();
      const inner = stub.asClient();
      const client = {
        request: async (path: string, init?: RequestInit) => {
          try {
            return await inner.request(path, init);
          } finally {
            reads.done();
          }
        },
      };
      const click = (label: string) => act(async () => {
        view.root.findAll((node) => node.type === "button" && node.props.children === label)[0]!.props.onClick();
      });
      const lines = () => view.root.findByProps({ className: "evolve-continue-retrieval" }).findAllByType("p").map(textOf);
      await act(async () => {
        view = create(<EvolveContinuePanel
          client={client as never}
          run={run()}
          onError={assert.fail}
          onRunChanged={() => { posted.resolve(); }}
        />);
      });
      try {
        await actWait(reads.wait(1), "timing plan did not load");
        posted = deferred<void>();
        await click(text.continue);
        await actWait(posted.promise, "continue receipt did not arrive");
        const unavailable = text.channelCalled(TEXT.researchHistory.sequence, text.calledYes, "unavailable", 0);
        const closed = text.channelCalled(TEXT.researchHistory.structure, text.calledNo, "closed", 0);
        const twice = language === "zh-CN" ? "本次请求调用 2 次" : "2 calls in this request";
        assert.ok(lines().includes(language === "zh-CN" ? "本次请求的历史查询用时 37 毫秒" : "History query time for this request · 37 ms"));
        assert.ok(lines().includes(`${unavailable} · ${twice} offline`));
        assert.ok(lines().includes(closed + " · " + text.channelCallCount(0)));
        await click(text.recheckCitations);
        await actWait(reads.wait(4), "elapsed 0 receipt recheck did not finish");
        assert.ok(lines().includes(text.retrievalElapsed(0)));
        assert.ok(!lines().includes(text.retrievalElapsed(37)));
        assert.ok(lines().includes(unavailable + " · " + text.channelCallCount(1) + " offline"));
        assert.ok(lines().includes(closed), "a positive count conflicts with called=false");
        assert.ok(!lines().some((line) => line.includes(twice)));
        await click(text.recheckCitations);
        await actWait(reads.wait(6), "legacy receipt recheck did not finish");
        const retrievalOff = language === "zh-CN" ? "历史查询已关闭。" : "History query is closed.";
        assert.deepEqual(lines(), [
          text.retrievalNative, retrievalOff,
          text.channelStatus(TEXT.researchHistory.sequence, "unavailable", 0) + " offline",
          text.channelStatus(TEXT.researchHistory.structure, "closed", 0),
        ], "legacy");
        await click(text.recheckCitations);
        await actWait(reads.wait(8), "malformed receipt recheck did not finish");
        assert.deepEqual(lines(), [
          text.retrievalNative, retrievalOff,
          text.channelStatus(TEXT.researchHistory.sequence, "unavailable", 0) + " offline",
          text.channelStatus(TEXT.researchHistory.structure, "closed", 0),
        ], "malformed");
      } finally {
        await act(async () => view.unmount());
      }
    });
  }

  it("previews authorised evidence before continue is submitted", async () => {
    setLanguage("zh-CN");
    const posts: unknown[] = [];
    const queries: unknown[] = [];
    const client = {
      request: async (path: string, init?: { body?: string }) => {
        if (path.endsWith("/round")) return plan();
        if (path.endsWith("/artifacts")) return [{ id: "artifact-1", logicalName: "seq.fa" }];
        if (path.includes("/versions")) return [{ id: "version-1", artifactId: "artifact-1" }];
        if (path.endsWith("/research-history/query")) {
          queries.push(JSON.parse(init!.body!));
          return {
            scopeId: "project:p1",
            object: { versionId: "version-1" },
            nativeVerified: false,
            channels: [
              { channel: "sequence", status: "hits", hits: [], rejected: 0 },
              { channel: "structure", status: "closed", reason: "structure channel is closed", hits: [], rejected: 0 },
            ],
            hits: [{
              caseId: "case-1",
              citations: [{ name: "seq.fa", version: 1, sha256: "abc" }],
              channels: [{ channel: "sequence", basis: { metric: "bits", value: 42, unit: "bit" } }],
            }],
          };
        }
        posts.push(JSON.parse(init!.body!));
        return { parentRunId: "run-1", childRun: { id: "child-X" }, reused: ["A"], recomputed: ["n3"] };
      },
    };
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<EvolveContinuePanel client={client as never} run={run()} onRunChanged={() => {}} onError={() => {}} />);
    });
    try {
      await flush();
      const toggle = view.root.findAll((node) => node.type === "input" && node.props.type === "checkbox")[0];
      await act(async () => { toggle!.props.onChange({ target: { checked: true } }); });
      await flush();
      await flush();
      await flush();
      await flush();
      await act(async () => {
        view.root.findAll((node) => node.type === "button" && node.props.children === TEXT.evolve.continueRound.preview)[0]!.props.onClick();
      });
      await flush();
      assert.equal(queries.length, 1);
      assert.equal(posts.length, 0);
      const html = JSON.stringify(view.toJSON());
      assert.equal(html.includes("case-1"), true);
      assert.equal(html.includes("bits 42 bit"), true);
      assert.equal(html.includes("structure channel is closed"), true);
      assert.equal(html.includes(TEXT.evolve.continueRound.calledYes), false);
      assert.equal(html.includes(TEXT.evolve.continueRound.calledNo), false);
      assert.equal(html.includes(TEXT.evolve.continueRound.channelStatus(
        TEXT.researchHistory.sequence, "hits", 0,
      )), true);
      assert.equal(html.includes(TEXT.evolve.continueRound.channelStatus(
        TEXT.researchHistory.structure, "closed", 0,
      )), true);
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("does not guess called when an old preview response omits the field", async () => {
    setLanguage("zh-CN");
    const client = {
      request: async (path: string) => {
        if (path.endsWith("/round")) return plan();
        if (path.endsWith("/artifacts")) return [{ id: "artifact-1", logicalName: "seq.fa" }];
        if (path.includes("/versions")) return [{ id: "version-1", artifactId: "artifact-1" }];
        if (path.endsWith("/research-history/query")) {
          return {
            scopeId: "project:p1",
            object: { versionId: "version-1" },
            nativeVerified: false,
            channels: [
              { channel: "sequence", status: "empty", hits: [], rejected: 0 },
              { channel: "structure", status: "unavailable", reason: "channel closed", hits: [], rejected: 0 },
            ],
            hits: [],
          };
        }
        throw new Error(`Unexpected path ${path}`);
      },
    };
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<EvolveContinuePanel client={client as never} run={run()} onRunChanged={() => {}} onError={() => {}} />);
    });
    try {
      await flush();
      const toggle = view.root.findAll((node) => node.type === "input" && node.props.type === "checkbox")[0];
      await act(async () => { toggle!.props.onChange({ target: { checked: true } }); });
      await flush();
      await flush();
      await flush();
      await flush();
      await act(async () => {
        view.root.findAll((node) => node.type === "button" && node.props.children === TEXT.evolve.continueRound.preview)[0]!.props.onClick();
      });
      await flush();
      const html = JSON.stringify(view.toJSON());
      assert.equal(html.includes(TEXT.evolve.continueRound.calledYes), false);
      assert.equal(html.includes(TEXT.evolve.continueRound.calledNo), false);
      assert.equal(html.includes(TEXT.evolve.continueRound.channelStatus(
        TEXT.researchHistory.sequence, "empty", 0,
      )), true);
      assert.equal(html.includes(TEXT.evolve.continueRound.channelStatus(
        TEXT.researchHistory.structure, "unavailable", 0,
      )), true);
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("does not submit the previous plan after a refresh read fails", async () => {
    setLanguage("zh-CN");
    let current = run({ status: "running", lastSeq: 3 });
    let gets = 0;
    let failNext = false;
    const posts: Array<{ commitId: string }> = [];
    const client = {
      request: async (path: string, init?: { body?: string }) => {
        if (path.endsWith("/round")) {
          gets += 1;
          if (failNext) throw new Error("temporary read failure");
          return planFor(current.lastSeq === 7 ? "c2" : "c1", current.lastSeq === 7 ? 2 : 1);
        }
        posts.push(JSON.parse(init!.body!) as { commitId: string });
        return { parentRunId: current.id, childRun: { id: "child-X" }, reused: ["A"], recomputed: [] };
      },
    };
    const render = () => (
      <EvolveContinuePanel client={client as never} run={current} onRunChanged={() => {}} onError={() => {}} />
    );
    let view!: ReactTestRenderer;
    await act(async () => { view = create(render()); });
    try {
      await flush();
      failNext = true;
      current = { ...current, status: "succeeded", lastSeq: 7 };
      await act(async () => { view.update(render()); });
      await flush();
      assert.equal(view.root.findAll((node) => node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue).length, 0);
      assert.equal(posts.length, 0);
      failNext = false;
      await act(async () => {
        view.root.findAll((node) => node.type === "button" && node.props.children === TEXT.evolve.continueRound.reload)[0]!.props.onClick();
      });
      await flush();
      await act(async () => {
        view.root.findAll((node) => node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
      });
      await flush();
      assert.equal(posts[0]?.commitId, "c2");
      assert.equal(gets >= 3, true);
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("does not show a late continue result after the round changes", async () => {
    setLanguage("zh-CN");
    let current = run({ lastSeq: 3 });
    let release: ((value: unknown) => void) | undefined;
    const pending = new Promise((resolve) => { release = resolve; });
    const posts: Array<{ commitId: string }> = [];
    const client = {
      request: async (path: string, init?: { body?: string }) => {
        if (path.endsWith("/round")) return planFor(current.lastSeq === 7 ? "c2" : "c1", current.lastSeq === 7 ? 2 : 1);
        posts.push(JSON.parse(init!.body!) as { commitId: string });
        if (posts.length === 1) return await pending;
        return { parentRunId: "run-1", childRun: { id: "child-new" }, reused: ["A"], recomputed: [] };
      },
    };
    const render = () => (
      <EvolveContinuePanel client={client as never} run={current} onRunChanged={() => {}} onError={() => {}} />
    );
    let view!: ReactTestRenderer;
    await act(async () => { view = create(render()); });
    try {
      await flush();
      await act(async () => {
        view.root.findAll((node) => node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
      });
      current = { ...current, lastSeq: 7 };
      await act(async () => { view.update(render()); });
      await flush();
      release!({ parentRunId: "run-1", childRun: { id: "child-old" }, reused: ["A"], recomputed: [] });
      await flush();
      assert.equal(JSON.stringify(view.toJSON()).includes("child-old"), false);
      await act(async () => {
        view.root.findAll((node) => node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
      });
      await flush();
      assert.equal(posts[1]?.commitId, "c2");
      assert.equal(JSON.stringify(view.toJSON()).includes("child-new"), true);
    } finally {
      await act(async () => view.unmount());
    }
  });
});

describe("V01 scope of evidence previews", () => {
  for (const mode of ["current", "off", "selection", "late", "reordered", "deleted", "closed", "pending-version"] as const) {
    it(mode, async () => {
      setLanguage("zh-CN");
      let finish!: (data: unknown) => void;
      const held = new Promise((resolve) => { finish = resolve; });
      const calls: string[] = [];
      const posts: Array<{ retrievalObject?: { versionId: string } }> = [];
      function answer(versionId: string) {
        const hits = mode === "closed" ? [] : [{
          caseId: `evidence-${versionId}`,
          channels: [],
          citations: [{ name: "example", version: 1, sha256: "sample" }],
        }];
        return {
          scopeId: "scope",
          object: { versionId },
          nativeVerified: false,
          hits,
          channels: [{
            channel: "sequence",
            status: mode === "closed" ? "closed" : "hits",
            hits,
            rejected: 0,
            ...(mode === "closed" ? { reason: "fixture disabled", called: false } : { called: true }),
          }],
        };
      }
      const client = {
        request: async (path: string, init?: { body?: string }) => {
          if (path.endsWith("/round")) return plan();
          if (path.endsWith("/artifacts")) return [{ id: "doc-a", logicalName: "one.txt" }, { id: "doc-b", logicalName: "two.txt" }];
          if (path.includes("/versions")) {
            if (path.includes("doc-b")) return held;
            return [{ id: "v-old", artifactId: "doc-a" }, { id: "v-new", artifactId: "doc-a" }];
          }
          if (path.endsWith("/research-history/query")) {
            const versionId = JSON.parse(init!.body!).object.versionId as string;
            calls.push(versionId);
            if (calls.length === 1 && ["late", "reordered"].includes(mode)) return held;
            return answer(versionId);
          }
          if (path.endsWith("/continue")) {
            posts.push(JSON.parse(init!.body!) as { retrievalObject?: { versionId: string } });
            return {
              parentRunId: "run-1",
              childRun: { id: "child-X" },
              reused: ["A"],
              recomputed: ["n3"],
              retrieval: {
                enabled: true, called: true, elapsedMs: 1, nativeVerified: false, source: "synthetic-adapter", channels: [], hits: [],
              },
            };
          }
          throw new Error(`Unexpected path ${path}`);
        },
      };
      let view!: ReactTestRenderer;
      await act(async () => {
        view = create(<EvolveContinuePanel client={client as never} run={run()} onRunChanged={() => {}} onError={() => {}} />);
      });
      const settle = async () => { await flush(); await flush(); await flush(); };
      const click = async (label: string) => {
        const button = view.root.findAll((node) => node.type === "button" && node.props.children === label && !node.props.disabled)[0];
        if (!button) return false;
        await act(async () => { button.props.onClick(); });
        await settle();
        return true;
      };
      const toggle = async (checked: boolean) => {
        const input = view.root.findAll((node) => node.type === "input" && node.props.type === "checkbox")[0]!;
        await act(async () => { input.props.onChange({ target: { checked } }); });
        await settle();
      };
      const choose = async (index: number, value: string) => {
        const select = view.root.findAll((node) => node.type === "select")[index]!;
        await act(async () => { select.props.onChange({ target: { value } }); });
        await settle();
      };
      const html = () => JSON.stringify(view.toJSON());
      const labels = TEXT.evolve.continueRound;
      try {
        await settle();
        await toggle(true);
        if (mode === "pending-version") {
          await choose(0, "doc-b");
          await click(labels.continue);
          assert.notEqual(posts[0]?.retrievalObject?.versionId, "v-new", "submitted doc-a version after selecting doc-b");
          return;
        }
        assert.ok(await click(labels.preview), "preview unavailable");
        assert.deepEqual(calls, ["v-new"]);
        if (mode === "closed") {
          assert.ok(html().includes("fixture disabled"));
          assert.ok(!html().includes(labels.channelCalled(TEXT.researchHistory.sequence, labels.calledYes, "closed", 0)), "closed channel marked as called");
          return;
        }
        if (mode !== "late" && mode !== "reordered") assert.ok(html().includes("evidence-v-new"), "baseline preview missing");
        if (mode === "current") return;
        if (mode === "off" || mode === "late") await toggle(false);
        if (mode === "selection" || mode === "reordered") await choose(1, "v-old");
        if (mode === "reordered") {
          assert.ok(await click(labels.preview));
          assert.ok(html().includes("evidence-v-old"), "new response absent");
        }
        if (mode === "late" || mode === "reordered") {
          await act(async () => { finish(answer("v-new")); });
          await settle();
        }
        if (mode === "deleted") {
          assert.ok(await click(labels.continue));
          assert.equal(posts.length, 1);
        }
        assert.ok(!html().includes("evidence-v-new"), `stale evidence remains for ${mode}`);
        if (mode === "reordered") assert.ok(html().includes("evidence-v-old"));
      } finally {
        await act(async () => view.unmount());
      }
    });
  }
});

describe("V01 evidence after a new round or a new receipt", () => {
  for (const mode of ["unchanged", "partial-removal", "new-round", "other-run", "late-error", "late-reply"] as const) {
    it(mode, async () => {
      setLanguage("zh-CN");
      let current = run({ status: "succeeded", lastSeq: 3 });
      let advanced = false;
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const errors: string[] = [];
      let submitted = 0;
      let plans = 0;
      const retained = { caseId: "still-current", channels: [], citations: [{ name: "kept.txt", version: 2, sha256: "hash-keep" }] };
      const old = { caseId: "removed-evidence", channels: [], citations: [{ name: "obsolete.txt", version: 1, sha256: "hash-remove" }] };
      const client = {
        request: async (path: string, init?: { body?: string }) => {
          if (path.endsWith("/round")) {
            plans += 1;
            const next = plan();
            if (advanced) next.lastRound = { ...next.lastRound!, commitId: "c2", engineRound: 2 };
            return next;
          }
          if (path.endsWith("/artifacts")) return [{ id: "one", logicalName: "sample.txt" }];
          if (path.includes("/versions")) return [{ id: "v1", artifactId: "one" }];
          if (path.endsWith("/research-history/query")) {
            if (mode.startsWith("late-")) await held;
            if (mode === "late-error") throw new Error("previous round query failed");
            return { object: { versionId: "v1" }, scopeId: "scope", channels: [], hits: [old, retained], nativeVerified: false };
          }
          if (path.endsWith("/continue")) {
            if (!init?.body) {
              return {
                parentRunId: current.id,
                requestId: "desktop-run-1-c1",
                childRun: { id: "child-X", sessionId: current.sessionId, resumedFromRunId: current.id },
                reused: ["A"],
                recomputed: ["n3"],
                retrieval: {
                  enabled: true, called: true, elapsedMs: 1, nativeVerified: false, source: "synthetic-adapter", channels: [], hits: [retained],
                },
              };
            }
            submitted += 1;
            const body = JSON.parse(init.body) as { retrievalObject: { versionId: string }; requestId: string };
            assert.equal(body.retrievalObject.versionId, "v1");
            return {
              parentRunId: current.id,
              requestId: body.requestId,
              childRun: { id: "child-X", sessionId: current.sessionId, resumedFromRunId: current.id },
              reused: ["A"],
              recomputed: ["n3"],
              retrieval: {
                enabled: true, called: true, elapsedMs: 1, nativeVerified: false, source: "synthetic-adapter", channels: [], hits: [retained],
              },
            };
          }
          throw new Error(path);
        },
      };
      let view!: ReactTestRenderer;
      const render = () => (
        <EvolveContinuePanel client={client as never} run={current} onRunChanged={() => {}} onError={(err) => errors.push(String(err))} />
      );
      const settle = async () => { await flush(); await flush(); await flush(); };
      const html = () => JSON.stringify(view.toJSON());
      const click = async (label: string) => {
        const button = view.root.findAll((node) => node.type === "button" && node.props.children === label && !node.props.disabled)[0];
        assert.ok(button, `missing ${label}`);
        await act(async () => { button.props.onClick(); });
        await settle();
      };
      await act(async () => { view = create(render()); });
      try {
        await settle();
        await act(async () => {
          view.root.findAll((node) => node.type === "input" && node.props.type === "checkbox")[0]!.props.onChange({ target: { checked: true } });
        });
        await settle();
        await click(TEXT.evolve.continueRound.preview);
        if (!mode.startsWith("late-")) assert.ok(html().includes("removed-evidence"));
        if (mode === "unchanged") return;
        if (mode === "partial-removal") {
          await click(TEXT.evolve.continueRound.continue);
          assert.equal(submitted, 1);
          assert.ok(html().includes("still-current"));
        } else {
          advanced = mode !== "other-run";
          current = { ...current, lastSeq: 8, ...(mode === "other-run" ? { id: "other-run" } : {}) };
          await act(async () => { view.update(render()); });
          await settle();
          assert.equal(plans, 2);
          if (mode.startsWith("late-")) {
            await act(async () => { release(); });
            await settle();
          }
        }
        assert.equal(errors.length, 0, "old error surfaced after round changed");
        assert.ok(!html().includes(TEXT.evolve.continueRound.previewFailed));
        assert.ok(!html().includes("removed-evidence"), `expired row still visible after ${mode}`);
        assert.ok(!html().includes("hash-remove"));
      } finally {
        await act(async () => view.unmount());
      }
    });
  }
});

describe("V01 revalidation while the continue receipt is in flight", () => {
  for (const mode of ["ordinary", "refresh-success", "refresh-failure", "receipt-first", "next-round", "after-unmount", "late-preview"] as const) {
    it(mode, async () => {
      setLanguage("zh-CN");
      let current = run({ status: "succeeded", lastSeq: 3 });
      let release!: () => void;
      let unmounted = false;
      const hold = new Promise<void>((resolve) => { release = resolve; });
      const errors: string[] = [];
      let submits = 0;
      let updates = 0;
      let reads = 0;
      const posts: Array<{ requestId: string }> = [];
      const kept = { caseId: "kept-row", channels: [], citations: [] };
      const expired = { caseId: "revoked-row", channels: [], citations: [] };
      const api = {
        request: async (path: string, init?: { body?: string }) => {
          if (path.endsWith("/round")) {
            reads += 1;
            const snapshot = plan();
            if (mode === "next-round" && reads > 1) snapshot.lastRound = { ...snapshot.lastRound!, commitId: "c2", engineRound: 2 };
            return snapshot;
          }
          if (path.endsWith("/artifacts")) return [{ id: "one", logicalName: "input.txt" }];
          if (path.includes("/versions")) return [{ id: "v1", artifactId: "one" }];
          if (path.endsWith("/research-history/query")) {
            if (mode === "late-preview") await hold;
            return { object: { versionId: "v1" }, scopeId: "scope", channels: [], hits: [expired, kept], nativeVerified: false };
          }
          if (path.endsWith("/continue")) {
            if (!init?.body) {
              return {
                parentRunId: "run-1",
                requestId: posts[0]?.requestId ?? "desktop-run-1-c1",
                childRun: { id: "one-child", sessionId: "session-1", resumedFromRunId: "run-1" },
                reused: ["A", "B"], recomputed: ["C"],
                retrieval: { enabled: true, called: true, nativeVerified: false, channels: [], hits: [kept] },
              };
            }
            submits += 1;
            posts.push(JSON.parse(init.body) as { requestId: string });
            assert.equal(JSON.parse(init.body).commitId, "c1");
            if (mode !== "late-preview") await hold;
            if (mode === "refresh-failure") throw new Error("receipt unavailable");
            return {
              parentRunId: "run-1",
              requestId: posts[posts.length - 1]!.requestId,
              childRun: { id: "one-child", sessionId: "session-1", resumedFromRunId: "run-1" },
              reused: ["A", "B"], recomputed: ["C"],
              retrieval: { enabled: true, called: true, nativeVerified: false, channels: [], hits: [kept] },
            };
          }
          throw new Error(path);
        },
      };
      let view!: ReactTestRenderer;
      const render = () => (
        <EvolveContinuePanel key={current.id} client={api as never} run={current} onRunChanged={() => { updates += 1; }} onError={(message) => errors.push(message)} />
      );
      const content = () => JSON.stringify(view.toJSON());
      const settle = async () => { await flush(); await flush(); };
      const click = async (label: string) => {
        const button = view.root.findAll((node) => node.type === "button" && node.props.children === label && !node.props.disabled)[0];
        assert.ok(button, label);
        await act(async () => { button.props.onClick(); });
        await settle();
      };
      await act(async () => { view = create(render()); });
      try {
        await settle();
        await act(async () => {
          view.root.findAll((node) => node.type === "input" && node.props.type === "checkbox")[0]!.props.onChange({ target: { checked: true } });
        });
        await settle();
        await click(TEXT.evolve.continueRound.preview);
        if (mode !== "late-preview") assert.ok(content().includes("revoked-row"));
        await click(TEXT.evolve.continueRound.continue);
        assert.equal(submits, 1);
        if (mode === "after-unmount") {
          await act(async () => view.unmount());
          unmounted = true;
        }
        if (mode === "receipt-first") {
          await act(async () => { release(); });
          await settle();
        }
        if (mode.startsWith("refresh") || mode === "next-round" || mode === "receipt-first") {
          current = { ...current, lastSeq: 4 };
          await act(async () => { view.update(render()); });
          await settle();
          assert.equal(reads, 2);
        }
        if (mode !== "receipt-first") {
          await act(async () => { release(); });
          await settle();
        }
        const html = unmounted ? "" : content();
        if (mode === "after-unmount" || mode === "next-round") {
          assert.equal(updates, 0, "expired success callback");
          assert.equal(errors.length, 0);
          assert.ok(!html.includes("one-child") && !html.includes("revoked-row"));
        } else if (mode === "refresh-failure") {
          assert.ok(html.includes(TEXT.evolve.continueRound.retry), "same-round error lost during refresh");
          assert.equal(errors.length, 1);
        } else {
          assert.ok(!html.includes("revoked-row"), "revoked row remains after continue reply");
          assert.ok(html.includes("one-child") && html.includes("kept-row"), "same-round receipt lost");
          assert.equal(updates, 1);
        }
      } finally {
        if (!unmounted) await act(async () => view.unmount());
      }
    });
  }
});

describe("the continue panel on a child run", () => {
  it("shows the verified receipt for the current child and drops revoked citations", async () => {
    setLanguage("zh-CN");
    const child = run({
      id: "run-2",
      sessionId: "session-1",
      resumedFromRunId: "run-1",
      lastSeq: 6,
    });
    const receipt = {
      parentRunId: "run-1",
      parentEngineRound: 1,
      parentCommitId: "c1",
      childRun: child,
      reused: ["A", "B"],
      recomputed: ["n3"],
      requestId: "desktop-run-1-c1",
      retrieval: {
        enabled: true,
        called: true,
        elapsedMs: 4,
        nativeVerified: false,
        source: "synthetic-adapter" as const,
        channels: [{ channel: "sequence" as const, called: true, status: "hits", hits: 1 }],
        hits: [{
          caseId: "case-kept",
          citations: [{ name: "seq.fa", version: 1, sha256: "hash-kept", versionId: "ver-1" }],
          channels: [{ channel: "sequence" as const, basis: { metric: "bits", value: 42, unit: "bit" } }],
        }],
      },
    };
    const childPlan: EvolveContinuePlan = {
      ...plan(),
      runId: "run-2",
      parentRunId: "run-1",
      canContinue: true,
      lastRound: { engineRound: 2, commitId: "c2", items: plan().lastRound!.items },
    };
    let revoked = false;
    let failRefresh = false;
    const queries: string[] = [];
    const receiptReads = [deferred<void>(), deferred<void>(), deferred<void>()];
    let receiptRead = 0;
    const client = {
      request: async (path: string) => {
        if (path.endsWith("/round")) return childPlan;
        if (path.endsWith("/continue")) {
          const index = receiptRead;
          receiptRead += 1;
          try {
            if (failRefresh) throw new Error("receipt unavailable");
            if (!revoked) return receipt;
            return {
              ...receipt,
              retrieval: {
                ...receipt.retrieval,
                channels: [{ channel: "sequence" as const, called: true, status: "hits", hits: 0 }],
                hits: [],
              },
            };
          } finally {
            receiptReads[index]?.resolve();
          }
        }
        if (path.includes("/research-history/query")) {
          queries.push(path);
          throw new Error("child receipt must not re-query the first citation");
        }
        if (path.includes("/artifacts/") && path.endsWith("/versions")) return [];
        if (path.endsWith("/artifacts")) return [];
        throw new Error(`unexpected ${path}`);
      },
    };
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<EvolveContinuePanel
        client={client as never}
        onError={() => {}}
        onRunChanged={() => {}}
        run={child}
      />);
    });
    try {
      await actWait(receiptReads[0]!.promise, "child receipt did not load");
      const panel = view.root.findAll((node) => String(node.props.className).includes("evolve-continue"))[0];
      assert.ok(panel, "continue panel missing");
      const result = panel!.findAll((node) => node.props.className === "evolve-continue-result")[0];
      assert.ok(result, "child run is missing the continue receipt");
      const receiptText = textOf(result);
      assert.ok(receiptText.includes(TEXT.evolve.continueRound.reused("A, B")));
      assert.ok(receiptText.includes(TEXT.evolve.continueRound.recomputed("n3")));
      assert.ok(receiptText.includes("seq.fa"));
      assert.ok(receiptText.includes("hash-kept"));
      assert.deepEqual(queries, []);
      revoked = true;
      await act(async () => {
        view.update(<EvolveContinuePanel
          client={client as never}
          onError={() => {}}
          onRunChanged={() => {}}
          run={{ ...child, lastSeq: 7 }}
        />);
      });
      await actWait(receiptReads[1]!.promise, "revoked child receipt did not reload");
      const after = view.root.findAll((node) => node.props.className === "evolve-continue-result")[0];
      const afterText = textOf(after);
      assert.equal(afterText.includes("hash-kept"), false, "revoked citation remained on the child receipt");
      assert.equal(afterText.includes("case-kept"), false);
      failRefresh = true;
      revoked = false;
      await act(async () => {
        view.update(<EvolveContinuePanel
          client={client as never}
          onError={() => {}}
          onRunChanged={() => {}}
          run={{ ...child, lastSeq: 8 }}
        />);
      });
      await actWait(receiptReads[2]!.promise, "failed child receipt refresh did not finish");
      const failed = view.root.findAll((node) => node.props.className === "evolve-continue-result")[0];
      assert.equal(textOf(failed).includes("hash-kept"), false, "refresh failure kept an old citation");
      assert.deepEqual(queries, []);
    } finally {
      await act(async () => view.unmount());
    }
  });
});

describe("V01 child receipt writeback order and stale citations", () => {
  const child = run({
    id: "run-2",
    sessionId: "session-1",
    resumedFromRunId: "run-1",
    lastSeq: 6,
  });
  const childPlan: EvolveContinuePlan = {
    ...plan(),
    runId: "run-2",
    parentRunId: "run-1",
    canContinue: true,
    lastRound: { engineRound: 2, commitId: "c2", items: plan().lastRound!.items },
  };
  const oldReceipt = {
    parentRunId: "run-1",
    childRun: child,
    reused: ["A", "B"],
    recomputed: ["n3"],
    requestId: "q1",
    retrieval: {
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
    },
  };
  const latestReceipt = {
    parentRunId: "run-2",
    childRun: { ...child, id: "run-3", resumedFromRunId: "run-2" },
    reused: ["A", "B", "n3"],
    recomputed: ["n4"],
    requestId: "q2",
    retrieval: { enabled: false, called: false, hits: [], channels: [] },
  };

  function resultText(view: ReactTestRenderer): string {
    return textOf(view.root.findAll((node) => node.props.className === "evolve-continue-result")[0]);
  }

  for (const mode of ["late-read", "late-failure"] as const) {
    it(`keeps the newer continue receipt after a ${mode}`, async () => {
      setLanguage("zh-CN");
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const planReady = deferred<void>();
      const receiptStarted = deferred<void>();
      const receiptFinished = deferred<void>();
      const posted = deferred<void>();
      let gets = 0;
      let posts = 0;
      const client = {
        request: async (path: string, init?: { method?: string; body?: string }) => {
          if (path.endsWith("/round")) {
            planReady.resolve();
            return childPlan;
          }
          if (path.endsWith("/continue")) {
            if (init?.method === "POST") {
              posts += 1;
              const body = JSON.parse(init.body!) as { requestId: string };
              posted.resolve();
              return { ...latestReceipt, requestId: body.requestId };
            }
            gets += 1;
            receiptStarted.resolve();
            try {
              await held;
              if (mode === "late-failure") throw new Error("delayed GET failed");
              return oldReceipt;
            } finally {
              receiptFinished.resolve();
            }
          }
          if (path.endsWith("/artifacts")) return [];
          throw new Error(`unexpected ${path}`);
        },
      };
      let view!: ReactTestRenderer;
      await act(async () => {
        view = create(<EvolveContinuePanel
          client={client as never}
          onError={() => {}}
          onRunChanged={() => {}}
          run={child}
        />);
      });
      try {
        await actWait(planReady.promise, `${mode} plan did not load`);
        await actWait(receiptStarted.promise, `${mode} receipt GET did not start`);
        assert.equal(gets, 1);
        await act(async () => {
          view.root.findAll((node) =>
            node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
        });
        await actWait(posted.promise, `${mode} continue POST did not finish`);
        assert.equal(posts, 1);
        const postedView = resultText(view);
        assert.ok(postedView.includes("run-3") && postedView.includes("n4"), `${mode} continue receipt was not rendered before the late GET finished`);
        await act(async () => { release(); });
        await actWait(receiptFinished.promise, `${mode} late receipt GET did not finish`);
        const after = resultText(view);
        assert.ok(after.includes("run-3") && after.includes("n4"), `${mode} overwrote the newer POST result`);
        assert.equal(after.includes("old-hash"), false, `${mode} restored an expired citation`);
        assert.equal(after.includes("run-2") && after.includes("n3") && !after.includes("n4"), false);
      } finally {
        release();
        await act(async () => view.unmount());
      }
    });
  }

  for (const language of ["zh-CN", "en"] as const) {
    for (const fault of ["receipt", "plan"] as const) {
      it(`V01-recheck-fault drops stale calls and elapsed time after a failed ${fault} GET (${language})`, async () => {
        setLanguage(language);
        const text = TEXT.evolve.continueRound;
        const seq = TEXT.researchHistory.sequence;
        const stub = new StubClient().reply(childPlan).reply(oldReceipt);
        if (fault === "receipt") stub.reply(childPlan);
        stub.fail(new Error(`injected ${fault} read failure`));
        const watched = watchStub(stub);
        let view!: ReactTestRenderer;
        const facts = () => {
          const result = resultText(view);
          const channel = view.root.findAll((node) => node.props.className === "evolve-continue-retrieval")[0]
            ?.findAllByType("p").map(textOf).find((line) => line.startsWith(seq)) ?? "";
          return {
            execution: result.includes(text.recomputed("n3")) && result.includes(text.child(child.id)),
            citation: result.includes("old-hash") || result.includes("case-old"),
            elapsed: result.includes(language === "zh-CN" ? "本次请求的历史查询用时 1 毫秒" : "History query time for this request · 1 ms"),
            called: channel.includes(language === "zh-CN" ? "已调用" : "called"),
            status: [0, 1].some((hits) => [
              language === "zh-CN" ? `序列通道状态 hits，已核验命中 ${hits}` : `Sequence channel status hits, verified hits ${hits}`,
              language === "zh-CN" ? `序列通道已调用，状态 hits，已核验命中 ${hits}` : `Sequence channel called, status hits, verified hits ${hits}`,
              language === "zh-CN" ? `序列通道未调用，状态 hits，已核验命中 ${hits}` : `Sequence channel not called, status hits, verified hits ${hits}`,
            ].some((label) => channel.includes(label))),
          };
        };
        const roundPath = `/api/evolve/runs/${child.id}/round`;
        const receiptPath = `/api/evolve/runs/${child.id}/continue`;
        await act(async () => {
          view = create(<EvolveContinuePanel
            client={watched.client as never} run={child} onError={() => {}} onRunChanged={assert.fail}
          />);
        });
        try {
          await actWait(watched.reads.wait(2), `${language} ${fault} initial receipt did not load`);
          assert.deepEqual(facts(), { execution: true, citation: true, elapsed: true, called: true, status: true });
          assert.ok(resultText(view).includes(
            language === "zh-CN" ? "序列通道已调用，状态 hits，已核验命中 1" : "Sequence channel called, status hits, verified hits 1",
          ));
          const recheck = view.root.findAll((node) =>
            node.type === "button" && node.props.children === text.recheckCitations)[0];
          assert.ok(recheck && !recheck.props.disabled);
          await act(async () => { recheck.props.onClick(); });
          await actWait(watched.reads.wait(fault === "receipt" ? 4 : 3), `${language} ${fault} failed recheck did not finish`);
          const paths = [roundPath, receiptPath, roundPath];
          if (fault === "receipt") paths.push(receiptPath);
          assert.deepEqual(stub.calls.map((call) => call.path), paths);
          assert.ok(stub.calls.every((call) => (call.init.method ?? "GET") === "GET"));
          if (fault === "plan") assert.ok(JSON.stringify(view.toJSON()).includes(text.readFailed));
          assert.deepEqual(facts(), { execution: true, citation: false, elapsed: false, called: false, status: false });
          const recovered = {
            ...oldReceipt,
            retrieval: {
              ...oldReceipt.retrieval,
              elapsedMs: 9,
              channels: [{ channel: "sequence" as const, called: true, status: "hits", hits: 0 }],
              hits: [],
            },
          };
          stub.reply(childPlan).reply(recovered);
          if (fault === "plan") {
            const reload = view.root.findAll((node) =>
              node.type === "button" && node.props.children === text.reload)[0];
            assert.ok(reload && !reload.props.disabled);
            await act(async () => { reload.props.onClick(); });
          } else {
            await act(async () => { recheck.props.onClick(); });
          }
          await actWait(
            watched.reads.wait(fault === "receipt" ? 6 : 5),
            `${language} ${fault} recovery receipt did not load`,
          );
          const latest = resultText(view);
          assert.equal(latest.includes(text.recomputed("n3")) && latest.includes(text.child(child.id)), true);
          assert.equal(latest.includes("old-hash"), false, `${language} ${fault} recovery kept an expired citation`);
          assert.equal(latest.includes(language === "zh-CN" ? "本次请求的历史查询用时 9 毫秒" : "History query time for this request · 9 ms"), true);
          assert.equal(latest.includes(language === "zh-CN" ? "本次请求的历史查询用时 1 毫秒" : "History query time for this request · 1 ms"), false);
          assert.ok(latest.includes(
            language === "zh-CN" ? "序列通道已调用，状态 hits，已核验命中 0" : "Sequence channel called, status hits, verified hits 0",
          ));
        } finally {
          await act(async () => view.unmount());
        }
      });
    }
  }

  for (const completion of ["fresh", "failed"] as const) {
    it(`V01-recheck-inflight hides unverified POST facts while child GET is pending (${completion})`, async () => {
      setLanguage("zh-CN");
      const text = TEXT.evolve.continueRound;
      const seq = TEXT.researchHistory.sequence;
      const postStarted = deferred<void>();
      const allowPost = deferred<void>();
      const readStarted = deferred<void>();
      const allowRead = deferred<void>();
      const readFinished = deferred<void>();
      const plans = counted();
      const artifacts = counted();
      const versions = counted();
      const calls: string[] = [];
      const errors: string[] = [];
      let changes = 0;
      const posted = {
        ...oldReceipt, requestId: "desktop-run-1-c1", parentEngineRound: 1, parentCommitId: "c1",
        retrieval: {
          ...oldReceipt.retrieval, elapsedMs: 37,
          channels: [{ ...oldReceipt.retrieval.channels[0]!, callCount: 2 },
            { channel: "structure", called: true, status: "unavailable", hits: 0, reason: "post-only-error" }],
        },
      };
      const client = {
        request: async (path: string, init?: RequestInit) => {
          calls.push((init?.method ?? "GET") + " " + path);
          if (path.endsWith("/round")) {
            try { return plan(); } finally { plans.done(); }
          }
          if (path.endsWith("/artifacts")) {
            try { return [{ id: "one", logicalName: "input.txt" }]; } finally { artifacts.done(); }
          }
          if (path.endsWith("/versions")) {
            try { return [{ id: "v1", artifactId: "one" }]; } finally { versions.done(); }
          }
          if (path === "/api/evolve/runs/run-1/continue" && init?.method === "POST") {
            const body = JSON.parse(String(init.body));
            assert.equal(body.requestId, posted.requestId);
            assert.equal(body.retrievalEnabled, true);
            assert.equal(body.retrievalObject?.versionId, "v1");
            postStarted.resolve();
            await allowPost.promise;
            return posted;
          }
          if (path === "/api/evolve/runs/run-2/continue" && (init?.method ?? "GET") === "GET") {
            readStarted.resolve();
            try {
              await allowRead.promise;
              if (completion === "failed") throw new Error("injected child receipt failure");
              return {
                ...posted, retrieval: {
                  ...posted.retrieval, elapsedMs: 9, hits: [],
                  channels: [{ channel: "sequence", called: true, callCount: 1, status: "empty", hits: 0 }],
                },
              };
            } finally {
              readFinished.resolve();
            }
          }
          throw new Error("Unexpected request " + path);
        },
      };
      let view!: ReactTestRenderer;
      const click = (label: string) => act(async () => {
        const button = view.root.findAll((node) => node.type === "button" && node.props.children === label)[0];
        assert.ok(button && !button.props.disabled, label);
        button.props.onClick();
      });
      const postFacts = () => {
        const rendered = resultText(view);
        return {
          execution: rendered.includes(text.child(child.id)) && rendered.includes(text.recomputed("n3")),
          citation: rendered.includes("case-old") || rendered.includes("old-hash"),
          elapsed: rendered.includes("历史查询用时 37 毫秒"),
          count: rendered.includes("本次请求调用 2 次"),
          called: rendered.includes(seq + "已调用"),
          status: rendered.includes("状态 hits") || rendered.includes("unavailable"),
          reason: rendered.includes("post-only-error"),
        };
      };
      await act(async () => {
        view = create(<EvolveContinuePanel client={client as never} run={run()}
          onError={(message) => errors.push(message)} onRunChanged={() => { changes += 1; }} />);
      });
      try {
        await actWait(plans.wait(1), `${completion} parent plan did not load`);
        await act(async () => {
          view.root.findByType("input").props.onChange({ target: { checked: true } });
        });
        await actWait(artifacts.wait(1), `${completion} artifacts did not load`);
        await actWait(versions.wait(1), `${completion} versions did not load`);
        await click(text.continue);
        await actWait(postStarted.promise, "the parent POST did not start");
        await click(text.recheckCitations);
        await actWait(plans.wait(2), `${completion} recheck plan did not reload`);
        assert.equal(calls.filter((c) => c.endsWith("/round")).length, 2);
        assert.equal(changes, 0);
        await act(async () => { allowPost.resolve(); });
        await actWait(readStarted.promise, "the posted child receipt was not requested");
        assert.equal(changes, 1);
        const waiting = postFacts();
        assert.equal(waiting.execution, true, "pending child GET dropped execution facts");
        assert.deepEqual(waiting, {
          execution: true, citation: false, elapsed: false, count: false, called: false, status: false, reason: false,
        }, "while the child GET is pending only execution facts are trustworthy");
        await act(async () => { allowRead.resolve(); });
        await actWait(readFinished.promise, `${completion} child GET did not finish`);
        assert.equal(calls.filter((c) => c.startsWith("POST ")).length, 1);
        assert.equal(calls.filter((c) => c === "GET /api/evolve/runs/run-2/continue").length, 1);
        assert.equal(changes, 1);
        assert.deepEqual(errors, []);
        const final = resultText(view);
        assert.ok(final.includes(text.child(child.id)) && final.includes(text.recomputed("n3")));
        assert.ok(!final.includes("old-hash") && !final.includes("post-only-error") && !final.includes("历史查询用时 37 毫秒"));
        assert.equal(final.includes("历史查询用时 9 毫秒"), completion === "fresh");
        assert.ok(!final.includes("本次请求调用 2 次"));
        assert.equal(final.includes("本次请求调用 1 次"), completion === "fresh");
        assert.equal(final.includes("序列通道已调用，状态 empty，已核验命中 0"), completion === "fresh");
      } finally {
        allowPost.resolve();
        allowRead.resolve();
        await act(async () => view.unmount());
      }
    });
  }

  it("clears expired citations when the round read fails and rechecks after recovery", async () => {
    setLanguage("zh-CN");
    let current = child;
    let failPlan = false;
    let recovered = false;
    let gets = 0;
    const plans = counted();
    const receipts = counted();
    const client = {
      request: async (path: string) => {
        if (path.endsWith("/round")) {
          try {
            if (failPlan) throw new Error("round read failed");
            return childPlan;
          } finally {
            plans.done();
          }
        }
        if (path.endsWith("/continue")) {
          gets += 1;
          try {
            if (!recovered) return oldReceipt;
            return {
              ...oldReceipt,
              retrieval: {
                ...oldReceipt.retrieval,
                channels: [{ channel: "sequence" as const, called: true, status: "hits", hits: 0 }],
                hits: [],
              },
            };
          } finally {
            receipts.done();
          }
        }
        if (path.endsWith("/artifacts")) return [];
        throw new Error(`unexpected ${path}`);
      },
    };
    const render = () => (
      <EvolveContinuePanel client={client as never} onError={() => {}} onRunChanged={() => {}} run={current} />
    );
    let view!: ReactTestRenderer;
    await act(async () => { view = create(render()); });
    try {
      await actWait(receipts.wait(1), "recovery initial receipt did not load");
      assert.equal(resultText(view).includes("old-hash"), true, "recovery started before the original citation was shown");
      failPlan = true;
      current = { ...child, lastSeq: 7 };
      await act(async () => { view.update(render()); });
      await actWait(plans.wait(2), "recovery failed plan read did not finish");
      const failed = resultText(view);
      assert.equal(failed.includes("old-hash"), false, "plan failure kept an expired citation");
      assert.ok(failed.includes(TEXT.evolve.continueRound.recomputed("n3")), "plan failure dropped still-confirmable counts");
      assert.ok(JSON.stringify(view.toJSON()).includes(TEXT.evolve.continueRound.reload));
      failPlan = false;
      recovered = true;
      await act(async () => {
        view.root.findAll((node) =>
          node.type === "button" && node.props.children === TEXT.evolve.continueRound.reload)[0]!.props.onClick();
      });
      await actWait(receipts.wait(2), "recovery receipt recheck did not finish");
      assert.equal(gets >= 2, true);
      assert.equal(resultText(view).includes("old-hash"), false, "recovery skipped receipt recheck");
      assert.ok(resultText(view).includes(TEXT.evolve.continueRound.recomputed("n3")));
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("does not keep past citations after a session switch or the next round", async () => {
    setLanguage("zh-CN");
    let current = child;
    let nextRound = false;
    let revoked = false;
    const plans = counted();
    const receipts = counted();
    const posted = deferred<void>();
    const client = {
        request: async (path: string, init?: { method?: string; body?: string }) => {
          if (path.endsWith("/round")) {
            try {
              if (!nextRound) return childPlan;
              return { ...childPlan, lastRound: { ...childPlan.lastRound!, commitId: "c3", engineRound: 3 } };
            } finally {
              plans.done();
            }
          }
        if (path.endsWith("/continue")) {
          if (init?.method === "POST") {
            const body = JSON.parse(init.body!) as { requestId: string };
            posted.resolve();
            return { ...latestReceipt, requestId: body.requestId };
          }
          try {
            if (!revoked) return oldReceipt;
            return {
              ...oldReceipt,
              retrieval: {
                ...oldReceipt.retrieval,
                channels: [{ channel: "sequence" as const, called: true, status: "hits", hits: 0 }],
                hits: [],
              },
            };
          } finally {
            receipts.done();
          }
        }
        if (path.endsWith("/artifacts")) return [];
        throw new Error(`unexpected ${path}`);
      },
    };
    const render = () => (
      <EvolveContinuePanel client={client as never} onError={() => {}} onRunChanged={() => {}} run={current} />
    );
    let view!: ReactTestRenderer;
    await act(async () => { view = create(render()); });
    try {
      await actWait(receipts.wait(1), "session-switch initial receipt did not load");
      assert.equal(resultText(view).includes("old-hash"), true, "session switch started before the original citation was shown");
      current = { ...child, sessionId: "session-2" };
      await act(async () => { view.update(render()); });
      await actWait(receipts.wait(2), "session-switch receipt did not reload");
      assert.equal(JSON.stringify(view.toJSON()).includes("old-hash"), false, "session switch kept a past citation");
      current = child;
      await act(async () => { view.update(render()); });
      await actWait(receipts.wait(3), "session-switch original receipt did not return");
      assert.equal(resultText(view).includes("old-hash"), true);
      await act(async () => {
        view.root.findAll((node) =>
          node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
      });
      await actWait(posted.promise, "session-switch continue POST did not finish");
      assert.equal(resultText(view).includes("run-3"), true);
      nextRound = true;
      revoked = true;
      current = { ...child, lastSeq: 8 };
      await act(async () => { view.update(render()); });
      await actWait(plans.wait(4), "next-round plan did not reload");
      await act(async () => { await Promise.resolve(); });
      const after = JSON.stringify(view.toJSON());
      assert.equal(after.includes("old-hash"), false, "next round kept a past citation");
      assert.equal(after.includes("run-3"), false, "next round kept the previous continue receipt");
    } finally {
      await act(async () => view.unmount());
    }
  });
});

describe("V01 posted receipt recheck after the same round refreshes", () => {
  const item = plan().lastRound!.items;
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

  function resultText(view: ReactTestRenderer): string {
    return textOf(view.root.findAll((node) => node.props.className === "evolve-continue-result")[0]);
  }

  for (const origin of ["root", "child"] as const) {
    for (const mode of ["revoked", "wrong-session", "wrong-child", "fresh"] as const) {
      it(`${origin} ${mode}`, async () => {
        setLanguage("zh-CN");
        const current = run({
          id: "run-2",
          sessionId: "session-1",
          lastSeq: 6,
          ...(origin === "child" ? { resumedFromRunId: "run-1" } : {}),
        });
        const currentPlan: EvolveContinuePlan = {
          ...plan(),
          runId: "run-2",
          parentRunId: origin === "child" ? "run-1" : null,
          lastRound: { engineRound: 2, commitId: "c2", items: item },
        };
        const originReceipt = {
          parentRunId: "run-1",
          childRun: current,
          reused: ["A", "B"],
          recomputed: ["n3"],
          requestId: "q1",
          retrieval: { ...retrieval, hits: [] },
        };
        let requestId = "";
        let posts = 0;
        let gets = 0;
        const reads: string[] = [];
        const plans = counted();
        const artifacts = counted();
        const versions = counted();
        const receipts = counted();
        const postedDone = deferred<void>();
        const posted = {
          parentRunId: "run-2",
          childRun: { ...current, id: "run-3", resumedFromRunId: "run-2" },
          reused: ["A", "B", "n3"],
          recomputed: ["n4"],
          requestId: "q2",
          retrieval,
        };
        const client = {
          request: async (path: string, init?: { method?: string; body?: string }) => {
            if (path.endsWith("/round")) {
              try { return currentPlan; } finally { plans.done(); }
            }
            if (path.endsWith("/artifacts")) {
              try { return [{ id: "one", logicalName: "input.txt" }]; } finally { artifacts.done(); }
            }
            if (path.endsWith("/versions")) {
              try { return [{ id: "e-v1", artifactId: "one" }]; } finally { versions.done(); }
            }
            if (path.endsWith("/continue")) {
              if (init?.method === "POST") {
                const body = JSON.parse(init.body!) as { requestId: string; retrievalEnabled?: boolean };
                assert.equal(body.retrievalEnabled, true);
                posts += 1;
                requestId = body.requestId;
                postedDone.resolve();
                return { ...posted, requestId };
              }
              gets += 1;
              reads.push(path.split("/").at(-2) ?? "");
              try {
                if (!posts) return originReceipt;
                if (mode === "wrong-session") {
                  return {
                    ...posted,
                    requestId,
                    childRun: { ...posted.childRun, sessionId: "session-elsewhere" },
                    retrieval: {
                      ...retrieval,
                      hits: [{ caseId: "foreign-row", channels: [], citations: [{ name: "different.csv", version: 3, sha256: "other-hash", versionId: "v-other" }] }],
                    },
                  };
                }
                if (mode === "wrong-child") {
                  return {
                    ...posted,
                    requestId,
                    childRun: { ...posted.childRun, id: "different-child" },
                    retrieval: {
                      ...retrieval,
                      hits: [{ caseId: "foreign-row", channels: [], citations: [{ name: "different.csv", version: 3, sha256: "other-hash", versionId: "v-other" }] }],
                    },
                  };
                }
                if (mode === "fresh") return { ...posted, requestId };
                return { ...posted, requestId, retrieval: { ...retrieval, hits: [], channels: [] } };
              } finally {
                receipts.done();
              }
            }
            throw new Error(`unexpected ${path}`);
          },
        };
        let view!: ReactTestRenderer;
        const render = (seq: number) => (
          <EvolveContinuePanel client={client as never} run={{ ...current, lastSeq: seq }} onRunChanged={() => {}} onError={() => {}} />
        );
        await act(async () => { view = create(render(6)); });
        try {
          await actWait(plans.wait(1), `${origin} ${mode} plan did not load`);
          await act(async () => {
            view.root.findAll((node) => node.type === "input" && node.props.type === "checkbox")[0]!
              .props.onChange({ target: { checked: true } });
          });
          await actWait(artifacts.wait(1), `${origin} ${mode} artifacts did not load`);
          await actWait(versions.wait(1), `${origin} ${mode} versions did not load`);
          await act(async () => {
            view.root.findAll((node) =>
              node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
          });
          await actWait(postedDone.promise, `${origin} ${mode} continue POST did not finish`);
          assert.equal(resultText(view).includes("old-hash") && resultText(view).includes("run-3"), true);
          assert.equal(posts, 1);
          const getsBeforeRefresh = gets;
          await act(async () => { view.update(render(7)); });
          await actWait(receipts.wait(getsBeforeRefresh + 1), `${origin} ${mode} posted receipt recheck did not finish`);
          const after = resultText(view);
          assert.equal(posts, 1, "refresh submitted continue again");
          assert.ok(reads.includes("run-3"), "refresh did not recheck the posted child receipt");
          assert.equal(after.includes("other-hash"), false, `${origin} ${mode} showed foreign evidence`);
          if (mode === "fresh") {
            assert.ok(after.includes("old-hash"), "fresh receipt dropped still-valid evidence");
          } else {
            assert.equal(after.includes("old-hash"), false, `${origin} ${mode} kept expired or unverified evidence`);
            assert.ok(after.includes("n4"), `${origin} ${mode} dropped still-confirmable counts`);
          }
        } finally {
          await act(async () => view.unmount());
        }
      });
    }
  }
});

describe("V01-identity-stats", () => {
  const item = plan().lastRound!.items;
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

  function resultText(view: ReactTestRenderer): string {
    return textOf(view.root.findAll((node) => node.props.className === "evolve-continue-result")[0]);
  }

  for (const origin of ["root", "child"] as const) {
    it(`${origin} fresh`, async () => {
      setLanguage("zh-CN");
      const current = run({
        id: "run-2",
        sessionId: "session-1",
        lastSeq: 6,
        ...(origin === "child" ? { resumedFromRunId: "run-1" } : {}),
      });
      const currentPlan: EvolveContinuePlan = {
        ...plan(),
        runId: "run-2",
        parentRunId: origin === "child" ? "run-1" : null,
        lastRound: { engineRound: 2, commitId: "c2", items: item },
      };
      const originReceipt = {
        parentRunId: "run-1",
        childRun: current,
        reused: ["A", "B"],
        recomputed: ["n3"],
        requestId: "q1",
        retrieval: { ...retrieval, hits: [] },
      };
      let requestId = "";
      let posts = 0;
      let gets = 0;
      const reads: string[] = [];
      const plans = counted();
      const artifacts = counted();
      const versions = counted();
      const receipts = counted();
      const postedDone = deferred<void>();
      const posted = {
        parentRunId: "run-2",
        childRun: { ...current, id: "run-3", resumedFromRunId: "run-2" },
        reused: ["A", "B", "n3"],
        recomputed: ["n4"],
        requestId: "q2",
        retrieval,
      };
      const client = {
        request: async (path: string, init?: { method?: string; body?: string }) => {
          if (path.endsWith("/round")) {
            try { return currentPlan; } finally { plans.done(); }
          }
          if (path.endsWith("/artifacts")) {
            try { return [{ id: "one", logicalName: "input.txt" }]; } finally { artifacts.done(); }
          }
          if (path.endsWith("/versions")) {
            try { return [{ id: "e-v1", artifactId: "one" }]; } finally { versions.done(); }
          }
          if (path.endsWith("/continue")) {
            if (init?.method === "POST") {
              const body = JSON.parse(init.body!) as { requestId: string; retrievalEnabled?: boolean };
              assert.equal(body.retrievalEnabled, true);
              posts += 1;
              requestId = body.requestId;
              postedDone.resolve();
              return { ...posted, requestId: undefined, retrieval: {
                ...retrieval, elapsedMs: 79123, reason: "UNVERIFIED-POST-REASON",
              } };
            }
            gets += 1;
            reads.push(path.split("/").at(-2) ?? "");
            try {
              if (!posts) return originReceipt;
              return { ...posted, requestId };
            } finally {
              receipts.done();
            }
          }
          throw new Error(`unexpected ${path}`);
        },
      };
      let view!: ReactTestRenderer;
      const render = (seq: number) => (
        <EvolveContinuePanel client={client as never} run={{ ...current, lastSeq: seq }} onRunChanged={() => {}} onError={() => {}} />
      );
      await act(async () => { view = create(render(6)); });
      try {
        await actWait(plans.wait(1), `${origin} identity plan did not load`);
        if (origin === "child") {
          await actWait(receipts.wait(1), `${origin} identity origin receipt did not load`);
          assert.equal(resultText(view).includes("n3"), true);
        }
        await act(async () => {
          view.root.findAll((node) => node.type === "input" && node.props.type === "checkbox")[0]!
            .props.onChange({ target: { checked: true } });
        });
        await actWait(artifacts.wait(1), `${origin} identity artifacts did not load`);
        await actWait(versions.wait(1), `${origin} identity versions did not load`);
        await act(async () => {
          view.root.findAll((node) =>
            node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
        });
        await actWait(postedDone.promise, `${origin} identity continue POST did not finish`);
        const beforeRecovery = resultText(view);
        assert.ok(beforeRecovery.includes("run-3") && beforeRecovery.includes("n4"));
        assert.equal(beforeRecovery.includes("old-hash"), false);
        const stale = {
          reason: beforeRecovery.includes("UNVERIFIED-POST-REASON"),
          elapsed: beforeRecovery.includes("历史查询用时 79123 毫秒"),
          hiddenHitsShownAsZero: beforeRecovery.includes("序列通道已调用，状态 hits，已核验命中 0"),
        };
        assert.equal(posts, 1);
        const getsBeforeRefresh = gets;
        await act(async () => { view.update(render(7)); });
        await actWait(receipts.wait(getsBeforeRefresh + 1), `${origin} identity posted receipt recheck did not finish`);
        const after = resultText(view);
        assert.equal(posts, 1, "refresh submitted continue again");
        assert.ok(reads.includes("run-3"), "refresh did not recheck the posted child receipt");
        assert.ok(after.includes("old-hash"), "fresh receipt dropped still-valid evidence");
        assert.ok(after.includes("历史查询用时 1 毫秒"));
        assert.ok(!after.includes("UNVERIFIED-POST-REASON"));
        assert.deepEqual(stale, { reason: false, elapsed: false, hiddenHitsShownAsZero: false });
      } finally {
        await act(async () => view.unmount());
      }
    });
  }
});

describe("the evolve continue panel ignores a second click before the request id is ready", { concurrency: 1 }, () => {
  const longRunId = `run-${"x".repeat(120)}`;
  const realDigest = crypto.subtle.digest.bind(crypto.subtle);

  function restoreDigest(): void {
    Object.defineProperty(crypto.subtle, "digest", {
      configurable: true,
      writable: true,
      value: realDigest,
    });
  }

  afterEach(() => { restoreDigest(); });

  function watchSubmit(handlers: {
    onError?: (message: string) => void;
    onRunChanged?: () => void;
  } = {}): {
    errors: string[];
    changes: () => number;
    onError: (message: string) => void;
    onRunChanged: () => void;
    wait: (label: string) => Promise<string>;
  } {
    const errors: string[] = [];
    let changes = 0;
    let pending = deferred<string>();
    return {
      errors,
      changes: () => changes,
      onError: (message) => {
        errors.push(message);
        handlers.onError?.(message);
        pending.resolve(`onError: ${message}`);
      },
      onRunChanged: () => {
        changes += 1;
        handlers.onRunChanged?.();
        pending.resolve("onRunChanged");
      },
      wait: async (label) => {
        const outcome = await actWait(pending.promise, label);
        pending = deferred<string>();
        return outcome;
      },
    };
  }

  function planFor(runId: string, commitId = "c1", engineRound = 1, sessionId = "session-1"): EvolveContinuePlan {
    const base = plan();
    return {
      ...base,
      runId,
      sessionId,
      lastRound: { ...base.lastRound!, commitId, engineRound },
    };
  }

  function actionButton(view: ReactTestRenderer): ReactTestInstance | undefined {
    return view.root.findAll((node) =>
      node.type === "button" && (
        node.props.children === TEXT.evolve.continueRound.continue
        || node.props.children === TEXT.evolve.continueRound.continuing
        || node.props.children === TEXT.evolve.continueRound.retry
      ))[0];
  }

  function resultText(view: ReactTestRenderer): string {
    return JSON.stringify(view.toJSON());
  }

  async function withDigestGate<T>(
    body: (gate: { release: () => void; digests: () => number; digestDone: Promise<void> }) => Promise<T>,
  ): Promise<T> {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const digestDone = deferred<void>();
    let count = 0;
    Object.defineProperty(crypto.subtle, "digest", {
      configurable: true,
      writable: true,
      value: async (algorithm: AlgorithmIdentifier, data: BufferSource) => {
        count += 1;
        await pending;
        const value = await realDigest(algorithm, data);
        digestDone.resolve();
        return value;
      },
    });
    try {
      return await body({ release, digests: () => count, digestDone: digestDone.promise });
    } finally {
      release();
      restoreDigest();
    }
  }

  async function withDigestFailure<T>(body: () => Promise<T>): Promise<T> {
    Object.defineProperty(crypto.subtle, "digest", {
      configurable: true,
      writable: true,
      value: async () => {
        throw new Error("digest failed");
      },
    });
    try {
      return await body();
    } finally {
      restoreDigest();
    }
  }

  it("E03-same-frame posts once when continue is clicked twice before digest resolves", async () => {
    setLanguage("zh-CN");
    const requestId = await continueRequestId(longRunId, 1, "c1");
    const posts: Array<{ requestId: string }> = [];
    const watch = watchSubmit();
    const planReady = deferred<void>();
    const client = {
      request: async (path: string, init?: { body?: string }) => {
        if (path.endsWith("/round")) {
          planReady.resolve();
          return planFor(longRunId);
        }
        posts.push(JSON.parse(init!.body!) as { requestId: string });
        return {
          parentRunId: longRunId,
          parentEngineRound: 1,
          parentCommitId: "c1",
          childRun: { id: "run-child" },
          reused: ["A"],
          recomputed: [],
          requestId,
        };
      },
    };
    let view!: ReactTestRenderer;
    await withDigestGate(async (gate) => {
      await act(async () => {
        view = create(<EvolveContinuePanel
          client={client as never}
          onError={watch.onError}
          onRunChanged={watch.onRunChanged}
          run={run({ id: longRunId })}
        />);
      });
      try {
        await actWait(planReady.promise, "E03-same-frame plan did not load");
        const button = actionButton(view);
        assert.ok(button && !button.props.disabled);
        await act(async () => {
          button.props.onClick();
          button.props.onClick();
        });
        assert.equal(posts.length, 0);
        const finished = watch.wait("E03-same-frame timed out waiting for the continue receipt");
        gate.release();
        assert.equal(await finished, "onRunChanged");
        assert.equal(posts.length, 1);
        assert.equal(posts[0]?.requestId, requestId);
        assert.equal(watch.changes(), 1);
        assert.equal(watch.errors.length, 0);
        assert.ok(resultText(view).includes("run-child"));
      } finally {
        await act(async () => view.unmount());
      }
    });
  });

  it("E03-two-acts posts once when continue is clicked again before digest resolves", async () => {
    setLanguage("zh-CN");
    const requestId = await continueRequestId(longRunId, 1, "c1");
    const posts: Array<{ requestId: string }> = [];
    const watch = watchSubmit();
    const planReady = deferred<void>();
    const client = {
      request: async (path: string, init?: { body?: string }) => {
        if (path.endsWith("/round")) {
          planReady.resolve();
          return planFor(longRunId);
        }
        posts.push(JSON.parse(init!.body!) as { requestId: string });
        return {
          parentRunId: longRunId,
          childRun: { id: "run-child" },
          reused: ["A"],
          recomputed: [],
          requestId,
        };
      },
    };
    let view!: ReactTestRenderer;
    await withDigestGate(async (gate) => {
      await act(async () => {
        view = create(<EvolveContinuePanel
          client={client as never}
          onError={watch.onError}
          onRunChanged={watch.onRunChanged}
          run={run({ id: longRunId })}
        />);
      });
      try {
        await actWait(planReady.promise, "E03-two-acts plan did not load");
        const first = actionButton(view);
        assert.ok(first && !first.props.disabled);
        await act(async () => { first.props.onClick(); });
        assert.equal(posts.length, 0);
        const second = actionButton(view);
        assert.ok(second);
        await act(async () => { second.props.onClick(); });
        const finished = watch.wait("E03-two-acts timed out waiting for the continue receipt");
        gate.release();
        assert.equal(await finished, "onRunChanged");
        assert.equal(posts.length, 1);
        assert.equal(posts[0]?.requestId, requestId);
        assert.equal(watch.changes(), 1);
      } finally {
        await act(async () => view.unmount());
      }
    });
  });

  it("E03-digest-fail retries after request id generation fails and then posts once", async () => {
    setLanguage("zh-CN");
    const requestId = await continueRequestId(longRunId, 1, "c1");
    const posts: Array<{ requestId: string }> = [];
    const watch = watchSubmit();
    const planReady = deferred<void>();
    const client = {
      request: async (path: string, init?: { body?: string }) => {
        if (path.endsWith("/round")) {
          planReady.resolve();
          return planFor(longRunId);
        }
        posts.push(JSON.parse(init!.body!) as { requestId: string });
        return {
          parentRunId: longRunId,
          childRun: { id: "run-child" },
          reused: ["A"],
          recomputed: [],
          requestId,
        };
      },
    };
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<EvolveContinuePanel
        client={client as never}
        onError={watch.onError}
        onRunChanged={watch.onRunChanged}
        run={run({ id: longRunId })}
      />);
    });
    try {
      await actWait(planReady.promise, "E03-digest-fail plan did not load");
      await withDigestFailure(async () => {
        const failed = watch.wait("E03-digest-fail timed out waiting for the generation error");
        await act(async () => { actionButton(view)!.props.onClick(); });
        assert.match(await failed, /^onError: /);
      });
      assert.equal(posts.length, 0);
      assert.ok(watch.errors.length >= 1);
      const retry = view.root.findAll((node) =>
        node.type === "button" && node.props.children === TEXT.evolve.continueRound.retry)[0];
      assert.ok(retry && !retry.props.disabled);
      const finished = watch.wait("E03-digest-fail timed out waiting for the retry receipt");
      await act(async () => { retry.props.onClick(); });
      assert.equal(await finished, "onRunChanged");
      assert.equal(posts.length, 1);
      assert.equal(posts[0]?.requestId, requestId);
    } finally {
      restoreDigest();
      await act(async () => view.unmount());
    }
  });

  it("E03-submit-fail reuses the same hashed request id after a continue submit fails", async () => {
    setLanguage("zh-CN");
    const requestId = await continueRequestId(longRunId, 1, "c1");
    const posts: Array<{ requestId: string }> = [];
    let digests = 0;
    let notify: ((outcome: string) => void) | undefined;
    // The real digest may outlive any fixed number of React flushes. Register
    // the observer before each click and finish act only after its callback.
    const clickAndWait = (button: ReactTestInstance, expected: string) => act(async () => {
      let timer!: ReturnType<typeof setTimeout>;
      const outcome = new Promise<string>((resolve, reject) => {
        notify = resolve;
        timer = setTimeout(() => reject(new Error(
          `E03-submit-fail timed out waiting for ${expected} (digests=${digests}, posts=${posts.length})`,
        )), 10_000);
      });
      try {
        button.props.onClick();
        assert.equal(await outcome, expected);
      } finally {
        clearTimeout(timer);
        notify = undefined;
      }
    });
    Object.defineProperty(crypto.subtle, "digest", {
      configurable: true,
      writable: true,
      value: async (algorithm: AlgorithmIdentifier, data: BufferSource) => {
        digests += 1;
        return realDigest(algorithm, data);
      },
    });
    const planReady = deferred<void>();
    const client = {
      request: async (path: string, init?: { body?: string }) => {
        if (path.endsWith("/round")) {
          planReady.resolve();
          return planFor(longRunId);
        }
        posts.push(JSON.parse(init!.body!) as { requestId: string });
        if (posts.length === 1) throw new Error("offline");
        return {
          parentRunId: longRunId,
          childRun: { id: "run-child" },
          reused: ["A"],
          recomputed: [],
          requestId,
        };
      },
    };
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<EvolveContinuePanel
        client={client as never}
        onError={(message) => notify?.(`onError: ${message}`)}
        onRunChanged={() => notify?.("onRunChanged")}
        run={run({ id: longRunId })}
      />);
    });
    try {
      await actWait(planReady.promise, "E03-submit-fail plan did not load");
      await clickAndWait(actionButton(view)!, "onError: offline");
      assert.equal(posts.length, 1);
      const retry = view.root.findAll((node) =>
        node.type === "button" && node.props.children === TEXT.evolve.continueRound.retry)[0];
      assert.ok(retry && !retry.props.disabled);
      await clickAndWait(retry, "onRunChanged");
      assert.equal(posts.length, 2);
      assert.equal(posts[0]?.requestId, requestId);
      assert.equal(posts[1]?.requestId, requestId);
      assert.equal(digests, 1);
    } finally {
      restoreDigest();
      await act(async () => view.unmount());
    }
  });

  it("E03-switch-run does not let a late request unlock a newer run or write the old receipt", async () => {
    setLanguage("zh-CN");
    let current = run({ id: longRunId });
    const posts: Array<{ runId: string; requestId: string }> = [];
    const gates = new Map<string, { promise: Promise<void>; release: () => void }>();
    const gateFor = (runId: string) => {
      const existing = gates.get(runId);
      if (existing) return existing;
      let release!: () => void;
      const promise = new Promise<void>((resolve) => { release = resolve; });
      const created = { promise, release };
      gates.set(runId, created);
      return created;
    };
    const watch = watchSubmit();
    const started = new Map<string, ReturnType<typeof deferred<void>>>();
    const finished = new Map<string, ReturnType<typeof deferred<void>>>();
    const mark = (store: Map<string, ReturnType<typeof deferred<void>>>, runId: string) => {
      const existing = store.get(runId);
      if (existing) return existing;
      const created = deferred<void>();
      store.set(runId, created);
      return created;
    };
    const plans = counted();
    const client = {
      request: async (path: string, init?: { body?: string }) => {
        if (path.endsWith("/round")) {
          const runId = path.split("/")[4]!;
          try {
            return planFor(runId, "c1", 1, current.sessionId);
          } finally {
            plans.done();
          }
        }
        const runId = path.split("/")[4]!;
        const body = JSON.parse(init!.body!) as { requestId: string };
        posts.push({ runId, requestId: body.requestId });
        mark(started, runId).resolve();
        try {
          await gateFor(runId).promise;
          return {
            parentRunId: runId,
            childRun: { id: `${runId}-child` },
            reused: ["A"],
            recomputed: [],
            requestId: body.requestId,
          };
        } finally {
          mark(finished, runId).resolve();
        }
      },
    };
    const render = () => (
      <EvolveContinuePanel
        client={client as never}
        run={current}
        onRunChanged={watch.onRunChanged}
        onError={watch.onError}
      />
    );
    let view!: ReactTestRenderer;
    await act(async () => { view = create(render()); });
    try {
      await actWait(plans.wait(1), "E03-switch-run first plan did not load");
      await act(async () => { actionButton(view)!.props.onClick(); });
      await actWait(mark(started, longRunId).promise, "E03-switch-run first POST did not start");
      assert.equal(posts.length, 1);
      current = run({ id: "run-next", sessionId: "session-1" });
      await act(async () => { view.update(render()); });
      await actWait(plans.wait(2), "E03-switch-run second plan did not load");
      await act(async () => { actionButton(view)!.props.onClick(); });
      await actWait(mark(started, "run-next").promise, "E03-switch-run second POST did not start");
      assert.equal(posts.length, 2);
      gateFor(longRunId).release();
      await actWait(mark(finished, longRunId).promise, "E03-switch-run late POST did not finish");
      assert.equal(resultText(view).includes(`${longRunId}-child`), false);
      assert.equal(watch.changes(), 0);
      const nextButton = actionButton(view);
      assert.ok(nextButton?.props.disabled, "old request cleared the newer continue protection");
      await act(async () => { nextButton!.props.onClick(); });
      assert.equal(posts.length, 2);
      const finishedNew = watch.wait("E03-switch-run timed out waiting for the newer receipt");
      gateFor("run-next").release();
      assert.equal(await finishedNew, "onRunChanged");
      assert.equal(posts.length, 2);
      assert.equal(watch.changes(), 1);
      assert.ok(resultText(view).includes("run-next-child"));
      assert.equal(resultText(view).includes(`${longRunId}-child`), false);
    } finally {
      for (const gate of gates.values()) gate.release();
      await act(async () => view.unmount());
    }
  });

  it("E03-switch-round does not post the previous round after the committed round changes", async () => {
    setLanguage("zh-CN");
    let current = run({ id: longRunId, lastSeq: 4 });
    const posts: Array<{ commitId: string; requestId: string }> = [];
    const watch = watchSubmit();
    const plans = counted();
    const client = {
      request: async (path: string, init?: { body?: string }) => {
        if (path.endsWith("/round")) {
          try {
            return current.lastSeq === 7 ? planFor(longRunId, "c2", 2) : planFor(longRunId, "c1", 1);
          } finally {
            plans.done();
          }
        }
        const body = JSON.parse(init!.body!) as { commitId: string; requestId: string };
        posts.push(body);
        return {
          parentRunId: longRunId,
          childRun: { id: "run-child" },
          reused: ["A"],
          recomputed: [],
          requestId: body.requestId,
        };
      },
    };
    const render = () => (
      <EvolveContinuePanel
        client={client as never}
        run={current}
        onRunChanged={watch.onRunChanged}
        onError={watch.onError}
      />
    );
    let view!: ReactTestRenderer;
    await withDigestGate(async (gate) => {
      await act(async () => { view = create(render()); });
      try {
        await actWait(plans.wait(1), "E03-switch-round first plan did not load");
        await act(async () => { actionButton(view)!.props.onClick(); });
        current = { ...current, lastSeq: 7 };
        await act(async () => { view.update(render()); });
        await actWait(plans.wait(2), "E03-switch-round next plan did not load");
        gate.release();
        await actWait(gate.digestDone, "E03-switch-round late digest did not finish");
        assert.equal(posts.length, 0);
        assert.equal(watch.changes(), 0);
        assert.equal(resultText(view).includes("run-child"), false);
        const finished = watch.wait("E03-switch-round timed out waiting for the newer round receipt");
        await act(async () => { actionButton(view)!.props.onClick(); });
        assert.equal(await finished, "onRunChanged");
        assert.equal(posts.length, 1);
        assert.equal(posts[0]?.commitId, "c2");
        assert.equal(posts[0]?.requestId, await continueRequestId(longRunId, 2, "c2"));
        assert.equal(watch.changes(), 1);
      } finally {
        await act(async () => view.unmount());
      }
    });
  });

  it("E03-unmount ignores a late digest and a late receipt after unmount", async () => {
    setLanguage("zh-CN");
    const posts: Array<{ requestId: string }> = [];
    const watch = watchSubmit();
    const postStarted = deferred<void>();
    const postFinished = deferred<void>();
    let releasePost!: () => void;
    const postGate = new Promise<void>((resolve) => { releasePost = resolve; });
    const plans = counted();
    const client = {
      request: async (path: string, init?: { body?: string }) => {
        if (path.endsWith("/round")) {
          try {
            return planFor(longRunId);
          } finally {
            plans.done();
          }
        }
        const body = JSON.parse(init!.body!) as { requestId: string };
        posts.push(body);
        postStarted.resolve();
        try {
          await postGate;
          return {
            parentRunId: longRunId,
            childRun: { id: "run-child" },
            reused: ["A"],
            recomputed: [],
            requestId: body.requestId,
          };
        } finally {
          postFinished.resolve();
        }
      },
    };
    let view!: ReactTestRenderer;
    await withDigestGate(async (gate) => {
      await act(async () => {
        view = create(<EvolveContinuePanel
          client={client as never}
          onError={watch.onError}
          onRunChanged={watch.onRunChanged}
          run={run({ id: longRunId })}
        />);
      });
      await actWait(plans.wait(1), "E03-unmount first plan did not load");
      await act(async () => { actionButton(view)!.props.onClick(); });
      await act(async () => view.unmount());
      gate.release();
      await actWait(gate.digestDone, "E03-unmount late digest did not finish");
      assert.equal(posts.length, 0);
      assert.equal(watch.changes(), 0);
    });

    restoreDigest();
    await act(async () => {
      view = create(<EvolveContinuePanel
        client={client as never}
        onError={watch.onError}
        onRunChanged={watch.onRunChanged}
        run={run({ id: longRunId })}
      />);
    });
    try {
      await actWait(plans.wait(2), "E03-unmount second plan did not load");
      await act(async () => { actionButton(view)!.props.onClick(); });
      await actWait(postStarted.promise, "E03-unmount POST did not start");
      assert.equal(posts.length, 1);
      await act(async () => view.unmount());
      releasePost();
      await actWait(postFinished.promise, "E03-unmount late receipt did not finish");
      assert.equal(watch.changes(), 0);
    } finally {
      releasePost();
    }
  });
});

describe("preview ownership of query version and scope", () => {
  const scopeId = "project:inbox";
  const versionId = "note-v1";
  async function renderPreview(mode: "ok" | "legacy" | "wrongversion" | "wrongscope" | "noobject" | "noscope" | "denied") {
    setLanguage("zh-CN");
    const queries: string[] = [];
    const scopedPlan = { ...plan(), researchScopeId: mode === "legacy" ? null : scopeId };
    const client = {
      request: async (path: string, init?: { body?: string }) => {
        if (path.endsWith("/round")) return scopedPlan;
        if (path.endsWith("/artifacts")) return [{ id: "note", logicalName: "note.txt" }];
        if (path.includes("/versions")) return [{ id: versionId, artifactId: "note" }];
        if (path.endsWith("/research-history/query")) {
          queries.push(JSON.parse(init!.body!).object.versionId as string);
          if (mode === "denied" && queries.length === 1) throw new Error("forbidden");
          const current = queries.length === 1 ? mode : "ok";
          return {
            scopeId: current === "wrongscope" ? "project:unrelated" : current === "noscope" ? undefined : scopeId,
            object: current === "noobject" ? undefined : { versionId: current === "wrongversion" ? "note-v2" : versionId },
            nativeVerified: false,
            elapsedMs: current === "ok" ? 4 : 389,
            channels: [{ channel: "sequence", status: "hits", called: true, callCount: 1, rejected: 0, hits: [] }],
            hits: [{
              caseId: `proof-${current}`,
              channels: [],
              citations: [{ name: `citation-${current}.txt`, versionId: "historical-version", version: 8, sha256: "a".repeat(64) }],
            }],
          };
        }
        throw new Error(`Unexpected path ${path}`);
      },
    };
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<EvolveContinuePanel client={client as never} run={run()} onRunChanged={() => {}} onError={() => {}} />);
    });
    const settle = async () => { await flush(); await flush(); await flush(); await flush(); };
    await settle();
    const toggle = view.root.findAll((node) => node.type === "input" && node.props.type === "checkbox")[0];
    await act(async () => { toggle!.props.onChange({ target: { checked: true } }); });
    await settle();
    const preview = () => view.root.findAll((node) => node.type === "button" && node.props.children === TEXT.evolve.continueRound.preview)[0];
    await act(async () => { preview()!.props.onClick(); });
    await settle();
    return { view, queries, html: () => JSON.stringify(view.toJSON()), preview };
  }

  for (const mode of ["wrongversion", "wrongscope", "noobject", "noscope", "denied"] as const) {
    it(`hides a ${mode} preview and allows a manual retry`, async () => {
      const box = await renderPreview(mode);
      try {
        assert.equal(box.queries[0], versionId);
        assert.equal(box.html().includes("evolve-continue-preview"), false);
        assert.equal(box.html().includes(`proof-${mode}`), false);
        assert.equal(box.html().includes(`citation-${mode}.txt`), false);
        assert.equal(box.html().includes(TEXT.evolve.continueRound.retrievalElapsed(389)), false);
        assert.equal(box.html().includes(TEXT.evolve.continueRound.previewFailed), true);
        await act(async () => { box.preview()!.props.onClick(); });
        await flush(); await flush(); await flush();
        assert.deepEqual(box.queries, [versionId, versionId]);
        assert.equal(box.html().includes("citation-ok.txt"), true);
        assert.equal(box.html().includes(TEXT.evolve.continueRound.retrievalElapsed(4)), true);
        assert.equal(box.html().includes(TEXT.evolve.continueRound.previewFailed), false);
      } finally {
        await act(async () => box.view.unmount());
      }
    });
  }

  for (const mode of ["ok", "legacy"] as const) {
    it(`shows a ${mode} preview whose citations may name another version`, async () => {
      const box = await renderPreview(mode);
      try {
        assert.equal(box.queries[0], versionId);
        assert.equal(box.html().includes("proof-ok") || box.html().includes(`proof-${mode}`), true);
        assert.equal(box.html().includes(`citation-${mode}.txt`) || box.html().includes("citation-ok.txt"), true);
        assert.equal(box.html().includes(TEXT.evolve.continueRound.previewFailed), false);
      } finally {
        await act(async () => box.view.unmount());
      }
    });
  }
});

describe("preview invalidation after plan or task scope refresh", () => {
  const scopeId = "project:inbox";
  const versionId = "note-v1";
  const settle = async () => { await flush(); await flush(); await flush(); await flush(); };

  function previewButton(view: ReactTestRenderer) {
    return view.root.findAll((node) => node.type === "button" && node.props.children === TEXT.evolve.continueRound.preview)[0];
  }
  function retrievalToggle(view: ReactTestRenderer) {
    return view.root.findAll((node) => node.type === "input" && node.props.type === "checkbox")[0];
  }

  async function openPreview(options: {
    planScope?: string | null;
    runScope?: string;
    holdFirst?: boolean;
    nextPlan?: () => EvolveContinuePlan | Promise<EvolveContinuePlan>;
  } = {}) {
    setLanguage("zh-CN");
    const queries: string[] = [];
    const held = deferred<void>();
    let currentPlan: EvolveContinuePlan = { ...plan(), researchScopeId: options.planScope === undefined ? scopeId : options.planScope };
    let currentRun = run(options.runScope ? { researchScopeId: options.runScope } : {});
    let planReads = 0;
    const client = {
      request: async (path: string, init?: { body?: string }) => {
        if (path.endsWith("/round")) {
          planReads += 1;
          if (planReads > 1 && options.nextPlan) return await options.nextPlan();
          return currentPlan;
        }
        if (path.endsWith("/artifacts")) return [{ id: "note", logicalName: "note.txt" }];
        if (path.includes("/versions")) return [{ id: versionId, artifactId: "note" }];
        if (path.endsWith("/research-history/query")) {
          queries.push(JSON.parse(init!.body!).object.versionId as string);
          if (options.holdFirst && queries.length === 1) await held.promise;
          const tag = queries.length === 1 ? "first" : "ok";
          return {
            scopeId: currentPlan.researchScopeId ?? currentRun.researchScopeId ?? scopeId,
            object: { versionId },
            nativeVerified: false,
            elapsedMs: tag === "ok" ? 4 : 389,
            channels: [{ channel: "sequence", status: "hits", called: true, callCount: 1, rejected: 0, hits: [] }],
            hits: [{
              caseId: `proof-${tag}`,
              channels: [],
              citations: [{ name: `citation-${tag}.txt`, versionId: "historical-version", version: 8, sha256: "a".repeat(64) }],
            }],
          };
        }
        throw new Error(`Unexpected path ${path}`);
      },
    };
    let view!: ReactTestRenderer;
    const render = () => (
      <EvolveContinuePanel client={client as never} run={currentRun} onRunChanged={() => {}} onError={() => {}} />
    );
    await act(async () => { view = create(render()); });
    await settle();
    await act(async () => { retrievalToggle(view)!.props.onChange({ target: { checked: true } }); });
    await settle();
    await act(async () => { previewButton(view)!.props.onClick(); });
    if (!options.holdFirst) await settle();
    return {
      view,
      queries,
      held,
      html: () => JSON.stringify(view.toJSON()),
      planReads: () => planReads,
      refresh: async (nextRun = currentRun) => {
        currentRun = { ...nextRun, lastSeq: nextRun.lastSeq + 1 };
        await act(async () => { view.update(render()); });
        await settle();
      },
      setPlan: (next: EvolveContinuePlan) => { currentPlan = next; },
    };
  }

  it("hides a displayed preview when the plan scope changes and does not revive it on restore", async () => {
    let planned = scopeId;
    const box = await openPreview({
      nextPlan: () => ({ ...plan(), researchScopeId: planned }),
    });
    try {
      assert.equal(box.html().includes("citation-first.txt"), true);
      planned = "project:different";
      await box.refresh();
      assert.equal(box.html().includes("evolve-continue-preview"), false);
      assert.equal(box.html().includes("citation-first.txt"), false);
      assert.equal(box.html().includes(TEXT.evolve.continueRound.retrievalElapsed(389)), false);
      planned = scopeId;
      await box.refresh();
      assert.equal(box.html().includes("citation-first.txt"), false);
      assert.equal(box.queries.length, 1);
      await act(async () => { previewButton(box.view)!.props.onClick(); });
      await settle();
      assert.deepEqual(box.queries, [versionId, versionId]);
      assert.equal(box.html().includes("citation-ok.txt"), true);
    } finally {
      await act(async () => box.view.unmount());
    }
  });

  it("drops a late preview after the plan scope changes", async () => {
    let planned = scopeId;
    const box = await openPreview({
      holdFirst: true,
      nextPlan: () => ({ ...plan(), researchScopeId: planned }),
    });
    try {
      planned = "project:different";
      await box.refresh();
      box.held.resolve();
      await settle();
      assert.equal(box.html().includes("citation-first.txt"), false);
      assert.equal(box.html().includes("proof-first"), false);
      assert.equal(box.html().includes(TEXT.evolve.continueRound.retrievalElapsed(389)), false);
      assert.equal(box.queries.length, 1);
    } finally {
      box.held.resolve();
      await act(async () => box.view.unmount());
    }
  });

  it("keeps a valid preview across a same-scope refresh", async () => {
    const box = await openPreview({
      nextPlan: () => ({ ...plan(), researchScopeId: scopeId }),
    });
    try {
      assert.equal(box.html().includes("citation-first.txt"), true);
      await box.refresh();
      assert.equal(box.html().includes("citation-first.txt"), true);
      assert.equal(box.html().includes(TEXT.evolve.continueRound.retrievalElapsed(389)), true);
      assert.equal(box.queries.length, 1);
      assert.ok(previewButton(box.view));
    } finally {
      await act(async () => box.view.unmount());
    }
  });

  it("hides a displayed preview when the task scope changes", async () => {
    const box = await openPreview({
      planScope: null,
      runScope: scopeId,
      nextPlan: () => ({ ...plan(), researchScopeId: null }),
    });
    try {
      assert.equal(box.html().includes("citation-first.txt"), true);
      await box.refresh(run({ researchScopeId: "project:different", lastSeq: 4 }));
      assert.equal(box.html().includes("citation-first.txt"), false);
      assert.equal(box.html().includes("evolve-continue-preview"), false);
      assert.equal(box.queries.length, 1);
    } finally {
      await act(async () => box.view.unmount());
    }
  });

  for (const mode of ["missing", "denied"] as const) {
    it(`removes the preview button after a ${mode} plan refresh`, async () => {
      const box = await openPreview({
        holdFirst: true,
        nextPlan: async () => {
          if (mode === "denied") throw new Error("fixture no longer available");
          return { ...plan(), researchScopeId: scopeId, canContinue: false, lastRound: null, reason: "no saved round" };
        },
      });
      try {
        await box.refresh();
        box.held.resolve();
        await settle();
        assert.equal(previewButton(box.view), undefined);
        assert.equal(retrievalToggle(box.view), undefined);
        assert.equal(box.html().includes("citation-first.txt"), false);
        assert.equal(box.queries.length, 1);
        if (mode === "denied") assert.equal(box.html().includes(TEXT.evolve.continueRound.readFailed), true);
        else assert.equal(box.html().includes("no saved round"), true);
      } finally {
        box.held.resolve();
        await act(async () => box.view.unmount());
      }
    });
  }

  it("allows a manual preview after availability is restored", async () => {
    let available = true;
    const box = await openPreview({
      nextPlan: () => available
        ? { ...plan(), researchScopeId: scopeId }
        : { ...plan(), researchScopeId: scopeId, canContinue: false, lastRound: null, reason: "no saved round" },
    });
    try {
      available = false;
      await box.refresh();
      assert.equal(previewButton(box.view), undefined);
      available = true;
      await box.refresh();
      assert.equal(box.queries.length, 1);
      if (!retrievalToggle(box.view)?.props.checked) {
        await act(async () => { retrievalToggle(box.view)!.props.onChange({ target: { checked: true } }); });
        await settle();
      }
      await act(async () => { previewButton(box.view)!.props.onClick(); });
      await settle();
      assert.equal(box.queries.length, 2);
      assert.equal(box.html().includes("citation-ok.txt"), true);
    } finally {
      await act(async () => box.view.unmount());
    }
  });
});
