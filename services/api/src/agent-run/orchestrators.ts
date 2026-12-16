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

import { randomUUID } from "node:crypto";

import type {
  AgentHistoryMessage,
  AgentRunPurpose,
  AgentRunResult,
  MainAgentProfile,
  SubagentProfile,
} from "@sciencediscovery/orchestration";

import {
  createAgentRun,
  type AgentRunBindings,
  type AgentRunHandle,
} from "./create-agent-run.js";

export interface RequestExecutionRunInput {
  history: AgentHistoryMessage[];
  prompt: string;
  purpose: AgentRunPurpose;
}

export interface MainRequestExecutionScope {
  beginExternalWait(): () => void;
  executeAgentRun(input: RequestExecutionRunInput): Promise<AgentRunResult>;
  /** The transcript the run in flight had built when it stopped. Read after
   *  `executeAgentRun` rejects, which is the only moment a caller has a reason
   *  to ask: a stop throws away the result that would have carried it. Empty
   *  between runs. */
  partialHistory(): AgentHistoryMessage[];
  /** Whether the agent currently in flight will pull pressed messages at a turn
   *  boundary. False between runs: nothing is wired until a run starts. */
  deliversPendingUserMessages(): boolean;
}

export function runMainRequestExecution(options: {
  bindings: AgentRunBindings;
  profile: MainAgentProfile;
  requestExecutionId: string;
  completionCheck?: () => string | undefined | Promise<string | undefined>;
  onCompletionRejected?: (feedback: string) => void | Promise<void>;
}): MainRequestExecutionScope {
  let activeRun: AgentRunHandle | undefined;
  let lastRun: AgentRunHandle | undefined;
  let originalUserPrompt: string | undefined;
  let executing = false;
  return {
    beginExternalWait() {
      if (!activeRun) throw new Error("No AgentRun is active");
      return activeRun.beginExternalWait();
    },
    async executeAgentRun(input) {
      if (executing) throw new Error("An AgentRun is already active");
      executing = true;
      if (input.purpose === "initial" && originalUserPrompt === undefined) {
        originalUserPrompt = input.prompt;
      }
      try {
        let next = input;
        for (let correction = 0; ; correction += 1) {
          options.bindings.abortSignal?.throwIfAborted();
          activeRun = createAgentRun(options.profile, options.bindings, {
            ...next, agentRunId: randomUUID(), requestExecutionId: options.requestExecutionId,
            ...(originalUserPrompt ? { runContract: originalUserPrompt } : {}),
          });
          let result: AgentRunResult;
          try { result = await activeRun.execute(); }
          finally { activeRun = undefined; }
          if (result.suspended) return result;
          const feedback = await options.completionCheck?.();
          if (!feedback) return result;
          if (correction >= 2) throw new Error(`Workflow completion requirements remain unmet after 2 corrections: ${feedback}`);
          await options.onCompletionRejected?.(feedback);
          next = { history: result.finalMessages, prompt: feedback, purpose: "reviewer_correction" };
        }
      } finally {
        // Not cleared: `execute` has already rejected by the time the caller
        // asks, and this finally block runs before that rejection reaches it.
        lastRun = activeRun;
        activeRun = undefined;
        executing = false;
      }
    },
    partialHistory: () => lastRun?.partialHistory() ?? [],
    // The run in flight, not the last one: a press collected for an agent that
    // has already settled would be written into a transcript no loop reads.
    // False before `executeAgentRun` starts and after it ends, which is the
    // honest answer — nothing is wired outside a run.
    deliversPendingUserMessages: () => activeRun?.deliversPendingUserMessages() ?? false,
  };
}

export function runSubagentTask(options: {
  bindings: AgentRunBindings;
  history?: AgentHistoryMessage[];
  profile: SubagentProfile;
  prompt: string;
  requestExecutionId: string;
  runContract?: string;
}): AgentRunHandle {
  return createAgentRun(options.profile, options.bindings, {
    agentRunId: randomUUID(),
    history: options.history ?? [],
    prompt: options.prompt,
    purpose: "subagent_task",
    requestExecutionId: options.requestExecutionId,
    ...(options.runContract ? { runContract: options.runContract } : {}),
  });
}
