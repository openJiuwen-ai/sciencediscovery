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

import type { EvolveCheckpointMode } from "@sciencediscovery/schema";

/**
 * One checkpoint of the design conversation, as the assistant wrote it.
 *
 * The card is drawn from the answer text rather than from a run event because
 * the answer is the thing that survives: a stored `ChatMessage` holds the
 * markdown and nothing else, so a card built from a transient tool call would
 * disappear the moment the session was read back.
 *
 * The fence is deliberately not JSON. A client that does not draw cards — the
 * web app, any other Markdown reader — falls back to showing the block as
 * code, and a header of `step: 1` lines over the checkpoint's own prose still
 * reads, where an escaped JSON object does not. See
 * `skills/evolve-design/SKILL.md` for the contract the model writes.
 */
export interface EvolveCheckpoint {
  /** The lines under the header. Markdown, because the model writes prose. */
  body: string;
  /** Who the checkpoint is waiting on. `auto` means the run was started with
   *  `--no-confirm`: the card is a record, not a prompt. */
  pace: EvolveCheckpointMode;
  /** Which of the four it is. */
  step: number;
  /** A one-line question: "what better means", "the scoring", "the size". */
  title?: string;
  /** How many checkpoints this design has. Absent when the model did not say,
   *  in which case the card prints only the step. */
  total?: number;
}

/**
 * How many checkpoints a design asks the reader to answer.
 *
 * `total` counts the steps the model writes, and the last of them is the record
 * of the run starting — it is drawn as a record and nobody confirms it. So a
 * design numbered 1 to 4 asks three questions, and every number the card prints
 * or sends has to be counted this way: the badge and the sentence under it are
 * one line apart, and a card that says 「2/3」 over a button that answers
 * 「2/4」 reads as a bug, which it was.
 */
export function askedCheckpoints(total: number | undefined): number | undefined {
  return total === undefined ? undefined : Math.max(1, total - 1);
}

/** One piece of an answer: the prose, or a card standing between two runs of
 *  it. Splitting is what lets the card be a real block element instead of a
 *  `<pre>` with a section smuggled inside it. */
export type CheckpointSegment =
  | { checkpoint: EvolveCheckpoint; kind: "checkpoint" }
  | { kind: "markdown"; text: string };

// The block's own name, and the skill's. A model told where the card comes
// from reaches for `evolve-design` about as often as for the literal tag, and
// the two are the same record: refusing the second only costs the reader a
// card. Anything else stays a code block.
const OPEN = /^```(?:evolve-checkpoint|evolve-design)[ \t]*$/u;
const CLOSE = /^```[ \t]*$/u;
const FENCE = /^```/u;
const FIELD = /^([A-Za-z]+)[ \t]*:[ \t]*(.*)$/u;

/**
 * Read one fenced block's body, or nothing.
 *
 * The block is a small front matter — `step`, `total`, `pace`, `title` — a
 * `---` line, then the checkpoint's prose. Anything malformed returns
 * `undefined` so the caller can leave the fence in the answer as a plain code
 * block: a model that writes a broken card mid-run should not make its words
 * vanish. The same path covers a fence that has not finished streaming — the
 * next card's opening line, a frame before its content — and it appears as a
 * code block for that moment.
 */
export function parseEvolveCheckpoint(raw: string): EvolveCheckpoint | undefined {
  const lines = raw.split("\n");
  const divider = lines.findIndex((line) => line.trim() === "---");
  const header = divider === -1 ? lines : lines.slice(0, divider);
  const body = (divider === -1 ? [] : lines.slice(divider + 1)).join("\n").trim();

  const fields = new Map<string, string>();
  for (const line of header) {
    const match = FIELD.exec(line.trim());
    if (match) fields.set(match[1]!.toLowerCase(), match[2]!.trim());
  }

  const step = Number(fields.get("step"));
  if (!Number.isInteger(step) || step < 1) return undefined;
  const totalText = fields.get("total");
  const total = totalText === undefined ? undefined : Number(totalText);
  if (total !== undefined && (!Number.isInteger(total) || total < step)) return undefined;
  const title = fields.get("title")?.trim() || undefined;
  // A card with neither a title nor a body would be a blank box. Keep the
  // fence visible instead, where at least the reason is on screen.
  if (title === undefined && body === "") return undefined;
  return {
    body,
    pace: fields.get("pace") === "auto" ? "auto" : "confirm",
    step,
    title,
    ...(total === undefined ? {} : { total }),
  };
}

/**
 * Where the card opened at `open` ends, or `-1` if it has not ended yet.
 *
 * The first bare fence is the obvious answer and the wrong one whenever the
 * card's own body contains a code block: ` ```text ` opens one, and the bare
 * fence that closes it would cut the card in half. So a fence carrying an info
 * string is treated as a nested opener and skipped with its close, the way
 * CommonMark would.
 *
 * The harder shape is a body that opens a **bare** fence by mistake — the one
 * fence the parser cannot tell from the card's own close. Such a block is
 * supposed to be paired, so an odd count of bare fences left after the
 * candidate means the candidate was itself an opener and the last fence is the
 * card's real end. That is how a message which forgot to close the card still
 * renders as a card followed by its prose instead of a card that stops at the
 * first line of a code block.
 */
function findClose(lines: string[], open: number): number {
  let depth = 0;
  let candidate = -1;
  let nextCard = lines.length;
  for (let cursor = open + 1; cursor < lines.length; cursor += 1) {
    const line = lines[cursor]!;
    // A second card at depth 0 is the boundary: whatever this one left open
    // belongs to this message, not to the next card's body.
    if (depth === 0 && OPEN.test(line)) {
      nextCard = cursor;
      break;
    }
    if (!FENCE.test(line)) continue;
    // Past the candidate the only thing left to find is the next card; the
    // fences in between are what the count below measures.
    if (candidate !== -1) continue;
    if (depth > 0) {
      if (CLOSE.test(line)) depth -= 1;
      continue;
    }
    if (CLOSE.test(line)) {
      candidate = cursor;
      continue;
    }
    depth += 1;
  }
  if (candidate === -1) {
    // A body that opens a block it never closes — observed live: the model
    // tagged a ```yaml block and then used the card's own fence to end it, so
    // the depth never returned to zero. The last fence in the message is the
    // card's end; the block inside stays open and renders as code to the end
    // of the body, which is what the model meant by it.
    for (let cursor = nextCard - 1; cursor > open; cursor -= 1) {
      if (CLOSE.test(lines[cursor]!)) return cursor;
    }
    return -1;
  }
  const remaining = lines
    .slice(candidate + 1, nextCard)
    .filter((line) => CLOSE.test(line))
    .length;
  if (remaining % 2 === 1) {
    for (let cursor = nextCard - 1; cursor > candidate; cursor -= 1) {
      if (CLOSE.test(lines[cursor]!)) return cursor;
    }
  }
  return candidate;
}

/**
 * Cut an answer into prose and checkpoints.
 *
 * Line-based rather than a regex over the whole string: the closing fence has
 * to be found before the block can be parsed, and a fence with no close yet is
 * not an error — it is the middle of a streamed answer, and it stays in the
 * prose so it renders as the code block CommonMark makes of an unclosed fence.
 */
export function splitEvolveCheckpoints(text: string): CheckpointSegment[] {
  const segments: CheckpointSegment[] = [];
  const prose: string[] = [];
  const flush = () => {
    const joined = prose.join("\n");
    if (joined.trim() !== "") segments.push({ kind: "markdown", text: joined });
    prose.length = 0;
  };

  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!OPEN.test(line)) {
      prose.push(line);
      continue;
    }
    const close = findClose(lines, index);
    if (close === -1) {
      prose.push(...lines.slice(index));
      break;
    }
    const checkpoint = parseEvolveCheckpoint(lines.slice(index + 1, close).join("\n"));
    if (checkpoint === undefined) {
      prose.push(...lines.slice(index, close + 1));
      index = close;
      continue;
    }
    flush();
    segments.push({ checkpoint, kind: "checkpoint" });
    index = close;
  }
  flush();
  return segments;
}

/** A checkpoint the model wrote as prose instead of as a fenced card. */
export interface ProseCheckpoint {
  /** The step an imperative ask in the closing paragraph names, when the client
   *  can prove it. Absent for a *generic* checkpoint: the prose has a title and
   *  a reply instruction but no ask in its closing paragraph, so the hint sends
   *  a step-free sentence rather than guessing one. */
  step?: number;
  /** The step count `checkpointConfirmReply` prints, for a numbered checkpoint
   *  whose title line wrote a denominator. It is deliberately **not** that
   *  denominator: the prose counts the checkpoints the reader answers, while a
   *  card's `total` counts the steps including the final record of the search
   *  starting. Passing the prose denominator straight through would make
   *  `askedCheckpoints` print and send one number lower — the badge/button
   *  mismatch of #1066. So the step count is the prose denominator plus the
   *  record, which makes `askedCheckpoints(total)` equal what the prose said. */
  total?: number;
}

// The shapes a checkpoint written as prose leaves in the answer. All three are
// matched in both languages, because the client, the card and the confirm
// sentence are bilingual and an English design dead-ends exactly like a
// Chinese one.
// A heading is the model's *title line*, not any occurrence of the words:
// line-anchored (after whitespace, quote, list or emphasis prefixes), and then
// either a title separator or the end of the line. That is what keeps
// 「已收到你对检查点 1/3 的确认」 and 「检查点 1/3 已收到」 from reading as a
// heading: in both, the words continue the sentence instead of titling a step.
const HEADINGS: readonly RegExp[] = [
  /^[ \t>*_#•"'“”‘’「」-]*检查点\s*(\d+)\s*\/\s*(\d+)\s*(?:\*\*|__)?\s*(?:[—–\-:：·]|$)/gmu,
  /^[ \t>*_#•"'“”‘’「」-]*checkpoint\s+(\d+)\s*\/\s*(\d+)\s*(?:\*\*|__)?\s*(?:[—–\-:：·]|$)/gimu,
];
// Only an *imperative* ask is a checkpoint waiting for an answer. A bare
// 「确认检查点 N」 also appears in 「已确认检查点 N」 and in a quotation of a
// past reply, and a hint driven by one of those would ask the reader to confirm
// a step the prose says is already answered.
const ASKS: readonly RegExp[] = [
  /(?:请)?确认(?:检查点|第)\s*(\d+)\s*步?/gu,
  /\b(?:please\s+)?confirm\s+(?:checkpoint|step)\s*(\d+)/giu,
];
// 「回复「确认/开始」」, the wording that names no step of its own.
const REPLIES: readonly RegExp[] = [
  /回复\s*[「“"'‘]?\s*(?:确认|开始)\s*\/\s*(?:确认|开始)/gu,
  /(?:reply|answer|respond)\s+(?:with\s+)?[「“"'‘]?\s*confirm\s*\/\s*start/giu,
];
// Steps the answer itself says are already answered. The hint must never offer
// to confirm one of these: its button sends a real confirmation, and sending it
// for an answered step is the wrong sentence even though the counter is right.
const ANSWERED: readonly RegExp[] = [
  /已(?:经)?(?:确认|同意|接受|批准|认可|记下|记录|完成|收到|通过|答过|回答过)(?:了)?检查点\s*(\d+)/gu,
  /检查点\s*(\d+)(?:\s*\/\s*\d+)?[\s—–:：,，-]{0,6}(?:已经|已)\s*(?:确认|同意|接受|批准|认可|记下|记录|完成|收到|通过|答过|回答过)/gu,
  /检查点\s*(\d+)(?:\s*\/\s*\d+)?[\s—–:：,，-]{0,4}(?:确认|同意|接受|批准|认可|记下|记录|完成|收到|通过|答过|回答过)(?:了|过)/gu,
  // The subject may sit between the verb and the checkpoint: 「已收到你对检查点
  // 1/3 的确认」 and 「用户已同意检查点 1」 are the same acknowledgement as
  // 「已确认检查点 1」, written around a person.
  /收到[^。！？\n]{0,16}?检查点\s*(\d+)/gu,
  /已(?:经)?(?:同意|接受|批准|认可|确认|完成|通过)[^。！？\n]{0,12}?检查点\s*(\d+)/gu,
  /检查点\s*(\d+)(?:\s*\/\s*\d+)?[^。！？\n]{0,8}?(?:已(?:经)?|被)[^。！？\n]{0,6}?(?:同意|接受|批准|认可|确认|完成|通过)/gu,
  /收到(?:了)?\s*检查点\s*(\d+)/gu,
  /\b(?:already|has\s+been|have\s+been)\s+confirmed\s+(?:checkpoint\s*)?(\d+)/giu,
  /\bcheckpoint\s*(\d+)(?:\s*\/\s*\d+)?[\s—–:：,，-]{0,6}\b(?:is|was|has\s+been|have\s+been)\s+(?:already\s+)?(?:confirmed|recorded|done|answered|received|acknowledged|complete|completed|passed|accepted|approved|agreed)\b/giu,
  /\bcheckpoint\s*(\d+)(?:\s*\/\s*\d+)?[\s—–:：,，-]{0,4}(?:confirmed|recorded|done|answered|received|acknowledged|complete|completed|passed|accepted|approved|agreed)\b/giu,
  /\b(?:already\s+)?confirmed\s+checkpoint\s*(\d+)(?:\s*\/\s*\d+)?/giu,
  /\b(?:the\s+)?(?:user|you)\s+(?:has\s+|have\s+)?(?:accepted|approved|agreed\s+to|confirmed|acknowledged|received)\s+(?:checkpoint\s*)?(\d+)/giu,
  /\b(?:received|has\s+received|have\s+received)\s+(?:your\s+confirmation\s+(?:for|on)\s+)?checkpoint\s*(\d+)/giu,
  /\bconfirmation\s+for\s+checkpoint\s*(\d+)\s+(?:was|has\s+been)\s+received\b/giu,
  /\bcheckpoint\s*(\d+)(?:\s*\/\s*\d+)?[^.!?\n]{0,8}?\b(?:was|is|has\s+been)\s+(?:accepted|approved|agreed|confirmed|acknowledged|received|done|complete)\b/giu,
  // A verb with 了 can stand before the number without a subject or 已.
  /(?:同意|接受|批准|认可|确认|完成|收到|通过)了[^。！？\n]{0,12}?检查点\s*(\d+)/gu,
  /检查点\s*(\d+)[^。！？\n]{0,12}?(?:获得|得到|受到)[^。！？\n]{0,8}?(?:同意|接受|批准|认可|确认)/gu,
  /\bcheckpoint\s*(\d+)[^.!?\n]{0,12}?\b(?:got|received|has|had|obtained)\b[^.!?\n]{0,8}?\b(?:approval|acceptance|confirmation|agreement|sign-off)\b/giu,
];

function allMatches(text: string, patterns: readonly RegExp[]): RegExpExecArray[] {
  const found: RegExpExecArray[] = [];
  for (const pattern of patterns) {
    // `matchAll` starts from `lastIndex`, and these are module-level regexes.
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) found.push(match);
  }
  return found;
}

/** One marker, with where it is in the answer. `kind` is what makes two
 *  markers independent; `start`/`end` keep a heading and the ask inside the
 *  same phrase from counting as two. A heading also carries the span of its
 *  title line, which is the unit the title rules below are written against. */
interface ProseMarker {
  denominator?: number;
  end: number;
  kind: "ask" | "heading" | "reply";
  lineEnd?: number;
  lineStart?: number;
  start: number;
  step?: number;
}

/** One sentence's span, so "before the ask in its sentence" can be read
 *  without leaving the sentence. */
interface SentenceSpan {
  end: number;
  start: number;
  text: string;
}

// A reply instruction inside one of these is being recounted, not asked for.
const PAST_CUE = /上一轮|刚才|此前|之前|已经|已|\b(?:already|previously|earlier)\b/iu;
// A heading title is a status only when the *whole* title after the separator
// is one: optional subject, optional 已/已经, one status verb, optional 了/过.
// Substring matching would read 「完成预算」/「确认预算」/ "complete the budget"
// as a finished checkpoint and withhold a hint the reader still needs.
const TITLE_STATUS = /^(?:(?:用户|你|我|the\s+user|user|you)\s*)?(?:已(?:经)?\s*)?(?:同意|接受|批准|认可|完成|收到|通过|跑通|点了确定|点了同意|记录|记下|弄好|做完|好了|clicked|pressed|confirmed|accepted|approved|agreed|signed\s+off|done|complete|completed|received|finished|ready|passed|acknowledged|decided|ok)(?:了|过)?$/iu;

// 确认/确定 and "confirm" are also the imperative the card asks for, so they
// are a status only in a completed form (「已确认」/「确认了」/「用户确认」);
// a bare 「确认」/「确定」/ "confirm" is the pending question.
const CONFIRM_STATUS = /^(?:(?:用户|你|我)\s*(?:已(?:经)?\s*)?(?:确认|确定)|已(?:经)?\s*(?:确认|确定)|(?:确认|确定)(?:了|过)|确认完成|确定完成|confirmed|decided)$/iu;
// A reply instruction followed by one of these is being recounted ("回复…后，
// 评分卡完成了"), not asked for. A bare 「后」/「然后」/ "after" is not enough:
// it also opens a future conditional (「回复…后，我会启动搜索」), which is still
// a checkpoint waiting on the reader.
const AFTER_REPLY_CUE = /完成|completed|已经|已|成功|finished|done/iu;
const QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["「", "」"], ["“", "”"], ["‘", "’"], ["\"", "\""], ["'", "'"],
];

function markers(text: string, patterns: readonly RegExp[], kind: ProseMarker["kind"]): ProseMarker[] {
  return allMatches(text, patterns).map((match) => {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const lineStart = text.lastIndexOf("\n", start - 1) + 1;
    const nextBreak = text.indexOf("\n", end);
    const lineEnd = nextBreak === -1 ? text.length : nextBreak;
    return {
      end,
      kind,
      start,
      ...(kind === "reply" ? {} : { step: Number(match[1]) }),
      ...(kind === "heading" ? { denominator: Number(match[2]), lineEnd, lineStart } : {}),
    };
  });
}

function sentences(text: string): SentenceSpan[] {
  const spans: SentenceSpan[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char !== "\n" && char !== "。" && char !== "！" && char !== "？" && char !== "!" && char !== "?") {
      continue;
    }
    if (text.slice(start, index).trim() !== "") {
      spans.push({ end: index, start, text: text.slice(start, index) });
    }
    start = index + 1;
  }
  if (text.slice(start).trim() !== "") spans.push({ end: text.length, start, text: text.slice(start) });
  return spans;
}

/** The text after the last blank line: the answer's closing paragraph, where a
 *  model that is really waiting writes the ask. A checkpoint described in an
 *  earlier paragraph is a recap, not the question the turn ended on. */
function finalParagraph(text: string): { end: number; start: number } | undefined {
  const lines: Array<{ end: number; start: number }> = [];
  let start = 0;
  for (let index = 0; index <= text.length; index += 1) {
    if (index < text.length && text[index] !== "\n") continue;
    lines.push({ end: index, start });
    start = index + 1;
  }
  let lastContent = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (text.slice(lines[index]!.start, lines[index]!.end).trim() !== "") lastContent = index;
  }
  if (lastContent === -1) return undefined;
  let paragraphStart = lines[0]!.start;
  for (let index = lastContent - 1; index >= 0; index -= 1) {
    if (text.slice(lines[index]!.start, lines[index]!.end).trim() === "") {
      paragraphStart = lines[index]!.end + 1;
      break;
    }
  }
  return { end: lines[lastContent]!.end, start: paragraphStart };
}

/** Whether [start, end) sits inside a quoted span. An ask the model quotes is
 *  an example of what could be replied, not the model asking for it. */
function insideQuotes(text: string, start: number, end: number): boolean {
  for (const [open, close] of QUOTE_PAIRS) {
    let from = 0;
    while (true) {
      const openAt = text.indexOf(open, from);
      if (openAt === -1) break;
      const closeAt = text.indexOf(close, openAt + 1);
      if (closeAt === -1) break;
      if (start > openAt && end <= closeAt) return true;
      from = closeAt + 1;
    }
  }
  return false;
}

function sentencePrefix(text: string, at: number): string {
  const span = sentences(text).find((entry) => at >= entry.start && at <= entry.end);
  return span === undefined ? "" : text.slice(span.start, at);
}

/** The answer with each heading's title line blanked out, offsets preserved.
 *  Answered state is read from this text only: a title describes the work of
 *  the step (「已收到评分卡」), while the body describes its state. */
function withoutTitles(text: string, headings: readonly ProseMarker[]): string {
  const ranges = new Map<string, { end: number; start: number }>();
  for (const heading of headings) {
    if (heading.lineStart === undefined || heading.lineEnd === undefined) continue;
    ranges.set(`${heading.lineStart}:${heading.lineEnd}`, { end: heading.lineEnd, start: heading.lineStart });
  }
  let masked = text;
  for (const range of [...ranges.values()].sort((left, right) => right.start - left.start)) {
    masked = masked.slice(0, range.start) + " ".repeat(range.end - range.start) + masked.slice(range.end);
  }
  return masked;
}

// A sentence that talks about "this step" / "the checkpoint" and says it was
// answered is a recap even when it never repeats the number. Read it from the
// body only; a title is covered by the status cue instead.
const STEP_REF = /这一步|本步骤|该检查点|这个检查点|此检查点|\bthis\s+step\b|\bthe\s+checkpoint\b|\bthis\s+checkpoint\b/iu;
const STEP_ANSWERED = /已确认|确认了|已同意|同意了|已接受|接受了|已批准|批准了|认可|已完成|完成了|已收到|收到了|通过|confirmed|accepted|approved|agreed|done|complete|completed|received/iu;

function stepAnsweredInBody(text: string, headings: readonly ProseMarker[]): boolean {
  const body = withoutTitles(text, headings);
  return sentences(body).some((span) => STEP_REF.test(span.text) && STEP_ANSWERED.test(span.text));
}

/** The title text after the heading's separator, with Markdown closing
 *  emphasis and quotes trimmed: 「检查点 1/3 — 用户已确认」 → "用户已确认". */
function titleSegment(text: string, heading: ProseMarker): string {
  const end = heading.lineEnd ?? heading.end;
  return text.slice(heading.end, end)
    .replace(/^[*_`"'“”‘’「」]+|[*_`"'“”‘’「」]+$/gu, "")
    .trim();
}

function isStatusTitle(text: string, heading: ProseMarker): boolean {
  const title = titleSegment(text, heading);
  return TITLE_STATUS.test(title) || CONFIRM_STATUS.test(title);
}

// One lone marker is never enough. A single sentence can be a quotation of the
// reader's own reply or a passing mention of a step, and this decision turns on
// a button that sends a real confirmation into the conversation: a second marker
// of a different kind (a title line or a reply instruction) is what shows the
// answer is a checkpoint rather than prose that happens to name one.
function hasPartner(marker: ProseMarker, all: readonly ProseMarker[]): boolean {
  return all.some((other) =>
    other !== marker &&
    other.kind !== marker.kind &&
    (other.start >= marker.end || marker.start >= other.end),
  );
}

/** The step, plus the counter its own title line gives it. Another step's
 *  title is not evidence of this one's count, so it cannot lend its N/M. */
function checkpointAt(headings: readonly ProseMarker[], step: number): ProseCheckpoint {
  const denominator = headings.findLast((heading) => heading.step === step)?.denominator;
  if (denominator === undefined || !Number.isInteger(denominator) || denominator < step) {
    return { step };
  }
  // `askedCheckpoints(total) === denominator`, and the record of the search
  // starting is the step the prose did not count.
  return { step, total: denominator + 1 };
}

/**
 * Read a checkpoint the model wrote as prose, or nothing.
 *
 * The card comes only from a fenced block (`splitEvolveCheckpoints`), so a turn
 * that ends on a checkpoint written as ordinary Markdown leaves the transcript
 * with an already-answered card, no confirm button and no sign that the design
 * is waiting — the user has to guess the sentence that continues it (#1610).
 * This is what the client reads to say so instead.
 *
 * It is deliberately narrow, because the notice it drives offers a button that
 * sends a confirmation into the conversation. The answer must hold **no**
 * parseable card, and two markers of different kinds must be non-overlapping
 * occurrences. Then one of two shapes decides what the hint may say:
 *
 * **Numbered.** An imperative ask (「请确认检查点 N」 / "please confirm checkpoint
 * N" / "confirm checkpoint N") anywhere in the answer names the step. It must
 * not be quoted (a quoted ask is an example of a reply), no past cue
 * (「上一轮」/「已经」/ `already`/`previously`) may precede it in its sentence,
 * and body text outside title lines must not report that step answered. Only
 * then is a numbered sentence safe to send; the denominator comes from that
 * step's own title line. The ask may sit in an earlier paragraph: a checkpoint
 * can be split by a blank line before the closing sentence.
 *
 * **Generic.** With no such ask, a title line and a reply instruction still
 * show that the model stopped, but they cannot prove *which* checkpoint is
 * waiting. The hint then names no step and sends a constant step-free sentence
 * (`TEXT.evolve.stall`), so an ambiguous answer can never send a confirmation
 * for the wrong step. This path is gated: the title line must not be a whole
 * status (`TITLE_STATUS`: 「用户已确认」/「完成」/"finished" is, 「完成预算」/
 * 「确认预算」/ "complete the budget" is a question), the
 * heading's step must not be reported answered in body text, no body sentence
 * may say "this step / the checkpoint" was answered, the reply instruction must
 * be in the closing paragraph, and no completion/past cue (完成/已经/成功/`done`)
 * may follow it in that paragraph. A bare 「后」/「然后」/ "after" is a future
 * conditional here (「回复…后，我会启动搜索」), not a report; only the completion
 * cue turns the remainder into one. Otherwise `undefined`; a
 * reply-instruction-only answer has no title line and so is never enough.
 */
export function proseCheckpoint(text: string): ProseCheckpoint | undefined {
  // A card is not a prose checkpoint, whatever prose is around it: the card
  // already carries the buttons this notice exists to replace.
  if (splitEvolveCheckpoints(text).some((segment) => segment.kind === "checkpoint")) {
    return undefined;
  }
  const headings = markers(text, HEADINGS, "heading");
  const asks = markers(text, ASKS, "ask");
  const replies = markers(text, REPLIES, "reply");
  const all = [...headings, ...asks, ...replies];
  const answered = new Set(
    allMatches(withoutTitles(text, headings), ANSWERED)
      .map((match) => Number(match[1]))
      .filter(Number.isInteger),
  );

  // Numbered: the last imperative ask the answer leaves un-quoted, un-recalled,
  // and not already answered. A blank line before it does not matter — the ask
  // is still the last thing the model wants confirmed.
  const lastAsk = asks
    .filter((ask) =>
      ask.step !== undefined &&
      !insideQuotes(text, ask.start, ask.end) &&
      !PAST_CUE.test(sentencePrefix(text, ask.start)) &&
      hasPartner(ask, all),
    )
    .at(-1);
  if (lastAsk?.step !== undefined && !answered.has(lastAsk.step)) {
    return checkpointAt(headings, lastAsk.step);
  }

  // Generic: a neutral title line and a reply instruction that closes the
  // answer. No step is named, because the prose did not prove one.
  const paragraph = finalParagraph(text);
  if (paragraph === undefined) return undefined;
  const closingReplies = replies.filter((reply) => {
    if (reply.start < paragraph.start || reply.end > paragraph.end) return false;
    // Look at everything after the reply in the closing paragraph, not only
    // its own sentence: 「回复「确认/开始」。之后，评分卡完成了。」 is a report.
    return !AFTER_REPLY_CUE.test(text.slice(reply.end, paragraph.end));
  });
  if (stepAnsweredInBody(text, headings)) return undefined;
  const heading = headings
    .filter((entry) => entry.step !== undefined && entry.lineStart !== undefined && entry.lineEnd !== undefined)
    .filter((entry) =>
      !answered.has(entry.step!) &&
      !isStatusTitle(text, entry) &&
      closingReplies.some((reply) => reply.start >= entry.end || entry.start >= reply.end),
    )
    .at(-1);
  return heading === undefined ? undefined : {};
}

/** The step an answer ended on, when the design still has steps to run.
 *
 *  An auto card is a record — nothing to press — and the skill asks the model
 *  to go on with the next step in the same turn. Models end the turn on a
 *  formatted block often enough that "asks for nothing" turned into "the whole
 *  design stops at step 1", so the desktop reads this and carries the flow
 *  forward itself. Only an answer that *ends* on a non-final auto card counts:
 *  a card with prose after it, a confirm card, or the last step (the search is
 *  already running) means the turn ended for a reason.
 */
export function trailingAutoStep(text: string): { step: number; total?: number } | undefined {
  const last = splitEvolveCheckpoints(text).at(-1);
  if (last?.kind !== "checkpoint") return undefined;
  const { pace, step, total } = last.checkpoint;
  if (pace !== "auto") return undefined;
  if (total !== undefined && step >= total) return undefined;
  return { step, total };
}
