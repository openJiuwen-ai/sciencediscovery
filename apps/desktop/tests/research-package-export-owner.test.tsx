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
 * Export picker, submit, download and save belong to one client visit.
 * Unmounting or swapping the client must drop a late return: no follow-up
 * request, no write, no replayed dialog. The same client may still finish a
 * background export after an ordinary session switch, cancel, and retry.
 */
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import React from "react";

import { ApiRequestError } from "../src/api/client.js";
import { TEXT } from "../src/text.js";
import { openExportStreamWithRetry, ResearchPackage } from "../src/views/ResearchPackage.js";
import { act, create } from "./support/dom-renderer.js";

const t = TEXT.researchPackage;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const props = { onOpen: () => undefined, onRefresh: async () => undefined, projects: [] };
const preview = { estimatedBytes: 1024, files: [], omissions: [], revision: "r1" };
const pair = {
  revision: "r1",
  necessary: preview,
  complete: preview,
  completeWithTrajectory: preview,
  completeWithMemoryGraph: preview,
  completeWithTrajectoryAndMemoryGraph: preview,
};

function stubDocument(): () => void {
  const globals = globalThis as { document?: unknown };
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

async function settle(ticks = 8): Promise<void> {
  await act(async () => { for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve(); });
}

type Hold = "picker" | "submit" | "download" | "none";

function harness(hold: Hold = "none", queued = false) {
  const calls: string[] = [];
  const writes: string[] = [];
  const wait = Promise.withResolvers<void>();
  let canceled = false;
  let failDownload = false;
  const globals = globalThis as unknown as { window?: unknown };
  const previousWindow = globals.window;
  globals.window = {
    sdShell: {
      exportFile: {
        saveDialog: async () => {
          calls.push("choose");
          if (hold === "picker") await wait.promise;
          return canceled ? { canceled: true } : { canceled: false, token: "token-A" };
        },
        write: async (_token: string, data: ArrayBuffer) => {
          writes.push(new TextDecoder().decode(data));
          return { ok: true };
        },
        showInFolder: async () => ({ ok: true }),
        downloadsDir: async () => "C:\\Users\\me\\Downloads",
      },
      exportHistory: {
        list: async () => [],
        reveal: async () => ({ missing: false, ok: true }),
        forget: async () => ({ ok: true }),
      },
    },
  };
  const client = (owner: string) => ({
    request: async (path: string, init?: { method?: string }) => {
      if (path.startsWith("/api/sessions/")) {
        const id = path.split("/")[3]!;
        calls.push(`${owner} detail ${id}`);
        return { id, messages: [], title: id === "s1" ? "会话 A" : "会话 B" };
      }
      if (path.includes("/preview")) {
        calls.push(`${owner} preview`);
        return path.includes("defaults=1") ? pair : preview;
      }
      if (path.endsWith("/exports") && init?.method === "POST") {
        calls.push(`${owner} submit`);
        if (owner === "A" && hold === "submit") await wait.promise;
        return { filename: "pkg.sdresearch", id: "task-1", status: queued ? "queued" : "completed" };
      }
      if (path.includes("/exports/")) return { filename: "pkg.sdresearch", id: "task-1", status: "completed" };
      return {};
    },
    fetchStream: async () => {
      calls.push(`${owner} download`);
      if (owner === "A" && hold === "download") await wait.promise;
      if (failDownload) throw new Error("download-failed");
      return { blob: async () => new Blob([`simulated-${owner}`]) };
    },
  });
  return {
    calls, writes, wait,
    client,
    cancel: () => { canceled = true; },
    failNextDownload: () => { failDownload = true; },
    allowDownload: () => { failDownload = false; },
    restore: () => { globals.window = previousWindow; },
  };
}

function dialogOpen(view: ReturnType<typeof create>): boolean {
  return view.root.findAll((node) => typeof node.type === "string" && String(node.props.className ?? "").split(/\s+/u).includes("research-package-dialog")).length > 0;
}

function startButton(view: ReturnType<typeof create>) {
  return view.root.findAllByType("button").find((button) => button.props.className === "primary-button");
}

function click(button: { props: Record<string, unknown> } | undefined): void {
  assert.ok(button, "button missing");
  (button!.props.onClick as () => void)();
}

async function mountExport(client: unknown, sessionId = "s1") {
  let view!: ReturnType<typeof create>;
  await act(async () => {
    view = create(React.createElement(ResearchPackage, {
      ...props,
      client: client as never,
      request: { kind: "export", projectId: "p1", sessionId },
    }));
  });
  await settle();
  return view;
}

test("a retired picker, submit or download must not export after unmount", async () => {
  for (const hold of ["picker", "submit", "download"] as const) {
    const restoreDocument = stubDocument();
    const box = harness(hold);
    let view!: ReturnType<typeof create>;
    try {
      view = await mountExport(box.client("A"));
      const start = startButton(view);
      assert.ok(start, hold);
      assert.equal(start!.props.children, t.startExport);
      await act(async () => { click(start); });
      await settle();
      await act(async () => { view.unmount(); });
      await act(async () => { box.wait.resolve(); });
      await settle(12);
      assert.equal(box.writes.length, 0, `${hold} wrote after unmount`);
      if (hold === "picker") assert.equal(box.calls.includes("A submit"), false, "picker return submitted");
      if (hold === "submit") assert.equal(box.calls.includes("A download"), false, "submit return downloaded");
    } finally {
      box.wait.resolve();
      box.restore();
      restoreDocument();
    }
  }
});

test("swapping the client must not replay the old export dialog or query the old session", async () => {
  const restoreDocument = stubDocument();
  const box = harness();
  let view!: ReturnType<typeof create>;
  try {
    view = await mountExport(box.client("A"));
    assert.equal(dialogOpen(view), true);
    const cancel = view.root.findAllByType("button").find((button) => button.props.className === "secondary-button");
    await act(async () => { click(cancel); });
    await settle();
    assert.equal(dialogOpen(view), false);
    await act(async () => {
      view.update(React.createElement(ResearchPackage, {
        ...props,
        client: box.client("B") as never,
        request: undefined,
      }));
    });
    await settle();
    assert.equal(dialogOpen(view), false, "old export dialog reappeared");
    assert.equal(box.calls.some((call) => call.startsWith("B ")), false, "new client queried the old export");
  } finally {
    act(() => { view?.unmount(); });
    box.restore();
    restoreDocument();
  }
});

test("a late picker return after a client swap must not submit or write", async () => {
  const restoreDocument = stubDocument();
  const box = harness("picker");
  let view!: ReturnType<typeof create>;
  try {
    view = await mountExport(box.client("A"));
    const start = startButton(view);
    await act(async () => { click(start); });
    await settle();
    await act(async () => {
      view.update(React.createElement(ResearchPackage, {
        ...props,
        client: box.client("B") as never,
        request: undefined,
      }));
    });
    await settle();
    await act(async () => { box.wait.resolve(); });
    await settle(12);
    assert.equal(box.calls.includes("A submit"), false);
    assert.equal(box.writes.length, 0);
    assert.equal(dialogOpen(view), false);
  } finally {
    act(() => { view?.unmount(); });
    box.restore();
    restoreDocument();
  }
});

test("the same client still finishes a background export after an ordinary session switch", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const restoreDocument = stubDocument();
  const box = harness("none", true);
  const owner = box.client("A");
  let view!: ReturnType<typeof create>;
  try {
    view = await mountExport(owner);
    const start = startButton(view);
    await act(async () => { click(start); });
    await settle();
    await act(async () => {
      view.update(React.createElement(ResearchPackage, {
        ...props,
        client: owner as never,
        request: { kind: "export", projectId: "p1", sessionId: "s2" },
      }));
    });
    await settle();
    await act(async () => { context.mock.timers.tick(1_000); });
    await settle(12);
    assert.deepEqual(box.writes, ["simulated-A"]);
  } finally {
    act(() => { view?.unmount(); });
    box.restore();
    restoreDocument();
    context.mock.timers.reset();
  }
});

test("cancel leaves the current export dialog ready and writes nothing", async () => {
  const restoreDocument = stubDocument();
  const box = harness();
  box.cancel();
  let view!: ReturnType<typeof create>;
  try {
    view = await mountExport(box.client("A"));
    const start = startButton(view);
    await act(async () => { click(start); });
    await settle();
    assert.equal(box.writes.length, 0);
    assert.equal(box.calls.includes("A submit"), false);
    assert.equal(dialogOpen(view), true);
    assert.equal(!!startButton(view)?.props.disabled, false);
  } finally {
    act(() => { view?.unmount(); });
    box.restore();
    restoreDocument();
  }
});

test("a current download failure can still be retried on the same client", async () => {
  const restoreDocument = stubDocument();
  const box = harness();
  box.failNextDownload();
  const owner = box.client("A");
  let view!: ReturnType<typeof create>;
  try {
    view = await mountExport(owner);
    const start = startButton(view);
    await act(async () => { click(start); });
    await settle(12);
    assert.equal(box.writes.length, 0);
    await act(async () => {
      view.update(React.createElement(ResearchPackage, {
        ...props,
        client: owner as never,
        request: { kind: "export", projectId: "p1", sessionId: "s1" },
      }));
    });
    await settle();
    const retry = view.root.findAllByType("button").find((button) => button.props.children === t.retrySave);
    assert.ok(retry, "retry remains available after a current save failure");
    box.allowDownload();
    await act(async () => { click(retry); });
    await settle(12);
    assert.deepEqual(box.writes, ["simulated-A"]);
  } finally {
    act(() => { view?.unmount(); });
    box.restore();
    restoreDocument();
  }
});

test("a retired download retry does not issue another GET", async () => {
  let live = true;
  let attempts = 0;
  const client = {
    fetchStream: async () => {
      attempts += 1;
      if (attempts === 1) throw new ApiRequestError("unavailable", 503);
      return new Response("simulated-A");
    },
  };
  const pending = openExportStreamWithRetry(client as never, "p1", { filename: "pkg.sdresearch", id: "task-1", status: "completed" }, () => live);
  await Promise.resolve();
  live = false;
  await assert.rejects(pending);
  assert.equal(attempts, 1);
});

test("the current client still retries a transient download failure", async () => {
  let attempts = 0;
  const client = {
    fetchStream: async () => {
      attempts += 1;
      if (attempts === 1) throw new ApiRequestError("unavailable", 503);
      return new Response("simulated-A");
    },
  };
  const response = await openExportStreamWithRetry(client as never, "p1", { filename: "pkg.sdresearch", id: "task-1", status: "completed" });
  assert.equal(attempts, 2);
  assert.equal(response.status, 200);
});

test("a retired streaming save does not chunk or end after unmount", async () => {
  for (const hold of ["begin", "chunk"] as const) {
    const restoreDocument = stubDocument();
    const events: string[] = [];
    const wait = Promise.withResolvers<void>();
    const globals = globalThis as unknown as { window?: unknown };
    const previousWindow = globals.window;
    globals.window = {
      sdShell: {
        exportFile: {
          saveDialog: async () => ({ canceled: false, token: "token-A" }),
          write: async () => ({ ok: true }),
          streamBegin: async () => { events.push("begin"); if (hold === "begin") await wait.promise; return { ok: true }; },
          streamChunk: async () => { events.push("chunk"); if (hold === "chunk") await wait.promise; return { ok: true }; },
          streamEnd: async () => { events.push("end"); return { ok: true }; },
          streamAbort: async () => { events.push("abort"); return { ok: true }; },
          showInFolder: async () => ({ ok: true }),
          downloadsDir: async () => "C:\\Users\\me\\Downloads",
        },
        exportHistory: { list: async () => [], reveal: async () => ({ missing: false, ok: true }), forget: async () => ({ ok: true }) },
      },
    };
    const client = {
      request: async (path: string, init?: { method?: string }) => {
        if (path.startsWith("/api/sessions/")) return { id: "s1", messages: [], title: "会话 A" };
        if (path.includes("/preview")) return path.includes("defaults=1") ? pair : preview;
        if (path.endsWith("/exports") && init?.method === "POST") return { filename: "pkg.sdresearch", id: "task-1", status: "completed" };
        return {};
      },
      fetchStream: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode("simulated-A")); controller.close(); },
      })),
    };
    let view!: ReturnType<typeof create>;
    try {
      view = await mountExport(client);
      await act(async () => { click(startButton(view)); });
      for (let tick = 0; tick < 20 && !events.includes(hold); tick += 1) await settle(2);
      assert.ok(events.includes(hold), hold);
      await act(async () => { view.unmount(); });
      await act(async () => { wait.resolve(); });
      await settle(12);
      assert.equal(events.includes("end"), false, `${hold} ended after unmount`);
      assert.equal(events.filter((event) => event === "abort").length, 1, `${hold} abort once`);
    } finally {
      wait.resolve();
      globals.window = previousWindow;
      restoreDocument();
    }
  }
});
