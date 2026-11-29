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
 * Whether a finished assistant turn only announced the next step.
 *
 * The loop stops on any model turn without a tool call. That is correct for an
 * answer, but a model can also stop immediately after announcing what it is
 * about to do ("Let me inspect it programmatically…") and leave the request
 * unfinished. The caller can use this predicate to continue such a turn once.
 *
 * The test is deliberately conservative: it only names text that is short, ends
 * on a first-person next-action sentence, and carries no completed-action or
 * result marker. A false negative merely keeps today's behaviour; a false
 * positive would spend an extra paid invocation on an answer that was already
 * complete. Both fixtures from the report that motivated this predicate are in
 * `runtime.test.ts`.
 *
 * Known limit: a complete answer whose last sentence is a later promise
 * ("I'll check the file for you.", "I'll verify that tomorrow") matches the
 * next-action shape. The caller's one-continuation bound caps the cost; a
 * longer verb list will not remove the ambiguity, and tightening it needs a
 * semantic check rather than another pattern.
 */

/** A longer reply is an answer even when its last sentence looks like a plan:
 *  the reader already has the prose that came before it. */
const MAX_PREAMBLE_CHARS = 800;

/**
 * A completed action anywhere in the text means the turn delivered something,
 * so it must not be replayed. The list intentionally includes both deliverables
 * ("generated", "已生成") and computed results ("total", "结论"): a preamble
 * announces future work, not work that is already on the page.
 */
const COMPLETED_ACTION = /(?:\b(?:wrote|written|saved|created|generated|produced|completed|finished|delivered|computed|calculated|summari[sz]ed|measured|found|shows?|means?|results?|totals?|averages?|inspected|checked|examined|reviewed|opened|loaded|parsed)\b)|(?:已完成|已生成|已写入|已保存|已创建|已计算|已运行|已汇总|已读取|已检查|已分析|已经|结果是|结论|如下|总计|合计|完成)/iu;

/** The final sentence must be first-person intent followed by an action verb.
 *  `let me know` is not an action, so a polite closing is not a preamble. */
const NEXT_ACTION = /^(?:(?:so|now|next|then|first|finally|okay|ok)[\s,，:：-]*)?(?:let me|let us|let's|i'll|i’ll|i will|i’m going to|i'm going to|i am going to|i need to|i should|i want to|i plan to|we'll|we’ll|we will|we need to|we should)\s+(?:also\s+|first\s+|now\s+|then\s+|immediately\s+)?(?:start|begin|inspect|read|look|check|examine|compute|calculate|run|open|review|analy[sz]e|explore|gather|continue|proceed|verify|confirm)\b/iu;

const NEXT_ACTION_ZH = /^(?:(?:那么|现在|接下来|下面|然后|首先|先)[，,：:\s]*)?(?:让我|我来|我先|我将|我会|我需要|我打算|我准备|我们先|我们需要|我们将|我们会)[，,：:\s]*(?:开始|先|检查|读取|查看|打开|运行|计算|分析|探索|收集|编写|创建|生成|保存|解析|加载|验证|确认|处理|执行|继续|进行|尝试|查找|搜索|汇总)/u;

/** Markdown/list decoration a model may put before the intention sentence. */
const LEADING_DECORATION = /^[\s…·•*_~`>#+\-–—"'“”‘’(（\[【{]+/u;

/**
 * The last sentence-like segment, which is where a turn's intention lives.
 *
 * Chinese sentence punctuation does not need a following space, so it always
 * ends a segment. ASCII punctuation ends one only before whitespace or the end
 * of the text, which keeps decimals and abbreviations from splitting a
 * sentence. Leading list/emphasis/ellipsis decoration is stripped before the
 * `^`-anchored intent patterns run.
 */
function finalSegment(text: string): string {
  const segments = text
    .split(/(?<=[。！？])|\n+|(?<=[.!?])(?=\s|$)/u)
    .map((segment) => segment.trim().replace(LEADING_DECORATION, "").trim())
    .filter((segment) => segment !== "");
  return segments.at(-1) ?? "";
}

/**
 * True only for a short, non-question reply whose final sentence announces a
 * next action and whose body contains no completed action or result.
 */
export function isPreambleWithoutAnswer(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === "" || trimmed.length > MAX_PREAMBLE_CHARS) return false;
  // A question is addressed to the reader; the turn is waiting on a person,
  // not stopping silently, and must not be continued on their behalf.
  if (/[?？]\s*$/u.test(trimmed)) return false;
  if (COMPLETED_ACTION.test(trimmed)) return false;
  const final = finalSegment(trimmed);
  return NEXT_ACTION.test(final) || NEXT_ACTION_ZH.test(final);
}
