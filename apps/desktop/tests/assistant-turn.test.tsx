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

// The test runner compiles JSX with the classic runtime, so React has to be in
// scope even though the app itself uses the automatic one.
import React from "react";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { renderToStaticMarkup } from "react-dom/server";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { ApiClient } from "../src/api/client.js";
import type { Subagent } from "../src/api/types.js";
import { emptyRunStream, type AssistantTurn, type RunStreamState } from "../src/run-stream/model.js";
import { setLanguage } from "../src/text.js";
import { AssistantTurns, WORKSPACE_LISTING_BOUND } from "../src/views/AssistantTurn.js";
import { subscribeFeedbackOpen, type FeedbackSeed } from "../src/feedback/open.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

const { describe, it } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const client = new Proxy({} as ApiClient, {
  get: () => () => Promise.reject(new Error("no request is expected from a static render")),
});

function turn(overrides: Partial<AssistantTurn> = {}): AssistantTurn {
  return { responses: [], subagents: [], thinking: "", thinkingTruncated: false, tools: [], turn: 1, ...overrides };
}

function render(
  run: Partial<RunStreamState>,
  options: { onAboutUpdateCheck?: () => void; onOpenSettings?: (group: string) => void; onPublishArtifact?: (path: string, runId: string) => Promise<void> } = {},
  usage?: React.ReactNode,
): string {
  return renderToStaticMarkup(
    <AssistantTurns
      client={client}
      onAboutUpdateCheck={options.onAboutUpdateCheck}
      onDecide={() => Promise.resolve()}
      onOpenSettings={options.onOpenSettings}
      onPublishArtifact={options.onPublishArtifact}
      run={{ ...emptyRunStream(), modelName: "m", runId: "r1", ...run }}
      sessionId="s1"
      usage={usage}
    />,
  );
}

it("a completed turn renders the stored full answer even when the stream retained only part of it", () => {
  const run = {
    turns: [turn({
      responses: [{ content: "The first sentence.", responseId: "answer", settled: true, truncated: true }],
    })],
    finalContent: "The first sentence. The conclusion was saved.",
  };
  const completed = render({ ...run, terminal: true });
  assert.match(completed, /The conclusion was saved\./u);
  assert.doesNotMatch(completed, /truncated/iu);
  assert.doesNotMatch(render({ ...run, terminal: false }), /The conclusion was saved\./u);
});

it("a completed turn renders finalContent across empty-answer, dropped-delta replay, swarm, and reconnect shapes", () => {
  // 1. Run that ends without a streamed answer.
  const noAnswer = render({
    finalContent: "The run completed without a text response.",
    terminal: true,
    turns: [turn()],
  });
  assert.match(noAnswer, /The run completed without a text response\./u);

  // 2. Replayed run whose early deltas were dropped.
  const replayed = render({
    finalContent: "Opening context. Surviving tail.",
    terminal: true,
    turns: [turn({
      responses: [{ content: "Surviving tail.", responseId: "answer", settled: true, truncated: true }],
    })],
  });
  assert.match(replayed, /Opening context\. Surviving tail\./u);

  // 3. Swarm / subagent reply.
  const swarmReply = render({
    finalContent: "Subagent literature-check: Full synthesized swarm answer.",
    terminal: true,
    turns: [turn({
      responses: [{ content: "Partial swarm", responseId: "answer", settled: true, truncated: false }],
    })],
  });
  assert.match(swarmReply, /Full synthesized swarm answer\./u);

  // 4. Stream resumed after reconnect.
  const resumed = render({
    finalContent: "Before disconnect. After reconnect.",
    terminal: true,
    turns: [turn({
      responses: [{ content: "After reconnect.", responseId: "answer", settled: true, truncated: true }],
    })],
  });
  assert.match(resumed, /Before disconnect\. After reconnect\./u);
});

function spinners(html: string): number {
  return (html.match(/class="spinner"/gu) ?? []).length;
}

/** Put a global back the way the test found it, so a shim installed for one
 *  case does not become an accident the next case depends on. */
function restoreGlobal(name: string, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
  else Object.defineProperty(globalThis, name, descriptor);
}

/**
 * Where the `<details>` opened at `at` ends.
 *
 * Static markup has no DOM to ask, and "is this text inside the fold" is
 * exactly the question the tests below are asking — the nested folds (thinking,
 * every tool card) mean counting tags is the only answer that stays right when
 * the shape of the body changes.
 */
function closesAt(html: string, at: number): number {
  const tag = /<\/?details\b/gu;
  tag.lastIndex = at;
  let depth = 0;
  for (let match = tag.exec(html); match !== null; match = tag.exec(html)) {
    depth += match[0] === "</details" ? -1 : 1;
    if (depth === 0) return match.index;
  }
  throw new Error("the fold is never closed");
}

describe("the streaming indicator belongs to one response, not to a turn", () => {
  it("spins only on the response that has not settled", () => {
    const html = render({
      turns: [
        turn({
          responses: [
            { content: "first turn", responseId: "r-1", settled: true, truncated: false },
            { content: "still going", responseId: "r-2", settled: false, truncated: false },
          ],
          turn: 1,
        }),
      ],
    });
    assert.equal(spinners(html), 1);
    assert.match(html, /still going/);
  });

  it("leaves finished turns alone while a later turn streams", () => {
    // Every turn has a last response of its own, so "is this the turn's last
    // response" marked all of them — a nine-turn run showed nine spinners.
    const html = render({
      turns: [
        turn({ responses: [{ content: "one", responseId: "a", settled: true, truncated: false }], turn: 1 }),
        turn({ responses: [{ content: "two", responseId: "b", settled: true, truncated: false }], turn: 2 }),
        turn({ responses: [{ content: "three", responseId: "c", settled: false, truncated: false }], turn: 3 }),
      ],
    });
    assert.equal(spinners(html), 1);
  });

  it("stops spinning everywhere once the run is over", () => {
    const html = render({
      terminal: true,
      turns: [turn({ responses: [{ content: "cut off", responseId: "a", settled: false, truncated: false }] })],
    });
    assert.equal(spinners(html), 0);
  });
});

describe("a run folds into one line", () => {
  const answered = {
    responses: [{ content: "the answer", responseId: "a", settled: true, truncated: false }],
    thinking: "a thought",
    turn: 1,
  };

  it("says 正在规划下一步 while it is still going, and draws no reply under it", () => {
    const html = render({ turns: [turn(answered)] });
    assert.match(html, /正在规划下一步/);
    // While the run is going, the line is the whole entry: a reply that has
    // streamed so far waits inside the fold, so it can neither appear under the
    // line nor be pulled back when another invocation starts.
    const fold = html.indexOf('<details class="msg-collapse run-fold"');
    assert.ok(fold !== -1);
    assert.ok(html.indexOf("the answer") < closesAt(html, fold), "the reply is inside the fold");
    assert.equal(html.match(/class="msg-collapse run-fold"/gu)?.length, 1);
  });

  it("turns a ring while the model is working, and only then", () => {
    // The line's icon is the one place the transcript moves: a still glyph
    // says nothing about whether anything is happening, and a ring that keeps
    // turning after the run stops says the opposite of what the line says.
    const working = render({ turns: [turn(answered)] });
    assert.match(working, /class="spinner run-spinner"/);
    const queued = render({ status: "queued", turns: [turn({ thinking: "queued thought" })] });
    assert.doesNotMatch(queued, /run-spinner/);
    const over = render({ finishedAt: 2, startedAt: 1, terminal: true, turns: [turn(answered)] });
    assert.doesNotMatch(over, /run-spinner/);
  });

  it("reports the elapsed time once the run is over", () => {
    const html = render({
      finishedAt: Date.parse("2026-01-01T00:46:06.303Z"),
      startedAt: Date.parse("2026-01-01T00:13:33.993Z"),
      terminal: true,
      turns: [turn(answered)],
    });
    assert.match(html, /用时 32 分 32 秒/);
    assert.doesNotMatch(html, /正在规划下一步/);
  });

  it("shows one continuation line outside the fold, with the combined turn footer", () => {
    // #1583: the extra invocation is not a second turn, so the elapsed span and
    // the usage figure describe both invocations together. The line itself must
    // stay visible rather than disappear into the folded run.
    const startedAt = Date.parse("2026-01-01T00:00:00.000Z");
    const html = render({
      continuedTurns: 1,
      finishedAt: startedAt + 172_000,
      startedAt,
      terminal: true,
      turns: [turn({
        responses: [
          { content: "Let me inspect it programmatically before computing anything.", responseId: "preamble", settled: true, truncated: false },
          { content: "The revenue column totals 1,234,567.", responseId: "answer", settled: true, truncated: false },
        ],
        tools: [{ after: 0, id: "c1", trace: { id: "c1", name: "read_file", status: "completed" } }],
        turn: 1,
      })],
    }, {}, <span>用量 1,234 tok</span>);
    const fold = html.indexOf('<details class="msg-collapse run-fold"');
    const note = html.indexOf("检测到本轮未继续执行，已自动继续一次");
    assert.equal(html.match(/检测到本轮未继续执行，已自动继续一次/gu)?.length, 1);
    assert.ok(fold !== -1 && note > closesAt(html, fold), "the continuation line sits outside the fold");
    assert.match(html, /用时 2 分 52 秒/u);
    assert.match(html, /用量 1,234 tok/u);
  });

  it("shows a distinct stalled line after the one continuation, live and replayed", () => {
    const turns = [turn({
      responses: [
        { content: "Let me inspect it programmatically before computing anything.", responseId: "preamble", settled: true, truncated: false },
        { content: "Let me inspect the columns before computing anything.", responseId: "stalled", settled: true, truncated: false },
      ],
      tools: [{ after: 0, id: "c1", trace: { id: "c1", name: "read_file", status: "completed" } }],
    })];
    for (const terminal of [false, true]) {
      const html = render({
        continuedTurns: 1,
        continuationStalled: true,
        finishedAt: terminal ? 2 : undefined,
        startedAt: 1,
        terminal,
        turns,
      });
      assert.equal(html.match(/检测到本轮未继续执行，已自动继续一次/gu)?.length, 1,
        "the continuation line appears exactly once");
      assert.equal(html.match(/自动继续一次后仍未产出结果/gu)?.length, 1,
        "the stalled outcome has its own line");
      const fold = html.indexOf('<details class="msg-collapse run-fold"');
      const stalled = html.indexOf("自动继续一次后仍未产出结果");
      assert.ok(fold !== -1 && stalled > closesAt(html, fold), "the stalled line sits outside the fold");
    }

    setLanguage("en");
    try {
      const html = render({ continuedTurns: 1, continuationStalled: true, terminal: true, turns });
      assert.match(html, /The turn stopped before continuing, so it was continued once automatically/u);
      assert.match(html, /The automatic continuation also produced no result/u);
    } finally {
      setLanguage("zh-CN");
    }
  });

  it("draws no continuation or stalled line when the run did not continue", () => {
    const html = render({
      finishedAt: 2,
      startedAt: 1,
      terminal: true,
      turns: [turn({ responses: [{ content: "an answer", responseId: "a", settled: true, truncated: false }] })],
    });
    assert.doesNotMatch(html, /检测到本轮未继续执行/u);
    assert.doesNotMatch(html, /自动继续一次后仍未产出结果/u);
  });

  it("keeps the span in the fold alone when the run does fold", () => {
    // The standalone row exists for runs with no fold; a folded run must keep
    // its span in the summary, or the transcript says it twice. The summary
    // carries the sentence as its tooltip too, so this counts rendered text.
    const html = render({
      finishedAt: Date.parse("2026-01-01T00:46:06.303Z"),
      startedAt: Date.parse("2026-01-01T00:13:33.993Z"),
      terminal: true,
      turns: [turn({ thinking: "only a thought" })],
    });
    assert.match(html, /run-fold/u);
    assert.doesNotMatch(html, /class="run-duration"/u);
    assert.equal((html.match(/>用时 /gu) ?? []).length, 1);
  });

  it("places the duration before the answer with and without thinking", () => {
    const response = { content: "你好！", responseId: "a", settled: true, truncated: false };
    for (const thinking of ["", "a thought"]) {
      const html = render({
        finishedAt: 7_000,
        startedAt: 0,
        status: "completed",
        terminal: true,
        turns: [turn({ responses: [response], thinking })],
      });
      assert.ok(html.indexOf("已完成 7 秒") < html.indexOf("你好！"), `duration follows the answer when thinking=${JSON.stringify(thinking)}`);
      assert.equal((html.match(/>已完成 7 秒</gu) ?? []).length, 1);
      assert.equal(html.includes('class="msg-collapse run-fold"'), thinking !== "");
    }
  });

  it("falls back to the status word when the run has no measured span", () => {
    // A record written before the times existed still has to say something.
    const html = render({ status: "completed", terminal: true, turns: [turn(answered)] });
    assert.match(html, /已完成/);
  });

  it("hides the thinking and the tool calls inside the fold", () => {
    const html = render({
      terminal: true,
      turns: [turn({ ...answered, tools: [{ after: 0, id: "c1", trace: { id: "c1", name: "read_skill", status: "completed" } }] })],
    });
    const opens = html.indexOf('class="msg-collapse run-fold"');
    assert.ok(opens !== -1);
    // Both are still rendered — folding is a `<details>`, not a deletion — but
    // they come after the summary that hides them and before the answer.
    assert.ok(opens < html.indexOf("a thought"));
    assert.ok(opens < html.indexOf("read_skill"));
    assert.ok(html.indexOf("read_skill") < html.indexOf("the answer"));
  });

  it("leaves a plain question and answer unfolded", () => {
    // Nothing happened between the question and the answer, so a fold line
    // would be a line about nothing.
    const html = render({
      terminal: true,
      turns: [turn({ responses: [{ content: "just the answer", responseId: "a", settled: true, truncated: false }] })],
    });
    assert.doesNotMatch(html, /run-fold/);
    assert.match(html, /just the answer/);
  });

  it("folds a run that only thought, with no answer to show", () => {
    const html = render({ terminal: true, turns: [turn({ thinking: "only a thought" })] });
    assert.match(html, /run-fold/);
    assert.match(html, /only a thought/);
  });

  it("leaves no bare model name behind when a turn streamed no prose", () => {
    // A run that opened a turn and then failed has a turn but nothing in it.
    // The status line under it already names the failure, and a second avatar
    // over an empty body is furniture — the same reason a turn-less run has no
    // fold line above its status.
    const html = render({
      error: { message: "gateway died" },
      status: "failed",
      terminal: true,
      turns: [turn({ responses: [{ content: "", responseId: "a", settled: true, truncated: false }] })],
    });
    assert.doesNotMatch(html, /<div class="role">/u);
    assert.doesNotMatch(html, /run-fold/u);
    // The raw diagnostic is preserved inside the expandable technical details.
    assert.match(html, /gateway died/u);
    assert.match(html, /class="run-failure-details"/u);
  });

  it("says what it is waiting for rather than that it is thinking", () => {
    // Waiting and working are different things to the person watching: one of
    // them is about them.
    const queued = render({ status: "queued", turns: [turn({ thinking: "queued thought" })] });
    assert.match(queued, /排队中/);
    assert.doesNotMatch(queued, /正在规划下一步/);

    // A permission wait and a configuration wait are different jobs for the
    // reader, so the record's kind decides the sentence.
    const permission = render({
      blockedReason: { kind: "permission", requestId: "perm-1" },
      status: "blocked",
      turns: [turn({ thinking: "blocked thought" })],
    });
    assert.match(permission, /等待权限确认/);
    assert.doesNotMatch(permission, /等待授权/);
    assert.doesNotMatch(permission, /正在规划下一步/);

    const configuration = render({
      blockedReason: { kind: "configuration", requestId: "cfg-1" },
      status: "blocked",
      turns: [turn({ thinking: "blocked thought" })],
    });
    assert.match(configuration, /等待配置确认/);
    assert.doesNotMatch(configuration, /等待权限确认/);

    // A record written before the reason was persisted still renders its old
    // generic status word instead of guessing a cause.
    const legacy = render({ status: "blocked", turns: [turn({ thinking: "blocked thought" })] });
    assert.match(legacy, /等待授权/);
  });

  it("names the wait on the running tool card of a blocked run", () => {
    const html = render({
      blockedReason: { kind: "permission", requestId: "perm-1" },
      status: "blocked",
      turns: [turn({
        tools: [{ after: -1, id: "c1", trace: { id: "c1", name: "run_shell", status: "running" } }],
      })],
    });
    assert.match(html, /run_shell/);
    assert.match(html, /等待权限确认/);
    assert.doesNotMatch(html, /工具正在运行/);
    // The announced state has to be the wait too, not only the visible note.
    assert.match(html, /aria-label="[^"]*等待权限确认/);
    // One fold line plus one tool-card note: the same long sentence must not be
    // repeated across the card's summary and body. The fold's tooltip copy is an
    // attribute, not a third rendered body.
    assert.equal((html.match(/>等待权限确认/gu) ?? []).length, 2);
  });

  it("keeps an earlier turn's sentence inside the fold while the next turn is only thinking", () => {
    // The model opens a turn with its reasoning, and the turn before it may
    // still hold the sentence that introduced a tool call. Only the newest
    // turn's reply may stand under the fold; that sentence is work the run has
    // moved past, so it belongs inside the fold with the rest of the run.
    const html = render({
      turns: [
        turn({
          responses: [{ content: "let me check the file", responseId: "a", settled: true, truncated: false }],
          turn: 1,
        }),
        turn({ thinking: "reading the file", turn: 2 }),
      ],
    });
    const fold = html.indexOf('<details class="msg-collapse run-fold"');
    const sentence = html.indexOf("let me check the file");
    assert.ok(fold !== -1 && sentence !== -1);
    assert.ok(fold < sentence && sentence < closesAt(html, fold), "the sentence is inside the fold");
    assert.equal(html.match(/let me check the file/gu)?.length, 1, "and not also outside it");
    assert.match(html, /正在规划下一步/);
  });

  it("draws a reply under the fold only once the run has ended, and only its last one", () => {
    // A running turn is its line alone. Once it ends, the newest turn's reply
    // stands under the line and every earlier reply stays inside the fold, so
    // neither is drawn twice.
    const turns = [
      turn({
        responses: [{ content: "let me check the file", responseId: "a", settled: true, truncated: false }],
        turn: 1,
      }),
      turn({
        responses: [{ content: "the answer", responseId: "b", settled: false, truncated: false }],
        thinking: "reading the file",
        turn: 2,
      }),
    ];
    const running = render({ turns });
    const runningFold = running.indexOf('<details class="msg-collapse run-fold"');
    assert.ok(runningFold !== -1);
    assert.ok(running.indexOf("the answer") < closesAt(running, runningFold), "nothing is drawn while it runs");

    const html = render({ terminal: true, turns });
    const fold = html.indexOf('<details class="msg-collapse run-fold"');
    assert.ok(fold !== -1);
    assert.ok(html.indexOf("let me check the file") < closesAt(html, fold), "the old sentence is in the fold");
    assert.ok(html.indexOf("the answer") > closesAt(html, fold), "the last reply is outside it");
    assert.equal(html.match(/let me check the file/gu)?.length, 1);
  });

  it("draws one stream rather than one section per turn", () => {
    // A turn is how the run is booked, not a heading the reader follows. The
    // expanded fold is the work in the order it happened: a response, then the
    // next turn's thought, with nothing announcing the boundary between them.
    const html = render({
      terminal: true,
      turns: [
        turn({
          responses: [{ content: "first", responseId: "a", settled: true, truncated: false }],
          turn: 1,
        }),
        turn({
          responses: [{ content: "the answer", responseId: "b", settled: true, truncated: false }],
          thinking: "second thought",
          turn: 2,
        }),
      ],
    });
    assert.doesNotMatch(html, /第 \d+ 轮/u);
    assert.doesNotMatch(html, /run-turn/u);
    assert.ok(html.indexOf("first") < html.indexOf("second thought"));
  });

  it("leaves an outstanding authorization outside the fold", () => {
    // A run waiting on an answer is waiting on the person reading. A question
    // folded shut behind a summary is a run that looks stopped for no reason.
    const html = render({
      permissions: [{
        request: {
          action: "shell",
          createdAt: "2026-01-01T00:00:00.000Z",
          id: "perm-1",
          resource: "shell:ls",
          state: "pending",
          summary: "PERMISSION-SUMMARY",
        },
      }],
      turns: [turn({ thinking: "stopped here", turn: 1 })],
    });
    const fold = html.indexOf('<details class="msg-collapse run-fold"');
    assert.ok(fold !== -1);
    assert.equal(html.match(/PERMISSION-SUMMARY/gu)?.length, 1);
    assert.ok(html.indexOf("PERMISSION-SUMMARY") > closesAt(html, fold));
  });
});

describe("a running turn shows how long it has been going and what it is on", () => {
  const answered = {
    responses: [{ content: "the answer", responseId: "a", settled: true, truncated: false }],
    thinking: "a thought",
    turn: 1,
  };

  it("keeps a clock on the folded line before the run ends", () => {
    // #1315: the line used to say 正在规划下一步 and nothing else for the whole
    // run, so a 77-minute wait looked exactly like a stuck one.
    const html = render({
      startedAt: Date.now() - (77 * 60_000 + 30_000),
      status: "running",
      turns: [turn(answered)],
    });
    assert.match(html, /class="collapse-elapsed"/u);
    assert.match(html, /已用 1 小时 17 分/u);
    assert.doesNotMatch(html, /用时 1 小时 17 分/u);
  });

  it("names the tool that is running instead of repeating the planning sentence", () => {
    const html = render({
      startedAt: Date.now() - 120_000,
      status: "running",
      turns: [turn({
        tools: [{ after: -1, id: "c1", trace: { id: "c1", name: "web_search", status: "running" } }],
      })],
    });
    assert.match(html, /正在运行 web_search/u);
    assert.match(html, /已用 2 分/u);
    assert.doesNotMatch(html, /正在规划下一步/u);
    // A narrow column cuts the stage name with an ellipsis, so the whole
    // sentence stays reachable as the line's tooltip.
    assert.match(html, /title="正在运行 web_search"/u);
  });

  it("names a running subagent, which is what a long delegation looks like", () => {
    const html = render({
      startedAt: Date.now() - 300_000,
      status: "running",
      turns: [turn({ subagents: [{ after: -1, subagent: child({ status: "running" }) }] })],
    });
    assert.match(html, /子代理正在处理：read the literature/u);
    assert.match(html, /已用 5 分/u);
  });

  it("falls back to the planning sentence when no activity can be derived", () => {
    const html = render({ status: "running", turns: [turn({ thinking: "a thought" })] });
    assert.match(html, /正在规划下一步/u);
    // No startedAt: a record that predates the times still says something.
    assert.doesNotMatch(html, /class="collapse-elapsed"/u);
  });

  it("leaves the finished line as the final span, with no live clock", () => {
    const html = render({
      finishedAt: Date.parse("2026-01-01T00:46:06.303Z"),
      startedAt: Date.parse("2026-01-01T00:13:33.993Z"),
      terminal: true,
      turns: [turn(answered)],
    });
    assert.match(html, /用时 32 分 32 秒/u);
    assert.doesNotMatch(html, /已用/u);
    assert.doesNotMatch(html, /class="collapse-elapsed"/u);
    assert.doesNotMatch(html, /run-spinner/u);
  });

  it("counts up once a second while the run is live", async (context) => {
    const startedAt = Date.parse("2026-01-01T00:00:00.000Z");
    context.mock.timers.enable({ apis: ["setInterval", "Date"], now: startedAt + 65_000 });
    // The component reads the browser's own timer; in Node that is a shim over
    // the mocked global one, resolved at call time so the mock is what runs.
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const previousAct = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: { clearInterval: (id: number) => clearInterval(id), setInterval: (callback: () => void, ms: number) => setInterval(callback, ms) },
    });
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(
        <AssistantTurns
          client={client}
          onDecide={() => Promise.resolve()}
          run={{ ...emptyRunStream(), modelName: "m", runId: "r1", startedAt, status: "running" }}
          sessionId="s1"
        />,
      );
    });
    try {
      const clock = () => view.root
        .findAll((node) => node.props.className === "collapse-elapsed")
        .map((node) => node.children.join(""))
        .join("");
      assert.equal(clock(), "已用 1 分 5 秒");
      await act(async () => context.mock.timers.tick(60_000));
      assert.equal(clock(), "已用 2 分 5 秒");
    } finally {
      await act(async () => view.unmount());
      context.mock.timers.reset();
      restoreGlobal("window", previousWindow);
      restoreGlobal("IS_REACT_ACT_ENVIRONMENT", previousAct);
    }
  });
});

describe("a long live turn shows the real stage and its real budget (#1630)", () => {
  const answered = {
    responses: [{ content: "the answer", responseId: "a", settled: true, truncated: false }],
    thinking: "a thought",
    turn: 1,
  };

  it("names the server's model turn when no tool, child, or plan is running", () => {
    // The reported 20-minute /idea-tree preparation is exactly this stretch:
    // the server published agent.phase on every turn, and the transcript used
    // to throw them away. The title now changes between model-only turns.
    const third = render({ phaseTurn: 3, status: "running", turns: [turn(answered)] });
    assert.match(third, /title="第 3 轮"/u);
    assert.doesNotMatch(third, /正在规划下一步/u);
    const fourth = render({ phaseTurn: 4, status: "running", turns: [turn(answered)] });
    assert.match(fourth, /title="第 4 轮"/u);
    assert.notEqual(third.match(/title="([^"]+)"/u)?.[1], fourth.match(/title="([^"]+)"/u)?.[1]);
  });

  it("prefers a running tool, then a plan step, and keeps the turn visible", () => {
    const plan = {
      agentId: "main",
      items: [
        { status: "completed", step: "load the cohort" },
        { status: "in_progress", step: "fit the survival model" },
      ],
      toolCallId: "call-1",
      turn: 4,
      updatedAt: "2026-01-01T00:00:00.000Z",
    } as const;
    const planned = render({ phaseTurn: 4, plan, status: "running", turns: [turn(answered)] });
    assert.match(planned, /title="正在执行计划：fit the survival model · 第 4 轮"/u);

    const tool = render({
      phaseTurn: 4,
      plan,
      status: "running",
      turns: [turn({
        tools: [{ after: -1, id: "c1", trace: { id: "c1", name: "run_shell", status: "running" } }],
      })],
    });
    assert.match(tool, /title="正在运行 run_shell · 第 4 轮"/u);
    assert.doesNotMatch(tool, /正在执行计划/u);
  });

  it("never names a subagent's plan as the lead stage", () => {
    // plan.updated from a child shares the run stream. If a cached or older
    // state still holds it, the live line must not attribute the child's work
    // to the lead run.
    const childPlan = {
      agentId: "subagent:abc",
      items: [{ status: "in_progress", step: "child thread work" }],
      toolCallId: "call-child",
      turn: 5,
      updatedAt: "2026-01-01T00:00:00.000Z",
    } as const;
    const html = render({ phaseTurn: 5, plan: childPlan, status: "running", turns: [turn(answered)] });
    assert.doesNotMatch(html, /child thread work/u);
    assert.match(html, /title="第 5 轮"/u);
  });

  it("keeps the parent budget note while a tool is running", () => {
    // An ordinary tool does not pause the parent idle deadline, so a silent
    // tool is exactly the case the note is for.
    const toolTurn = turn({
      tools: [{ after: -1, id: "c1", trace: { id: "c1", name: "run_shell", status: "running" } }],
    });
    const stale = {
      idleTimeoutMs: 240_000,
      lastProgressAt: Date.now() - 300_000,
      lastProgressWasLive: true,
      phaseTurn: 5,
      status: "running" as const,
      turns: [toolTurn],
    };
    const overdue = render(stale);
    assert.match(overdue, /data-overdue="true"/u);
    assert.match(overdue, /data-progress-live="true"/u);
    assert.match(overdue, /正在运行 run_shell/u);
    assert.match(overdue, /可能已停止这一轮/u);

    // A tool younger than the budget shows the hint, not an overdue claim.
    const within = render({ ...stale, lastProgressAt: Date.now() - 45_000 });
    assert.match(within, /run-progress-note/u);
    assert.doesNotMatch(within, /data-overdue/u);
    assert.match(within, /已 45 秒没有新进展/u);
  });

  it("suppresses the budget for a replay-only running tool", () => {
    // A reopen replays the tool start but not the tool substream. The old
    // start cannot prove the tool is silent, so the note must wait for a live
    // frame; a silent tool is covered by the server timeout notice instead.
    const tool = render({
      idleTimeoutMs: 240_000,
      lastProgressAt: Date.now() - 300_000,
      lastProgressWasLive: false,
      phaseTurn: 5,
      status: "running",
      turns: [turn({
        tools: [{ after: -1, id: "c1", trace: { id: "c1", name: "run_shell", status: "running" } }],
      })],
    });
    assert.doesNotMatch(tool, /run-progress-note/u);
    assert.doesNotMatch(tool, /data-progress-live/u);
    assert.match(tool, /正在运行 run_shell/u);
  });

  it("suppresses the budget while a permission request is pending and restores it after the answer", () => {
    // The server pauses the run's idle deadline around waitForDecision; the run
    // stays `running` and permission.required stamps the clock when the card
    // appears. An overdue claim above a still-actionable approval card would be
    // false, so the note waits for the answer just like it waits for a child.
    const permission = {
      request: {
        action: "shell" as const,
        createdAt: "2026-01-01T00:00:00.000Z",
        id: "perm-1",
        resource: "shell:ls",
        state: "pending" as const,
        summary: "PERMISSION-SUMMARY",
      },
    };
    const stale = {
      idleTimeoutMs: 240_000,
      lastProgressAt: Date.now() - 300_000,
      permissions: [permission],
      phaseTurn: 5,
      status: "running" as const,
      turns: [turn({ thinking: "waiting for the answer", turn: 1 })],
    };

    const overdue = render(stale);
    assert.doesNotMatch(overdue, /run-progress-note/u);
    assert.match(overdue, /PERMISSION-SUMMARY/u);
    // Suppressing the budget note must not hide what the run is doing: the
    // stage line and the thinking fold stay above and below the approval card.
    assert.match(overdue, /第 5 轮/u);
    assert.match(overdue, /waiting for the answer/u);

    const within = render({ ...stale, lastProgressAt: Date.now() - 45_000 });
    assert.doesNotMatch(within, /run-progress-note/u);
    assert.match(within, /PERMISSION-SUMMARY/u);

    // permission.resolved removes the pause, so the parent budget is the right
    // bound again: 300 s is overdue and 45 s is only slow.
    const answered = {
      ...stale,
      permissions: [{
        request: {
          ...permission.request,
          decidedAt: "2026-01-01T00:01:00.000Z",
          decision: "allowed" as const,
          state: "allowed" as const,
        },
      }],
    };
    const resolvedOverdue = render(answered);
    assert.match(resolvedOverdue, /data-overdue="true"/u);
    assert.match(resolvedOverdue, /第 5 轮/u);
    assert.match(resolvedOverdue, /waiting for the answer/u);

    const resolvedSlow = render({ ...answered, lastProgressAt: Date.now() - 45_000 });
    assert.match(resolvedSlow, /run-progress-note/u);
    assert.doesNotMatch(resolvedSlow, /data-overdue/u);
    assert.match(resolvedSlow, /已 45 秒没有新进展/u);
  });

  it("suppresses the budget while the server pauses its idle deadline, and restores it on resume", () => {
    // The server pauses the same idle deadline for waits the transcript cannot
    // otherwise see (runner, MCP readiness, configuration live wait, token
    // renewal, evolve probe). While paused, the remaining-budget and overdue
    // wording would describe a deadline that is not running.
    const toolTurn = turn({
      tools: [{ after: -1, id: "c1", trace: { id: "c1", name: "run_shell", status: "running" } }],
    });
    const base = {
      idleTimeoutMs: 240_000,
      lastProgressAt: Date.now() - 300_000,
      lastProgressWasLive: true,
      phaseTurn: 5,
      status: "running" as const,
      turns: [toolTurn],
    };

    const overduePaused = render({ ...base, idleDeadlinePaused: true });
    assert.doesNotMatch(overduePaused, /run-progress-note/u);
    assert.match(overduePaused, /正在运行 run_shell/u);
    assert.match(overduePaused, /第 5 轮/u);

    const slowPaused = render({ ...base, idleDeadlinePaused: true, lastProgressAt: Date.now() - 45_000 });
    assert.doesNotMatch(slowPaused, /run-progress-note/u);

    const overdueResumed = render({ ...base, idleDeadlinePaused: false });
    assert.match(overdueResumed, /data-overdue="true"/u);
    assert.match(overdueResumed, /可能已停止这一轮/u);

    const slowResumed = render({ ...base, idleDeadlinePaused: false, lastProgressAt: Date.now() - 45_000 });
    assert.match(slowResumed, /run-progress-note/u);
    assert.doesNotMatch(slowResumed, /data-overdue/u);
    assert.match(slowResumed, /已 45 秒没有新进展/u);
  });

  it("hides the parent budget while a child runs, and restores it after the child completes", () => {
    // A child pauses the parent idle deadline and its substream progress is not
    // replayed, so a running delegation must not be called overdue. Once the
    // child is completed, the parent budget is the right bound again.
    const stale = {
      idleTimeoutMs: 240_000,
      lastProgressAt: Date.now() - 300_000,
      phaseTurn: 5,
      status: "running" as const,
    };
    const running = render({
      ...stale,
      turns: [turn({ subagents: [{ after: -1, subagent: child({ status: "running" }) }] })],
    });
    assert.doesNotMatch(running, /run-progress-note/u);
    assert.match(running, /子代理正在处理/u);

    const completed = render({
      ...stale,
      turns: [turn({ subagents: [{ after: -1, subagent: child({ status: "completed" }) }] })],
    });
    assert.match(completed, /data-overdue="true"/u);
  });

  it("keeps the live announcement stable while the visible seconds tick", async (context) => {
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    context.mock.timers.enable({ apis: ["setInterval", "Date"], now });
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const previousAct = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: { clearInterval: (id: number) => clearInterval(id), setInterval: (callback: () => void, ms: number) => setInterval(callback, ms) },
    });
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(
        <AssistantTurns
          client={client}
          onDecide={() => Promise.resolve()}
          run={{
            ...emptyRunStream(),
            idleTimeoutMs: 240_000,
            lastProgressAt: now - 30_000,
            modelName: "m",
            runId: "r1",
            status: "running",
            turns: [turn(answered)],
          }}
          sessionId="s1"
        />,
      );
    });
    try {
      const visible = () => view.root.findByProps({ className: "run-progress-visible" }).children.join("");
      const announcement = () => view.root
        .findByProps({ className: "sr-only run-progress-announcement" })
        .children.join("");
      assert.equal(visible(), "已 30 秒没有新进展 · 服务端空闲上限 4 分 0 秒（还剩 3 分 30 秒）");
      const first = announcement();
      assert.equal(first, "本轮已有一段时间没有新进展；服务端可能仍在工作。");
      await act(async () => context.mock.timers.tick(1_000));
      assert.equal(visible(), "已 31 秒没有新进展 · 服务端空闲上限 4 分 0 秒（还剩 3 分 29 秒）");
      assert.equal(announcement(), first, "the live region must not re-announce every second");
    } finally {
      await act(async () => view.unmount());
      context.mock.timers.reset();
      restoreGlobal("window", previousWindow);
      restoreGlobal("IS_REACT_ACT_ENVIRONMENT", previousAct);
    }
  });

  it("says how long the live turn has been quiet and how much budget is left", () => {
    const html = render({
      idleTimeoutMs: 240_000,
      lastProgressAt: Date.now() - 45_000,
      status: "running",
      turns: [turn(answered)],
    });
    assert.match(html, /role="status"/u);
    assert.match(html, /class="status-strip run-progress-note"/u);
    assert.match(html, /class="run-progress-visible" aria-hidden="true">已 45 秒没有新进展/u);
    assert.match(html, /服务端空闲上限 4 分 0 秒/u);
    assert.match(html, /还剩 3 分 15 秒/u);
    assert.doesNotMatch(html, /data-overdue/u);
    // The ticking sentence is visual only; the live region announces the
    // state without the seconds changing every tick.
    assert.match(html, /class="sr-only run-progress-announcement">本轮已有一段时间没有新进展/u);
  });

  it("says an exceeded bound may have stopped the turn, without claiming it did", () => {
    const html = render({
      idleTimeoutMs: 240_000,
      lastProgressAt: Date.now() - 300_000,
      status: "running",
      turns: [turn(answered)],
    });
    assert.match(html, /data-overdue="true"/u);
    assert.match(html, /已 5 分 0 秒没有新进展/u);
    assert.match(html, /超过服务端 4 分 0 秒 的空闲上限/u);
    assert.match(html, /可能已停止这一轮/u);
    assert.match(html, /尚未收到超时通知/u);
    assert.match(html, /class="sr-only run-progress-announcement">本轮已超过服务端空闲上限/u);
  });

  it("draws no budget warning while queued, blocked, or terminal", () => {
    const quiet = { idleTimeoutMs: 240_000, lastProgressAt: Date.now() - 300_000, turns: [turn(answered)] };
    for (const state of [
      { ...quiet, status: "queued" as const },
      { ...quiet, status: "blocked" as const },
      { ...quiet, status: "failed" as const, terminal: true },
      { ...quiet, status: "completed" as const, terminal: true },
    ]) {
      assert.doesNotMatch(render(state), /run-progress-note/u, state.status);
    }
  });

  it("never invents a budget for an unknown or disabled bound", () => {
    for (const idleTimeoutMs of [undefined, 0]) {
      const html = render({
        idleTimeoutMs,
        lastProgressAt: Date.now() - 45_000,
        status: "running",
        turns: [turn(answered)],
      });
      assert.match(html, /已 45 秒没有新进展/u);
      assert.doesNotMatch(html, /空闲上限/u);
      assert.doesNotMatch(html, /还剩/u);
      assert.doesNotMatch(html, /data-overdue/u);
    }
  });

  it("renders the same facts in English when the reader switched language", () => {
    setLanguage("en");
    try {
      const waiting = render({
        idleTimeoutMs: 240_000,
        lastProgressAt: Date.now() - 45_000,
        status: "running",
        turns: [turn(answered)],
      });
      assert.match(waiting, /No progress for 45s/u);
      assert.match(waiting, /server idle limit 4m 0s/u);
      assert.match(waiting, /3m 15s left/u);
      const overdue = render({
        idleTimeoutMs: 240_000,
        lastProgressAt: Date.now() - 300_000,
        status: "running",
        turns: [turn(answered)],
      });
      assert.match(overdue, /the server may have stopped this turn/u);
      assert.match(overdue, /no timeout notice received yet/u);
    } finally {
      setLanguage("zh-CN");
    }
  });
});

describe("a stopped run ends on a hairline, not a notice", () => {
  it("draws the divider for a cancelled run, and not the server's wording", () => {
    // Every stopped run is cancelled for the same reason, in the server's own
    // language: printing it gave a Chinese transcript an English row with a
    // blue mark on it.
    const html = render({ cancelledReason: "Run cancelled", status: "cancelled", terminal: true });
    assert.match(html, /class="message assistant is-divider"/u);
    assert.match(html, /class="status-divider"/u);
    assert.match(html, /已取消/u);
    assert.doesNotMatch(html, /is-notice/u);
    assert.doesNotMatch(html, /Run cancelled/u);
  });

  it("keeps a reason worth reading as the divider's tooltip", () => {
    const html = render({ cancelledReason: "预算用尽", status: "cancelled", terminal: true });
    assert.match(html, /title="预算用尽"/u);
    assert.match(html, /<span>已取消<\/span>/u);
  });

  it("gives an interruption the same line", () => {
    const html = render({ status: "interrupted", terminal: true });
    assert.match(html, /is-divider/u);
    assert.match(html, /已中断/u);
  });

  it("offers model selection recovery for a queued run with a deleted model", () => {
    const html = render({ error: { code: "SESSION_MODEL_UNAVAILABLE", message: "The session model is not available" }, status: "failed", terminal: true });
    assert.equal(html.match(/原模型已删除，请重新选择/gu)?.length, 1);
    assert.doesNotMatch(html, /run-failure-row/u);
  });

  it("keeps the marked notice for what actually went wrong", () => {
    // The divider is for a run that stopped; an error is a run that broke, and
    // it still owes the reader a mark and the reason.
    const html = render({ error: { message: "gateway died" }, status: "failed", terminal: true });
    assert.match(html, /run-failure-row/u);
    // The raw diagnostic is preserved inside the expandable technical details.
    assert.match(html, /gateway died/u);
    assert.match(html, /class="run-failure-details"/u);
    assert.doesNotMatch(html, /is-divider/u);
  });

  it("says how long a failed run took, though it had nothing to fold", () => {
    // #1304: `用时` was produced only by the fold's summary, and a run that
    // failed before answering has no fold, so the attempt ended with no time on
    // it — a four-minute failure looked exactly like an instant one.
    const html = render({
      error: { code: "transport-error", message: "gateway died" },
      finishedAt: Date.parse("2026-01-01T00:46:06.303Z"),
      startedAt: Date.parse("2026-01-01T00:13:33.993Z"),
      status: "failed",
      terminal: true,
    });
    assert.doesNotMatch(html, /run-fold/u);
    assert.match(html, /run-failure-row/u);
    assert.match(html, /class="run-duration"/u);
    assert.match(html, /用时 32 分 32 秒/u);
  });

  it("prints the span for an answer-only terminal run too", () => {
    // The second branch prints the row only when the run did not fold, which is
    // the shape of a run that answered once and then stopped: the response is
    // the shown answer, so `hasMiddleContent` is false and nothing folds.
    const html = render({
      finishedAt: Date.parse("2026-01-01T00:46:06.303Z"),
      startedAt: Date.parse("2026-01-01T00:13:33.993Z"),
      status: "completed",
      terminal: true,
      turns: [turn({ responses: [{ content: "just the answer", responseId: "a", settled: true, truncated: false }] })],
    });
    assert.doesNotMatch(html, /run-fold/u);
    assert.match(html, /class="run-duration"/u);
    assert.match(html, /已完成 32 分 32 秒/u);
  });

  it("gives a stopped run its own span as well", () => {
    // The same early return serves cancelled and interrupted runs, which draw a
    // divider instead of a card; the issue asks for every terminal run.
    const html = render({ finishedAt: 2_000, startedAt: 1_000, status: "cancelled", terminal: true });
    assert.match(html, /run-duration/u);
    assert.doesNotMatch(html, /run-fold/u);
  });

  it("surfaces a localized run-failure summary and tucks raw diagnostics into details", () => {
    const html = render({
      error: { code: "timeout", message: "no gateway progress for 1000 ms" },
      status: "failed",
      terminal: true,
    });
    assert.match(html, /run-failure-row/u);
    assert.match(html, /<h3>运行超时<\/h3>/u);
    assert.match(html, /Agent 在 1 秒内没有产生进展，运行已终止/u);
    assert.match(html, /适当增加 Agent 空闲超时时间/u);
    assert.match(html, /<circle cx="12" cy="12" r="9"><\/circle>/u);
    // The original errorCode and error.message live inside the technical details.
    assert.match(html, /class="run-failure-details"/u);
    assert.match(html, /class="run-failure-code"/u);
    assert.match(html, /timeout/u);
    assert.match(html, /no gateway progress for 1000 ms/u);
  });

  it("uses the unknown summary for an unrecognised error code", () => {
    const html = render({
      error: { code: "mystery-code", message: "something odd happened" },
      status: "failed",
      terminal: true,
    });
    assert.match(html, /任务未能完成/u);
    assert.match(html, /mystery-code/u);
    assert.match(html, /something odd happened/u);
  });

  it("uses the unknown summary when no error code is supplied", () => {
    const html = render({ error: { message: "no code attached" }, status: "failed", terminal: true });
    assert.match(html, /任务未能完成/u);
    assert.match(html, /no code attached/u);
  });

  it("does not render a run-failure summary when a tool timed out but the run succeeded", () => {
    // A failed tool call (e.g. execution timeout) is shown by the tool card;
    // it must not be mistaken for a run failure.
    const html = render({
      status: "completed",
      terminal: true,
      turns: [
        turn({
          responses: [{ content: "done", responseId: "r1", settled: true, truncated: false }],
          tools: [{ after: 0, id: "t1", trace: { id: "t1", name: "execute", status: "failed" } }],
        }),
      ],
    });
    assert.doesNotMatch(html, /run-failure-details/u);
    assert.doesNotMatch(html, /任务未能完成/u);
    assert.doesNotMatch(html, /运行超时/u);
  });
});

describe("a stopped run says which files it left in the workspace", () => {
  it("lists the files a cancelled run left behind, with a labelled publish action", () => {
    // The reader decides what to publish: the model never reached
    // `declare_artifact`, so nothing is in 产物, and the names are the only
    // evidence of what the stopped turn produced.
    const html = render(
      {
        cancelledReason: "Run cancelled",
        runId: "run-7",
        status: "cancelled",
        terminal: true,
        terminalFiles: [
          { modifiedAt: "2026-01-01T00:00:00.000Z", path: "stats.csv", size: 2_048 },
          { modifiedAt: "2026-01-01T00:00:00.000Z", path: "figures/box.png", size: 81_920 },
        ],
      },
      { onPublishArtifact: () => Promise.resolve() },
    );
    // The heading names the workspace, not this run's output: the listing can
    // include uploads and earlier artifacts, so it must not claim otherwise.
    assert.match(html, /本轮已取消；工作区中有 2 个文件。/u);
    assert.match(html, /stats\.csv/u);
    assert.match(html, /figures\/box\.png/u);
    assert.match(html, /2\.0 KB/u);
    assert.match(html, /80\.0 KB/u);
    assert.match(html, /aria-label="将 stats\.csv 发布为产物"/u);
    assert.match(html, /aria-label="将 figures\/box\.png 发布为产物"/u);
    assert.match(html, /type="button"/u);
  });

  it("gives every listed file its own publish action", () => {
    // The event is bounded at the 500-file workspace bound and the list
    // scrolls, so nothing needs hiding. A row the block does not draw is a
    // file the reader could not publish anywhere in the desktop: the panel has
    // no publish action, so the transcript is the only route.
    const generated = (count: number) => Array.from({ length: count }, (_, index) => ({
      modifiedAt: "2026-01-01T00:00:00.000Z",
      path: `output/row-${String(index).padStart(3, "0")}.csv`,
      size: 8,
    }));
    const html = render(
      {
        cancelledReason: "Run cancelled",
        runId: "run-7",
        status: "cancelled",
        terminal: true,
        terminalFiles: generated(60),
      },
      { onPublishArtifact: () => Promise.resolve() },
    );
    assert.match(html, /本轮已取消；工作区中有 60 个文件。/u);
    assert.equal(html.match(/class="stopped-file"/gu)?.length, 60);
    assert.equal(html.match(/class="stopped-file-publish"/gu)?.length, 60);
    assert.match(html, /aria-label="将 output\/row-059\.csv 发布为产物"/u);
  });

  it("says at least when the listing reaches the scan bound", () => {
    // The scan stops at 500 files, so the count on the event is a floor there:
    // "the workspace has 500 files" would understate a larger workspace.
    const generated = (count: number) => Array.from({ length: count }, (_, index) => ({
      modifiedAt: "2026-01-01T00:00:00.000Z",
      path: `output/row-${String(index).padStart(3, "0")}.csv`,
      size: 8,
    }));
    const atBound = render(
      {
        cancelledReason: "Run cancelled",
        runId: "run-7",
        status: "cancelled",
        terminal: true,
        terminalFiles: generated(500),
      },
      { onPublishArtifact: () => Promise.resolve() },
    );
    assert.match(atBound, /本轮已取消；工作区中至少有 500 个文件。/u);
    assert.equal(atBound.match(/class="stopped-file-publish"/gu)?.length, 500);

    const belowBound = render(
      {
        cancelledReason: "Run cancelled",
        runId: "run-7",
        status: "cancelled",
        terminal: true,
        terminalFiles: generated(499),
      },
      { onPublishArtifact: () => Promise.resolve() },
    );
    assert.match(belowBound, /本轮已取消；工作区中有 499 个文件。/u);
    assert.doesNotMatch(belowBound, /至少有/u);
  });

  it("keeps its listing bound in step with the server's workspace scan", async () => {
    // The desktop cannot import packages/workspace, so the 500 is duplicated.
    // Read the server's constant from source so a change on either side fails
    // here instead of silently disabling the "at least" wording (desktop bound
    // higher) or truncating rows it thinks are complete (desktop bound lower).
    const source = await readFile(
      new URL("../../../packages/workspace/src/workspace.ts", import.meta.url),
      "utf8",
    );
    const serverBound = Number(/const MAX_WORKSPACE_SCAN_FILES = (\d+);/u.exec(source)?.[1]);
    assert.equal(serverBound, WORKSPACE_LISTING_BOUND,
      "MAX_WORKSPACE_SCAN_FILES and WORKSPACE_LISTING_BOUND must move together");
  });

  it("stays quiet when the cancelled run wrote nothing", () => {
    const html = render(
      { cancelledReason: "Run cancelled", status: "cancelled", terminal: true, terminalFiles: [] },
      { onPublishArtifact: () => Promise.resolve() },
    );
    assert.doesNotMatch(html, /stopped-files/u);
    assert.doesNotMatch(html, /发布为产物/u);
    assert.match(html, /class="message assistant is-divider"/u);
  });

  it("lists a failed run's leftovers too, because a driver cap ends as a failure", () => {
    const html = render(
      {
        error: { code: "timeout", message: "Agent run timeout: gateway turn exceeded 600000 ms" },
        runId: "run-8",
        status: "failed",
        terminal: true,
        terminalFiles: [{ modifiedAt: "2026-01-01T00:00:00.000Z", path: "analysis.py", size: 512 }],
      },
      { onPublishArtifact: () => Promise.resolve() },
    );
    assert.match(html, /本轮运行失败；工作区中有 1 个文件。/u);
    assert.match(html, /analysis\.py/u);
    assert.match(html, /发布为产物/u);
  });

  it("keeps the list readable but offers no writer in a read-only transcript", () => {
    const html = render({
      cancelledReason: "Run cancelled",
      runId: "run-7",
      status: "cancelled",
      terminal: true,
      terminalFiles: [{ modifiedAt: "2026-01-01T00:00:00.000Z", path: "stats.csv", size: 8 }],
    });
    assert.match(html, /stats\.csv/u);
    assert.match(html, /本轮已取消/u);
    assert.doesNotMatch(html, /<button/u);
    assert.doesNotMatch(html, /stopped-file-publish/u);
  });

  it("says an imported file is imported instead of offering a publish action", () => {
    // The server refuses to attribute an upload to a run, so the row must not
    // offer an action the request would reject.
    const html = render(
      {
        cancelledReason: "Run cancelled",
        runId: "run-7",
        status: "cancelled",
        terminal: true,
        terminalFiles: [{
          modifiedAt: "2026-01-01T00:00:00.000Z",
          path: "experiment.csv",
          provenance: {
            fileId: "file-1",
            origin: "upload",
            recordedAt: "2026-01-01T00:00:00.000Z",
            revisionId: "revision-1",
          },
          size: 8,
        }],
      },
      { onPublishArtifact: () => Promise.resolve() },
    );
    assert.match(html, /experiment\.csv/u);
    assert.match(html, /已导入/u);
    assert.doesNotMatch(html, /将 experiment\.csv 发布为产物/u);
  });

  it("marks a published row and keeps a refused one retryable", async () => {
    // The row state is the reader's only feedback: a publish that succeeded must
    // stop offering the action, and one the service refused must say so and
    // offer the retry instead of silently returning to the first label.
    const calls: Array<[string, string]> = [];
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(
        <AssistantTurns
          client={client}
          onDecide={() => Promise.resolve()}
          onPublishArtifact={async (path, runId) => {
            calls.push([path, runId]);
            if (path === "figures/box.png") throw new Error("service refused");
          }}
          run={{
            ...emptyRunStream(),
            cancelledReason: "Run cancelled",
            modelName: "m",
            runId: "run-7",
            status: "cancelled",
            terminal: true,
            terminalFiles: [
              { modifiedAt: "2026-01-01T00:00:00.000Z", path: "stats.csv", size: 8 },
              { modifiedAt: "2026-01-01T00:00:00.000Z", path: "figures/box.png", size: 16 },
            ],
          }}
          sessionId="s1"
        />,
      );
    });
    const button = (label: string) =>
      view.root.findAllByType("button").find((node) => node.props["aria-label"] === label);
    const byClass = (className: string) =>
      view.root.findAll((node) => node.props.className === className);
    try {
      await act(async () => {
        button("将 stats.csv 发布为产物")!.props.onClick();
        await Promise.resolve();
      });
      assert.deepEqual(calls, [["stats.csv", "run-7"]]);
      assert.equal(byClass("stopped-file-published").length, 1);
      assert.equal(button("将 stats.csv 发布为产物"), undefined);

      await act(async () => {
        button("将 figures/box.png 发布为产物")!.props.onClick();
        await Promise.resolve();
      });
      assert.deepEqual(calls, [["stats.csv", "run-7"], ["figures/box.png", "run-7"]]);
      // The refused row becomes a retry, and the alert names the refusal once.
      assert.ok(byClass("stopped-file-publish").some((node) => node.props.children === "重试发布"));
      assert.equal(byClass("stopped-file-error").length, 1);
      assert.match(String(byClass("stopped-file-error")[0]!.props.children), /发布失败/u);
    } finally {
      await act(async () => { view.unmount(); });
    }
  });
});

describe("tool calls sit between the answers they were made from", () => {
  const trace = (id: string) => ({
    id,
    name: "read_skill",
    status: "completed" as const,
  });

  it("places a call at its recorded index rather than collecting them at the end", () => {
    const html = render({
      turns: [
        turn({
          responses: [
            { content: "before the call", responseId: "a", settled: true, truncated: false },
            { content: "after the call", responseId: "b", settled: true, truncated: false },
          ],
          tools: [{ after: 0, id: "c1", trace: trace("c1") }],
        }),
      ],
    });
    assert.ok(html.indexOf("before the call") < html.indexOf("read_skill"));
    assert.ok(html.indexOf("read_skill") < html.indexOf("after the call"));
  });

  it("puts a call recorded before the first answer ahead of it", () => {
    const html = render({
      turns: [
        turn({
          responses: [{ content: "the answer", responseId: "a", settled: true, truncated: false }],
          tools: [{ after: -1, id: "c1", trace: trace("c1") }],
        }),
      ],
    });
    assert.ok(html.indexOf("read_skill") < html.indexOf("the answer"));
  });
});

function child(overrides: Partial<Subagent> = {}): Subagent {
  return {
    createdAt: "2026-01-01T00:00:00.000Z",
    id: "a1",
    input: { description: "read the literature", prompt: "search and summarize" },
    maxTurns: 12,
    parentTurnId: "turn-1",
    sessionId: "s1",
    status: "completed",
    steps: [],
    timeoutSeconds: 600,
    turnCount: 2,
    ...overrides,
  };
}

describe("a delegated subagent is one line inside the run", () => {
  it("says the task in a single row, with no persona or avatar of its own", () => {
    const html = render({
      terminal: true,
      turns: [
        turn({
          responses: [{ content: "the answer", responseId: "a", settled: true, truncated: false }],
          subagents: [{ after: 0, subagent: child() }],
        }),
      ],
    });
    const rowAt = html.indexOf('class="subagent-line');
    assert.ok(rowAt >= 0);
    const row = html.slice(rowAt, html.indexOf("</button>", rowAt));
    assert.match(row, />Subagent</);
    assert.match(row, /read the literature/);
    assert.match(row, /已完成/);
    // The line is a task, not a team member: no name, no initials, no face.
    assert.doesNotMatch(row, /avatar|Leo|研究员|specialist/iu);
    // It lives inside the folded run, like a tool call — not below the answer.
    const foldAt = html.indexOf('<details class="msg-collapse run-fold"');
    assert.ok(foldAt >= 0 && foldAt < rowAt);
    assert.ok(rowAt < closesAt(html, foldAt));
  });

  it("does not draw the delegation tool as well as its line", () => {
    const html = render({
      terminal: true,
      turns: [
        turn({
          responses: [{ content: "the answer", responseId: "a", settled: true, truncated: false }],
          subagents: [{ after: 0, subagent: child() }],
          tools: [{
            after: 0,
            id: "c1",
            trace: { id: "c1", name: "task", status: "completed" },
          }],
        }),
      ],
    });
    assert.doesNotMatch(html, /已调用 task/u);
    assert.match(html, /read the literature/);
  });

  it("still shows a delegation tool whose child snapshot never arrived", () => {
    // Pruned or older event logs can leave the call without a subagent record;
    // hiding it too would leave the turn with no account of the delegation.
    const html = render({
      terminal: true,
      turns: [
        turn({
          tools: [{
            after: -1,
            id: "c1",
            trace: { id: "c1", name: "task", status: "completed" },
          }],
        }),
      ],
    });
    assert.match(html, /已调用 task/u);
  });

  it("folds a run whose only work was a delegation", () => {
    // No thinking, no tool call and no prose: the line is the whole account of
    // the run, so the fold has to exist for it to sit in.
    const html = render({
      terminal: true,
      turns: [turn({ subagents: [{ after: -1, subagent: child({ status: "running" }) }] })],
    });
    assert.match(html, /msg-collapse run-fold/);
    assert.match(html, /read the literature/);
    assert.match(html, /执行中/);
  });
});

describe("an answer's citations become chips", () => {
  const reference = { id: "artifact-6", kind: "artifact" as const, label: "artifact6", version: 1 };

  function renderWithReferences(content: string, references?: typeof reference[]): string {
    return renderToStaticMarkup(
      <AssistantTurns
        client={client}
        onDecide={() => Promise.resolve()}
        onReferenceClick={() => undefined}
        references={references}
        run={{
          ...emptyRunStream(),
          modelName: "m",
          runId: "r1",
          terminal: true,
          turns: [turn({ responses: [{ content, responseId: "a", settled: true, truncated: false }] })],
        }}
        sessionId="s1"
      />,
    );
  }

  it("turns [artifact6] into a chip the card can open", () => {
    const html = renderWithReferences("交付物：out/report/REPORT.md [artifact6]", [reference]);
    // The alias the answer wrote is the chip's label: no new vocabulary.
    assert.match(html, /class="graph-chip is-artifact"/u);
    assert.match(html, />artifact6</u);
    assert.doesNotMatch(html, /\[artifact6\]/u);
  });

  it("leaves the token as plain text when the answer carries no references", () => {
    // An older record, or a run whose aliases were never declared: the alias
    // is still readable, it just is not a door.
    const html = renderWithReferences("交付物：out/report/REPORT.md [artifact6]");
    assert.doesNotMatch(html, /graph-chip/u);
    assert.match(html, /\[artifact6\]/u);
  });
});

describe("a Full access sandbox network grant is visible without a card", () => {
  it("names the runner and every approved host after replay", () => {
    const html = render({
      autoAuthorizedActions: [{
        agentId: "main",
        authorizationId: "authorization-1",
        executionId: "r1",
        hosts: ["pubmed.ncbi.nlm.nih.gov:443", "eutils.ncbi.nlm.nih.gov:443"],
        purpose: "Retrieve requested PubMed records",
        runnerId: "local",
      }],
      terminal: true,
      turns: [turn({ responses: [{ content: "done", responseId: "a", settled: true, truncated: false }] })],
    });
    assert.match(html, /完全访问已自动批准/u);
    assert.match(html, /pubmed\.ncbi\.nlm\.nih\.gov:443/u);
    assert.match(html, /eutils\.ncbi\.nlm\.nih\.gov:443/u);
    assert.match(html, /Retrieve requested PubMed records/u);
    assert.match(html, /仅本次执行/u);
  });
});

describe("Auto approvals are one summary line", () => {
  it("counts the actions and names each reason when expanded", () => {
    const html = render({
      autoAuthorizedActions: [
        {
          action: "code",
          agentId: "main",
          authorizationId: "authorization-auto-1",
          command: "ls",
          executionId: "r1",
          reason: "The command only reads files in the session workspace.",
        },
        {
          action: "connector",
          agentId: "main",
          authorizationId: "authorization-auto-2",
          executionId: "r1",
          reason: "Web search reads public results and does not change local files.",
        },
      ],
      terminal: true,
      turns: [turn({ responses: [{ content: "done", responseId: "a", settled: true, truncated: false }] })],
    });
    assert.match(html, /class="status-strip auto-approved-strip"/u);
    assert.match(html, /自动审批已放行 2 次/u);
    assert.match(html, /运行本地代码 · ls：The command only reads files/u);
    assert.match(html, /使用连接器：Web search reads public results/u);
  });

  it("clips a long multi-line command to one line so the reason stays visible", () => {
    const html = render({
      autoAuthorizedActions: [{
        action: "code",
        agentId: "main",
        authorizationId: "authorization-auto-long",
        command: `ls\n${"y".repeat(200)}`,
        executionId: "r1",
        reason: "The command only reads files in the session workspace.",
      }],
      terminal: true,
      turns: [turn({ responses: [{ content: "done", responseId: "a", settled: true, truncated: false }] })],
    });
    // The newline became a space, the command stopped at 120 characters and
    // the reason is still on the same row.
    assert.match(html, /运行本地代码 · ls y{117}…：The command only reads files/u);
  });
});

describe("unknown run events explain themselves and offer a next step", () => {
  const base = {
    terminal: true,
    turns: [turn({ responses: [{ content: "done", responseId: "a", settled: true, truncated: false }] })],
  };
  const onOpenSettings = () => undefined;

  it("shows the upgrade guidance and keeps the types behind the details disclosure", () => {
    const html = render({
      ...base,
      unknownEventKinds: [{ count: 1, firstSequence: 12, lastSequence: 12, type: "run.steered" }],
      unknownEvents: 1,
    }, { onOpenSettings });
    assert.match(html, /class="run-failure unknown-events-card"/u);
    assert.doesNotMatch(html, /class="status-strip unknown-events-strip"/u);
    assert.match(html, /当前版本跳过 1 个不支持的事件。/u);
    assert.match(html, /这可能是因为服务端版本较新，请升级桌面端后重试；如果升级后仍未解决，请提交反馈。/u);
    assert.match(html, /<button[^>]*>检查更新<\/button>/u);
    assert.match(html, /<button[^>]*>提交反馈<\/button>/u);
    assert.match(html, /<summary>查看事件详情<\/summary>/u);
    assert.match(html, /<code>run\.steered<\/code>/u);
    assert.match(html, /× 1/u);
    assert.match(html, /首次 #12/u);
  });

  it("summarizes multiple types and lists each count and span", () => {
    const html = render({
      ...base,
      unknownEventKinds: [
        { count: 2, firstSequence: 12, lastSequence: 18, type: "run.steered" },
        { count: 1, firstSequence: 15, lastSequence: 15, type: "run.steer.applied" },
      ],
      unknownEvents: 3,
    }, { onOpenSettings });
    assert.match(html, /当前版本跳过 3 个不支持的事件（2 种类型）。/u);
    assert.match(html, /run\.steered/u);
    assert.match(html, /× 2/u);
    assert.match(html, /首次 #12 · 最近 #18/u);
    assert.match(html, /run\.steer\.applied/u);
  });

  it("renders the English copy after a language switch", () => {
    setLanguage("en");
    try {
      const html = render({
        ...base,
        unknownEventKinds: [{ count: 1, type: "run.steered" }],
        unknownEvents: 1,
      }, { onOpenSettings });
      assert.match(html, /This version skipped 1 unsupported event\./u);
      assert.match(html, /This usually means the server is newer\./u);
      assert.match(html, /Check for updates/u);
      assert.match(html, /Send feedback/u);
    } finally {
      setLanguage("zh-CN");
    }
  });

  it("opens About for updates and seeds the feedback dialog with the event summary", async () => {
    const settings: string[] = [];
    const seeds: Array<FeedbackSeed | undefined> = [];
    const unsubscribe = subscribeFeedbackOpen((seed) => seeds.push(seed));
    let view!: ReactTestRenderer;
    try {
      await act(async () => {
        view = create(
          <AssistantTurns
            client={client}
            onDecide={() => Promise.resolve()}
            onOpenSettings={(group) => settings.push(group)}
            run={{
              ...emptyRunStream(),
              ...base,
              modelName: "m",
              runId: "run-42",
              unknownEventKinds: [{ count: 2, firstSequence: 12, lastSequence: 18, type: "run.steered" }],
              unknownEvents: 2,
            }}
            sessionId="s1"
          />,
        );
      });
      const button = (label: string) =>
        view.root.findAllByType("button").find((node) => node.children.includes(label));
      await act(async () => { button("检查更新")!.props.onClick(); });
      assert.deepEqual(settings, ["about"]);
      await act(async () => { button("提交反馈")!.props.onClick(); });
      assert.equal(seeds.length, 1);
      assert.equal(seeds[0]?.kind, "bug");
      assert.match(seeds[0]?.body ?? "", /当前版本跳过 2 个不支持的事件/u);
      assert.match(seeds[0]?.diagnostics ?? "", /unknownEvents: 2/u);
      assert.match(seeds[0]?.diagnostics ?? "", /runId: run-42/u);
      assert.match(seeds[0]?.diagnostics ?? "", /run\.steered × 2 \(首次 #12 · 最近 #18\)/u);
    } finally {
      unsubscribe();
      await act(async () => { view.unmount(); });
    }
  });

  it("localizes unnamed events and accounts for entries beyond the type cap", () => {
    const html = render({
      ...base,
      unknownEventKinds: [{ count: 1, type: "" }],
      unknownEvents: 3,
    }, { onOpenSettings });
    assert.match(html, /<code>未命名事件<\/code>/u);
    assert.match(html, /另有 2 个其它类型的事件/u);
  });

  it("starts About's update check directly when the callback is available", async () => {
    const settings: string[] = [];
    const checks: string[] = [];
    let view!: ReactTestRenderer;
    try {
      await act(async () => {
        view = create(
          <AssistantTurns
            client={client}
            onAboutUpdateCheck={() => checks.push("check")}
            onDecide={() => Promise.resolve()}
            onOpenSettings={(group) => settings.push(group)}
            run={{
              ...emptyRunStream(),
              ...base,
              modelName: "m",
              unknownEventKinds: [{ count: 1, type: "run.steered" }],
              unknownEvents: 1,
            }}
            sessionId="s1"
          />,
        );
      });
      const update = view.root.findAllByType("button").find((node) => node.children.includes("检查更新"));
      await act(async () => { update!.props.onClick(); });
      assert.deepEqual(checks, ["check"]);
      assert.deepEqual(settings, [], "the direct check path does not need the navigation fallback");
    } finally {
      await act(async () => { view.unmount(); });
    }
  });
});
