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
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { createElement } from "react";

import { act, create } from "./support/dom-renderer.js";
import {
  autoContinueKey,
  designAnchor,
  lastAnswer,
  useAutoContinue,
  type AutoContinueInput,
} from "../src/evolve/use-auto-continue.js";
import type { ClientTurnOrigin } from "@sciencediscovery/schema";

import { designHasSearch } from "../src/evolve/command.js";
import { emptyRunStream } from "../src/run-stream/model.js";
import { TEXT } from "../src/text.js";

function streamed(content: string) {
  return {
    responses: [{ content, responseId: "response-1", settled: true, truncated: false }],
    subagents: [],
    thinking: "",
    thinkingTruncated: false,
    tools: [],
    turn: 1,
  };
}

test("the completed answer is read, not the deltas that assembled it", () => {
  // `run.completed` carries the persisted message; a stream whose early frames
  // were dropped can hold half of it in `turns`. The decision to continue must
  // read the whole answer, because the card is at its end.
  const run = { ...emptyRunStream(), finalContent: "完整回答", status: "completed" as const, turns: [streamed("完整回")] };
  assert.equal(lastAnswer(run), "完整回答");
});

test("a stream with no completion falls back to its last non-empty response", () => {
  const run = {
    ...emptyRunStream(),
    turns: [streamed("第一段"), { ...streamed("第二段"), turn: 2 }],
  };
  assert.equal(lastAnswer(run), "第二段");
  // Empty turns are skipped rather than returned as "".
  assert.equal(lastAnswer({ ...emptyRunStream(), turns: [streamed("有"), { ...streamed(" "), turn: 2 }] }), "有");
  assert.equal(lastAnswer(emptyRunStream()), undefined);
});

function Harness(props: AutoContinueInput) {
  const { notice, refusedStep } = useAutoContinue(props);
  // The transcript reads the refusal and the cardless stop off the hook's
  // return value; rendering them here is what makes those values observable
  // to the test.
  return createElement("span", {
    "data-notice": notice?.reason ?? "",
    "data-notice-step": notice?.reason === "confirm" && notice.step !== undefined
      ? String(notice.step)
      : "",
    "data-notice-total": notice?.reason === "confirm" && notice.total !== undefined
      ? String(notice.total)
      : "",
    "data-refused": refusedStep === undefined ? "" : String(refusedStep),
  });
}

function state(renderer: ReturnType<typeof create>): Record<string, string> {
  const node = renderer.toJSON() as { props?: Record<string, string> } | null;
  return node?.props ?? {};
}

function refused(renderer: ReturnType<typeof create>): number | undefined {
  const value = state(renderer)["data-refused"];
  return value === undefined || value === "" ? undefined : Number(value);
}

function notice(renderer: ReturnType<typeof create>): string | undefined {
  const value = state(renderer)["data-notice"];
  return value === undefined || value === "" ? undefined : value;
}

function card(title: string, step = 1, total: number | null = 4): string {
  return [
    "```evolve-checkpoint",
    `step: ${step}`,
    ...(total === null ? [] : [`total: ${total}`]),
    "pace: auto",
    `title: ${title}`,
    "---",
    "body",
    "```",
  ].join("\n");
}

function ended(answer: string) {
  return { ...emptyRunStream(), finalContent: answer, status: "completed" as const };
}

async function mount(
  update: ReturnType<typeof create>,
  props: AutoContinueInput,
): Promise<void> {
  await act(async () => {
    update.update(createElement(Harness, props));
  });
}

test("a second design ending on the same step is carried forward too", async () => {
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, {
      design: "design-1",
      running: false,
      run: emptyRunStream(),
      sendAutoContinuation,
      sessionId: "s",
    }));
  });

  await mount(renderer!, { design: "design-1", running: true, run: emptyRunStream(), sendAutoContinuation, sessionId: "s" });
  await mount(renderer!, { design: "design-1", running: false, run: ended(card("度量")), sendAutoContinuation, sessionId: "s" });
  assert.equal(sent.length, 1);

  // A new design in the same conversation stops on the same step number, even
  // with the same words. The step was already carried once, but this ending
  // belongs to a different design.
  await mount(renderer!, { design: "design-2", running: true, run: emptyRunStream(), sendAutoContinuation, sessionId: "s" });
  await mount(renderer!, { design: "design-2", running: false, run: ended(card("度量")), sendAutoContinuation, sessionId: "s" });
  assert.equal(sent.length, 2);
  renderer!.unmount();
});

test("the same ending is carried forward once", async () => {
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, {
      design: "design-1",
      running: false,
      run: emptyRunStream(),
      sendAutoContinuation,
      sessionId: "s",
    }));
  });

  await mount(renderer!, { design: "design-1", running: true, run: emptyRunStream(), sendAutoContinuation, sessionId: "s" });
  await mount(renderer!, { design: "design-1", running: false, run: ended(card("度量")), sendAutoContinuation, sessionId: "s" });
  // The same words again would be another paid call answering a card that has
  // already been answered.
  await mount(renderer!, { design: "design-1", running: true, run: emptyRunStream(), sendAutoContinuation, sessionId: "s" });
  await mount(renderer!, { design: "design-1", running: false, run: ended(card("度量")), sendAutoContinuation, sessionId: "s" });
  assert.equal(sent.length, 1);
  renderer!.unmount();
});

test("a repeat that is refused names its step, so the card can say why it stopped", async () => {
  // Refusing silently left the design on a folded record with nothing to
  // press and no sign of why it stopped: the turn had ended, and nothing else
  // in the conversation would move. The step number is what the card draws.
  const sendAutoContinuation = () => {};
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, {
      design: "design-1",
      running: false,
      run: emptyRunStream(),
      sendAutoContinuation,
      sessionId: "s",
    }));
  });

  await mount(renderer!, { design: "design-1", running: true, run: emptyRunStream(), sendAutoContinuation, sessionId: "s" });
  await mount(renderer!, { design: "design-1", running: false, run: ended(card("度量", 3)), sendAutoContinuation, sessionId: "s" });
  // The first ending is carried, not refused.
  assert.equal(refused(renderer!), undefined);

  await mount(renderer!, { design: "design-1", running: true, run: emptyRunStream(), sendAutoContinuation, sessionId: "s" });
  await mount(renderer!, { design: "design-1", running: false, run: ended(card("度量", 3)), sendAutoContinuation, sessionId: "s" });
  assert.equal(refused(renderer!), 3);
  renderer!.unmount();
});

test("a refusal belongs to the design that stopped, not to the next one", async () => {
  // The second design's first ending is a new design stopping on a step
  // number the previous design had already used; the client carries it, and
  // the previous design's refusal must not be drawn on that card.
  const sendAutoContinuation = () => {};
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, {
      design: "design-1",
      running: false,
      run: emptyRunStream(),
      sendAutoContinuation,
      sessionId: "s",
    }));
  });

  await mount(renderer!, { design: "design-1", running: true, run: emptyRunStream(), sendAutoContinuation, sessionId: "s" });
  await mount(renderer!, { design: "design-1", running: false, run: ended(card("度量", 1)), sendAutoContinuation, sessionId: "s" });
  await mount(renderer!, { design: "design-1", running: true, run: emptyRunStream(), sendAutoContinuation, sessionId: "s" });
  await mount(renderer!, { design: "design-1", running: false, run: ended(card("度量", 1)), sendAutoContinuation, sessionId: "s" });
  assert.equal(refused(renderer!), 1);

  await mount(renderer!, { design: "design-2", running: true, run: emptyRunStream(), sendAutoContinuation, sessionId: "s" });
  assert.equal(refused(renderer!), undefined);
  await mount(renderer!, { design: "design-2", running: false, run: ended(card("度量", 1)), sendAutoContinuation, sessionId: "s" });
  assert.equal(refused(renderer!), undefined);
  renderer!.unmount();
});

test("a reworded repeat of the same step is the same step", async () => {
  // Keying the watermark on the answer made two designs distinguishable, and
  // also made every rewording of one step a new ending: the model writes the
  // card again with a different number in it, is answered again, and the
  // design turns into an unattended loop of paid turns that never advances.
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, {
      design: "design-1",
      running: false,
      run: emptyRunStream(),
      sendAutoContinuation,
      sessionId: "s",
    }));
  });

  await mount(renderer!, { design: "design-1", running: true, run: emptyRunStream(), sendAutoContinuation, sessionId: "s" });
  await mount(renderer!, { design: "design-1", running: false, run: ended(card("度量：压缩比")), sendAutoContinuation, sessionId: "s" });
  assert.equal(sent.length, 1);

  await mount(renderer!, { design: "design-1", running: true, run: emptyRunStream(), sendAutoContinuation, sessionId: "s" });
  await mount(renderer!, { design: "design-1", running: false, run: ended(card("度量：压缩比 0.8")), sendAutoContinuation, sessionId: "s" });
  assert.equal(sent.length, 1);
  renderer!.unmount();
});

test("a new design's first ending is not refused by the previous design's step", async () => {
  // The anchor has to be the new design's before the server has persisted its
  // command: a design's first turn can end while its command is still only the
  // pending message. Reading the anchor from the transcript would leave it at
  // the previous design's id, and a first turn that stops on a step the
  // previous design already carried would be refused — an auto card with
  // nothing to press, unattended.
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const props = (design: string, running: boolean, run = emptyRunStream()) => ({
    design, running, run, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props("design-1", false)));
  });

  await mount(renderer!, props("design-1", true));
  await mount(renderer!, props("design-1", false, ended(card("度量", 1))));
  await mount(renderer!, props("design-1", true));
  await mount(renderer!, props("design-1", false, ended(card("冻结", 2))));
  assert.equal(sent.length, 2);

  // Design 2 starts, its command still pending, and stops on step 2 — the step
  // design 1 last carried.
  await mount(renderer!, props("design-2", true));
  await mount(renderer!, props("design-2", false, ended(card("冻结", 2))));
  assert.equal(sent.length, 3);
  renderer!.unmount();
});

test("the anchor follows the Session, not this window", () => {
  const design = (text: string) => ({ content: text, role: "user" });
  const reply = (text: string) => ({ content: text, role: "assistant" });
  // Nothing yet.
  assert.equal(designAnchor([]), undefined);
  // A design's first turn: its command is still the pending message, so the
  // transcript alone would still say "no design".
  assert.equal(designAnchor([], "/evolve-design --algorithm puct --no-confirm 压缩"), "design-1");
  // Once the turn settles the command is in the transcript and pending is
  // gone — the same anchor, so the same design keeps one watermark.
  assert.equal(designAnchor([design("/evolve-design --algorithm puct --no-confirm 压缩")]), "design-1");
  // A second design, this window's or another client's, is a different anchor
  // as soon as its command exists anywhere.
  assert.equal(designAnchor([design("/evolve-design --algorithm puct 一"), design("/evolve-design --algorithm puct 二")]), "design-2");
  // A carried message is not a design, and an assistant answer never was.
  assert.equal(designAnchor([design("/evolve-design --algorithm puct 一"), design("继续步骤 1/4")]), "design-1");
  assert.equal(designAnchor([reply("/evolve-design --algorithm puct 一")]), undefined);
  // The pending message only counts when it is a command.
  assert.equal(designAnchor([design("/evolve-design --algorithm puct 一")], "继续步骤 1/4"), "design-1");
  assert.equal(designAnchor([design("/evolve-design --algorithm puct 一")], "/evolve-design --algorithm puct 二"), "design-2");
});

test("the watermark names the session, the design and the step", () => {
  assert.equal(autoContinueKey("s", "d", 1), autoContinueKey("s", "d", 1));
  assert.notEqual(autoContinueKey("s", "d", 1), autoContinueKey("s", "d", 2));
  assert.notEqual(autoContinueKey("s", "d", 1), autoContinueKey("s", "e", 1));
  assert.notEqual(autoContinueKey("s", "d", 1), autoContinueKey("t", "d", 1));
  // An anchor that has not been persisted yet still separates designs from a
  // session and a step.
  assert.notEqual(autoContinueKey("s", undefined, 1), autoContinueKey("s", "d", 1));
});

/** A completed turn that ended with words and nothing else: no card, no
 *  `create_evolve_run`, no search. The shape watched live on the 2F1 design. */
function stalled(answer = "我又核对了一遍评测器。") {
  return {
    ...emptyRunStream(),
    finalContent: answer,
    status: "completed" as const,
    turns: [streamed(answer)],
  };
}

test("a no-confirm turn that ends with no card and no search is pushed once", async () => {
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const props = (run: ReturnType<typeof emptyRunStream>, running = false) => ({
    checkpointMode: "auto" as const, design: "design-1", running, run, searchStarted: false, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props(emptyRunStream())));
  });

  await mount(renderer!, props(emptyRunStream(), true));
  await mount(renderer!, props(stalled()));
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /create_evolve_run/);

  // The same design stalling again is not answered twice: the sentence was
  // already said, and a second one would be another paid turn that changes
  // nothing.
  await mount(renderer!, props(emptyRunStream(), true));
  await mount(renderer!, props(stalled("再核对一遍。")));
  assert.equal(sent.length, 1);
  renderer!.unmount();
});

test("both automatic continuations leave through the marked channel, with the ending that sent them", async () => {
  // The impersonation came from these two turns going out on the ordinary user
  // send, which stores them as something the reader typed. They now leave
  // through the one channel that carries the client's own origin, and the
  // origin names the ending that sent it: a later automatic continuation has to
  // do the same instead of inventing a second, unmarked channel.
  const sent: Array<{ origin: ClientTurnOrigin; text: string }> = [];
  const sendAutoContinuation = (text: string, origin: ClientTurnOrigin) => { sent.push({ origin, text }); };
  const props = (design: string, running: boolean, run: ReturnType<typeof emptyRunStream>) => ({
    checkpointMode: "auto" as const, design, running, run, searchStarted: false, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props("design-1", false, emptyRunStream())));
  });

  // The automatic card: step 1 is carried forward, marked as the client's.
  await mount(renderer!, props("design-1", true, emptyRunStream()));
  await mount(renderer!, props("design-1", false, ended(card("度量", 1))));
  assert.deepEqual(sent, [{ origin: "auto_continue", text: TEXT.evolve.checkpoint.autoContinue(1, 4) }]);

  // The cardless stall of a second design: the same channel, its own origin.
  await mount(renderer!, props("design-2", true, emptyRunStream()));
  await mount(renderer!, props("design-2", false, stalled()));
  assert.deepEqual(sent, [
    { origin: "auto_continue", text: TEXT.evolve.checkpoint.autoContinue(1, 4) },
    { origin: "auto_resume", text: TEXT.evolve.checkpoint.autoResume },
  ]);
  renderer!.unmount();
});

test("the stall push stays out of a design that was started with pauses", async () => {
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, {
      checkpointMode: "confirm", design: "design-1", running: false, run: emptyRunStream(), searchStarted: false, sendAutoContinuation, sessionId: "s",
    }));
  });
  await mount(renderer!, {
    checkpointMode: "confirm", design: "design-1", running: true, run: emptyRunStream(), searchStarted: false, sendAutoContinuation, sessionId: "s",
  });
  await mount(renderer!, {
    checkpointMode: "confirm", design: "design-1", running: false, run: stalled(), searchStarted: false, sendAutoContinuation, sessionId: "s",
  });
  assert.equal(sent.length, 0);
  renderer!.unmount();
});

test("a turn after the search exists is not a stalled design", async () => {
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const props = (run: ReturnType<typeof emptyRunStream>, searchStarted: boolean) => ({
    checkpointMode: "auto" as const, design: "design-1", running: false, run, searchStarted, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props(emptyRunStream(), false)));
  });
  // The Session's list, and the live counter, are each enough on their own: the
  // list can lag the event that created the search.
  await mount(renderer!, { ...props(stalled(), true), running: true });
  await mount(renderer!, props(stalled(), true));
  assert.equal(sent.length, 0);

  const created = { ...stalled(), evolveRunsCreated: 1 };
  await mount(renderer!, { ...props(emptyRunStream(), false), running: true });
  await mount(renderer!, props(created, false));
  assert.equal(sent.length, 0);
  renderer!.unmount();
});

test("a search an earlier design started is not this design's search", () => {
  // The run list is per Session and survives a new `/evolve-design`, so asking
  // it the Session-wide question silences the cardless-stall push for a design
  // that has not started anything yet — the exact stall the push exists for.
  const first = { content: "/evolve-design --no-confirm 第一个目标", role: "user", createdAt: "2026-11-10T09:00:00Z" };
  const second = { content: "/evolve-design --no-confirm 第二个目标", role: "user", createdAt: "2026-11-10T11:00:00Z" };
  const earlier = { createdAt: "2026-11-10T09:20:00Z" };
  const messages = [first, { content: "设计好了", role: "assistant", createdAt: "2026-11-10T09:10:00Z" }, second];
  // The only run predates the second command: it belongs to the first design.
  assert.equal(designHasSearch([earlier], messages), false);
  // A run created after the second command is the second design's own.
  assert.equal(designHasSearch([earlier, { createdAt: "2026-11-10T11:20:00Z" }], messages), true);
  // With no command and no run there is nothing for a search to belong to.
  assert.equal(designHasSearch([], []), false);
  // A run that predates the design's command belongs to a design before it.
  assert.equal(designHasSearch([earlier], [second]), false);
  // A design's first turn ends before its own command is persisted: the
  // transcript still shows the previous design. That design's run — created
  // after its own command — would answer yes for a design that owns nothing.
  assert.equal(designHasSearch([earlier], [first]), true);
  assert.equal(designHasSearch([earlier], [first], second.content), false);
});

test("a stalled second design is pushed even though the Session already ran a search", async () => {
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const props = (design: string, running: boolean, run = emptyRunStream(), searchStarted = false) => ({
    checkpointMode: "auto" as const, design, running, run, searchStarted, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props("design-1", false)));
  });

  // The first design started a search of its own; a later turn of it is not a
  // stall.
  await mount(renderer!, props("design-1", true));
  await mount(renderer!, props("design-1", false, stalled(), true));
  assert.equal(sent.length, 0);

  // The second design begins. The first design's run is still in the Session's
  // list, but `designHasSearch` answers for the new design and says it has
  // none — so its cardless ending is carried, as it would be in a fresh
  // Session.
  await mount(renderer!, props("design-2", true));
  await mount(renderer!, props("design-2", false, stalled()));
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /create_evolve_run/);
  renderer!.unmount();
});

test("a turn that called create_evolve_run is not pushed", async () => {
  // It may have been refused by the probe, and then the design does owe
  // another call — but that answer is part of the conversation the model is
  // about to read, not a stall with nothing to go on.
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const called = {
    ...stalled("the search did not start: …"),
    turns: [{
      ...streamed("the search did not start: …"),
      tools: [{ after: 0, id: "t1", trace: { id: "t1", name: "create_evolve_run" } }],
    }],
  };
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, {
      checkpointMode: "auto", design: "design-1", running: false, run: emptyRunStream(), searchStarted: false, sendAutoContinuation, sessionId: "s",
    }));
  });
  await mount(renderer!, {
    checkpointMode: "auto", design: "design-1", running: true, run: emptyRunStream(), searchStarted: false, sendAutoContinuation, sessionId: "s",
  });
  await mount(renderer!, {
    checkpointMode: "auto", design: "design-1", running: false, run: called, searchStarted: false, sendAutoContinuation, sessionId: "s",
  });
  assert.equal(sent.length, 0);
  // It is still an ending the client will not move: the design is idle with no
  // search, so the conversation has to say so even though the answer holds the
  // refusal. Nothing on screen said it before #1328.
  assert.equal(notice(renderer!), "unstarted");
  renderer!.unmount();
});

test("a cardless ending is carried while the transcript is still catching up", async () => {
  // The push that carries step 1 bumps `sendEpoch`, so the settle for the turn
  // before it is dropped instead of written (`use-workspace.ts`). The turn
  // that follows then ends with an empty transcript and no pending command:
  // the design's pace reads as unknown, which used to silence the cardless
  // continuation for a design this client was itself carrying — the exact
  // shape of the 2/4 stall in #1328. The pace this Session was last seen to
  // have is still known, and is what keeps the design moving.
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const props = (checkpointMode: "auto" | "confirm" | undefined, running: boolean, run = emptyRunStream(), design?: string) => ({
    checkpointMode, design, running, run, searchStarted: false, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props("auto", false, emptyRunStream(), "design-1")));
  });

  // Turn 1 ends on an auto card; the command is still the pending message, so
  // the pace is known and is remembered against this Session.
  await mount(renderer!, props("auto", true, emptyRunStream(), "design-1"));
  await mount(renderer!, props("auto", false, ended(card("度量", 1)), "design-1"));
  assert.equal(sent.length, 1);

  // Turn 2 ends with the checkpoint as prose and with the transcript not yet
  // written: neither the command nor the design anchor is readable.
  await mount(renderer!, props(undefined, true, emptyRunStream(), undefined));
  await mount(renderer!, props(undefined, false, ended("检查点 2/4 到达。\n\n(a) 度量用压缩比？(b) 冻结哪些库？"), undefined));
  assert.equal(sent.length, 2);
  assert.match(sent[1]!, /create_evolve_run/);
  renderer!.unmount();
});

test("a stream that lost its deltas is still a design that ended", async () => {
  // `finalContent` is the persisted answer and arrives with `run.completed`;
  // `turns` is assembled from deltas that a dropped frame can leave empty.
  // Treating no turns as no evidence left the design stalled with the answer
  // in hand and nothing said.
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const dropped = {
    ...emptyRunStream(),
    finalContent: "检查点 2/4 到达。\n\n下一步本该启动搜索。",
    status: "completed" as const,
    turns: [],
  };
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, {
      checkpointMode: "auto", design: "design-1", running: false, run: emptyRunStream(), searchStarted: false, sendAutoContinuation, sessionId: "s",
    }));
  });
  await mount(renderer!, {
    checkpointMode: "auto", design: "design-1", running: true, run: emptyRunStream(), searchStarted: false, sendAutoContinuation, sessionId: "s",
  });
  await mount(renderer!, {
    checkpointMode: "auto", design: "design-1", running: false, run: dropped, searchStarted: false, sendAutoContinuation, sessionId: "s",
  });
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /create_evolve_run/);
  renderer!.unmount();
});

test("a cardless stall that comes back says the search has not started", async () => {
  // The second ending is not pushed again — that would be another paid turn
  // answering a step already carried. But a prose checkpoint has no card to
  // carry 「已停止自动续跑」, so the stop is a notice the transcript draws:
  // the search has not started, and the sentence that continues is written
  // out. Before this, the block was simply absent and the session sat idle.
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const props = (running: boolean, run = emptyRunStream()) => ({
    checkpointMode: "auto" as const, design: "design-1", running, run, searchStarted: false, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props(false)));
  });

  await mount(renderer!, props(true));
  await mount(renderer!, props(false, stalled()));
  assert.equal(sent.length, 1);
  assert.equal(notice(renderer!), undefined);

  await mount(renderer!, props(true));
  await mount(renderer!, props(false, stalled("再核对一遍。")));
  assert.equal(sent.length, 1);
  assert.equal(notice(renderer!), "stopped");
  renderer!.unmount();
});

test("a started design with pauses gets neither a push nor a notice", async () => {
  // A design the user asked to pause at every checkpoint is waiting for a
  // person by construction. Saying the search has not started there would
  // describe a state the design is deliberately in.
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const props = (running: boolean, run = emptyRunStream()) => ({
    checkpointMode: "confirm" as const, design: "design-1", running, run, searchStarted: false, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props(false)));
  });
  await mount(renderer!, props(true));
  await mount(renderer!, props(false, stalled()));
  assert.equal(sent.length, 0);
  assert.equal(notice(renderer!), undefined);
  renderer!.unmount();
});

test("a search that appears takes the stop notice away", async () => {
  // The notice describes a design with no search. Once the design's search
  // exists there is nothing stalled, and a block that still said "the search
  // has not started" would be a lie the reader cannot dismiss.
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const props = (running: boolean, run = emptyRunStream(), searchStarted = false) => ({
    checkpointMode: "auto" as const, design: "design-1", running, run, searchStarted, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props(false)));
  });
  await mount(renderer!, props(true));
  await mount(renderer!, props(false, stalled()));
  await mount(renderer!, props(true));
  await mount(renderer!, props(false, stalled("又一遍。")));
  assert.equal(notice(renderer!), "stopped");

  // The next ending belongs to a design that has its search; the design moved
  // on, so the stop is no longer true.
  await mount(renderer!, props(true));
  await mount(renderer!, props(false, stalled("搜索已经跑起来了。"), true));
  assert.equal(notice(renderer!), undefined);
  renderer!.unmount();
});

test("a search learned after the turn ended clears the stop", async () => {
  // The search is created by the turn after the stall, and its settle clears
  // the live run: by the time the run list is re-read there is no ending left
  // to decide on. A notice that only cleared while looking at an ending would
  // keep claiming the search had not started while it was already running.
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const props = (running: boolean, run = emptyRunStream(), searchStarted = false) => ({
    checkpointMode: "auto" as const, design: "design-1", running, run, searchStarted, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props(false)));
  });
  await mount(renderer!, props(true));
  await mount(renderer!, props(false, stalled()));
  await mount(renderer!, props(true));
  await mount(renderer!, props(false, stalled("再一遍。")));
  assert.equal(notice(renderer!), "stopped");

  // The list says this design has a search now, and the run that said so is
  // already in the transcript rather than the live run.
  await mount(renderer!, props(false, emptyRunStream(), true));
  assert.equal(notice(renderer!), undefined);
  renderer!.unmount();
});

test("a stop written before the transcript names the design is not lost", async () => {
  // The anchor arrives with the settle that lands after the turn ended, so a
  // notice written at the ending has no design yet. Binding it to the design
  // when it appears keeps it on screen; a *different* design still clears it.
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const props = (
    running: boolean,
    run = emptyRunStream(),
    checkpointMode?: "auto",
    design?: string,
  ) => ({ checkpointMode, design, running, run, searchStarted: false, sendAutoContinuation, sessionId: "s" });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props(false)));
  });

  // A card ending is carried with the pace and the design both readable.
  await mount(renderer!, props(true, emptyRunStream(), "auto", "design-1"));
  await mount(renderer!, props(false, ended(card("度量", 1)), "auto", "design-1"));
  assert.equal(sent.length, 1);

  // The next ending is the cardless shape with the transcript still empty:
  // neither the pace nor the anchor is readable, so the push is keyed with an
  // unknown design and the notice (if any) has no design to belong to.
  await mount(renderer!, props(true));
  await mount(renderer!, props(false, stalled(), undefined, undefined));
  assert.equal(sent.length, 2);

  // The same stall a second time stops the client; the stop is written before
  // the settle names the design.
  await mount(renderer!, props(true));
  await mount(renderer!, props(false, stalled("再一遍。"), undefined, undefined));
  assert.equal(sent.length, 2);
  assert.equal(notice(renderer!), "stopped");

  // The settle lands and the transcript names the design: the stop belongs to
  // it and must stay on screen rather than being read as another design's.
  await mount(renderer!, props(false, emptyRunStream(), undefined, "design-1"));
  assert.equal(notice(renderer!), "stopped");

  // Another design in the same Session is a clean slate.
  await mount(renderer!, props(false, emptyRunStream(), undefined, "design-2"));
  assert.equal(notice(renderer!), undefined);
  renderer!.unmount();
});

test("increasing non-advancing steps stop at 8 automatic paid turns with the limit notice", async () => {
  // #3084: the step number changes on every ending, so a last-key watermark
  // never repeats and the design kept buying paid turns. The per-design budget
  // refuses the 9th send and says the limit was reached instead.
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const props = (running: boolean, run = emptyRunStream()) => ({
    checkpointMode: "auto" as const, design: "design-1", running, run, searchStarted: false, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props(false)));
  });

  for (let step = 1; step <= 9; step += 1) {
    await mount(renderer!, props(true));
    await mount(renderer!, props(false, ended(card(`步骤 ${step}`, step, null))));
  }
  assert.equal(sent.length, 8);
  assert.equal(sent[0], TEXT.evolve.checkpoint.autoContinue(1));
  assert.equal(sent[7], TEXT.evolve.checkpoint.autoContinue(8));
  assert.equal(notice(renderer!), "limit");
  assert.equal(refused(renderer!), undefined);
  renderer!.unmount();
});

test("alternating steps are refused by the per-design carried-key set", async () => {
  // Steps 1 and 2 alternating defeat the old single last-key equality: each
  // ending differed from the immediately previous one. Every carried key is
  // remembered now, so the third ending already repeats a key and stops.
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const props = (running: boolean, run = emptyRunStream()) => ({
    checkpointMode: "auto" as const, design: "design-1", running, run, searchStarted: false, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props(false)));
  });

  for (let index = 0; index < 10; index += 1) {
    const step = index % 2 === 0 ? 1 : 2;
    await mount(renderer!, props(true));
    await mount(renderer!, props(false, ended(card(`步骤 ${step}`, step, null))));
  }
  assert.equal(sent.length, 2);
  assert.equal(refused(renderer!), 2);
  assert.equal(notice(renderer!), undefined);
  renderer!.unmount();
});

test("cardless stalls share the per-design budget with card steps and stop at the cap", async () => {
  // A cardless stall is its own step key, but it draws on the same eight-turn
  // budget. Seven card steps plus one cardless resume spend the budget; the
  // next ending is refused with the limit state and nothing more is submitted.
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const props = (running: boolean, run = emptyRunStream()) => ({
    checkpointMode: "auto" as const, design: "design-1", running, run, searchStarted: false, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props(false)));
  });

  for (let step = 1; step <= 7; step += 1) {
    await mount(renderer!, props(true));
    await mount(renderer!, props(false, ended(card(`步骤 ${step}`, step, null))));
  }
  await mount(renderer!, props(true));
  await mount(renderer!, props(false, stalled()));
  assert.equal(sent.length, 8);
  assert.equal(sent[7], TEXT.evolve.checkpoint.autoResume);
  assert.equal(notice(renderer!), undefined);

  await mount(renderer!, props(true));
  await mount(renderer!, props(false, stalled("再核对一遍。")));
  assert.equal(sent.length, 8);
  assert.equal(notice(renderer!), "limit");
  assert.equal(refused(renderer!), undefined);
  renderer!.unmount();
});

test("the limit notice is distinct from the repeated-step stop and clears on a new design", async () => {
  // The 9th ending on a fresh step is refused by the budget, not by the
  // repeated-step rule: the notice says "limit" and no card badge is raised.
  // A second design starts with a fresh budget and its own carried keys.
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const props = (design: string, running: boolean, run = emptyRunStream()) => ({
    checkpointMode: "auto" as const, design, running, run, searchStarted: false, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props("design-1", false)));
  });

  for (let step = 1; step <= 8; step += 1) {
    await mount(renderer!, props("design-1", true));
    await mount(renderer!, props("design-1", false, ended(card(`旧设计 ${step}`, step, null))));
  }
  await mount(renderer!, props("design-1", true));
  await mount(renderer!, props("design-1", false, ended(card("旧设计 9", 9, null))));
  assert.equal(sent.length, 8);
  assert.equal(notice(renderer!), "limit");
  assert.equal(refused(renderer!), undefined);

  // Design 2's first ending is step 1 again: the old design's keys and budget
  // do not carry over.
  await mount(renderer!, props("design-2", true));
  assert.equal(notice(renderer!), undefined);
  await mount(renderer!, props("design-2", false, ended(card("新设计 1", 1, null))));
  assert.equal(sent.length, 9);
  assert.equal(notice(renderer!), undefined);
  assert.equal(refused(renderer!), undefined);

  // Design 2 gets its own eight automatic turns, and its ninth is refused.
  for (let step = 2; step <= 9; step += 1) {
    await mount(renderer!, props("design-2", true));
    await mount(renderer!, props("design-2", false, ended(card(`新设计 ${step}`, step, null))));
  }
  assert.equal(sent.length, 16);
  assert.equal(notice(renderer!), "limit");
  assert.equal(refused(renderer!), undefined);
  renderer!.unmount();
});

test("a new Session starts a fresh automatic turn budget", async () => {
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const props = (sessionId: string, running: boolean, run = emptyRunStream()) => ({
    checkpointMode: "auto" as const, design: "design-1", running, run, searchStarted: false, sendAutoContinuation, sessionId,
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props("s", false)));
  });

  for (let step = 1; step <= 9; step += 1) {
    await mount(renderer!, props("s", true));
    await mount(renderer!, props("s", false, ended(card(`步骤 ${step}`, step, null))));
  }
  assert.equal(sent.length, 8);
  assert.equal(notice(renderer!), "limit");

  await mount(renderer!, props("t", true));
  await mount(renderer!, props("t", false, ended(card("新会话 1", 1, null))));
  assert.equal(sent.length, 9);
  assert.equal(notice(renderer!), undefined);
  renderer!.unmount();
});

/** A checkpoint the model wrote as prose: a numbered heading and an explicit
 *  ask, with no fence anywhere — the shape of Issue #1610. */
const PROSE_CHECKPOINT = [
  "现在把检查点 2 完整摆出来。",
  "",
  "**检查点 2/3 — 评估器已跑通，起始分数 0.480**",
  "",
  "请确认检查点 2，确认后进入检查点 3。",
].join("\n");

test("a paused design that ends on a prose checkpoint gets a hint and sends nothing", async () => {
  // A design started with pauses is waiting for a person by construction, so
  // the client must not sendAutoContinuation: `autoResume` would skip the pauses that were
  // asked for. What it can do is say the card is missing and name the exact
  // sentence that continues it.
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const props = (running: boolean, run = emptyRunStream(), searchStarted = false) => ({
    checkpointMode: "confirm" as const, design: "design-1", running, run, searchStarted, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props(false)));
  });

  await mount(renderer!, props(true));
  await mount(renderer!, props(false, stalled(PROSE_CHECKPOINT)));
  assert.equal(sent.length, 0);
  assert.equal(notice(renderer!), "confirm");
  assert.equal(state(renderer!)["data-notice-step"], "2");
  // Four steps, three of them questions: the confirm sentence prints and sends
  // 2/3, exactly what the prose said.
  assert.equal(state(renderer!)["data-notice-total"], "4");
  renderer!.unmount();
});

test("a later pause turn without checkpoint markers takes the confirm hint away", async () => {
  // Once the design moves on, a block that still offered to confirm step 2
  // would sendAutoContinuation an answer for a checkpoint that is already answered.
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const props = (running: boolean, run = emptyRunStream()) => ({
    checkpointMode: "confirm" as const, design: "design-1", running, run, searchStarted: false, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props(false)));
  });

  await mount(renderer!, props(true));
  await mount(renderer!, props(false, stalled(PROSE_CHECKPOINT)));
  assert.equal(notice(renderer!), "confirm");

  await mount(renderer!, props(true));
  await mount(renderer!, props(false, stalled("好，设定都记下了。")));
  assert.equal(notice(renderer!), undefined);
  assert.equal(sent.length, 0);
  renderer!.unmount();
});

test("a confirm hint is not drawn once the design owns a search", async () => {
  // The hint describes a design still waiting at a checkpoint. A turn that ran
  // after the design's own search exists is not that, and a block claiming a
  // missing card would be wrong.
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const props = (running: boolean, run = emptyRunStream(), searchStarted = false) => ({
    checkpointMode: "confirm" as const, design: "design-1", running, run, searchStarted, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props(false)));
  });

  await mount(renderer!, props(true));
  await mount(renderer!, props(false, stalled(PROSE_CHECKPOINT), true));
  assert.equal(sent.length, 0);
  assert.equal(notice(renderer!), undefined);

  // The counter can arrive before the run list is re-read; it is enough.
  await mount(renderer!, props(true));
  await mount(renderer!, props(false, { ...stalled(PROSE_CHECKPOINT), evolveRunsCreated: 1 }));
  assert.equal(notice(renderer!), undefined);
  renderer!.unmount();
});

test("one incidental checkpoint marker in a paused answer is not a hint", async () => {
  // A bare 「检查点 2/3」 can appear in a summary of work already done. The
  // block's button sends a confirmation, so one marker is not enough to earn
  // one.
  const sendAutoContinuation = () => {};
  const props = (running: boolean, run = emptyRunStream()) => ({
    checkpointMode: "confirm" as const, design: "design-1", running, run, searchStarted: false, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props(false)));
  });

  await mount(renderer!, props(true));
  await mount(renderer!, props(false, stalled("检查点 2/3 的度量已经跑通，接下来继续写。")));
  assert.equal(notice(renderer!), undefined);
  renderer!.unmount();
});

test("an already-answered prose answer never sends a numbered confirmation", async () => {
  // The hint's button sends a confirmation into the conversation. A turn that
  // reports the checkpoint as already answered must not sendAutoContinuation a numbered
  // sentence for it; if the prose still has a title and a reply instruction the
  // hint is generic and names no step at all.
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const props = (running: boolean, run = emptyRunStream()) => ({
    checkpointMode: "confirm" as const, design: "design-1", running, run, searchStarted: false, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props(false)));
  });

  // No title line, or a title line with no reply instruction: no hint at all.
  for (const answer of [
    "已确认检查点 2/3，收到。接下来开始检查点 3 的规模估算。",
    "上一轮你回复「确认/开始」后，检查点 2/3 已经记下。",
    "检查点 1/3 已确认，回复「确认/开始」继续下一步。",
    "已收到你对检查点 1/3 的确认，回复「确认/开始」继续检查点 2。",
    "检查点 1/3 已收到。回复「确认/开始」继续检查点 2。",
    "检查点 1/3 已通过。回复「确认/开始」继续检查点 2。",
    "Checkpoint 1/3 is confirmed; reply confirm/start to go on.",
    "Checkpoint 1/3 received; reply confirm/start to go on to checkpoint 2.",
    "Your confirmation for checkpoint 1/3 was received; reply confirm/start to go on.",
  ]) {
    await mount(renderer!, props(true));
    await mount(renderer!, props(false, stalled(answer)));
    assert.equal(notice(renderer!), undefined, answer);
  }

  // A title line plus a reply instruction is not enough when the answer says
  // the step is over, or when the reply is followed by a completion: those are
  // reports, not a checkpoint waiting on the reader.
  for (const answer of [
    "**检查点 1/3 — 度量**\n\n已收到你对检查点 1/3 的确认，回复「确认/开始」继续检查点 2。",
    "**检查点 1/3 — 度量**\n\n你上一轮回复「确认/开始」后，评分卡已经完成。",
    "**检查点 1/3 — 度量**\n\n回复「确认/开始」后，评分卡完成了。",
    "**检查点 1/3 — 用户已确认**\n\n回复「确认/开始」继续检查点 2。",
    "**检查点 1/3 — 用户已同意**\n\n回复「确认/开始」继续检查点 2。",
    "**检查点 1/3 — 用户点了确定**\n\n回复「确认/开始」继续检查点 2。",
    "**Checkpoint 1/3 — user confirmed**\n\nReply confirm/start to go on.",
    "**Checkpoint 1/3 — finished**\n\nReply confirm/start to go on.",
    "**检查点 1/3 — 度量**\n\n用户同意了检查点 1。回复「确认/开始」继续。",
    "**检查点 1/3 — 度量**\n\n检查点 1 获得用户同意。回复「确认/开始」继续。",
    "**检查点 1/3 — 度量**\n\n这一步已确认。回复「确认/开始」继续。",
    "**检查点 1/3 — 度量**\n\n回复「确认/开始」。之后，评分卡完成了。",
    "**Checkpoint 1/3 — metrics**\n\nCheckpoint 1 got user approval. Reply confirm/start to go on.",
    "**Checkpoint 1/3 — metrics**\n\nThe user approved this step. Reply confirm/start to go on.",
    "用户已同意检查点 1，回复「确认/开始」继续下一步。",
  ]) {
    await mount(renderer!, props(true));
    await mount(renderer!, props(false, stalled(answer)));
    assert.equal(notice(renderer!), undefined, answer);
  }
  assert.equal(sent.length, 0);
  renderer!.unmount();
});

test("a numbered ask split from its heading by a blank line keeps its step", async () => {
  // A prose checkpoint can be split by blank lines; the ask still names step 2.
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const answer = [
    "**检查点 2/3 — 评估器已跑通，起始分数 0.480**",
    "",
    "请确认检查点 2。",
    "",
    "确认后进入检查点 3：分片数量/规模。",
  ].join("\n");
  const props = (running: boolean, run = emptyRunStream()) => ({
    checkpointMode: "confirm" as const, design: "design-1", running, run, searchStarted: false, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props(false)));
  });
  await mount(renderer!, props(true));
  await mount(renderer!, props(false, stalled(answer)));
  assert.equal(notice(renderer!), "confirm");
  assert.equal(state(renderer!)["data-notice-step"], "2");
  assert.equal(state(renderer!)["data-notice-total"], "4");
  assert.equal(sent.length, 0);
  renderer!.unmount();
});

test("a generic prose checkpoint gets a step-free confirm notice", async () => {
  // cp3's shape: a title line and a reply instruction, no ask in the closing
  // paragraph. The hint appears, sends nothing by itself, and carries no step.
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const answer = [
    "这是花钱前的最后一道关。",
    "",
    "**检查点 3/3 — 预算**",
    "",
    "确认后我就调用 create_evolve_run 启动；回复「确认/开始」即按 6 次扩展启动。",
  ].join("\n");
  const props = (running: boolean, run = emptyRunStream()) => ({
    checkpointMode: "confirm" as const, design: "design-1", running, run, searchStarted: false, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props(false)));
  });
  await mount(renderer!, props(true));
  await mount(renderer!, props(false, stalled(answer)));
  assert.equal(notice(renderer!), "confirm");
  assert.equal(state(renderer!)["data-notice-step"], "");
  assert.equal(state(renderer!)["data-notice-total"], "");
  assert.equal(sent.length, 0);
  renderer!.unmount();
});

test("a no-confirm design that ends on checkpoint prose is still pushed once", async () => {
  // The confirm hint belongs to designs that wait. An unattended design whose
  // turn ended on prose is the stall the client answers itself, once, and the
  // prose markers must not turn that push into a confirmation.
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const props = (running: boolean, run = emptyRunStream()) => ({
    checkpointMode: "auto" as const, design: "design-1", running, run, searchStarted: false, sendAutoContinuation, sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Harness, props(false)));
  });

  await mount(renderer!, props(true));
  await mount(renderer!, props(false, stalled(PROSE_CHECKPOINT)));
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /create_evolve_run/);
  assert.doesNotMatch(sent[0]!, /确认检查点/);
  assert.notEqual(notice(renderer!), "confirm");
  renderer!.unmount();
});

test("a failed, cancelled or interrupted turn never starts an automatic paid turn", async () => {
  // G-故-02: only a completed turn may be carried forward. A failed/stopped
  // turn that happened to end on an auto card or a stall is not a checkpoint
  // to answer, and answering it is a paid call no reader asked for.
  for (const status of ["failed", "cancelled", "interrupted"] as const) {
    for (const ending of [card("度量"), stalled()]) {
      const sent: string[] = [];
      const sendAutoContinuation = (text: string) => sent.push(text);
      const props = (running: boolean, run = emptyRunStream()) => ({
        checkpointMode: "auto" as const,
        design: "design-1",
        running,
        run,
        searchStarted: false,
        sendAutoContinuation,
        sessionId: "s",
      });
      let renderer: ReturnType<typeof create> | undefined;
      await act(async () => { renderer = create(createElement(Harness, props(false))); });
      try {
        await mount(renderer!, props(true));
        await mount(renderer!, props(false, { ...ended(ending), status }));
        assert.equal(sent.length, 0, `${status} must not auto-continue`);
        assert.equal(notice(renderer), undefined, `${status} raises no continuation notice`);
        assert.equal(refused(renderer), undefined);
      } finally {
        await act(async () => { renderer!.unmount(); });
      }
    }
  }
});

test("a failed turn does not spend the design's carry key or budget", async () => {
  const sent: string[] = [];
  const sendAutoContinuation = (text: string) => sent.push(text);
  const props = (running: boolean, run = emptyRunStream()) => ({
    checkpointMode: "auto" as const,
    design: "design-1",
    running,
    run,
    searchStarted: false,
    sendAutoContinuation,
    sessionId: "s",
  });
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => { renderer = create(createElement(Harness, props(false))); });
  try {
    await mount(renderer!, props(true));
    await mount(renderer!, props(false, { ...ended(card("度量", 1)), status: "failed" as const }));
    assert.equal(sent.length, 0);

    // The same step on the next completed turn is still carried: the failed
    // turn was not an answer to it.
    await mount(renderer!, props(true));
    await mount(renderer!, props(false, ended(card("度量", 1))));
    assert.equal(sent.length, 1);
    assert.equal(sent[0], TEXT.evolve.checkpoint.autoContinue(1, 4));
  } finally {
    await act(async () => { renderer!.unmount(); });
  }
});
