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
  | "model-dispatch"
  | "first-byte"
  | "recording-done";

export function sdPerfApi(segment: SdPerfApiSegment, phase: "enter" | "done", elapsedMs: number): void {
  apiLog.info("sd-perf", { component: segment, phase, elapsed: `${elapsedMs}ms` });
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
