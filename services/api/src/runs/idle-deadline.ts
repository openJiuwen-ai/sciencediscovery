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

import type { RunStreamEvent } from "@sciencediscovery/schema";

type IdleDeadlineEvent = Extract<RunStreamEvent, { type: "run.idle_deadline" }>;

/** Publish only transitions of the run's idle-deadline pause state (#1630).
 *
 *  Several nested waits (a tool wait, a subagent, a token renewal) share the
 *  same deadline; the transcript only needs to know whether it is paused, not
 *  how many holds it has. */
export function createIdleDeadlineReporter(emit: (event: IdleDeadlineEvent) => void): (paused: boolean) => void {
  let paused = false;
  return (next: boolean) => {
    if (next === paused) return;
    paused = next;
    emit({ paused: next, type: "run.idle_deadline" });
  };
}

/** Read the active main AgentRun at call time, not when the options are built.
 *
 *  `mainExecution` is assigned after the evolve runtime factory and other tool
 *  bindings are constructed; closing over the value at build time left those
 *  waits unpaused. */
export function lazyExternalWait(
  read: () => { beginExternalWait(): () => void } | undefined,
): () => () => void {
  return () => {
    const execution = read();
    if (!execution) throw new Error("No main AgentRun is active");
    return execution.beginExternalWait();
  };
}
