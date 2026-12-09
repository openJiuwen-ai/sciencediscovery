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

import {
  askedCheckpoints,
  parseEvolveCheckpoint,
  proseCheckpoint,
  splitEvolveCheckpoints,
  trailingAutoStep,
} from "../src/evolve/checkpoint.js";
import { TEXT } from "../src/text.js";

/** A checkpoint as the skill writes it: a short header, a rule, then prose. */
function card(lines: readonly string[], body: string): string {
  return ["```evolve-checkpoint", ...lines, "---", body, "```"].join("\n");
}

test("a checkpoint block becomes a card, and the prose around it stays prose", () => {
  const answer = [
    "先说结论。",
    "",
    card(
      ["step: 1", "total: 4", "pace: confirm", "title: 什么算“更好”"],
      "**度量：** 压缩比\n\n**冻结：** 不许用现成库",
    ),
  ].join("\n");

  const segments = splitEvolveCheckpoints(answer);
  assert.equal(segments.length, 2);
  const [prose, checkpoint] = segments;
  // `assert.ok` narrows the possibly-undefined pair; a `!` here is the same
  // narrowing by assertion, which the repo's CodeCheck reads as redundant.
  assert.ok(prose);
  assert.ok(checkpoint);
  assert.equal(prose.kind, "markdown");
  if (prose.kind !== "markdown") return;
  assert.equal(prose.text, "先说结论。\n");
  assert.equal(checkpoint.kind, "checkpoint");
  if (checkpoint.kind !== "checkpoint") return;
  assert.deepEqual(checkpoint.checkpoint, {
    body: "**度量：** 压缩比\n\n**冻结：** 不许用现成库",
    pace: "confirm",
    step: 1,
    title: "什么算“更好”",
    total: 4,
  });
});

test("a block the model tagged with the skill's name is still a card", () => {
  // Observed in a live run: the model wrote the fence as `evolve-design`,
  // the skill's own name, and the card rendered as a code block instead.
  const answer = ["```evolve-design", "step: 1", "total: 4", "---", "**度量：** 压缩比", "```"].join("\n");

  const segments = splitEvolveCheckpoints(answer);
  assert.deepEqual(segments.map((segment) => segment.kind), ["checkpoint"]);
});

test("an absent pace is a checkpoint that waits, and an absent total prints the step alone", () => {
  const parsed = parseEvolveCheckpoint(["step: 2", "---", "只有一句话"].join("\n"));
  assert.deepEqual(parsed, { body: "只有一句话", pace: "confirm", step: 2, title: undefined });
});

test("auto is the one pace the card can record", () => {
  const parsed = parseEvolveCheckpoint(
    ["step: 3", "total: 4", "pace: auto", "---", "…"].join("\n"),
  );
  assert.equal(parsed?.pace, "auto");
});

test("a title is enough on its own, and it may be the only card content", () => {
  const parsed = parseEvolveCheckpoint(["step: 4", "title: 启动"].join("\n"));
  assert.deepEqual(parsed, { body: "", pace: "confirm", step: 4, title: "启动" });
});

test("a malformed card stays in the answer as a code block instead of disappearing", () => {
  const broken = card(["step: one"], "…");
  const answer = `一段说明\n\n${broken}\n\n后面还有话。`;

  const segments = splitEvolveCheckpoints(answer);
  assert.equal(segments.length, 1);
  assert.equal(segments[0]!.kind, "markdown");
  if (segments[0]!.kind !== "markdown") return;
  assert.equal(segments[0]!.text, answer);
});

test("a fence that has not finished streaming is prose, not a half card", () => {
  const streaming = [
    "正在总结。",
    "",
    "```evolve-checkpoint",
    "step: 1",
    "title: 什么算“更好”",
    "---",
    "还没有写完",
  ].join("\n");

  const segments = splitEvolveCheckpoints(streaming);
  assert.equal(segments.length, 1);
  assert.equal(segments[0]!.kind, "markdown");
  if (segments[0]!.kind !== "markdown") return;
  assert.equal(segments[0]!.text, streaming);
});

test("a fence with no info string is an ordinary code block", () => {
  const answer = "```\nstep: 1\n```";
  const segments = splitEvolveCheckpoints(answer);
  assert.equal(segments.length, 1);
  assert.equal(segments[0]!.kind, "markdown");
});

test("an untagged code block in the body does not end the card early", () => {
  // Observed in a live run: the model opened a bare fence inside the card and
  // never wrote the card's own close. The first bare fence used to become the
  // card's end, so the field list leaked out as prose and the text after it
  // was swallowed by an unterminated code block.
  const answer = [
    "说明。",
    "",
    "```evolve-checkpoint",
    "step: 3",
    "total: 4",
    "pace: confirm",
    "title: 启动前的字段清单",
    "---",
    "**字段：**",
    "",
    "```",
    "mode: confirm",
    "risks: []",
    "```",
    "",
    "**两处要你裁决：**",
    "",
    "回复即可。",
  ].join("\n");

  const segments = splitEvolveCheckpoints(answer);
  assert.deepEqual(segments.map((segment) => segment.kind), ["markdown", "checkpoint", "markdown"]);
  const checkpoint = segments[1]!;
  if (checkpoint.kind !== "checkpoint") return;
  assert.match(checkpoint.checkpoint.body, /mode: confirm/);
  // The lines after the block are the reader's again, as Markdown rather than
  // as the inside of a code fence.
  const tail = segments[2]!;
  if (tail.kind !== "markdown") return;
  assert.match(tail.text, /\*\*两处要你裁决：\*\*\n\n回复即可。$/);
  // The card did not eat the fence that closed its body's block.
  assert.doesNotMatch(tail.text, /mode: confirm/);
});

test("a tagged code block in the body stays inside the card", () => {
  const answer = card(
    ["step: 2", "total: 4"],
    ["**字段：**", "", "```text", "mode: confirm", "```", "", "**答复：** 好"].join("\n"),
  );

  const segments = splitEvolveCheckpoints(answer);
  assert.deepEqual(segments.map((segment) => segment.kind), ["checkpoint"]);
  const checkpoint = segments[0]!;
  if (checkpoint.kind !== "checkpoint") return;
  assert.match(checkpoint.checkpoint.body, /\*\*答复：\*\* 好$/);
});

test("a tagged block the model never closed keeps the card around it", () => {
  // Observed in a live run: the body opened a ```yaml block and then used the
  // card's own fence to end it, so no fence was left at depth zero. Treating
  // the message as prose dropped the card entirely.
  const answer = [
    "所以重发第 3 步。",
    "",
    "```evolve-checkpoint",
    "step: 3",
    "total: 4",
    "pace: confirm",
    "title: 修订：评测器改用固定种子复刻数据",
    "---",
    "**为什么改：** 评测器读不到文件。",
    "",
    "```yaml",
    "mode: custom_script",
    "expansions: 24",
    "```",
    "",
    "预算不变：24 次。",
  ].join("\n");

  const segments = splitEvolveCheckpoints(answer);
  assert.deepEqual(segments.map((segment) => segment.kind), ["markdown", "checkpoint", "markdown"]);
  const checkpoint = segments[1]!;
  if (checkpoint.kind !== "checkpoint") return;
  assert.match(checkpoint.checkpoint.body, /mode: custom_script/);
  const tail = segments[2]!;
  if (tail.kind !== "markdown") return;
  assert.match(tail.text, /预算不变：24 次。$/);
});

test("a turn that ends on an auto card is one the client carries forward", () => {
  // `--no-confirm`: the skill says go on, and the model ends the turn on the
  // card anyway. The card has no buttons, so without this the design stops at
  // step 1 with nothing to press.
  const answer = ["第 1 步做完了。", "", card(["step: 1", "total: 4", "pace: auto"], "度量……")].join("\n");
  assert.deepEqual(trailingAutoStep(answer), { step: 1, total: 4 });
});

test("nothing is carried forward when the turn ended for a reason", () => {
  // A confirm card is waiting for the reader, not for the client.
  const confirm = card(["step: 2", "total: 4", "pace: confirm"], "度量……");
  assert.equal(trailingAutoStep(confirm), undefined);
  // The last step's card reports a search that is already running.
  const final = card(["step: 4", "total: 4", "pace: auto"], "探针结果……");
  assert.equal(trailingAutoStep(final), undefined);
  // Prose after the card means the model did not end on it.
  assert.equal(trailingAutoStep(`${card(["step: 1", "total: 4", "pace: auto"], "度量……")}\n\n还有一句。`), undefined);
  // And an answer with no card at all is an ordinary conversation.
  assert.equal(trailingAutoStep("普通回答。"), undefined);
});

test("two cards in one answer keep their order and their own steps", () => {
  const answer = [
    card(["step: 1", "total: 4"], "第一步"),
    "",
    "中间的说明。",
    "",
    card(["step: 2", "total: 4"], "第二步"),
  ].join("\n");

  const segments = splitEvolveCheckpoints(answer);
  assert.deepEqual(
    segments.map((segment) => (segment.kind === "checkpoint" ? segment.checkpoint.step : "prose")),
    [1, "prose", 2],
  );
});

/** The issue's checkpoint 2: a numbered heading and an explicit ask, with no
 *  fence anywhere in the answer (#1610). */
const PROSE_CHECKPOINT = [
  "已确认 numpy 那条 0.0 的原因，现在把检查点 2 完整摆出来。",
  "",
  "**检查点 2/3 — 评估器已跑通，起始分数 0.480**",
  "",
  "度量是压缩比，起点是 0.480。",
  "",
  "请确认检查点 2，确认后进入检查点 3：分片数量/规模、扩展次数，以及 token 预算。",
].join("\n");

test("a checkpoint written as prose is read from its markers, not from a fence", () => {
  // Without this the turn ends on an already-answered card with nothing to
  // press; the transcript has to know which step it is waiting on.
  assert.equal(
    splitEvolveCheckpoints(PROSE_CHECKPOINT).some((segment) => segment.kind === "checkpoint"),
    false,
  );
  const prose = proseCheckpoint(PROSE_CHECKPOINT);
  assert.deepEqual(prose, { step: 2, total: 4 });
  if (prose === undefined) return;
  // The prose's denominator counts the checkpoints the reader answers; the
  // card's `total` counts the steps, the last of which records the search
  // starting. Passing the denominator straight through as `total` would print
  // and send 「2/2」 — the badge/button mismatch of #1066. `total + 1` makes the
  // printed counter and the sent sentence say what the prose said.
  assert.equal(askedCheckpoints(prose.total), 3);
  assert.equal(
    TEXT.evolve.checkpoint.confirmReply(prose.step, askedCheckpoints(prose.total)),
    "确认检查点 2/3，继续。",
  );
});

test("an English checkpoint written as prose is read too", () => {
  // The card and the confirm sentence are bilingual, so an English session
  // written without a fence dead-ends exactly like a Chinese one.
  const answer = [
    "Checkpoint 2/3 — the evaluator runs, baseline 0.480.",
    "",
    "Confirm checkpoint 2 to move on to the sizing step.",
  ].join("\n");
  assert.deepEqual(proseCheckpoint(answer), { step: 2, total: 4 });
});

test("the reply instruction plus a heading is a generic checkpoint, naming no step", () => {
  // The shape of the issue's checkpoint 3: the model names the step in the
  // heading and tells the reader what to reply, without writing 「请确认」.
  // The hint appears, but it cannot prove which step is waiting, so it carries
  // no step and will send the step-free confirm sentence.
  const answer = [
    "这是花钱前的最后一道关。",
    "",
    "**检查点 3/3 — 预算**",
    "",
    "确认后我就调用 create_evolve_run 启动；回复「确认/开始」即按 6 次扩展启动。",
  ].join("\n");
  const detected = proseCheckpoint(answer);
  assert.deepEqual(detected, {});
  assert.equal(detected?.step, undefined);
});

test("the last checkpoint the answer asks about is the step it waits on", () => {
  // An answer that recounts the answered step and then asks for the next one
  // must not offer to confirm the one already answered. The denominator comes
  // from the pending step's own title line, not from the earlier one.
  const answer = ["已确认检查点 1/3。", "", "**检查点 2/3 — 度量**", "", "请确认检查点 2。"].join("\n");
  assert.deepEqual(proseCheckpoint(answer), { step: 2, total: 4 });
});

test("the step is read even when the prose wrote no denominator", () => {
  // The ask may be split from the reply by a blank line; it is still the last
  // thing the model wants confirmed.
  assert.deepEqual(proseCheckpoint("请确认检查点 2。回复「确认/开始」继续。"), { step: 2 });
  assert.deepEqual(proseCheckpoint("请确认检查点 2。\n\n回复「确认/开始」继续。"), { step: 2 });
});

test("an ask split from the heading by a blank line still numbers the step", () => {
  // The reported checkpoint-2 shape: the title, then the ask, then one more
  // sentence of context. The ask does not have to be in the closing paragraph.
  const answer = [
    "**检查点 2/3 — 评估器已跑通，起始分数 0.480**",
    "",
    "请确认检查点 2。",
    "",
    "确认后进入检查点 3：分片数量/规模。",
  ].join("\n");
  assert.deepEqual(proseCheckpoint(answer), { step: 2, total: 4 });
});

test("one incidental marker in ordinary prose is not a checkpoint", () => {
  // A bare heading can appear in a summary; a hint there would offer a button
  // that sends a confirmation into a conversation that is not waiting for one.
  assert.equal(proseCheckpoint("这一轮把检查点 2/3 的度量跑通了，接下来继续写。"), undefined);
  assert.equal(proseCheckpoint("Checkpoint 2/3 is done; the evaluator runs."), undefined);
  // The reply instruction alone names no step, so there is nothing to confirm.
  assert.equal(proseCheckpoint("回复「确认/开始」即可继续。"), undefined);
  // An answer that already carries a card needs no hint, even with prose
  // markers around it.
  const withCard = [PROSE_CHECKPOINT, "", card(["step: 2", "total: 4"], "度量……")].join("\n");
  assert.equal(proseCheckpoint(withCard), undefined);
});

test("a checkpoint the prose says is answered is never offered again", () => {
  // The hint's button sends a real confirmation, so offering it for a step the
  // answer says is already done is the wrong sentence even when the counter is
  // right. These are ordinary explanatory answers: an acknowledgement, a
  // quoted past reply, and a confirmation followed by the next instruction.
  for (const answer of [
    "已确认检查点 2/3，收到。接下来开始检查点 3 的规模估算。",
    "上一轮你回复「确认/开始」后，检查点 2/3 已经记下。",
    "检查点 1/3 已确认，回复「确认/开始」继续下一步。",
    "检查点 2/3 已完成，回复「确认/开始」进入下一步。",
    "检查点 1/3 完成了，回复「确认/开始」继续。",
    "已收到你对检查点 1/3 的确认，回复「确认/开始」继续检查点 2。",
    "检查点 1/3 已收到。回复「确认/开始」继续检查点 2。",
    "检查点 1/3 已通过。回复「确认/开始」继续检查点 2。",
    "用户已同意检查点 1，回复「确认/开始」继续下一步。",
    "已批准检查点 1，回复「确认/开始」继续下一步。",
  ]) {
    assert.equal(proseCheckpoint(answer), undefined, answer);
  }
  for (const answer of [
    "Checkpoint 1/3 is confirmed; reply confirm/start to go on.",
    "Checkpoint 1/3 done; reply confirm/start to go on.",
    "Already confirmed checkpoint 2/3.",
    "Checkpoint 1/3 received; reply confirm/start to go on to checkpoint 2.",
    "Your confirmation for checkpoint 1/3 was received; reply confirm/start to go on.",
    "Checkpoint 1/3 acknowledged; reply confirm/start to go on.",
    "Checkpoint 1/3 complete; reply confirm/start to go on.",
    "Checkpoint 1/3 passed; reply confirm/start to go on.",
    "The user accepted checkpoint 1; reply confirm/start to go on.",
    "Checkpoint 1 has been approved; reply confirm/start to go on.",
  ]) {
    assert.equal(proseCheckpoint(answer), undefined, answer);
  }
  // A numbered heading is a title line, not any passing mention of the words:
  // a sentence that continues after N/M supplies no heading, and one marker is
  // not enough.
  assert.equal(proseCheckpoint("检查点 1/3 已收到。回复「确认/开始」继续检查点 2。"), undefined);
  // The exact sentence the hint would send is not itself a checkpoint ask.
  assert.equal(proseCheckpoint("请确认检查点 2/3，继续。"), undefined);
  // The acknowledgement and the heading inside one phrase are one marker, not
  // a heading plus an ask; and two headings of the same step are not two
  // independent markers either.
  assert.equal(proseCheckpoint("检查点 2/3 是目标。检查点 2/3 的度量如下。"), undefined);
});

test("a title that describes the work is not the checkpoint's state", () => {
  // The imperative ask is the authority: 「已收到评分卡」 describes what the
  // turn did, not a step that was confirmed, so it must neither suppress the
  // hint nor be read as an acknowledgement of step 2.
  const zh = ["**检查点 2/3 — 已收到评分卡，起始分数 0.480**", "", "请确认检查点 2。"].join("\n");
  assert.deepEqual(proseCheckpoint(zh), { step: 2, total: 4 });
  const en = ["**Checkpoint 2/3 — received the scorecard, baseline 0.480**", "", "Confirm checkpoint 2."].join("\n");
  assert.deepEqual(proseCheckpoint(en), { step: 2, total: 4 });
});

test("an acknowledgement is not a generic hint", () => {
  // A title and a reply instruction are only a hint when the title is a
  // question. A status title, a step the body reports answered, or a reply
  // followed by a completion is a report, and gets nothing.
  for (const answer of [
    ["**检查点 1/3 — 度量**", "已收到你对检查点 1/3 的确认，回复「确认/开始」继续检查点 2。"],
    ["**检查点 1/3 — 度量**", "你上一轮回复「确认/开始」后，评分卡已经完成。"],
    ["**检查点 1/3 — 度量**", "回复「确认/开始」后，评分卡完成了。"],
    ["**检查点 1/3 — 用户已确认**", "回复「确认/开始」继续检查点 2。"],
    ["**检查点 1/3 — 你已确认**", "回复「确认/开始」继续。"],
    ["**检查点 1/3 — 完成**", "回复「确认/开始」继续检查点 2。"],
    ["**检查点 1/3 — 收到**", "回复「确认/开始」继续检查点 2。"],
    ["**检查点 1/3 — 通过**", "回复「确认/开始」继续检查点 2。"],
    ["**检查点 1/3 — 跑通**", "回复「确认/开始」继续检查点 2。"],
    ["**检查点 1/3 — 用户已同意**", "回复「确认/开始」继续检查点 2。"],
    ["**检查点 1/3 — 用户同意**", "回复「确认/开始」继续检查点 2。"],
    ["**检查点 1/3 — 用户接受**", "回复「确认/开始」继续检查点 2。"],
    ["**检查点 1/3 — 用户确认**", "回复「确认/开始」继续检查点 2。"],
    ["**检查点 1/3 — 确认了**", "回复「确认/开始」继续检查点 2。"],
    ["**检查点 1/3 — 用户点了确定**", "回复「确认/开始」继续检查点 2。"],
    ["**Checkpoint 1/3 — finished**", "Reply confirm/start to go on."],
    ["**Checkpoint 1/3 — confirmed**", "Reply confirm/start to go on."],
    ["**Checkpoint 1/3 — ready**", "Reply confirm/start to go on."],
    ["**Checkpoint 1/3 — OK**", "Reply confirm/start to go on."],
    ["**Checkpoint 1/3 — user confirmed**", "Reply confirm/start to go on."],
    ["**Checkpoint 1/3 — accepted**", "Reply confirm/start to go on."],
    ["**检查点 2/3 — 度量**", "检查点 2 已确认。回复「确认/开始」继续。"],
    ["**检查点 2/3 — 度量**", "已确认检查点 2。回复「确认/开始」继续。"],
    ["**Checkpoint 2/3 — metrics**", "Checkpoint 2 is confirmed; reply confirm/start to go on."],
    ["用户已同意检查点 1，回复「确认/开始」继续下一步。"],
    ["The user accepted checkpoint 1; reply confirm/start to go on."],
  ].map((parts) => (Array.isArray(parts) ? parts.join("\n") : parts as string))) {
    assert.equal(proseCheckpoint(answer), undefined, answer);
  }
});

test("a step named in the body is normal prose, not a reason to withhold the hint", () => {
  // A cp3 answer can mention its own pending step in the body or the reply;
  // the step-free generic hint is still the right answer.
  for (const answer of [
    ["**检查点 3/3 — 预算**", "检查点 3 的预算是 6 次扩展。", "回复「确认/开始」即启动。"],
    ["**检查点 3/3 — 预算**", "回复「确认/开始」继续检查点 3。"],
    ["**Checkpoint 3/3 — budget**", "Reply confirm/start to continue checkpoint 3."],
  ].map((parts) => parts.join("\n"))) {
    assert.deepEqual(proseCheckpoint(answer), {}, answer);
  }
});

test("an agreement around the step number is answered, not a pending checkpoint", () => {
  // No verb list needs to understand the sentence: a verb with 了/获得 or an
  // English approval around the number marks the step answered.
  for (const answer of [
    ["**检查点 1/3 — 度量**", "用户同意了检查点 1。回复「确认/开始」继续。"],
    ["**检查点 1/3 — 度量**", "检查点 1 获得用户同意。回复「确认/开始」继续。"],
    ["**Checkpoint 1/3 — metrics**", "Checkpoint 1 got user approval. Reply confirm/start to go on."],
  ].map((parts) => parts.join("\n"))) {
    assert.equal(proseCheckpoint(answer), undefined, answer);
  }
});

test("an imperative title with 确认/确定 is a question, not a status", () => {
  // The title may use the confirm verb as the question itself: 「确认预算」 is
  // still waiting, unlike 「用户已确认」. Only the completed/status forms are
  // status cues.
  for (const title of ["确认预算", "确定扩展次数", "确认扩展次数与预算", "完成预算", "确认", "确定"]) {
    const answer = ["**检查点 3/3 — " + title + "**", "", "回复「确认/开始」即按 6 次扩展启动。"].join("\n");
    assert.deepEqual(proseCheckpoint(answer), {}, title);
  }
  for (const title of ["confirm budget", "complete the budget", "confirm"]) {
    const answer = ["**Checkpoint 3/3 — " + title + "**", "", "Reply confirm/start to launch with six expansions."].join("\n");
    assert.deepEqual(proseCheckpoint(answer), {}, title);
  }
});

test("a step-relative answer in the body suppresses the generic hint", () => {
  // The recap may not repeat the number at all: 「这一步已确认」 / "The user
  // approved this step" is still about a step that is done.
  for (const answer of [
    ["**检查点 1/3 — 度量**", "这一步已确认。回复「确认/开始」继续。"],
    ["**Checkpoint 1/3 — metrics**", "The user approved this step. Reply confirm/start to go on."],
  ].map((parts) => parts.join("\n"))) {
    assert.equal(proseCheckpoint(answer), undefined, answer);
  }
});

test("a completion after the reply in the closing paragraph is a report", () => {
  // The reply's own sentence can end cleanly and the paragraph still say the
  // work finished in the next sentence; or the completion follows 「后」.
  for (const answer of [
    ["**检查点 1/3 — 度量**", "", "回复「确认/开始」。之后，评分卡完成了。"],
    ["**检查点 1/3 — 度量**", "", "回复「确认/开始」后，评分卡完成了。"],
  ].map((parts) => parts.join("\n"))) {
    assert.equal(proseCheckpoint(answer), undefined, answer);
  }
});

test("a future conditional after the reply is still a checkpoint waiting", () => {
  // 「后」/「然后」 and "after" open a future clause as often as a past one; the
  // completion cue is what makes the remainder a report.
  for (const answer of [
    ["**检查点 3/3 — 预算**", "", "回复「确认/开始」后，我会调用 create_evolve_run 启动搜索。"],
    ["**检查点 3/3 — 预算**", "", "回复「确认/开始」后即按 6 次扩展启动。"],
    ["**检查点 3/3 — 预算**", "", "回复「确认/开始」，然后我会启动搜索。"],
    ["**Checkpoint 3/3 — budget**", "", "After you reply confirm/start, I will launch the search."],
  ].map((parts) => parts.join("\n"))) {
    assert.deepEqual(proseCheckpoint(answer), {}, answer);
  }
});

test("a quoted, recalled, or answered ask is not numbered", () => {
  // A quoted ask is an example of what could be replied, not the model asking.
  const quotedAsk = ["**检查点 2/3 — 度量**", "", "回复「请确认检查点 2」即可继续。"].join("\n");
  assert.equal(proseCheckpoint(quotedAsk), undefined);
  // A past cue before the ask makes it a recap.
  const pastAsk = ["**检查点 2/3 — 度量**", "", "之前已经说过，请确认检查点 2。"].join("\n");
  assert.equal(proseCheckpoint(pastAsk), undefined);
  // Body text reports the step answered, and there is no reply instruction to
  // fall back to a generic hint.
  const answeredAsk = ["**检查点 2/3 — 度量**", "", "检查点 2 已确认。请确认检查点 2。"].join("\n");
  assert.equal(proseCheckpoint(answeredAsk), undefined);
});

test("an English checkpoint-3 reply instruction with its heading is generic too", () => {
  const answer = [
    "This is the last gate before spending.",
    "",
    "**Checkpoint 3/3 — budget**",
    "",
    "Reply confirm/start to launch with six expansions.",
  ].join("\n");
  assert.deepEqual(proseCheckpoint(answer), {});
});

test("the issue's checkpoint-3 quote alone names no step, so no hint is guessed", () => {
  // It carries only 「回复「确认/开始」」: there is no number to build an exact
  // sentence from. The two-marker rule is deliberate, and a guessed step would
  // send a confirmation for a checkpoint nobody named.
  assert.equal(proseCheckpoint(
    "这是花钱前的最后一道关。确认后我就调用 create_evolve_run 启动；回复「确认/开始」即按 6 次扩展启动。",
  ), undefined);
});

test("the sentence the card's confirm button sends is read next to its heading", () => {
  // 「确认检查点 2/3，继续。」 is exactly what the confirm button writes and
  // what the hint's button sends. A model that closes its prose with that
  // sentence still names the pending step, so next to its title line it is the
  // imperative ask, not an acknowledgement.
  const answer = ["**检查点 2/3 — 评估器已跑通**", "", "确认检查点 2/3，继续。"].join("\n");
  assert.deepEqual(proseCheckpoint(answer), { step: 2, total: 4 });
  const en = ["**Checkpoint 2/3 — the evaluator runs**", "", "Confirm checkpoint 2/3, continue."].join("\n");
  assert.deepEqual(proseCheckpoint(en), { step: 2, total: 4 });
});

test("a bare confirm ask and 「第 N 步」 name the same step", () => {
  // 「请确认第 2 步」, 「确认第 2 步」 and a bare 「确认检查点 2」 are the same
  // ask as 「请确认检查点 2」; the heading is the second marker, and the step
  // count comes from its own denominator.
  for (const ask of ["请确认第 2 步", "确认第 2 步", "确认检查点 2"]) {
    const answer = ["**检查点 2/3 — 评估器已跑通**", "", `${ask}，确认后进入检查点 3。`].join("\n");
    assert.deepEqual(proseCheckpoint(answer), { step: 2, total: 4 }, ask);
  }
  // A lone ask with no second marker is still not enough to earn a button.
  assert.equal(proseCheckpoint("请确认第 2 步。"), undefined);
});

test("English checkpoint and step asks are read too", () => {
  for (const ask of ["please confirm checkpoint 2", "please confirm step 2", "Confirm step 2"]) {
    const answer = ["**Checkpoint 2/3 — the evaluator runs**", "", `${ask} to go on.`].join("\n");
    assert.deepEqual(proseCheckpoint(answer), { step: 2, total: 4 }, ask);
  }
});

test("the widened ask keeps the quoted, past and answered guards", () => {
  // The new wordings go through the same gates as 「请确认检查点 2」: a quoted
  // ask is an example, a past cue makes it a recap, and a step the body reports
  // answered is never offered again.
  assert.equal(proseCheckpoint(["**检查点 2/3 — 度量**", "", "回复「确认第 2 步」即可继续。"].join("\n")), undefined);
  assert.equal(proseCheckpoint(["**检查点 2/3 — 度量**", "", "之前已经说过，请确认第 2 步。"].join("\n")), undefined);
  assert.equal(proseCheckpoint(["**检查点 2/3 — 度量**", "", "检查点 2 已确认。请确认第 2 步。"].join("\n")), undefined);
  assert.equal(
    proseCheckpoint(["**Checkpoint 2/3 — metrics**", "", "Checkpoint 2 is confirmed; please confirm step 2."].join("\n")),
    undefined,
  );
});
