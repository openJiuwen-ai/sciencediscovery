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
 * Task-panel event merge: HTTP and SSE share one ordered watermark.
 * Reconnect, disorder, duplicates, terminal status and run switch stay
 * on the same fold. Continue still depends on the round plan.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import React from "react";
import type { EvolveEventRecord, EvolveRun } from "@sciencediscovery/schema";

import type { ApiClient } from "../src/api/client.js";
import { setLanguage, TEXT } from "../src/text.js";
import { EvolveDetail, RoundProgress } from "../src/views/evolve/EvolveDetail.js";
import { EvolveTree } from "../src/views/evolve/EvolveTree.js";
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

const budget = {
  candidateTimeoutSeconds: 120,
  expansions: 40,
  maxCostCents: 500,
  maxSeconds: 3600,
  maxTokens: 1_000_000,
  maxTokensPerCall: 32_000,
  workers: 1,
};

function run(over: Partial<EvolveRun> = {}): EvolveRun {
  return {
    algorithm: "puct",
    candidates: 12,
    costCents: 0,
    createdAt: "2026-10-01T09:00:00.000Z",
    goal: {
      algorithm: "puct",
      budget,
      engine: "stub",
      frozen: [],
      modelId: "model-1",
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
      schemaVersion: 2,
      statement: "synthetic event merge",
    },
    id: "run-merge-1",
    lastSeq: 1,
    sessionId: "session-merge-1",
    startedAt: "2026-10-01T09:00:00.000Z",
    status: "running",
    tokens: 1200,
    ...over,
  } as unknown as EvolveRun;
}

function record(sequence: number, event: EvolveEventRecord["event"]): EvolveEventRecord {
  return { createdAt: "2026-12-22T00:00:00.000Z", event, sequence };
}

const seeded = record(1, { baselineScore: 0.2, nodeIndex: 0, type: "seeded" });
const selected = record(2, { ancestorVisits: [{ nodeIndex: 0, visits: 1 }], nodeIndex: 0, type: "selected" });
const stage = record(3, { level: "info", message: "npu stage: protenix", type: "log" });

function encode(item: EvolveEventRecord): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(item)}\n\n`);
}

function closedPlan(runId: string, sessionId: string) {
  return {
    runId,
    sessionId,
    parentRunId: null,
    researchScopeId: null,
    origin: null,
    canContinue: false,
    reason: TEXT.evolve.continueRound.noRound,
    lastRound: null,
    nextItems: [],
  };
}

test("HTTP event 1 followed by SSE event 2 shows the live draft without skipping the poll cursor", async () => {
  setLanguage("zh-CN");
  const paths: string[] = [];
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const api = {
    fetchStream: async (_path: string, init: RequestInit) => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        init.signal?.addEventListener("abort", () => controller.close(), { once: true });
      },
    })),
    request: async (path: string) => {
      paths.push(path);
      if (path.includes("/round")) return closedPlan("run-merge-1", "session-merge-1");
      if (path.includes("after=0")) return [seeded];
      return [];
    },
  } as unknown as ApiClient;

  let panel!: ReactTestRenderer;
  await act(async () => {
    panel = create(<EvolveDetail client={api} onError={() => {}} onRunChanged={() => {}} run={run()} />);
  });
  try {
    await act(async () => { await Promise.resolve(); });
    await act(async () => { stream.enqueue(encode(selected)); });
    assert.equal(panel.root.findByType(RoundProgress).props.stage, "draft");
    assert.equal(panel.root.findByType(EvolveTree).props.candidates.length, 2);
    assert.equal(paths.some((path) => path.includes("after=2")), false);
  } finally {
    await act(async () => panel.unmount());
  }
});

test("SSE can deliver a later event first and still fold the missing prefix in order", async () => {
  setLanguage("zh-CN");
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const api = {
    fetchStream: async (_path: string, init: RequestInit) => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        init.signal?.addEventListener("abort", () => controller.close(), { once: true });
      },
    })),
    request: async (path: string) => {
      if (path.includes("/round")) return closedPlan("run-merge-1", "session-merge-1");
      return [];
    },
  } as unknown as ApiClient;

  let panel!: ReactTestRenderer;
  await act(async () => {
    panel = create(<EvolveDetail client={api} onError={() => {}} onRunChanged={() => {}} run={run()} />);
  });
  try {
    await act(async () => { await Promise.resolve(); });
    await act(async () => { stream.enqueue(encode(selected)); });
    assert.equal(panel.root.findAllByType(RoundProgress).length, 0);
    await act(async () => { stream.enqueue(encode(seeded)); });
    assert.equal(panel.root.findByType(RoundProgress).props.stage, "draft");
    assert.equal(panel.root.findByType(EvolveTree).props.candidates.length, 2);
  } finally {
    await act(async () => panel.unmount());
  }
});

test("a repeated SSE prefix does not duplicate the seed node", async () => {
  setLanguage("zh-CN");
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const api = {
    fetchStream: async (_path: string, init: RequestInit) => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        init.signal?.addEventListener("abort", () => controller.close(), { once: true });
      },
    })),
    request: async (path: string) => {
      if (path.includes("/round")) return closedPlan("run-merge-1", "session-merge-1");
      if (path.includes("/events")) return [seeded];
      return [];
    },
  } as unknown as ApiClient;

  let panel!: ReactTestRenderer;
  await act(async () => {
    panel = create(<EvolveDetail client={api} onError={() => {}} onRunChanged={() => {}} run={run()} />);
  });
  try {
    await act(async () => { await Promise.resolve(); });
    await act(async () => {
      stream.enqueue(encode(seeded));
      stream.enqueue(encode(seeded));
      stream.enqueue(encode(selected));
    });
    const candidates = panel.root.findByType(EvolveTree).props.candidates as Array<{ nodeIndex: number }>;
    assert.equal(candidates.filter((item) => item.nodeIndex === 0).length, 1);
    assert.equal(panel.root.findByType(RoundProgress).props.stage, "draft");
  } finally {
    await act(async () => panel.unmount());
  }
});

test("a reconnect resumes from the folded watermark and keeps later events", async () => {
  setLanguage("zh-CN");
  const afters: string[] = [];
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const api = {
    fetchStream: async (path: string, init: RequestInit) => {
      afters.push(new URL(path, "http://localhost").searchParams.get("after") ?? "");
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          streams.push(controller);
          init.signal?.addEventListener("abort", () => {
            try { controller.close(); } catch { /* already closed after the first stream ended */ }
          }, { once: true });
        },
      }));
    },
    request: async (path: string) => {
      if (path.includes("/round")) return closedPlan("run-merge-1", "session-merge-1");
      return [];
    },
  } as unknown as ApiClient;

  let panel!: ReactTestRenderer;
  await act(async () => {
    panel = create(<EvolveDetail client={api} onError={() => {}} onRunChanged={() => {}} run={run()} />);
  });
  try {
    await act(async () => { await Promise.resolve(); });
    await act(async () => { streams[0]!.enqueue(encode(seeded)); });
    await act(async () => { streams[0]!.close(); });
    await act(async () => { await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    assert.equal(afters.includes("1"), true, `reconnect afters: ${afters.join(",")}`);
    await act(async () => { streams.at(-1)!.enqueue(encode(selected)); });
    assert.equal(panel.root.findByType(RoundProgress).props.stage, "draft");
  } finally {
    await act(async () => panel.unmount());
  }
});

test("a terminal status closes the live round and a run switch starts a new fold", async () => {
  setLanguage("zh-CN");
  const api = {
    fetchStream: async () => new Response(""),
    request: async (path: string) => {
      if (path.includes("/round")) return closedPlan("run-merge-1", "session-merge-1");
      if (path.includes("/events") && path.includes("run-merge-1")) return [seeded, selected, stage];
      if (path.includes("/events") && path.includes("run-merge-2")) {
        return [record(1, { baselineScore: 0.4, nodeIndex: 0, type: "seeded" })];
      }
      return [];
    },
  } as unknown as ApiClient;

  let panel!: ReactTestRenderer;
  await act(async () => {
    panel = create(<EvolveDetail client={api} onError={() => {}} onRunChanged={() => {}} run={run()} />);
  });
  try {
    await act(async () => { await Promise.resolve(); });
    assert.equal(panel.root.findByType(RoundProgress).props.stage, "protenix");
    await act(async () => {
      panel.update(<EvolveDetail client={api} onError={() => {}} onRunChanged={() => {}} run={run({ status: "failed" })} />);
    });
    await act(async () => { await Promise.resolve(); });
    assert.equal(panel.root.findAllByType(RoundProgress).length, 0);
    assert.equal(panel.root.findAllByProps({ className: "evolve-tree-spinner" }).length, 0);

    await act(async () => {
      panel.update(<EvolveDetail
        client={api}
        onError={() => {}}
        onRunChanged={() => {}}
        run={run({ id: "run-merge-2", lastSeq: 1, status: "succeeded" })}
      />);
    });
    await act(async () => { await Promise.resolve(); });
    assert.equal(panel.root.findAllByType(RoundProgress).length, 0);
    assert.equal(panel.root.findByType(EvolveTree).props.candidates.length, 1);
  } finally {
    await act(async () => panel.unmount());
  }
});

function eventPaths(paths: string[]): string[] {
  return paths
    .filter((path) => path.includes("/events?"))
    .map((path) => new URL(path, "http://localhost").searchParams.get("after") ?? "");
}

test("a sustained later-only stream backfills the missing sequence from the displayed watermark", async (context) => {
  context.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  setLanguage("zh-CN");
  const paths: string[] = [];
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const log = (sequence: number) => record(sequence, { level: "info", message: "npu stage: protenix", type: "log" });
  const api = {
    fetchStream: async (_path: string, init: RequestInit) => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        init.signal?.addEventListener("abort", () => controller.close(), { once: true });
      },
    })),
    request: async (path: string) => {
      paths.push(path);
      if (path.includes("/round")) return closedPlan("run-merge-1", "session-merge-1");
      const after = Number(new URL(path, "http://localhost").searchParams.get("after"));
      if (after === 0) return [seeded];
      return [seeded, selected, stage].filter((item) => item.sequence > after);
    },
  } as unknown as ApiClient;

  let panel!: ReactTestRenderer;
  await act(async () => {
    panel = create(<EvolveDetail client={api} onError={() => {}} onRunChanged={() => {}} run={run()} />);
  });
  try {
    await act(async () => { await Promise.resolve(); });
    for (let index = 0; index < 10; index += 1) {
      await act(async () => { context.mock.timers.tick(900); });
      await act(async () => { stream.enqueue(encode(log(3 + index))); });
    }
    assert.equal(eventPaths(paths).includes("1"), true, `gap backfill afters: ${eventPaths(paths).join(",")}`);
    assert.equal(panel.root.findAllByType(RoundProgress).length, 1);
    assert.equal(panel.root.findByType(EvolveTree).props.candidates.length, 2);
    const afterFill = eventPaths(paths).length;
    await act(async () => { context.mock.timers.tick(900); });
    await act(async () => { stream.enqueue(encode(log(13))); });
    await act(async () => { context.mock.timers.tick(900); });
    assert.equal(eventPaths(paths).length, afterFill, "a filled gap stops extra HTTP reads while SSE stays live");
  } finally {
    await act(async () => panel.unmount());
    context.mock.timers.reset();
  }
});

test("a continuous live stream does not add gap backfill requests", async (context) => {
  context.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  setLanguage("zh-CN");
  const paths: string[] = [];
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const log = (sequence: number) => record(sequence, { level: "info", message: "npu stage: protenix", type: "log" });
  const api = {
    fetchStream: async (_path: string, init: RequestInit) => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        init.signal?.addEventListener("abort", () => controller.close(), { once: true });
      },
    })),
    request: async (path: string) => {
      paths.push(path);
      if (path.includes("/round")) return closedPlan("run-merge-1", "session-merge-1");
      const after = Number(new URL(path, "http://localhost").searchParams.get("after"));
      if (after === 0) return [seeded];
      return [seeded, selected, stage].filter((item) => item.sequence > after);
    },
  } as unknown as ApiClient;

  let panel!: ReactTestRenderer;
  await act(async () => {
    panel = create(<EvolveDetail client={api} onError={() => {}} onRunChanged={() => {}} run={run()} />);
  });
  try {
    await act(async () => { await Promise.resolve(); });
    await act(async () => {
      stream.enqueue(encode(seeded));
      stream.enqueue(encode(selected));
    });
    for (let index = 0; index < 10; index += 1) {
      await act(async () => { context.mock.timers.tick(900); });
      await act(async () => { stream.enqueue(encode(log(3 + index))); });
    }
    assert.deepEqual(eventPaths(paths), ["0"]);
    assert.equal(panel.root.findByType(RoundProgress).props.stage, "protenix");
  } finally {
    await act(async () => panel.unmount());
    context.mock.timers.reset();
  }
});

test("duplicate later frames, a failed first read, a long gap, stream close, terminal status and run switch stay bounded", async (context) => {
  context.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  setLanguage("zh-CN");
  const paths: string[] = [];
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let reads = 0;
  const log = (sequence: number) => record(sequence, { level: "info", message: "npu stage: protenix", type: "log" });
  const api = {
    fetchStream: async (_path: string, init: RequestInit) => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        init.signal?.addEventListener("abort", () => {
          try { controller.close(); } catch { /* already closed */ }
        }, { once: true });
      },
    })),
    request: async (path: string) => {
      paths.push(path);
      if (path.includes("/round")) return closedPlan("run-merge-1", "session-merge-1");
      if (path.includes("run-merge-2")) return [record(1, { baselineScore: 0.4, nodeIndex: 0, type: "seeded" })];
      reads += 1;
      if (reads === 1) throw new Error("first snapshot failed");
      const after = Number(new URL(path, "http://localhost").searchParams.get("after"));
      if (after === 0) return [seeded];
      return [];
    },
  } as unknown as ApiClient;

  let panel!: ReactTestRenderer;
  await act(async () => {
    panel = create(<EvolveDetail client={api} onError={() => {}} onRunChanged={() => {}} run={run()} />);
  });
  try {
    await act(async () => { await Promise.resolve(); });
    await act(async () => {
      stream.enqueue(encode(log(3)));
      stream.enqueue(encode(log(3)));
    });
    for (let index = 0; index < 6; index += 1) {
      await act(async () => { context.mock.timers.tick(2_000); });
      await act(async () => { stream.enqueue(encode(log(3))); });
    }
    const gapReads = eventPaths(paths).filter((after) => after === "0").length;
    assert.equal(gapReads >= 2, true, `long gap retries: ${eventPaths(paths).join(",")}`);
    assert.equal(gapReads <= 8, true, `gap reads stayed bounded: ${eventPaths(paths).join(",")}`);
    assert.equal(panel.root.findAllByType(RoundProgress).length, 0);

    await act(async () => { stream.close(); });
    await act(async () => { await Promise.resolve(); });
    await act(async () => { context.mock.timers.tick(2_000); });
    assert.equal(eventPaths(paths).includes("0"), true);

    await act(async () => {
      panel.update(<EvolveDetail client={api} onError={() => {}} onRunChanged={() => {}} run={run({ status: "failed" })} />);
    });
    await act(async () => { await Promise.resolve(); });
    assert.equal(panel.root.findAllByType(RoundProgress).length, 0);

    const beforeSwitch = eventPaths(paths).length;
    await act(async () => {
      panel.update(<EvolveDetail
        client={api}
        onError={() => {}}
        onRunChanged={() => {}}
        run={run({ id: "run-merge-2", lastSeq: 1, status: "succeeded" })}
      />);
    });
    await act(async () => { await Promise.resolve(); });
    assert.equal(panel.root.findByType(EvolveTree).props.candidates.length, 1);
    assert.equal(eventPaths(paths).length > beforeSwitch, true);
  } finally {
    await act(async () => panel.unmount());
    context.mock.timers.reset();
  }
});
