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
const { afterEach, test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
// The test runner compiles JSX with the classic runtime, so React has to be in
// scope even though the app itself is built with the automatic one.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { askedCheckpoints } from "../src/evolve/checkpoint.js";
import { setLanguage, TEXT } from "../src/text.js";
import { EvolveStallNotice } from "../src/views/EvolveStallNotice.js";

import { act, create } from "./support/dom-renderer.js";

// The language is module state; leave it as the next file expects it.
afterEach(() => setLanguage("zh-CN"));

function render(
  notice?: { reason: "stopped" | "unstarted" | "limit" } | { reason: "confirm"; step?: number; total?: number },
  busy = false,
): string {
  return renderToStaticMarkup(
    <EvolveStallNotice busy={busy} notice={notice} onSend={() => {}} />,
  );
}

test("a stall with no card says the search has not started", () => {
  // #1328: a design whose checkpoint arrived as prose (or whose
  // create_evolve_run created nothing) has no card to carry 「已停止自动续跑」.
  // The conversation has to say it instead, in words, at the place the design
  // stopped.
  const html = render({ reason: "stopped" });
  assert.match(html, /role="status"/);
  assert.match(html, /class="evolve-stall" data-reason="stopped"/);
  assert.match(html, /搜索还没开始/);
  assert.match(html, /同一步已经自动推过一次/);
  // The sentence is written out, not left to the reader to invent.
  assert.match(html, /发送下面这句话继续/);
  assert.ok(html.includes(TEXT.evolve.checkpoint.autoResume));
  assert.match(html, /class="evolve-stall-action"/);
});

test("a refused create_evolve_run is described as such", () => {
  // The call ran and no search exists: the answer holds the reason, so the
  // block must not claim the step was carried twice.
  const html = render({ reason: "unstarted" });
  assert.match(html, /data-reason="unstarted"/);
  assert.match(html, /调用过 create_evolve_run/);
  assert.doesNotMatch(html, /同一步已经自动推过一次/);
  assert.ok(html.includes(TEXT.evolve.checkpoint.autoResume));
});

test("a design that reached the automatic turn limit says so instead of blaming a repeated step", () => {
  // #3084: stopping on the cap is a different fact from refusing one repeated
  // step, and the notice has to name the automatic paid-turn limit explicitly.
  const html = render({ reason: "limit" });
  assert.match(html, /role="status"/);
  assert.match(html, /class="evolve-stall" data-reason="limit"/);
  assert.match(html, /自动续跑已达上限/);
  assert.match(html, /8 次自动付费回合/);
  // Not the repeated-step wording.
  assert.doesNotMatch(html, /同一步已经自动推过一次/);
  assert.doesNotMatch(html, /搜索还没开始/);
  // The reader can still continue by hand.
  assert.ok(html.includes(TEXT.evolve.checkpoint.autoResume));
  assert.match(html, /class="evolve-stall-action"/);
});

test("the limit notice works in English too", () => {
  setLanguage("en");
  const html = render({ reason: "limit" });
  assert.match(html, /data-reason="limit"/);
  assert.match(html, /Automatic turn limit reached/);
  assert.match(html, /8 automatic paid turns/);
  assert.doesNotMatch(html, /already carried once/);
  assert.doesNotMatch(html, /search has not started/);
  assert.ok(html.includes(TEXT.evolve.checkpoint.autoResume));
});

test("a design that is not stalled draws nothing", () => {
  assert.equal(render(), "");
});

test("a running turn disables the sentence's button", () => {
  // The same rule the checkpoint card follows: pressing while the assistant is
  // answering would send a message into a live run.
  const html = render({ reason: "stopped" }, true);
  assert.match(html, /class="evolve-stall-action" disabled=""/);
  assert.ok(html.includes(TEXT.evolve.checkpoint.busy));
});

test("pressing Send sends exactly the sentence the client would send", async () => {
  // The button replaces the client's automatic push; it has to send the same
  // text, or the model reads two different instructions for the same step.
  const sent: string[] = [];
  let view: ReturnType<typeof create> | undefined;
  await act(async () => {
    view = create(
      <EvolveStallNotice busy={false} notice={{ reason: "stopped" }} onSend={(text) => sent.push(text)} />,
    );
  });
  if (view === undefined) throw new Error("the stall notice did not mount");
  try {
    const button = view.root.findByProps({ className: "evolve-stall-action" });
    const onClick = button.props.onClick;
    if (typeof onClick !== "function") throw new Error("the send button has no handler");
    await act(async () => { onClick(); });
    assert.deepEqual(sent, [TEXT.evolve.checkpoint.autoResume]);
  } finally {
    view.unmount();
  }
});

test("a checkpoint written as prose is a hint, not a stop", () => {
  // #1610: the design is waiting for the reader on purpose, but the card and
  // its confirm button were never drawn. The block says only that, and writes
  // out the sentence the card's confirm button would have sent.
  const html = render({ reason: "confirm", step: 2, total: 4 });
  assert.match(html, /role="status"/);
  assert.match(html, /class="evolve-stall" data-reason="confirm"/);
  assert.match(html, /这个检查点没有生成卡片/);
  // The prose said 2/3 and the card counts 2/3 — never 2/2 from reusing the
  // prose denominator as `total` (#1066).
  assert.match(html, /检查点 2\/3 以普通文字到达/);
  assert.ok(html.includes(TEXT.evolve.checkpoint.confirmReply(2, askedCheckpoints(4))));
  assert.match(html, /确认检查点 2\/3，继续。/);
  // It must not claim the client stopped carrying an unattended design.
  assert.doesNotMatch(html, /自动续跑停在这一步/);
});

test("the confirm hint works in English, where the same session would dead-end", () => {
  setLanguage("en");
  const html = render({ reason: "confirm", step: 2, total: 4 });
  assert.match(html, /This checkpoint has no card/);
  assert.match(html, /checkpoint 2\/3 arrived as plain text/);
  assert.match(html, /Confirm checkpoint 2\/3, continue\./);
});

test("the confirm hint's button sends the sentence it prints", async () => {
  // The printed counter and the sent sentence are the same helper's output, so
  // a reader who presses the button answers exactly the step named above it.
  const sent: string[] = [];
  let view: ReturnType<typeof create> | undefined;
  await act(async () => {
    view = create(
      <EvolveStallNotice busy={false} notice={{ reason: "confirm", step: 2, total: 4 }} onSend={(text) => sent.push(text)} />,
    );
  });
  if (view === undefined) throw new Error("the confirm notice did not mount");
  try {
    const button = view.root.findByProps({ className: "evolve-stall-action" });
    const onClick = button.props.onClick;
    if (typeof onClick !== "function") throw new Error("the send button has no handler");
    await act(async () => { onClick(); });
    assert.deepEqual(sent, [TEXT.evolve.checkpoint.confirmReply(2, askedCheckpoints(4))]);
    assert.equal(sent[0], "确认检查点 2/3，继续。");
  } finally {
    view.unmount();
  }
});

test("a generic checkpoint hint names no step and sends the constant", () => {
  // No ask named the step, so the block must not guess one: the sentence it
  // prints and sends is the step-free constant.
  const html = render({ reason: "confirm" });
  assert.match(html, /class="evolve-stall" data-reason="confirm"/);
  assert.match(html, /这个检查点没有可点的卡片/);
  assert.ok(html.includes(TEXT.evolve.stall.confirmGenericReply));
  assert.match(html, /确认，继续。/);
  // A wrong numbered confirmation is worse than none: no step sentence here.
  assert.doesNotMatch(html, /确认检查点/);
});

test("the generic hint works in English too", () => {
  setLanguage("en");
  const html = render({ reason: "confirm" });
  assert.match(html, /arrived as text without a card/);
  assert.match(html, /Confirm and continue\./);
  assert.doesNotMatch(html, /Confirm checkpoint/);
});

test("the generic hint's button sends the step-free constant", async () => {
  const sent: string[] = [];
  let view: ReturnType<typeof create> | undefined;
  await act(async () => {
    view = create(
      <EvolveStallNotice busy={false} notice={{ reason: "confirm" }} onSend={(text) => sent.push(text)} />,
    );
  });
  if (view === undefined) throw new Error("the generic confirm notice did not mount");
  try {
    const button = view.root.findByProps({ className: "evolve-stall-action" });
    const onClick = button.props.onClick;
    if (typeof onClick !== "function") throw new Error("the send button has no handler");
    await act(async () => { onClick(); });
    assert.deepEqual(sent, [TEXT.evolve.stall.confirmGenericReply]);
    assert.equal(sent[0], "确认，继续。");
  } finally {
    view.unmount();
  }
});

test("a running turn disables the confirm hint's button as well", () => {
  const html = render({ reason: "confirm", step: 2 }, true);
  assert.match(html, /class="evolve-stall-action" disabled=""/);
  assert.ok(html.includes(TEXT.evolve.checkpoint.busy));
  // With no denominator in the prose the step alone names the checkpoint.
  assert.ok(html.includes(TEXT.evolve.checkpoint.confirmReply(2, undefined)));
});
