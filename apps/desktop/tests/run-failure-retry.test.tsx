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

// The runner compiles JSX with the classic runtime, so React has to be in scope.
import React from "react";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { ApiClient } from "../src/api/client.js";
import type { ChatMessage, SessionDetail } from "../src/api/types.js";
import { emptyRunStream, type RunStreamState } from "../src/run-stream/model.js";
import type { RunReplay } from "../src/run-stream/replay.js";
import { retryBlockedReason } from "../src/app/send-gate.js";
import { formatRunFailure, isRetryableRunFailure } from "../src/run-failure.js";
import { getLanguage, setLanguage, TEXT } from "../src/text.js";
import { AssistantTurns } from "../src/views/AssistantTurn.js";
import { Conversation } from "../src/views/Conversation.js";
import { retryAnchorContent } from "../src/views/retry-prompt.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

const { describe, it } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const client = new Proxy({} as ApiClient, {
  get: () => () => Promise.reject(new Error("no request is expected from a static render")),
});

function render(
  run: Partial<RunStreamState>,
  options: { onRetry?: () => void; retryBlockedReason?: string } = {},
): string {
  return renderToStaticMarkup(
    <AssistantTurns
      client={client}
      onDecide={() => Promise.resolve()}
      onRetry={options.onRetry}
      retryBlockedReason={options.retryBlockedReason}
      run={{ ...emptyRunStream(), modelName: "m", runId: "r1", ...run }}
      sessionId="s1"
    />,
  );
}

function button(root: ReactTestInstance): ReactTestInstance | undefined {
  return root.findAll((node) => node.type === "button" && node.props.className === "run-failure-retry")[0];
}

describe("retry on a failed run (#1844)", () => {
  it("offers 重试 for a failure a second send can clear, and calls it", async () => {
    let calls = 0;
    let renderer: ReactTestRenderer | undefined;
    await act(async () => {
      renderer = create(
        <AssistantTurns
          client={client}
          onDecide={() => Promise.resolve()}
          onRetry={() => { calls += 1; }}
          run={{ ...emptyRunStream(), error: { code: "timeout", message: "gateway stalled" }, modelName: "m", runId: "r1", status: "failed", terminal: true }}
          sessionId="s1"
        />,
      );
    });
    assert.ok(renderer !== undefined);
    const control = button(renderer.root);
    assert.ok(control !== undefined, "the card draws no retry control");
    assert.equal(control.props.disabled, false);
    await act(async () => { control.props.onClick(); });
    assert.equal(calls, 1);

    // The static render carries the same control under the technical details.
    const html = render({ error: { code: "timeout", message: "gateway stalled" }, status: "failed", terminal: true }, { onRetry: () => {} });
    assert.match(html, /class="run-failure-actions"/u);
    assert.ok(html.includes(TEXT.runFailure.retry));
  });

  it("does not offer retry when the model is missing", () => {
    // The transcript already shows its own route to the setting, and a resend
    // would fail the same way. No card, so no control either.
    const html = render(
      { error: { code: "SESSION_MODEL_UNAVAILABLE", message: "The session model is not available" }, status: "failed", terminal: true },
      { onRetry: () => {} },
    );
    assert.doesNotMatch(html, /run-failure-row/u);
    assert.doesNotMatch(html, /run-failure-retry/u);
  });

  it("offers a retry once a rejected credential has been refreshed", () => {
    // The card's own sentence sends the reader to the model registry first;
    // re-sending is what they come back for, so the control is there too.
    const html = render({ error: { code: "unauthorized", message: "401" }, status: "failed", terminal: true }, { onRetry: () => {} });
    assert.match(html, /class="run-failure-retry"/u);
    assert.ok(html.includes(TEXT.runFailure.retry));
  });

  it("leaves the control off a failure a second send cannot clear", () => {
    // A missing key and a deleted model are settings, not a transient failure:
    // the card explains them and offers no button (#1844).
    for (const code of ["model-credential-missing", "SESSION_MODEL_UNAVAILABLE"]) {
      const html = render({ error: { code, message: "refused" }, status: "failed", terminal: true }, { onRetry: () => {} });
      assert.doesNotMatch(html, /class="run-failure-retry"/u, code);
    }
    // A malformed tool call can be written correctly on the next attempt.
    assert.match(
      render({ error: { code: "invalid-tool-call", message: "bad call" }, status: "failed", terminal: true }, { onRetry: () => {} }),
      /class="run-failure-retry"/u,
    );
  });

  it("keeps the control but explains why a read-only transcript cannot use it", () => {
    const html = render(
      { error: { code: "server-error", message: "upstream 502" }, status: "failed", terminal: true },
      { onRetry: () => {}, retryBlockedReason: TEXT.runFailure.retryBlockedReadOnly },
    );
    assert.match(html, /class="run-failure-retry"/u);
    assert.match(html, /disabled=""/u);
    assert.ok(html.includes(TEXT.runFailure.retryBlockedReadOnly));
  });

  it("offers the same control for an interruption, but not for a cancellation", () => {
    const interrupted = render({ status: "interrupted", terminal: true }, { onRetry: () => {} });
    // The hairline row keeps its centred word; the control is the row below it.
    assert.match(interrupted, /<\/div><div class="status-divider-actions">/u);
    assert.match(interrupted, /status-divider-retry/u);
    assert.ok(interrupted.includes(TEXT.runFailure.retry));

    const cancelled = render({ status: "cancelled", terminal: true }, { onRetry: () => {} });
    assert.doesNotMatch(cancelled, /status-divider-retry/u);
  });

  it("names the control for what it repeats, in both languages", () => {
    // Literal labels on purpose: the labels are the change this PR carries,
    // and a reading through the dictionary would keep passing if the copy were
    // reverted.
    const before = getLanguage();
    try {
      for (const [locale, label] of [["zh-CN", "重试本轮"], ["en", "Retry this turn"]] as const) {
        setLanguage(locale);
        const failed = render({ error: { code: "timeout", message: "opaque" }, status: "failed", terminal: true }, { onRetry: () => {} });
        assert.match(failed, new RegExp(`class="run-failure-retry"[^>]*>${label}<`, "u"), locale);
        const interrupted = render({ status: "interrupted", terminal: true }, { onRetry: () => {} });
        assert.match(interrupted, new RegExp(`status-divider-retry"[^>]*>${label}<`, "u"), locale);
      }
    } finally {
      setLanguage(before);
    }
  });

  it("sorts the codes a retry can clear from the ones that need a setting first", () => {
    // Every class whose own copy advises a retry must also offer the control:
    // a card that says "retry" while withholding the button contradicts itself.
    const retryable = ["timeout", "rate-limited", "semantic-error", "server-error",
      "stream-dropped", "stream-unreadable", "transport-error", "evolve-unavailable",
      "invalid-tool-call", "unauthorized"];
    for (const code of retryable) {
      assert.equal(isRetryableRunFailure(code), true, code);
    }
    for (const locale of ["en", "zh-CN"] as const) {
      const before = getLanguage();
      setLanguage(locale);
      try {
        for (const code of retryable) {
          // The advice and the control must agree in both languages, so the check
          // reads the wording the reader actually sees rather than the code alone.
          assert.match(formatRunFailure(code), locale === "en" ? /retry/i : /重试/, `${locale} ${code} advises a retry, so it must offer one`);
        }
      } finally {
        // The language is shared file-wide state; leaving it on `en` here would
        // decide what every later test in this file sees.
        setLanguage(before);
      }
    }
    for (const code of ["SESSION_MODEL_UNAVAILABLE", "model-credential-missing", "content-policy", "context-window-exceeded", undefined, "unknown-code"]) {
      assert.equal(isRetryableRunFailure(code), false, String(code));
    }
  });

  it("re-sends the user message the run started from, and only that", () => {
    const question: ChatMessage = { content: "把三次测量做成一张图", createdAt: "2026-01-01T00:00:00.000Z", id: "q1", role: "user" };
    const answer: ChatMessage = { content: "好的", createdAt: "2026-01-01T00:01:00.000Z", id: "a1", role: "assistant" };
    const replay = (userMessageId?: string): RunReplay => ({ runId: "r1", state: emptyRunStream(), userMessageId });

    assert.equal(retryAnchorContent(replay("q1"), [question, answer]), "把三次测量做成一张图");
    // An anchor that is no longer in the transcript is not guessed at.
    assert.equal(retryAnchorContent(replay("gone"), [question, answer]), undefined);
    // Nor is an anchor that is not the reader's own message.
    assert.equal(retryAnchorContent(replay("a1"), [question, answer]), undefined);
    assert.equal(retryAnchorContent(replay(), [question, answer]), undefined);

    // A wake or a configuration resume is stored as a user-role message with a
    // synthetic body, sometimes empty. Neither is text the reader wrote, and an
    // empty one would be a button that sends nothing at all (#1847/F2).
    const wake: ChatMessage = { content: "", createdAt: "2026-01-01T00:02:00.000Z", id: "wake", kind: "wake_notice", role: "user" };
    const notice: ChatMessage = { content: "continued automatically", createdAt: "2026-01-01T00:03:00.000Z", id: "notice", kind: "configuration_notice", role: "user" };
    assert.equal(retryAnchorContent(replay("wake"), [wake]), undefined);
    assert.equal(retryAnchorContent(replay("notice"), [notice]), undefined);

    // A client auto-continuation is a real instruction the design still owes:
    // its text is re-sent, but only through the client's own channel (the
    // caller reads the run's clientOrigin), never as the reader's message.
    const continuation: ChatMessage = { content: "继续步骤 1/4。", createdAt: "2026-01-01T00:04:00.000Z",
      id: "auto", kind: "auto_continue_notice", role: "user" };
    assert.equal(retryAnchorContent(replay("auto"), [continuation]), "继续步骤 1/4。");
  });

  it("retries a client-sent turn on the client's channel, and a typed turn on the reader's", async () => {
    const continuation: ChatMessage = { content: "继续步骤 1/4。", createdAt: "2026-01-01T00:04:00.000Z",
      id: "auto", kind: "auto_continue_notice", role: "user" };
    const question: ChatMessage = { content: "把三次测量做成一张图", createdAt: "2026-01-01T00:00:00.000Z", id: "q1", role: "user" };
    const failed = (clientOrigin?: "auto_continue") => ({
      ...emptyRunStream(), clientOrigin, error: { code: "timeout" as const, message: "gateway stalled" },
      modelName: "m", runId: "r1", status: "failed" as const, terminal: true,
    });
    const sent: Array<{ content: string; origin?: string }> = [];
    const props = (messages: ChatMessage[], replay: RunReplay) => ({
      client,
      detail: { id: "session-1", messages } as unknown as SessionDetail,
      loading: false,
      onDecidePermission: () => Promise.resolve(),
      onRetryMessage: (content: string, origin?: string) => { sent.push({ content, origin }); },
      replays: [replay],
      run: emptyRunStream(),
      workspaceFiles: [],
    });
    const press = async (element: ReturnType<typeof props>): Promise<void> => {
      let renderer: ReactTestRenderer | undefined;
      await act(async () => { renderer = create(<Conversation {...element} />); });
      assert.ok(renderer !== undefined);
      const control = renderer.root.findAll((node) => node.type === "button" && node.props.className === "run-failure-retry")[0];
      assert.ok(control, "the failed client turn keeps its retry control");
      await act(async () => { control.props.onClick(); });
    };

    // The run's own origin is read, not the anchor's text: the retry goes back
    // out on the client's channel and stays a marked turn.
    await press(props([continuation], { runId: "r1", state: failed("auto_continue"), userMessageId: "auto" }));
    // A typed turn has no origin and keeps the reader's channel.
    await press(props([question], { runId: "r1", state: failed(), userMessageId: "q1" }));
    assert.deepEqual(sent, [
      { content: "继续步骤 1/4。", origin: "auto_continue" },
      { content: "把三次测量做成一张图", origin: undefined },
    ]);
  });

  it("withholds the live pending fallback for a client-sent turn", () => {
    // Before the run's message is persisted there is no anchor, only the
    // optimistic echo. For a client's own turn that echo must not become the
    // fallback: the retry would leave on the reader's channel unmarked, which
    // is the impersonation this fix removes. A typed echo still falls back.
    const question: ChatMessage = { content: "把三次测量做成一张图", createdAt: "2026-01-01T00:00:00.000Z", id: "q1", role: "user" };
    const failed = { ...emptyRunStream(), clientOrigin: "auto_continue" as const,
      error: { code: "timeout" as const, message: "gateway stalled" }, modelName: "m", runId: "r1",
      status: "failed" as const, terminal: true };
    const base = {
      client,
      detail: { id: "session-1", messages: [question] } as unknown as SessionDetail,
      loading: false,
      onDecidePermission: () => Promise.resolve(),
      onRetryMessage: () => undefined,
      replays: [],
      workspaceFiles: [],
    };
    const savedWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", {
      configurable: true, value: { setTimeout: (fn: () => void) => { fn(); return 0; }, clearTimeout: () => {} },
    });
    try {
      const auto = renderToStaticMarkup(<Conversation {...base} pending={{ content: "继续步骤 1/4。", kind: "auto_continue_notice" }} run={failed} />);
      assert.doesNotMatch(auto, /run-failure-retry/u, "an unpersisted client turn gets no retry on the reader's channel");
      const typed = renderToStaticMarkup(<Conversation {...base} pending={{ content: "把三次测量做成一张图" }} run={{ ...failed, clientOrigin: undefined }} />);
      assert.match(typed, /run-failure-retry/u, "a typed pending message still falls back to its own text");
    } finally {
      if (savedWindow) Object.defineProperty(globalThis, "window", savedWindow);
      else Reflect.deleteProperty(globalThis, "window");
    }
  });

  it("refuses what the composer refuses, in the composer's order", () => {
    const model = { id: "m1" };
    const base = { jwReady: true, models: [model], running: false, selectedModelId: "m1" };
    assert.equal(retryBlockedReason(base), undefined);
    // A run in flight comes first: it is what the reader most needs to know.
    assert.equal(retryBlockedReason({ ...base, running: true, jwReady: false }),
      TEXT.runFailure.retryBlockedRunning);
    // The cluster still booting is not "no model": it clears by itself.
    assert.equal(retryBlockedReason({ ...base, jwReady: false }), TEXT.composer.jwBlocked);
    // An archived Session gets the composer's own archived sentence; an
    // imported snapshot gets the generic read-only one.
    assert.equal(retryBlockedReason({ ...base, readOnly: "archived" }), TEXT.errors.archivedComposer);
    assert.equal(retryBlockedReason({ ...base, readOnly: "evidence" }), TEXT.runFailure.retryBlockedReadOnly);
    // The selected model must be offered, not merely some model: a Session
    // override that left the catalogue, or a credits model while signed out,
    // disables the composer and so must disable this.
    assert.equal(retryBlockedReason({ ...base, selectedModelId: "gone" }), TEXT.runFailure.retryBlockedNoModel);
    assert.equal(retryBlockedReason({ ...base, models: [], selectedModelId: undefined }), TEXT.runFailure.retryBlockedNoModel);
  });

  it("draws nothing on a live run this window did not send, and sends only its own pending", async () => {
    const question: ChatMessage = { content: "把三次测量做成一张图", createdAt: "2026-01-01T00:00:00.000Z", id: "q1", role: "user" };
    const wake: ChatMessage = { content: "", createdAt: "2026-01-01T00:02:00.000Z", id: "wake", kind: "wake_notice", role: "user" };
    const failedRun = { ...emptyRunStream(), error: { code: "timeout", message: "gateway stalled" }, modelName: "m", runId: "r1", status: "failed" as const, terminal: true };
    let sent: string[] = [];
    const base = {
      client,
      detail: { id: "session-1", messages: [question, wake] } as unknown as SessionDetail,
      loading: false,
      onDecidePermission: () => Promise.resolve(),
      onRetryMessage: (content: string) => { sent.push(content); },
      replays: [],
      run: failedRun,
      workspaceFiles: [],
    };

    // No pending: the newest user row is a wake notice, not this run's message.
    // The card may still be drawn for the failure, but the control must not be.
    const withoutPending = renderToStaticMarkup(<Conversation {...base} />);
    assert.match(withoutPending, /run-failure-row/u);
    assert.doesNotMatch(withoutPending, /run-failure-retry/u);

    // With pending, the live run's own text is what the control sends. The
    // live branch arms a `window.setTimeout` beat; the renderer has no DOM, so
    // give it the one method the beat needs and fire it immediately.
    const savedWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { setTimeout: (fn: () => void) => { fn(); return 0; }, clearTimeout: () => {} },
    });
    let renderer: ReactTestRenderer | undefined;
    try {
      await act(async () => {
        renderer = create(<Conversation {...base} detail={{ id: "session-1", messages: [question] } as unknown as SessionDetail} pending={{ content: "把三次测量做成一张图" }} />);
      });
    } finally {
      if (savedWindow) Object.defineProperty(globalThis, "window", savedWindow);
      else Reflect.deleteProperty(globalThis, "window");
    }
    assert.ok(renderer !== undefined);
    const control = renderer.root.findAll((node) => node.type === "button" && node.props.className === "run-failure-retry")[0];
    assert.ok(control !== undefined, "no retry control on a live run with a pending message");
    await act(async () => { control.props.onClick(); });
    assert.deepEqual(sent, ["把三次测量做成一张图"]);
  });

  it("offers Retry on a pre-dispatch Evolve readiness failure anchored to its persisted question", async () => {
    const question: ChatMessage = {
      content: "/evolve-design --algorithm puct 让压缩比更高",
      createdAt: "2026-01-01T00:00:00.000Z",
      id: "q1",
      kind: "message",
      role: "user",
    };
    const failedRun = {
      ...emptyRunStream(),
      error: {
        code: "evolve-unavailable",
        message: "Evolve is not initialized or unavailable. Select Init Evolve or check the configured service.",
      },
      modelName: "m",
      runId: "r1",
      status: "failed" as const,
      terminal: true,
    };
    const sent: string[] = [];
    let renderer: ReactTestRenderer | undefined;
    await act(async () => {
      renderer = create(
        <Conversation
          client={client}
          detail={{ id: "session-1", messages: [question] } as unknown as SessionDetail}
          loading={false}
          onDecidePermission={() => Promise.resolve()}
          onRetryMessage={(content: string) => { sent.push(content); }}
          replays={[{ runId: "r1", state: failedRun, userMessageId: "q1" }]}
          run={emptyRunStream()}
          workspaceFiles={[]}
        />,
      );
    });
    assert.ok(renderer !== undefined);
    const control = renderer.root.findAll((node) =>
      node.type === "button" && node.props.className === "run-failure-retry")[0];
    assert.ok(control !== undefined, "a readiness refusal anchored to its persisted question must offer Retry");
    await act(async () => { control.props.onClick(); });
    assert.deepEqual(sent, [question.content]);
  });

  it("wires the control to the failed run's own message, and withholds it otherwise", async () => {
    const question: ChatMessage = { content: "把三次测量做成一张图", createdAt: "2026-01-01T00:00:00.000Z", id: "q1", role: "user" };
    const wake: ChatMessage = { content: "", createdAt: "2026-01-01T00:02:00.000Z", id: "wake", kind: "wake_notice", role: "user" };
    const failedRun = { ...emptyRunStream(), error: { code: "timeout", message: "gateway stalled" }, modelName: "m", runId: "r1", status: "failed" as const, terminal: true };
    let sent: string[] = [];
    const props = (messages: ChatMessage[], replay: RunReplay) => ({
      client,
      detail: { id: "session-1", messages } as unknown as SessionDetail,
      loading: false,
      onDecidePermission: () => Promise.resolve(),
      onRetryMessage: (content: string) => { sent.push(content); },
      replays: [replay],
      run: emptyRunStream(),
      workspaceFiles: [],
    });

    // The anchor is in the transcript: the control sends exactly that text.
    let renderer: ReactTestRenderer | undefined;
    await act(async () => {
      renderer = create(<Conversation {...props([question], { runId: "r1", state: failedRun, userMessageId: "q1" })} />);
    });
    assert.ok(renderer !== undefined);
    const control = renderer.root.findAll((node) => node.type === "button" && node.props.className === "run-failure-retry")[0];
    assert.ok(control !== undefined, "no retry control on a failed replay with an anchor");
    await act(async () => { control.props.onClick(); });
    assert.deepEqual(sent, ["把三次测量做成一张图"]);

    // A trailing replay has neither its answer nor its start message in the
    // transcript. The card is still drawn, but the control must not fall back
    // to the newest message on screen — that would send a different question.
    const trailing = renderToStaticMarkup(
      <Conversation {...props([question], { runId: "r1", state: failedRun })} />,
    );
    assert.match(trailing, /run-failure-row/u);
    assert.doesNotMatch(trailing, /run-failure-retry/u);

    // An automatic wake is not the reader's message either.
    const wakeHtml = renderToStaticMarkup(
      <Conversation {...props([wake], { runId: "r1", state: failedRun, userMessageId: "wake" })} />,
    );
    assert.match(wakeHtml, /run-failure-row/u);
    assert.doesNotMatch(wakeHtml, /run-failure-retry/u);
  });
});
