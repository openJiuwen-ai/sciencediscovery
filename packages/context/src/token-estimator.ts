// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import type { WireToolSpec } from "@sciencediscovery/model";
import type { RuntimeMessage } from "@sciencediscovery/runtime-core";

export interface TokenEstimator<TMessage extends RuntimeMessage = RuntimeMessage> {
  estimateMessage(message: TMessage): number;
  estimateSystemPrompt(systemPrompt: string): number;
  estimateTools(tools: readonly WireToolSpec[]): number;
}

const ASCII_CHARS_PER_TOKEN = 4;

function conservativeTokens(value: unknown): number {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  if (!serialized) return 1;
  // Provider-neutral approximation calibrated against billed input: ASCII
  // (English prose, JSON tool schemas, source code) averages about four
  // characters per token; non-ASCII text such as Chinese is charged at one
  // token per code point, which stays above common tokenizers' density.
  let asciiCharacters = 0;
  let nonAsciiCharacters = 0;
  for (const character of serialized) {
    if ((character.codePointAt(0) ?? 0) <= 0x7f) asciiCharacters += 1;
    else nonAsciiCharacters += 1;
  }
  return Math.max(
    1,
    Math.ceil(asciiCharacters / ASCII_CHARS_PER_TOKEN + nonAsciiCharacters),
  );
}

/**
 * Estimates the complete model input using the same message/system/tool sum
 * as the context assemblers' budget checks.
 */
export function estimateModelInputTokens<TMessage extends RuntimeMessage>(
  estimator: TokenEstimator<TMessage>,
  modelInput: {
    history: readonly TMessage[];
    systemPrompt: string;
    tools: readonly WireToolSpec[];
  },
): number {
  return estimator.estimateSystemPrompt(modelInput.systemPrompt)
    + estimator.estimateTools(modelInput.tools)
    + modelInput.history.reduce(
      (total, message) => total + estimator.estimateMessage(message),
      0,
    );
}

export class ConservativeTokenEstimator<TMessage extends RuntimeMessage = RuntimeMessage>
implements TokenEstimator<TMessage> {
  estimateMessage(message: TMessage): number {
    return conservativeTokens(message) + 8;
  }

  estimateSystemPrompt(systemPrompt: string): number {
    return conservativeTokens(systemPrompt);
  }

  estimateTools(tools: readonly WireToolSpec[]): number {
    return tools.length ? conservativeTokens(tools) : 0;
  }
}
