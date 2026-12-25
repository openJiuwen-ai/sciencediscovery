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
/**
 * Fixed allowance for one image part. Image payloads are sent as base64 data
 * URLs (or provider URLs), so charging their characters as prose would make a
 * single screenshot look like tens of thousands of text tokens and evict or
 * reject an otherwise fitting request. Providers bill a bounded number of
 * vision tokens per image instead, independent of the encoded byte length.
 */
const IMAGE_TOKENS = 1_600;

function isImagePart(part: unknown): boolean {
  if (typeof part !== "object" || part === null) return false;
  const type = (part as { type?: unknown }).type;
  return type === "image_url" || type === "image" || type === "input_image";
}

/**
 * Replace image payloads with a type-only placeholder and count them. The
 * text around the image still uses the calibrated density, while a tiny image
 * and a multi-megabyte image cost the same fixed vision allowance.
 */
function withoutImagePayloads(value: unknown): { images: number; value: unknown } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { images: 0, value };
  const record = value as { content?: unknown };
  if (!Array.isArray(record.content)) return { images: 0, value };
  let images = 0;
  let changed = false;
  const content = record.content.map((part) => {
    if (!isImagePart(part)) return part;
    images += 1;
    changed = true;
    return { type: (part as { type?: unknown }).type };
  });
  return changed ? { images, value: { ...record, content } } : { images: 0, value };
}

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
    const { images, value } = withoutImagePayloads(message);
    return conservativeTokens(value) + images * IMAGE_TOKENS + 8;
  }

  estimateSystemPrompt(systemPrompt: string): number {
    return conservativeTokens(systemPrompt);
  }

  estimateTools(tools: readonly WireToolSpec[]): number {
    return tools.length ? conservativeTokens(tools) : 0;
  }
}
