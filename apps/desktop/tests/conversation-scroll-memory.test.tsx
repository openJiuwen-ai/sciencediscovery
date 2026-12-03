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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
// The test runner compiles JSX with the classic runtime, so React has to be in
// scope even though the app itself uses the automatic one.
import React from "react";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";
import type { ApiClient } from "../src/api/client.js";
import type { ChatMessage, SessionDetail } from "../src/api/types.js";
import { emptyRunStream, type RunStreamState } from "../src/run-stream/model.js";
import { Conversation } from "../src/views/Conversation.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const VIEWPORT = 600;

/**
 * A scroll node the way a browser has one: `scrollTop` never leaves
 * [0, scrollHeight - clientHeight], so a transcript that shrinks — or is
 * emptied on the way to the next Session — drags the offset down with it.
 */
class Scroller {
  clientHeight = VIEWPORT;
  private top = 0;
  private height = 0;

  get scrollHeight() { return this.height; }
  /** Layout, not a scroll: a shorter transcript clamps the reader's offset. */
  set scrollHeight(value: number) { this.height = value; this.top = Math.min(this.top, this.maxTop); }
  get scrollTop() { return this.top; }
  set scrollTop(value: number) { this.top = Math.min(Math.max(0, value), this.maxTop); }
  get maxTop() { return Math.max(0, this.height - this.clientHeight); }
}

/** `ResizeObserver` is undefined in Node; the transcript's growth branch needs
 *  one to fire on demand. */
const observers = new Set<() => void>();
(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
  private readonly callback: () => void;
  constructor(callback: () => void) { this.callback = callback; observers.add(callback); }
  observe() {}
  disconnect() { observers.delete(this.callback); }
};
/** Content that arrives after the pin — a card fetched a beat later. */
const grow = (scroller: Scroller, height: number) => {
  scroller.scrollHeight = height;
  for (const callback of [...observers]) callback();
};

const client = {
  request: async (path: string) => path.endsWith("/runs") ? [] : { byRun: [], invocations: [] },
} as unknown as ApiClient;

const RUN: RunStreamState = emptyRunStream();

function message(id: string, content: string): ChatMessage {
  return { content, createdAt: "2026-01-01T00:00:00.000Z", id, role: "user" };
}

function session(id: string, messages: ChatMessage[]): SessionDetail {
  return { id, messages } as never;
}

function element(detail: SessionDetail | undefined) {
  return <Conversation
    client={client}
    detail={detail}
    loading={false}
    onDecidePermission={async () => {}}
    replays={[]}
    run={RUN}
    workspaceFiles={[]}
  />;
}

/** The scroll event a browser reports for a position it did not watch being
 *  set: the clamp on the way out, or the restore on the way in. */
const scroll = (renderer: ReactTestRenderer) => {
  (renderer.root.findByProps({ className: "conversation" }).props.onScroll as () => void)();
};

async function open(height: number, detail: SessionDetail) {
  const scroller = new Scroller();
  scroller.scrollHeight = height;
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(element(detail), {
      createNodeMock: (node: { props: { className?: string } }) =>
        node.props.className === "conversation" ? scroller : {},
    });
  });
  return { renderer, scroller };
}

/**
 * A Session switch as `openSession` performs it: it clears the detail before it
 * sets the next one, so the emptied transcript clamps the offset to 0 and the
 * browser reports that as a scroll event, and then the target Session's
 * transcript is drawn in the next commit.
 */
async function switchTo(
  renderer: ReactTestRenderer,
  scroller: Scroller,
  detail: SessionDetail,
  height: number,
) {
  scroller.scrollHeight = 0;
  await act(async () => { renderer.update(element(undefined)); });
  // The emptied transcript clamps the offset and the browser reports it.
  scroll(renderer);
  scroller.scrollHeight = height;
  await act(async () => { renderer.update(element(detail)); });
  // The restore sets the offset itself, and the browser reports that too.
  scroll(renderer);
}

const questionA = [message("a-1", "question A")];
const questionB = [message("b-1", "question B")];

/** The record outlives the transcript on purpose, so a case that reused another
 *  case's Session id would inherit its offset. Each case opens its own ids. */
let caseNumber = 0;
function sessions() {
  caseNumber += 1;
  return {
    a: (messages: ChatMessage[]) => session(`case-${caseNumber}-a`, messages),
    b: (messages: ChatMessage[]) => session(`case-${caseNumber}-b`, messages),
  };
}

test("a Session keeps the offset the reader left it at", async () => {
  const { a, b } = sessions();
  const { renderer, scroller } = await open(3400, a(questionA));
  // The first paint of a Session the reader has not touched is its bottom.
  assert.equal(scroller.scrollTop, 2800, "A should first open at its bottom");
  // The reader scrolls up to read an earlier turn.
  scroller.scrollTop = 1000;
  scroll(renderer);
  await switchTo(renderer, scroller, b(questionB), 6000);
  // B is scrolled to its own bottom, as the Issue's repro does.
  scroller.scrollTop = scroller.maxTop;
  scroll(renderer);
  await switchTo(renderer, scroller, a(questionA), 3400);
  assert.equal(scroller.scrollTop, 1000, "A came back at B's bottom instead of where the reader left it");
  // An answer lands in A while the reader is still up in the transcript: the
  // scroll event it fires must not read as "the reader is at the bottom".
  grow(scroller, 3900);
  assert.equal(scroller.scrollTop, 1000, "content that arrived after the switch dragged A to its bottom");
});

test("the Session the reader comes back to is still where they left it, in both directions", async () => {
  const { a, b } = sessions();
  const { renderer, scroller } = await open(3400, a(questionA));
  await switchTo(renderer, scroller, b(questionB), 6000);
  assert.equal(scroller.scrollTop, 5400, "a Session opened for the first time should land at its bottom");
  // The reader reads an earlier turn of B.
  scroller.scrollTop = 800;
  scroll(renderer);
  // A is at its bottom when it is shown again, and the reader stays there.
  await switchTo(renderer, scroller, a(questionA), 3400);
  assert.equal(scroller.scrollTop, 2800, "A should come back where the reader left it");
  scroller.scrollTop = scroller.maxTop;
  scroll(renderer);
  await switchTo(renderer, scroller, b(questionB), 6000);
  assert.equal(scroller.scrollTop, 800, "B came back at A's bottom instead of where the reader left it");
});

test("following the bottom still works, and an up-scrolled reader is left alone", async () => {
  const { a, b } = sessions();
  const { renderer, scroller } = await open(3000, a(questionA));
  assert.equal(scroller.scrollTop, 2400);
  // A new message extends the transcript while the reader is at the bottom.
  scroller.scrollHeight = 3400;
  await act(async () => { renderer.update(element(a([...questionA, message("a-2", "answer A")]))); });
  assert.equal(scroller.scrollTop, 2800, "a new message did not follow the bottom");
  // Content that arrives after the pin — fetched a beat later — is followed too.
  grow(scroller, 3800);
  assert.equal(scroller.scrollTop, 3200, "content that arrived after the pin did not follow the bottom");
  // The reader scrolls up to read an earlier turn.
  scroller.scrollTop = 1000;
  scroll(renderer);
  scroller.scrollHeight = 4200;
  await act(async () => {
    renderer.update(element(a([...questionA, message("a-2", "answer A"), message("a-3", "question A again")])));
  });
  assert.equal(scroller.scrollTop, 1000, "a new message dragged a reader who was reading earlier turns");
  grow(scroller, 4600);
  assert.equal(scroller.scrollTop, 1000, "content that arrived after the pin dragged a reader who was reading earlier turns");
});

test("a Session opened for the first time in this process lands at its bottom", async () => {
  const { a, b } = sessions();
  const { renderer, scroller } = await open(3400, a(questionA));
  scroller.scrollTop = 1000;
  scroll(renderer);
  await switchTo(renderer, scroller, b(questionB), 1400);
  assert.equal(scroller.scrollTop, 800, "a fresh Session opened at the offset of the one before it");
});

test("the pinned height of one Session is not carried into the next", async () => {
  const { a, b } = sessions();
  const { renderer, scroller } = await open(1400, a(questionA));
  await switchTo(renderer, scroller, b(questionB), 6000);
  scroller.scrollTop = 1000;
  scroll(renderer);
  // Back to the short Session and forward again: B's restore must re-baseline
  // the pinned height on B's own transcript, not keep A's.
  await switchTo(renderer, scroller, a(questionA), 1400);
  await switchTo(renderer, scroller, b(questionB), 6000);
  assert.equal(scroller.scrollTop, 1000, "B should come back where the reader left it");
  // The browser reports the restored position as a scroll; read against A's
  // shorter transcript, that report would read as "the reader is at the bottom".
  scroll(renderer);
  scroller.scrollHeight = 6400;
  await act(async () => { renderer.update(element(b([...questionB, message("b-2", "answer B")]))); });
  assert.equal(scroller.scrollTop, 1000, "the previous Session's pinned height made a mid-scroll reader look like they were at the bottom");
});

test("a restore is what the reader sees, not a pin of the same commit", async () => {
  const { a, b } = sessions();
  const { renderer, scroller } = await open(3400, a(questionA));
  assert.equal(scroller.scrollTop, 2800);
  // Content arrived after the last pin and the transcript's growth callback has
  // not run yet, so the reader is still where they were: the discounted rule
  // counts that as following, at a position that is not the new bottom.
  scroller.scrollHeight = 6000;
  scroll(renderer);
  await switchTo(renderer, scroller, b(questionB), 1400);
  await switchTo(renderer, scroller, a(questionA), 6000);
  assert.equal(scroller.scrollTop, 2800, "the pin that belongs to the switch overrode the restored offset");
});

test("a Session keeps its offset across the welcome page", async () => {
  const { a } = sessions();
  const { renderer, scroller } = await open(3400, a(questionA));
  assert.equal(scroller.scrollTop, 2800);
  scroller.scrollTop = 1000;
  scroll(renderer);
  // 新建会话: the transcript is empty, so `App` draws its welcome page instead
  // of <Conversation> (`App.tsx:927`) and the instance that held the record
  // goes away with it. Coming back must land where the reader was, not at the
  // bottom.
  await act(async () => { renderer.unmount(); });
  const again = await open(3400, a(questionA));
  assert.equal(again.scroller.scrollTop, 1000, "a Session came back at its bottom after the welcome page");
  // The restored intent travels with the offset: a new answer must not yank
  // the reader who is still reading an earlier turn.
  grow(again.scroller, 3900);
  assert.equal(again.scroller.scrollTop, 1000, "content that arrived after the remount dragged the reader to the bottom");
});
