// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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

import type { ModelUsage } from "@sciencediscovery/model";
import type { AgentEvent } from "@sciencediscovery/orchestration";
import type { ModelUsageContextBudget } from "@sciencediscovery/schema";

type Listener = (event: AgentEvent) => void;

/**
 * Each platform agent (main or task child) owns its provider-reported usage.
 * Per-turn `model_usage` events feed the host ledger; the whole-loop `usage`
 * summary is what the host stores on a subagent and shows on its card.
 */
export class UsageReporter {
  private total: {
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number | null;
    totalTokens: number;
  } | undefined;

  constructor(private readonly emit: Listener) {}

  record(reported: ModelUsage | undefined, contextBudget?: ModelUsageContextBudget): void {
    if (!reported) {
      this.emit({ type: "model_usage", usageReported: false });
      return;
    }
    const usage = { ...reported, reasoningTokens: reported.reasoningTokens ?? null };
    this.emit({ type: "model_usage", usage, usageReported: true, ...(contextBudget ? { contextBudget } : {}) });
    this.add(usage);
  }

  /** Sum of the model calls of the run; null stays null unless some call reported a number. */
  private add(usage: ModelUsage): void {
    const plus = (a: number | null, b: number | null | undefined) => (b === null || b === undefined ? a : (a ?? 0) + b);
    const total = this.total ?? {
      cacheReadTokens: null,
      cacheWriteTokens: null,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: null,
      totalTokens: 0,
    };
    // Key order matters: subagent summaries serialise this object into a tool result string.
    this.total = {
      inputTokens: total.inputTokens + usage.inputTokens,
      outputTokens: total.outputTokens + usage.outputTokens,
      reasoningTokens: plus(total.reasoningTokens, usage.reasoningTokens),
      totalTokens: total.totalTokens + usage.totalTokens,
      cacheReadTokens: plus(total.cacheReadTokens, usage.cacheReadTokens),
      cacheWriteTokens: plus(total.cacheWriteTokens, usage.cacheWriteTokens),
    };
  }

  /** The `usage` event the native agent emits once, after the last model call. */
  finish(): void {
    if (this.total) this.emit({ type: "usage", usage: this.total });
  }
}
