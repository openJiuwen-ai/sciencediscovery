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

// #2592: when a run settles right after a tool call, the live run is replaced
// by its replay. The card must stay open, keep its lazy read, and finish the
// final read it already started instead of remounting collapsed.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { afterEach, test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
// The test runner compiles JSX with the classic runtime, so React has to be in
// scope even though the app itself uses the automatic one.
import React from "react";

import type { ApiClient } from "../src/api/client.js";
import type { ChatMessage, SessionDetail, SessionRunEvent } from "../src/api/types.js";
import { emptyRunStream, type RunStreamState } from "../src/run-stream/model.js";
import type { RunReplay } from "../src/run-stream/replay.js";
import { setLanguage, TEXT } from "../src/text.js";
import { Conversation } from "../src/views/Conversation.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The run clock used by a live run reads `window.setInterval`. */
Object.defineProperty(globalThis, "window", {
  configurable: true,
  writable: true,
  value: {
    clearInterval: (handle?: number) => clearInterval(handle),
    clearTimeout: (handle?: number) => clearTimeout(handle),
    setInterval: (handler: () => void, timeout?: number) => setInterval(handler, timeout),
    setTimeout: (handler: () => void, timeout?: number) => setTimeout(handler, timeout),
  },
});

afterEach(() => setLanguage("zh-CN"));

const SESSION = "session-handoff";
const OTHER_SESSION = "session-other";
const RUN = "run-handoff";
const TOOL = "call-handoff";
const STREAM = `tool-${TOOL}`;

function outputRecord(chunk: string): SessionRunEvent[] {
  return [{
    createdAt: "2026-01-01T00:00:00.000Z",
    event: { chunk, toolCallId: TOOL, type: "tool.output" },
    runId: RUN,
    sequence: 1,
    sessionId: SESSION,
  }];
}

function message(id: string, role: ChatMessage["role"], content: string): ChatMessage {
  return { content, createdAt: "2026-01-01T00:00:00.000Z", id, role };
}

function session(id: string, messages: ChatMessage[] = []): SessionDetail {
  return { id, messages } as never;
}

function toolRun(
  runId: string,
  status: "running" | "completed",
  options: { omitOutputStream?: boolean } = {},
): RunStreamState {
  return {
    ...emptyRunStream(),
    modelName: "m",
    runId,
    status,
    terminal: status !== "running",
    turns: [{
      responses: [{ content: "", responseId: "answer-1", settled: status !== "running", truncated: false }],
      subagents: [],
      thinking: "",
      thinkingTruncated: false,
      tools: [{
        after: 0,
        id: TOOL,
        trace: {
          id: TOOL,
          name: "run_shell",
          ...(options.omitOutputStream === true ? {} : { outputStream: STREAM }),
          status,
        },
      }],
      turn: 1,
    }],
  };
}

function replayState(runId: string, options: { omitOutputStream?: boolean } = {}): RunStreamState {
  const state = toolRun(runId, "completed", options);
  return {
    ...state,
    turns: [{
      ...state.turns[0]!,
      responses: [{ content: "Owned final answer.", responseId: "answer-1", settled: true, truncated: false }],
    }],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, reject, resolve };
}

interface MockApi {
  client: ApiClient;
  reads: string[];
  finalRead: ReturnType<typeof deferred<SessionRunEvent[]>>;
  releaseFinal(): void;
}

function mockApi(options: { finalChunk?: string; partialChunk?: string } = {}): MockApi {
  const reads: string[] = [];
  const finalRead = deferred<SessionRunEvent[]>();
  const partialChunk = options.partialChunk ?? "stdout: owned-partial-output";
  const finalChunk = options.finalChunk ?? "stdout: owned-final-output";
  const client = {
    request: (path: string) => {
      if (path.includes(`/streams/${STREAM}/events`)) {
        reads.push(path);
        if (reads.length === 1) return Promise.resolve(outputRecord(partialChunk));
        if (reads.length === 2) return finalRead.promise;
        return Promise.reject(new Error(`unexpected extra stream read: ${path}`));
      }
      if (path.endsWith("/usage")) return Promise.resolve({ byRun: [], invocations: [] });
      if (path.endsWith("/runs")) return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected request: ${path}`));
    },
  } as unknown as ApiClient;
  return {
    client,
    finalRead,
    reads,
    releaseFinal: () => finalRead.resolve(outputRecord(finalChunk)),
  };
}

function element(
  client: ApiClient,
  detail: SessionDetail,
  run: RunStreamState,
  replays: readonly RunReplay[] = [],
) {
  return (
    <Conversation
      client={client}
      detail={detail}
      loading={false}
      onDecidePermission={() => Promise.resolve()}
      replays={replays}
      run={run}
      workspaceFiles={[]}
    />
  );
}

function toolCard(renderer: ReactTestRenderer): ReactTestInstance {
  const cards = renderer.root.findAllByType("details")
    .filter((node) => String(node.props.className ?? "").startsWith("msg-collapse tool-card"));
  assert.equal(cards.length, 1, "the transcript must draw exactly one tool card");
  return cards[0]!;
}

function openCard(renderer: ReactTestRenderer): void {
  const card = toolCard(renderer);
  (card.props.onToggle as (event: { currentTarget: { open: boolean } }) => void)({ currentTarget: { open: true } });
}

function markup(renderer: ReactTestRenderer): string {
  return JSON.stringify(renderer.toJSON());
}

test("a tool card stays open and finishes its final read across the live-run to replay handoff", async () => {
  const api = mockApi();
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => {
      renderer = create(element(api.client, session(SESSION, [message("question-1", "user", "Run the command")]), toolRun(RUN, "running")));
      await Promise.resolve();
    });

    // The reader expands the running card: one read fetches the partial output.
    const running = toolCard(renderer);
    assert.equal(running.props.open, false);
    await act(async () => {
      openCard(renderer);
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(toolCard(renderer).props.open, true);
    assert.equal(api.reads.length, 1);
    assert.match(markup(renderer), /owned-partial-output/);

    // The tool completes while the run is still live: a second read starts for
    // the final output and is deliberately held in flight.
    await act(async () => {
      renderer.update(element(api.client, session(SESSION, [message("question-1", "user", "Run the command")]), toolRun(RUN, "completed")));
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(api.reads.length, 2, "a running-to-completed status change must issue the final read once");
    assert.equal(toolCard(renderer).props.open, true);

    // The run settles and is drawn as a replay replacing the answer. This
    // replaces the live AssistantTurns subtree and mounts a fresh ToolCard.
    const settled = replayState(RUN);
    const replays: RunReplay[] = [{
      messageId: "answer-1",
      runId: RUN,
      state: settled,
      userMessageId: "question-1",
    }];
    await act(async () => {
      renderer.update(element(
        api.client,
        session(SESSION, [
          message("question-1", "user", "Run the command"),
          message("answer-1", "assistant", "Owned final answer."),
        ]),
        emptyRunStream(),
        replays,
      ));
      await Promise.resolve();
    });

    const remounted = toolCard(renderer);
    assert.equal(remounted.props.open, true, "the card must remain expanded across the handoff");
    assert.equal(api.reads.length, 2, "the handoff must reuse the in-flight final read instead of issuing another");
    assert.match(markup(renderer), /owned-partial-output/, "the cached read survives the handoff while the final read is pending");

    // The final read started before the handoff resolves after the remount.
    await act(async () => {
      api.releaseFinal();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(toolCard(renderer).props.open, true);
    assert.equal(api.reads.length, 2, "settling the preserved read must not issue a duplicate request");
    assert.match(markup(renderer), /owned-final-output/);
  } finally {
    await act(async () => { renderer?.unmount(); });
  }
});

test("opening a session starts collapsed and never reuses another session's cached tool output", async () => {
  const first = mockApi({ finalChunk: "stdout: first-session-output", partialChunk: "stdout: first-session-partial" });
  const second = mockApi({ finalChunk: "stdout: second-session-output", partialChunk: "stdout: second-session-output" });
  const api = {
    request: (path: string) => path.includes(OTHER_SESSION)
      ? (second.client as unknown as { request: (p: string) => Promise<unknown> }).request(path)
      : (first.client as unknown as { request: (p: string) => Promise<unknown> }).request(path),
  } as unknown as ApiClient;
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => {
      renderer = create(element(api, session(SESSION), toolRun(RUN, "running")));
      await Promise.resolve();
    });
    await act(async () => {
      openCard(renderer);
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => { first.releaseFinal(); });
    await act(async () => {
      renderer.update(element(api, session(SESSION), toolRun(RUN, "completed")));
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(toolCard(renderer).props.open, true);
    assert.match(markup(renderer), /first-session-output/);

    // Switching sessions mounts a clean transcript: the same run/tool shape in
    // another session starts collapsed and reads its own output.
    await act(async () => {
      renderer.update(element(api, session(OTHER_SESSION), toolRun(RUN, "running")));
      await Promise.resolve();
    });
    assert.equal(toolCard(renderer).props.open, false, "a session switch starts the card collapsed");
    assert.doesNotMatch(markup(renderer), /first-session-output/);
    await act(async () => {
      openCard(renderer);
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.match(markup(renderer), /second-session-output/);
    assert.doesNotMatch(markup(renderer), /first-session-output/);
  } finally {
    await act(async () => { renderer?.unmount(); });
  }
});

test("a failed final read stays remembered across the handoff and card toggles", async () => {
  let reads = 0;
  const client = {
    request: (path: string) => {
      if (path.includes(`/streams/${STREAM}/events`)) {
        reads += 1;
        return Promise.reject(new Error("runner output unavailable"));
      }
      if (path.endsWith("/usage")) return Promise.resolve({ byRun: [], invocations: [] });
      if (path.endsWith("/runs")) return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected request: ${path}`));
    },
  } as unknown as ApiClient;
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => {
      renderer = create(element(client, session(SESSION), toolRun(RUN, "running")));
      await Promise.resolve();
    });
    await act(async () => {
      openCard(renderer);
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      renderer.update(element(client, session(SESSION), toolRun(RUN, "completed")));
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(reads, 2);

    const settled = replayState(RUN);
    await act(async () => {
      renderer.update(element(
        client,
        session(SESSION, [
          message("question-1", "user", "Run the command"),
          message("answer-1", "assistant", "Owned final answer."),
        ]),
        emptyRunStream(),
        [{ messageId: "answer-1", runId: RUN, state: settled, userMessageId: "question-1" }],
      ));
      await Promise.resolve();
    });
    assert.equal(toolCard(renderer).props.open, true);
    assert.equal(reads, 2, "the handoff must not retry the failed read");
    assert.ok(markup(renderer).includes(TEXT.conversation.resultUnavailable));

    // Folding and reopening the card still remembers the same failure.
    await act(async () => {
      (toolCard(renderer).props.onToggle as (event: { currentTarget: { open: boolean } }) => void)({ currentTarget: { open: false } });
      await Promise.resolve();
    });
    assert.equal(toolCard(renderer).props.open, false);
    await act(async () => {
      openCard(renderer);
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(toolCard(renderer).props.open, true);
    assert.equal(reads, 2);
    assert.ok(markup(renderer).includes(TEXT.conversation.resultUnavailable));
  } finally {
    await act(async () => { renderer?.unmount(); });
  }
});

test("a completed trace without outputStream keeps the open card and cached partial output across the handoff", async () => {
  const api = mockApi();
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => {
      renderer = create(element(api.client, session(SESSION), toolRun(RUN, "running")));
      await Promise.resolve();
    });
    await act(async () => {
      openCard(renderer);
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(toolCard(renderer).props.open, true);
    assert.equal(api.reads.length, 1);
    assert.match(markup(renderer), /owned-partial-output/);

    // The completed trace omits outputStream (empty final output / progress-only
    // tool). Its stable identity must not change, so the open card and its
    // cached partial read remain visible.
    await act(async () => {
      renderer.update(element(
        api.client,
        session(SESSION, [message("question-1", "user", "Run the command")]),
        toolRun(RUN, "completed", { omitOutputStream: true }),
      ));
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(toolCard(renderer).props.open, true, "completion without outputStream must not collapse the card");
    assert.equal(api.reads.length, 1, "no stream remains to read after outputStream is omitted");
    assert.match(markup(renderer), /owned-partial-output/);
    assert.ok(String(toolCard(renderer).props.className).includes("is-completed"));

    const settled = replayState(RUN, { omitOutputStream: true });
    await act(async () => {
      renderer.update(element(
        api.client,
        session(SESSION, [
          message("question-1", "user", "Run the command"),
          message("answer-1", "assistant", "Owned final answer."),
        ]),
        emptyRunStream(),
        [{ messageId: "answer-1", runId: RUN, state: settled, userMessageId: "question-1" }],
      ));
      await Promise.resolve();
    });
    assert.equal(toolCard(renderer).props.open, true, "the replay card must restore the open state");
    assert.equal(api.reads.length, 1);
    assert.match(markup(renderer), /owned-partial-output/);
    assert.ok(String(toolCard(renderer).props.className).includes("is-completed"));
  } finally {
    await act(async () => { renderer?.unmount(); });
  }
});
