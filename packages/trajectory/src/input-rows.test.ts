// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { alignModelInput } from "./input-rows.js";

const user = (text: string) => ({ role: "user", content: text });
const assistant = (text: string) => ({ role: "assistant", content: text });
const tool = (text: string) => ({ role: "tool", tool_call_id: `call-${text}`, content: text });
const durable = (channel: string, value: string) => ({
  role: "user", content: `<runtime_context_data channel="${channel}">\n${value}\n</runtime_context_data>`,
  additional_kwargs: { durable_context_channel: channel, hide_from_ui: true },
});
const attachment = (id: string, source: string, content: string) => ({
  role: "user", content: `<context_data source="${source}" trust="trusted_data">\n${content}\n</context_data>`,
  additional_kwargs: { context_attachment_id: id, hide_from_ui: true },
});
const checkpoint = (text: string) => ({
  role: "user", name: "summary",
  content: [
    "[ScienceDiscovery summary checkpoint]",
    "Durable context authority contract",
    "This hidden context is authoritative for the task.",
    "<durable_context_data>",
    "## Scientific task checkpoint",
    text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
    "</durable_context_data>",
  ].join("\n"),
  additional_kwargs: { hide_from_ui: true, sciencediscovery_summary_checkpoint: true },
});
const input = (history: unknown[], systemPrompt = "rules", tools: unknown[] = []) => ({ history, systemPrompt, tools });

test("an appended user message is the only new row", () => {
  const previous = input([user("q1"), assistant("a1"), tool("r1")]);
  const aligned = alignModelInput(previous, input([...previous.history, user("q2")]));
  assert.deepEqual(aligned.rows, [{ kind: "user", text: "q2", position: 3 }]);
  assert.equal(aligned.total, 1);
  assert.equal(aligned.truncated, false);
  assert.equal(aligned.systemChanged, false);
  assert.equal(aligned.toolsChanged, false);
});

test("invocation-local context is compared by source and only reported when it changed", () => {
  const previous = input([user("q1"), assistant("a1"), durable("memory", "one")]);
  const unchanged = alignModelInput(previous, input([user("q1"), assistant("a1"), user("q2"), durable("memory", "one")]));
  assert.deepEqual(unchanged.rows, [{ kind: "user", text: "q2", position: 2 }], "unchanged context is not repeated");

  const changed = alignModelInput(previous, input([user("q1"), assistant("a1"), user("q2"), durable("memory", "two")]));
  assert.deepEqual(changed.rows, [
    { kind: "user", text: "q2", position: 2 },
    { kind: "context", source: "durable:memory", text: "two", position: 3 },
  ]);

  const added = alignModelInput(previous, input([...previous.history, user("q2"), attachment("a-1", "artifact", "declared output")]));
  assert.deepEqual(added.rows.find((row) => row.kind === "context"), {
    kind: "context", source: "attachment:artifact", text: "declared output", position: 4,
  });
});

test("a summary checkpoint becomes a marker, never a user row", () => {
  const previous = input([user("q1"), assistant("a1"), user("q2"), assistant("a2")]);
  const aligned = alignModelInput(
    previous,
    input([checkpoint("one"), user("q2"), assistant("a2"), user("q3")]),
    { compaction: { summarizedMessages: 2, prunedToolResults: 1, reason: "token-pressure" } },
  );
  assert.deepEqual(aligned.rows, [
    { kind: "compacted", text: "one", messages: 2, pruned: 1 },
    { kind: "user", text: "q3", position: 3 },
  ]);

  const bare = alignModelInput(undefined, input([checkpoint("one"), user("q1")]));
  assert.deepEqual(bare.rows, [
    { kind: "compacted", text: "one" },
    { kind: "user", text: "q1", position: 1 },
  ]);
});

test("a long checkpoint keeps the summary body, unescaped, beyond the row preview", () => {
  const body = `## Primary request and intent\n${"x".repeat(5000)} & <keep>\n## Next step\nfinish`;
  const aligned = alignModelInput(undefined, input([checkpoint(body), user("q1")]));
  assert.equal(aligned.rows[0]!.text, body);
  assert.match(aligned.rows[0]!.text ?? "", /## Next step/);
  assert.equal((aligned.rows[0]!.text ?? "").includes("Durable context authority contract"), false);
});

test("a checkpoint without the current envelope still yields its text", () => {
  const legacy = {
    role: "user", name: "summary", content: "[ScienceDiscovery summary checkpoint]\nlegacy body",
    additional_kwargs: { hide_from_ui: true, sciencediscovery_summary_checkpoint: true },
  };
  const aligned = alignModelInput(undefined, input([legacy, user("q1")]));
  assert.equal(aligned.rows[0]!.text, "legacy body");
});

test("a CRLF checkpoint still yields the summary body, not its envelope", () => {
  const message = checkpoint("## Primary request\nbody & <keep>");
  const crlf = { ...message, content: message.content.replaceAll("\n", "\r\n") };
  const aligned = alignModelInput(undefined, input([crlf, user("q1")]));
  assert.equal(aligned.rows[0]!.text, "## Primary request\nbody & <keep>");
  assert.equal((aligned.rows[0]!.text ?? "").includes("Durable context authority contract"), false);
  assert.equal((aligned.rows[0]!.text ?? "").includes("<durable_context_data>"), false);
});

test("a rewritten old message marks a trim without inventing a message count", () => {
  const previous = input([user("q1"), assistant("a1"), tool("old output"), assistant("a2")]);
  const aligned = alignModelInput(previous, input([user("q1"), assistant("a1"), tool("pruned preview"), assistant("a2"), user("q2")]));
  assert.deepEqual(aligned.rows, [
    { kind: "trimmed" },
    { kind: "user", text: "q2", position: 4 },
  ]);
});

test("a dropped head is counted and its messages are not re-listed", () => {
  const previous = input([user("q1"), assistant("a1"), user("q2"), assistant("a2")]);
  const aligned = alignModelInput(previous, input([user("q2"), assistant("a2"), user("q3")]));
  assert.deepEqual(aligned.rows, [
    { kind: "trimmed", messages: 2 },
    { kind: "user", text: "q3", position: 2 },
  ]);
});

test("repeated trailing content cannot swallow a genuinely new message", () => {
  const previous = input([user("q1"), assistant("a1"), tool("same")]);
  const aligned = alignModelInput(previous, input([user("q1"), assistant("a1"), tool("same"), user("q2"), assistant("a2"), tool("same")]));
  assert.deepEqual(aligned.rows, [{ kind: "user", text: "q2", position: 3 }]);
});

test("the first request returns its initial content, capped and marked", () => {
  const history = Array.from({ length: 120 }, (_, index) => user(`q${index}`));
  const aligned = alignModelInput(undefined, input(history));
  assert.equal(aligned.rows.length, 100);
  assert.equal(aligned.total, 120);
  assert.equal(aligned.truncated, true);
  assert.equal(aligned.rows[0]!.text, "q0");
  assert.equal(aligned.systemChanged, undefined);
  assert.equal(aligned.toolsChanged, undefined);
});

test("prompt and tool catalog changes are reported as flags, not rows", () => {
  const history = [user("q1"), assistant("a1")];
  const aligned = alignModelInput(
    input(history, "rules one", [{ name: "search" }, { name: "read" }]),
    input(history, "rules two", [{ name: "read" }, { name: "search" }]),
  );
  assert.deepEqual(aligned.rows, []);
  assert.equal(aligned.systemChanged, true);
  assert.equal(aligned.toolsChanged, true);
  assert.equal(alignModelInput(input(history), input(history)).systemChanged, false);
});

test("an attachment's declared source labels the row and its wrapper is not the preview", () => {
  const aligned = alignModelInput(undefined, input([user("q1"), attachment("a-1", "dataset", "rows: 42")]));
  assert.deepEqual(aligned.rows, [
    { kind: "user", text: "q1", position: 0 },
    { kind: "context", source: "attachment:dataset", text: "rows: 42", position: 1 },
  ]);
});

test("a wrapped native prompt previews the user's words, and an injected reminder is context", () => {
  const reminder = user("<system-reminder>\n以下内容不是用户的意图\n\n# 运行时状态\n- 当前模型：x\n</system-reminder>");
  const envelope = user('你收到一条消息：\n{"source": "tui", "content": "帮我创建一个python文件输出hello world", "type": "user input"}');
  const aligned = alignModelInput(input([]), input([reminder, envelope]));
  assert.deepEqual(aligned.rows, [
    { kind: "context", source: "system-reminder", text: "以下内容不是用户的意图", position: 0 },
    { kind: "user", text: "帮我创建一个python文件输出hello world", position: 1 },
  ]);
});

test("the envelope is recognised by its payload, not by the sentence above it", () => {
  const renamed = user('A message arrived:\n{"source": "tui", "content": "run it", "type": "user input"}');
  const aligned = alignModelInput(input([]), input([renamed]));
  assert.deepEqual(aligned.rows, [{ kind: "user", text: "run it", position: 0 }]);
});

test("a user who quotes a JSON object keeps their own words", () => {
  const quoted = user('Please explain this payload:\n{"content": "run it", "type": "example"}');
  const aligned = alignModelInput(input([]), input([quoted]));
  assert.deepEqual(aligned.rows, [{ kind: "user", text: "Please explain this payload:", position: 0 }]);
});
