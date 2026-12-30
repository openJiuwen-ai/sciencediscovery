// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import type {
  ModelApiProtocol,
  ModelApiVariant,
  ModelThinkingEffort,
  ModelThinkingMode,
  ResolvedProxy,
} from "@sciencediscovery/schema";

export interface AgentConfig {
  apiToken?: string;
  apiProtocol?: ModelApiProtocol;
  apiVariant?: ModelApiVariant;
  baseUrl: string;
  /** Resolved user/catalog fact used by model-aware context assembly. */
  contextWindow?: number;
  dataDir: string;
  model: string;
  proxy?: ResolvedProxy;
  thinkingEffort?: ModelThinkingEffort;
  thinkingMode?: ModelThinkingMode;
  /** Selected profile capability. Legacy callers may omit it. */
  vision?: boolean;
}

export interface ModelUsage {
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  inputTokens: number;
  outputTokens: number;
  /** Tokens the provider reports as hidden reasoning; null when it does not report them. */
  reasoningTokens?: number | null;
  totalTokens: number;
}
