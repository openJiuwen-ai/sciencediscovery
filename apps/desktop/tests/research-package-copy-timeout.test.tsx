// Synthetic desktop regression. No network or actual package operations.
import { createTest } from "../../../test/support/tagged/compat.mjs";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import React from "react";
import { TEXT } from "../src/text.js";
import { ResearchPackage } from "../src/views/ResearchPackage.js";
import { act, create } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const text = TEXT.researchPackage;
const route = "/api/sessions/A/research-continuations";
const createdAt = "2026-01-01T00:00:00.000Z";

async function flush(fn: () => void) {
  await act(async () => { fn(); await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
}

async function mount(context: TestContext) {
  const globals = globalThis as { document?: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };
  const oldDoc = Object.getOwnPropertyDescriptor(globals, "document");
  const oldAct = Object.getOwnPropertyDescriptor(globals, "IS_REACT_ACT_ENVIRONMENT");
  const posts: string[] = [], opened: string[] = [], unexpected: string[] = [];
  const signals: Array<AbortSignal | undefined> = [];
  const operation = { sourceSessionId: "A", id: "op-A", createdAt };
  const client = {
    request: async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "POST" && path === route) {
        posts.push(JSON.parse(String(init?.body)).requestId);
        return posts.length === 1 ? { ...operation, state: "copying" }
          : { ...operation, state: "ready", entrySessionId: "copy-A", sessionIds: ["copy-A"] };
      }
      if (method === "GET" && path === route + "/op-A") {
        const signal = init?.signal ?? undefined;
        signals.push(signal);
        // A request accepts the connection but never completes the JSON body.
        // It settles only when the consumer actually cancels the transport.
        return new Promise<never>((_, reject) => {
          if (signal?.aborted) reject(signal.reason);
          else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      unexpected.push(method + " " + path);
      throw new Error("Unscripted client call");
    },
  };
  const projects = [{ id: "p1", name: "Inbox", createdAt, remoteRunnerHostIds: [], settingsOverrides: {} }];
  const element = (id: string) => <ResearchPackage client={client as never} projects={projects} request={undefined}
    detail={{ id, title: id, projectId: "p1", messages: [], researchSnapshot: {
      operationId: "snapshot-" + id, packageChecksum: "sum-" + id, role: "imported_snapshot",
      state: "ready", sessionIds: [id], createdAt, continuationAvailable: true,
    } } as never}
    onRefresh={async () => {}} onOpen={id => { opened.push(id); }} />;
  let view!: ReturnType<typeof create>;
  const unmount = () => flush(() => { view.unmount(); view = undefined as never; });
  context.after(async () => {
    try {
      if (view) await unmount();
      assert.deepEqual(unexpected, []);
    } finally {
      context.mock.timers.reset();
      if (oldDoc) Object.defineProperty(globals, "document", oldDoc);
      else delete globals.document;
      if (oldAct) Object.defineProperty(globals, "IS_REACT_ACT_ENVIRONMENT", oldAct);
      else delete globals.IS_REACT_ACT_ENVIRONMENT;
    }
  });
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  globals.document = { activeElement: null, addEventListener() {}, removeEventListener() {},
    querySelector: () => null, querySelectorAll: () => [] };
  context.mock.timers.enable({ apis: ["setTimeout"] });
  // Node's native AbortSignal.timeout uses a private timer, outside the fake clock.
  context.mock.method(AbortSignal, "timeout", (ms: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Synthetic deadline", "TimeoutError")), ms);
    return controller.signal;
  });
  await flush(() => { view = create(element("A")); });
  const button = () => {
    const control = view.root.findAll(n => n.type === "button" && String(n.props.children) === text.continue)[0];
    assert.ok(control);
    return control;
  };
  const click = () => {
    const control = button();
    assert.equal(control.props.disabled, false);
    return flush(() => { (control.props.onClick as () => void)(); });
  };
  const show = (id: string) => flush(() => { view.update(element(id)); });
  const tick = (ms: number) => flush(() => { context.mock.timers.tick(ms); });
  const alerts = () => view.root.findAll(n => n.props.role === "alert").map(n => String(n.props.children));
  await click();
  await tick(1000);
  assert.equal(signals.length, 1);
  assert.equal(button().props.disabled, true);
  return { posts, signals, opened, button, click, show, tick, alerts, unmount };
}

test("unanswered status reads exhaust the failure budget and manual retry uses the original request", async context => {
  const ui = await mount(context);
  // Leave ample virtual time for each deadline and each subsequent backoff.
  // Flush continuations between ticks so a new retry can arm its own timer.
  for (let i = 0; i < 12; i++) await ui.tick(60_000);
  assert.equal(ui.button().props.disabled, false, "a stuck GET must not disable manual retry forever");
  assert.deepEqual(ui.alerts(), [text.copyPollingFailed]);
  assert.equal(ui.signals.length, 5);
  assert.ok(ui.signals.every(signal => signal?.aborted));
  assert.deepEqual(ui.opened, []);
  assert.equal(ui.posts.length, 1);
  assert.ok(ui.posts[0]);
  await ui.click();
  await ui.tick(60_000);
  assert.deepEqual(ui.posts, [ui.posts[0], ui.posts[0]]);
  assert.equal(ui.signals.length, 5);
  assert.deepEqual(ui.opened, ["copy-A"]);
  assert.deepEqual(ui.alerts(), []);
});

test("a background copy survives session changes but unmount immediately cancels its pending status GET", async context => {
  const ui = await mount(context);
  await ui.show("B");
  assert.equal(ui.button().props.disabled, false);
  await ui.show("A");
  assert.equal(ui.button().props.disabled, true);
  assert.ok(!ui.signals[0]?.aborted);
  await ui.unmount();
  assert.equal(ui.signals[0]?.aborted, true, "unmount must cancel the in-flight request, not merely ignore its eventual result");
  await ui.tick(60_000);
  assert.equal(ui.posts.length, 1);
  assert.equal(ui.signals.length, 1);
  assert.deepEqual(ui.opened, []);
});
