// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { ConservativeTokenEstimator, estimateModelInputTokens } from "./token-estimator.js";

test("the conservative estimator aligns ASCII input with billed token density", () => {
  const estimator = new ConservativeTokenEstimator();
  // The reported incident: 112,658 bytes of ASCII input were billed 28,172
  // input tokens (~4 characters per token). The old /2 estimate reported
  // 56,329 and rejected a request that fit the provider window.
  const estimate = estimator.estimateSystemPrompt("a".repeat(112_658));
  assert.ok(
    Math.abs(estimate - 28_172) / 28_172 < 0.02,
    `expected about 28172 tokens, got ${estimate}`,
  );
});

test("non-ASCII text stays conservatively counted at one token per code point", () => {
  const estimator = new ConservativeTokenEstimator();
  const chinese = "科研任务与证据".repeat(1_000);
  const estimate = estimator.estimateSystemPrompt(chinese);
  assert.ok(estimate >= 7_000, `expected at least 7000 tokens, got ${estimate}`);
  assert.ok(estimate < chinese.length * 2, "non-ASCII should not be inflated to two tokens per character");
});

test("serialized messages and tools use the same calibrated density", () => {
  const estimator = new ConservativeTokenEstimator();
  const message = { role: "user", content: "x".repeat(4_000) };
  assert.equal(
    estimator.estimateMessage(message),
    estimator.estimateSystemPrompt(JSON.stringify(message)) + 8,
  );
  const tools = [{ description: "search the web", name: "web_search", parameters: { type: "object" } }];
  assert.equal(estimator.estimateTools(tools), estimator.estimateSystemPrompt(JSON.stringify(tools)));
  assert.equal(estimator.estimateTools([]), 0);
  assert.equal(estimator.estimateSystemPrompt(""), 1);
});

test("image data URLs use one fixed vision allowance instead of their base64 length", () => {
  const estimator = new ConservativeTokenEstimator();
  const message = (url: string) => ({
    role: "user",
    content: [
      { type: "text", text: "What is in this image?" },
      { type: "image_url", image_url: { url } },
    ],
  });
  const small = estimator.estimateMessage(message("data:image/png;base64,AAAA") as never);
  const large = estimator.estimateMessage(
    message(`data:image/png;base64,${"A".repeat(300_000)}`) as never,
  );
  assert.equal(large, small, "a 300 KB image costs the same as a tiny image");
  assert.ok(large >= 1_600, `expected the fixed image allowance, got ${large}`);
  assert.ok(large < 2_000, `an image must not be charged as 75k text tokens, got ${large}`);
  const textOnly = estimator.estimateMessage({
    role: "user", content: [{ type: "text", text: "What is in this image?" }],
  } as never);
  assert.ok(large > textOnly, "the image part must still be counted");
});

test("model input estimates sum the system prompt, tools, and every message", () => {
  const estimator = new ConservativeTokenEstimator();
  const history = [{ role: "user", content: "question" }, { role: "assistant", content: "answer" }];
  const tools = [{ description: "search the web", name: "web_search", parameters: { type: "object" } }];
  assert.equal(
    estimateModelInputTokens(estimator, { history, systemPrompt: "system prompt", tools }),
    estimator.estimateSystemPrompt("system prompt")
      + estimator.estimateTools(tools)
      + estimator.estimateMessage(history[0]!)
      + estimator.estimateMessage(history[1]!),
  );
});
