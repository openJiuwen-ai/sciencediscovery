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

/** [SD-PERF instrumentation] api 域（services/api 进程）耗时打点。
 *
 * 首对话链路（S5.1 run 入队 / S5.2 调度前置 / S5.3 Agent 构建 / S5.3a skill
 * 清单 / S5.3c skill 导入）此前零计时数据；本模块把这些段补进
 * `dataDir/logs/api.log`（operational-logging），供 CI 冒烟的耗时门禁采集。
 *
 * D2 增补网关三段（S5.4 首 turn 派发 / S5.6 SSE 首字节 / S5.7 recording
 * 收尾）：网关每个请求一个 turn，多个 turn 产生多组行，判定取首组（首
 * 对话只关心首 turn）。
 *
 * 行格式与 shell/stack/jw 三域的时间线契约对齐：`[SD-PERF] api <event>
 * +<N>ms`，靠行首 ISO 时间戳（operational-logging 自带）跨进程对齐。
 * 移除打点时 git checkout 本文件与各调用行即可。
 */

import { apiLog } from "../logging.js";

/** Segment names are frozen contract: the timeline parser pairs them. */
export type SdPerfApiSegment =
  | "run-enqueue"
  | "run-schedule"
  | "agent-build"
  | "skills-list"
  | "skills-import"
  | "hyperbot-submit"
  | "hyperbot-dispatch"
  | "model-dispatch"
  | "first-byte"
  | "recording-done";

export function sdPerfApi(segment: SdPerfApiSegment, phase: "enter" | "done", elapsedMs: number): void {
  apiLog.info("sd-perf", { component: segment, phase, elapsed: `${elapsedMs}ms` });
}

/** One-shot marker names (frozen contract, same rule as the segments).
 *
 * A marker is NOT a pair half: it records a single instant the timeline has
 * to anchor against an event some OTHER component already emits. The
 * first-chat window is the only user of this shape today: its end is the
 * run's terminal transition, which belongs to the run lifecycle (the run
 * row is written once, in runs/index.ts) and has no "enter" of its own —
 * the window's start is run-enqueue's enter. Emitting a second enter here
 * would invent a segment with no boundary of its own, so the marker names
 * only the closing instant and the parser pairs it with that start.
 */
export type SdPerfApiMarker = "first-chat-run-end" | "jw-skipped" | "hyperbot-fixed-route";

/** Records one instant for the timeline to pair against another event.
 *
 * `elapsedMs` is the run row's own duration (startedAt -> terminal), carried
 * for line-level readability only. The judged first-chat window is the
 * WALL-CLOCK gap from run-enqueue's enter, which additionally covers the
 * enqueue work and the scheduler hand-off the run row never spans — the
 * parser reads the line timestamp, never this field (see sd-perf.ts's api
 * pairs note in parse-perf-timeline.mjs).
 */
export function sdPerfApiMark(marker: SdPerfApiMarker, elapsedMs: number): void {
  apiLog.info("sd-perf", { component: marker, phase: "mark", elapsed: `${elapsedMs}ms` });
}

/** Prompt-size sample written once per task model request (7th perf metric).
 *
 * `chars` is the headline: total CHARACTER count of what is sent to the
 * model (`systemPrompt.length + JSON.stringify(history).length +
 * JSON.stringify(tools).length`). The three addends and the message count
 * ride the same line as details only. It is a marker (`phase=mark`, not an
 * enter/done pair): the timeline reads the first line of the first chat
 * window, never pairs it. Only the hyperbot backend turns this on; the
 * shared gateway leaves jiuwenswarm's log untouched.
 */
export interface SdPerfPromptSize {
  chars: number;
  systemChars: number;
  historyChars: number;
  toolsChars: number;
  messages: number;
}

export function sdPerfApiPromptSize(size: SdPerfPromptSize): void {
  apiLog.info("sd-perf", {
    component: "prompt-size", phase: "mark", elapsed: "0ms",
    chars: size.chars, systemChars: size.systemChars, historyChars: size.historyChars,
    toolsChars: size.toolsChars,
    // NOTE: the log key MUST be `messageCount`, not `messages`. The operational
    // logger's redaction table (packages/operational-logging redaction.ts
    // BULK_PAYLOAD_KEY = /^(?:...|messages?|...)$/i) turns a field literally
    // named `messages` into "[OMITTED]" — the timeline parser's \d+ then
    // fails and the whole ⑦ line is dropped. The internal field stays
    // `messages`; only the log key is renamed.
    messageCount: size.messages,
  });
}

/** Times one await. Zero-behavior-change wrapper: exceptions propagate untouched. */
export async function sdPerfApiSegment<T>(
  segment: SdPerfApiSegment,
  run: () => Promise<T>,
  startedAt = Date.now(),
): Promise<T> {
  sdPerfApi(segment, "enter", Date.now() - startedAt);
  try {
    return await run();
  } finally {
    sdPerfApi(segment, "done", Date.now() - startedAt);
  }
}
