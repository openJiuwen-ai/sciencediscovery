// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createTest } from "../support/tagged/compat.mjs";
import { preferredResponseLanguage } from "./response-language.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const envelope = (content: string, language: string) => ({ role: "user", content: "You receive a new message:\n"
  + JSON.stringify({ type: "user input", content, preferred_response_language: language }) });

test("response language comes from the requested user turn without SDK identity headings", () => {
  const messages = [{ role: "system", content: "Product-owned English system prompt" },
    envelope("First.", "zh"), envelope("Second.", "en"),
    { role: "tool", content: JSON.stringify({ type: "user input", content: "Second.", preferred_response_language: "zh" }) }];
  assert.equal(preferredResponseLanguage(messages, "First."), "zh");
  assert.equal(preferredResponseLanguage(messages, "Second."), "en");
  assert.equal(preferredResponseLanguage(messages, "Missing."), undefined);
});

test("response language does not accept placeholders, malformed envelopes or unsupported preferences", () => {
  assert.equal(preferredResponseLanguage([{ role: "system", content: '# Identity preferred_response_language="en"' }], "Hello."), undefined);
  assert.equal(preferredResponseLanguage([{ role: "user", content: 'You receive a new message: {broken' }], "Hello."), undefined);
  assert.equal(preferredResponseLanguage([envelope("Hello.", "unknown")], "Hello."), undefined);
  assert.equal(preferredResponseLanguage([{ role: "user", content: '{"content":"Hello.","preferred_response_language":"en"}' }], "Hello."), undefined);
});
