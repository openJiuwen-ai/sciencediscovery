// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { Type } from "typebox";

import { ToolOutputGuard } from "./bounded-output.js";
import { invalidToolArguments } from "./arguments.js";
import { ToolLoopGuard } from "./loop-guard.js";
import { isDeferredTool } from "./tool-visibility.js";
import { redactToolDetails, sanitizeToolDetails, ToolRegistry } from "./registry.js";
import { createToolOutputTools, ToolOutputStore } from "./tool-output-store.js";

const resultMessage = (call: { id: string; name: string }, content: string, output?: { ref: string }) => ({
  role: "tool", name: call.name, tool_call_id: call.id, content,
  ...(output ? { additional_kwargs: { tool_output: output } } : {}),
});

test("rejects duplicate tool names when freezing the run registry", () => {
  const tool = { name: "same", label: "same", description: "same", parameters: Type.Object({}), async execute() { return { content: [], details: {} }; } };
  assert.throws(() => new ToolRegistry([tool, tool], { createResultMessage: resultMessage }), /Duplicate tool name/);
});

test("executor discovery receives the entire tool catalog", () => {
  const tools = Array.from({ length: 64 }, (_, index) => ({
    name: `tool_${index}`, label: "Fixture tool", description: "Fixture tool", parameters: Type.Object({}),
    deferred: index % 2 === 0, async execute() { return { content: [], details: {} }; },
  }));
  const registry = new ToolRegistry(tools, { createResultMessage: resultMessage });
  assert.deepEqual(registry.catalogSpecs().map(({ name, discover }) => [name, discover]),
    tools.map(({ name, deferred }) => [name, deferred ? true : undefined]));
  registry.promoteTools([tools[0]!.name]);
  assert.equal(registry.catalogSpecs().find((spec) => spec.name === tools[0]!.name)?.discover, undefined);
  assert.equal(registry.promptSections("executor").length, 0);
  assert.ok(registry.visibleSpecs().some(tool => tool.name === "tool_search"));
});

test("catalogSpecs defers the shared policy and statically deferred tools", () => {
  const tools = [
    { name: "run_shell", label: "run", description: "run", parameters: Type.Object({}), async execute() { return { content: [], details: {} }; } },
    { name: "wait_for_runner", label: "wait", description: "wait", parameters: Type.Object({}), async execute() { return { content: [], details: {} }; } },
    { name: "read_file", label: "read", description: "read", parameters: Type.Object({}), async execute() { return { content: [], details: {} }; } },
    { name: "task", label: "task", description: "task", parameters: Type.Object({}), async execute() { return { content: [], details: {} }; } },
    { name: "update_plan", label: "plan", description: "plan", parameters: Type.Object({}), async execute() { return { content: [], details: {} }; } },
    { name: "run_npu_job", label: "npu", description: "npu", parameters: Type.Object({}), async execute() { return { content: [], details: {} }; } },
    { name: "timer_create", label: "timer", description: "timer", parameters: Type.Object({}), async execute() { return { content: [], details: {} }; } },
    { name: "create_skill", label: "skill", description: "skill", parameters: Type.Object({}), deferred: true, async execute() { return { content: [], details: {} }; } },
    { name: "mcp__biomed__search", label: "mcp", description: "mcp", parameters: Type.Object({}), deferred: true, async execute() { return { content: [], details: {} }; } },
  ];
  // createToolRegistry applies the policy through its deferTool hook.
  const registry = new ToolRegistry(tools.map((tool) => isDeferredTool(tool) ? { ...tool, deferred: true } : tool),
    { createResultMessage: resultMessage });
  const byName = Object.fromEntries(registry.catalogSpecs().map((spec) => [spec.name, spec.discover]));
  assert.equal(byName.run_shell, undefined);
  assert.equal(byName.wait_for_runner, true);
  assert.equal(byName.read_file, undefined);
  // The system prompt names task, so deferring it would only buy a rejection.
  assert.equal(byName.task, undefined);
  assert.equal(byName.update_plan, undefined);
  assert.equal(byName.run_npu_job, true);
  assert.equal(byName.timer_create, true);
  assert.equal(byName.create_skill, true);
  assert.equal(byName.mcp__biomed__search, true);
});

test("state commits are awaited and fail closed while observers remain isolated", async () => {
  let committed = false;
  const make = (fail: boolean) => new ToolRegistry([{
    name: "echo", label: "echo", description: "echo", parameters: Type.Object({}),
    async execute() { return { content: [{ type: "text" as const, text: "result" }] }; },
  }], {
    async commitResult({ content }) {
      await Promise.resolve();
      assert.equal(content, "result");
      if (fail) throw new Error("state commit failed");
      committed = true;
    },
    onResult() { assert.ok(committed); throw new Error("observer failed"); },
    createResultMessage: resultMessage,
  });
  assert.equal((await make(false).execute({ id: "one", name: "echo", args: {} }, new AbortController().signal)).content, "result");
  await assert.rejects(make(true).execute({ id: "two", name: "echo", args: {} }, new AbortController().signal), /state commit failed/);
});

function failureGuidanceRegistry(note?: string) {
  return new ToolRegistry([
    {
      name: "echo", label: "echo", description: "echo", parameters: Type.Object({}),
      async execute() { return { content: [{ type: "text" as const, text: "ok" }] }; },
    },
    {
      name: "broken", label: "broken", description: "broken", parameters: Type.Object({}),
      async execute(_id, args: Record<string, unknown>) {
        if (args.throw) throw new Error("execution failed");
        return { isError: args.ok !== true, content: [{ type: "text" as const, text: args.ok ? "recovered" : "failed" }] };
      },
    },
    {
      name: "configuration", label: "configuration", description: "configuration", parameters: Type.Object({}),
      async execute() { return { isError: true, content: [{ type: "text" as const, text: "unavailable" }] }; },
    },
  ], { createResultMessage: resultMessage, errorGuidance: note });
}

test("CFG-R17: two failures prompt reflection once; unrelated success does not clear the streak", async () => {
  const note = "Reassess the task and consider configuration(search); other repairs remain valid.";
  const registry = failureGuidanceRegistry(note);
  const signal = new AbortController().signal;
  assert.equal((await registry.execute({ id: "ok", name: "echo", args: {} }, signal)).content, "ok");
  assert.equal((await registry.execute({ id: "bad1", name: "broken", args: {} }, signal)).content, "failed");
  assert.equal((await registry.execute({ id: "read", name: "echo", args: {} }, signal)).content, "ok");
  assert.equal((await registry.execute({ id: "cfg", name: "configuration", args: {} }, signal)).content, "unavailable");
  assert.equal((await registry.execute({ id: "bad2", name: "broken", args: {} }, signal)).content, `failed\n${note}`);
  assert.equal((await registry.execute({ id: "bad3", name: "broken", args: {} }, signal)).content, "failed");
});

test("CFG-R17: recovery resets only that tool's failure streak", async () => {
  const registry = failureGuidanceRegistry("reflection");
  const signal = new AbortController().signal;
  await registry.execute({ id: "one", name: "broken", args: {} }, signal);
  assert.equal((await registry.execute({ id: "recovered", name: "broken", args: { ok: true } }, signal)).content, "recovered");
  assert.equal((await registry.execute({ id: "two", name: "broken", args: {} }, signal)).content, "failed");
  assert.match((await registry.execute({ id: "three", name: "broken", args: { throw: true } }, signal)).content, /execution failed.*\nreflection/u);
});

test("CFG-R17: no guidance without configuration support or for configuration errors", async () => {
  const signal = new AbortController().signal;
  for (const note of [undefined, "reflection"]) {
    const registry = failureGuidanceRegistry(note);
    for (let i = 0; i < 3; i++) assert.equal((await registry.execute({ id: `cfg${i}`, name: "configuration", args: {} }, signal)).content, "unavailable");
    if (!note) for (let i = 0; i < 3; i++) assert.equal((await registry.execute({ id: `bad${i}`, name: "broken", args: {} }, signal)).content, "failed");
  }
});

test("CFG-R17: concurrent failures emit one reminder and new registries do not inherit state", async () => {
  const registry = failureGuidanceRegistry("reflection");
  const signal = new AbortController().signal;
  const results = await Promise.all([0, 1, 2].map(i => registry.execute({ id: `parallel${i}`, name: "broken", args: { value: i } }, signal)));
  assert.equal(results.filter(result => result.content.includes("reflection")).length, 1);
  assert.equal((await failureGuidanceRegistry("reflection").execute({ id: "fresh", name: "broken", args: {} }, signal)).content, "failed");
});

test("CFG-R17: cancellation does not count or emit a configuration reminder", async () => {
  const registry = failureGuidanceRegistry("reflection");
  const aborted = new AbortController(); aborted.abort();
  for (let i = 0; i < 2; i++) assert.equal((await registry.execute({ id: `cancelled${i}`, name: "broken", args: {} }, aborted.signal)).content, "failed");
  assert.equal((await registry.execute({ id: "first", name: "broken", args: {} }, new AbortController().signal)).content, "failed");
});

test("CFG-R17: unknown tool failures do not consume the reminder and augmented results stay bounded", async () => {
  const store = new ToolOutputStore();
  const registry = new ToolRegistry([{
    name: "broken", label: "Broken", description: "Broken", parameters: Type.Object({}),
    async execute() { return { isError: true, bounded: true, content: [{ type: "text" as const, text: "x".repeat(60) }] }; },
  }], { createResultMessage: resultMessage, errorGuidance: "r".repeat(80), outputGuard: new ToolOutputGuard({ sink: store, maxBytes: 100 }) });
  const signal = new AbortController().signal;
  for (let i = 0; i < 2; i++) assert.ok(!(await registry.execute({ id: `unknown${i}`, name: `unknown${i}`, args: {} }, signal)).content.includes("r".repeat(80)));
  assert.equal((await registry.execute({ id: "first", name: "broken", args: {} }, signal)).content, "x".repeat(60));
  assert.match((await registry.execute({ id: "second", name: "broken", args: {} }, signal)).content, /\[bounded tool output\]/u);
});

test("executes tools and creates the canonical result message", async () => {
  const registry = new ToolRegistry([{
    name: "echo", label: "echo", description: "echo", parameters: Type.Object({ value: Type.String() }),
    async execute(_id, params: { value: string }) { return { content: [{ type: "text", text: params.value }], details: {} }; },
  }], { createResultMessage: resultMessage });
  const result = await registry.execute({ id: "1", name: "echo", args: { value: "ok" } }, new AbortController().signal);
  assert.equal(result.content, "ok");
  assert.deepEqual(result.message, { role: "tool", name: "echo", tool_call_id: "1", content: "ok" });
});

test("a failure marked fatal ends the turn instead of becoming a tool result", async () => {
  // The registry is the only place that turns a thrown tool into a result the
  // model reads, and that default is right: one broken tool should not kill the
  // turn. An unanswered authorization is the exception (#1765) — the action
  // never ran, so a model told "denied" keeps working and produces a turn that
  // looks finished while the thing it was asked to do silently did not happen.
  const observed: Array<{ isError: boolean }> = [];
  const fatal = Object.assign(new Error("Permission wait timed out after 1500 ms"), { fatal: true as const });
  const registry = new ToolRegistry([{
    name: "run_shell", label: "Shell", description: "Shell", parameters: Type.Object({}),
    async execute(): Promise<never> { throw fatal; },
  }], {
    createResultMessage: resultMessage,
    onResult: (result) => { observed.push(result); },
  });
  // Propagated, and identical: the caller classifies it by class, so wrapping
  // it here would lose the request the run record has to name.
  await assert.rejects(
    registry.execute({ id: "fatal-shell", name: "run_shell", args: {} }, new AbortController().signal),
    (error: unknown) => error === fatal,
  );
  // And nothing was recorded as a result: an event saying this tool failed
  // would be a second, contradictory account of why the turn stopped.
  assert.deepEqual(observed, []);
});

test("an ordinary tool failure still becomes a result the model can work around", async () => {
  // The guard above must not swallow the default. Same registry, same path,
  // no marker — so the only difference is the marker itself.
  const registry = new ToolRegistry([{
    name: "run_shell", label: "Shell", description: "Shell", parameters: Type.Object({}),
    async execute(): Promise<never> { throw new Error("exit code 1"); },
  }], { createResultMessage: resultMessage });
  const result = await registry.execute({ id: "ordinary-shell", name: "run_shell", args: {} }, new AbortController().signal);
  assert.equal(result.isError, true);
  assert.match(result.content, /exit code 1/);
});

test("tool scheduling is fail-closed and only exact true enables parallel execution", () => {
  const registry = new ToolRegistry([
    {
      name: "read", label: "read", description: "read", parameters: Type.Object({}),
      isConcurrencySafe: () => true,
      async execute() { return { content: [], details: {} }; },
    },
    {
      name: "write", label: "write", description: "write", parameters: Type.Object({}),
      async execute() { return { content: [], details: {} }; },
    },
    {
      name: "broken", label: "broken", description: "broken", parameters: Type.Object({}),
      isConcurrencySafe() { throw new Error("classifier failed"); },
      async execute() { return { content: [], details: {} }; },
    },
  ], { createResultMessage: resultMessage });
  assert.equal(registry.executionMode({ args: {}, id: "1", name: "read" }), "parallel");
  assert.equal(registry.executionMode({ args: {}, id: "2", name: "write" }), "exclusive");
  assert.equal(registry.executionMode({ args: {}, id: "3", name: "broken" }), "exclusive");
  assert.equal(registry.executionMode({ args: {}, id: "4", name: "missing" }), "exclusive");
});

test("returned tool failures keep their result, metadata, and error flag through durable observations", async () => {
  const observed: Array<{ content: string; details?: unknown; isError: boolean }> = [];
  const recorded: Array<{ content: string; details?: unknown; isError: boolean }> = [];
  const content = JSON.stringify({ state: "failed", result: { exitCode: 1, stderr: "RuntimeError: " + "y".repeat(650) } });
  const details = { apiToken: "secret-token", exitCode: 1, stderr: "RuntimeError", stdout: "" };
  const sanitizedDetails = {
    __detailsBoundary: {
      maxArrayItems: 100,
      maxDepth: 8,
      maxObjectKeys: 100,
      maxStringChars: 4096,
      maxTotalStringChars: 64000,
      omittedPayloadFields: true,
      truncated: false,
    },
    apiToken: "[redacted]",
    exitCode: 1,
    stderr: "[omitted]",
    stdout: "[omitted]",
  };
  const registry = new ToolRegistry([{
    name: "run_shell", label: "Shell", description: "Shell", parameters: Type.Object({}),
    async execute() { return { isError: true, content: [{ type: "text", text: content }], details }; },
  }], {
    createResultMessage: resultMessage,
    recordResult: async (result) => { recorded.push(result); },
    onResult: (result) => { observed.push(result); },
  });
  const result = await registry.execute({ id: "failed-shell", name: "run_shell", args: {} }, new AbortController().signal);
  assert.equal(result.isError, true);
  assert.equal(result.content, content);
  assert.deepEqual(result.details, sanitizedDetails);
  assert.equal(result.message.content, content);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.isError, true);
  assert.equal(recorded[0]?.content, content);
  assert.deepEqual(recorded[0]?.details, { apiToken: "[redacted]", exitCode: 1, stderr: "[omitted]", stdout: "[omitted]" });
  assert.equal(observed.length, 1);
  assert.equal(observed[0]?.isError, true);
  assert.equal(observed[0]?.content, content);
  assert.deepEqual(observed[0]?.details, sanitizedDetails);
});

test("durable details redact nested credentials and payloads without the interactive size limits", async () => {
  const recorded: Array<{ details?: unknown }> = [];
  const testCredential = randomUUID();
  const shared = { password: testCredential, label: "shared" };
  const details = {
    token: "root-token",
    // 105 items is over the interactive array cap and the single 5 000
    // character string is over the interactive string cap: an audit record
    // that fits its own total budget keeps both whole.
    records: Array.from({ length: 105 }, () => ({ metadata: "x".repeat(2_000), nested: [shared] })),
    note: "n".repeat(5_000),
    tail: { authorization: "header-secret", body: "private-payload" },
    left: shared, right: shared,
  };
  const cyclic: Record<string, unknown> = { details };
  cyclic.self = cyclic;
  const registry = new ToolRegistry([{
    name: "audit", label: "Audit", description: "Audit", parameters: Type.Object({}),
    async execute() { return { content: [{ type: "text", text: "done" }], details: cyclic }; },
  }], {
    createResultMessage: resultMessage,
    recordResult: async (result) => { recorded.push(result); },
  });
  const result = await registry.execute({ id: "audit", name: "audit", args: {} }, new AbortController().signal);
  const audit = recorded[0]?.details as {
    __auditBoundary: { marker: string; truncated: boolean };
    self: string;
    details: typeof details;
  };
  assert.equal(audit.self, "[circular]");
  assert.equal(audit.details.records.length, 105);
  assert.equal(audit.details.records[104]?.metadata.length, 2_000);
  assert.equal(audit.details.note.length, 5_000);
  assert.equal(audit.details.records[104]?.nested[0]?.password, "[redacted]");
  assert.deepEqual(audit.details.tail, { authorization: "[redacted]", body: "[omitted]" });
  assert.equal(audit.details.left.password, "[redacted]");
  assert.equal(audit.details.left.label, "shared");
  assert.equal(Object.keys(audit.details.left).length, 2);
  assert.deepEqual(audit.details.right, audit.details.left);
  assert.doesNotMatch(JSON.stringify(audit), /root-token|header-secret|private-payload/);
  assert.equal(JSON.stringify(audit).includes(testCredential), false);
  assert.equal(details.token, "root-token");
  assert.equal(shared.password, testCredential);
  assert.equal(cyclic.self, cyclic);
  // The only cut here is the cycle marker; a record under budget never says
  // the recorder truncated it.
  assert.equal(audit.__auditBoundary.truncated, true);
  assert.equal(audit.__auditBoundary.marker, "[audit-details truncated]");
  assert.equal((result.details as { __detailsBoundary: { truncated: boolean } }).__detailsBoundary.truncated, true);
});

test("a wide audit record stops at the total budget with an explicit truncation marker", async () => {
  const recorded: Array<{ details?: unknown }> = [];
  const testCredential = randomUUID();
  const shared = { password: testCredential, label: "shared" };
  const details = {
    token: "root-token",
    // The same shape the Issue names: wide rather than deep. 105 records of
    // 5 000 characters is 525 kB, which is what used to reach the durable
    // trajectory and the version recorder whole.
    records: Array.from({ length: 105 }, () => ({ metadata: "x".repeat(5_000), nested: [shared] })),
    tail: { authorization: "header-secret", body: "private-payload" },
  };
  const snapshot = JSON.stringify(details);
  const registry = new ToolRegistry([{
    name: "audit", label: "Audit", description: "Audit", parameters: Type.Object({}),
    async execute() { return { content: [{ type: "text", text: "done" }], details }; },
  }], {
    createResultMessage: resultMessage,
    recordResult: async (result) => { recorded.push(result); },
  });
  const result = await registry.execute({ id: "audit", name: "audit", args: {} }, new AbortController().signal);
  const audit = recorded[0]?.details as {
    __auditBoundary: { marker: string; maxDepth: number; maxTotalChars: number; truncated: boolean };
    records: Array<{ metadata: string; nested: Array<typeof shared> }>;
    tail: typeof details.tail;
    token: string;
  };
  const serialized = JSON.stringify(audit);
  assert.equal(result.isError, false);
  // Bounded: the record is far smaller than the 527 055 characters it used to
  // duplicate, and still larger than the interactive 64 000-character budget
  // because the audit copy keeps whole strings.
  assert.ok(serialized.length < 300_000, `audit record was ${serialized.length} characters`);
  assert.equal(audit.__auditBoundary.truncated, true);
  assert.equal(audit.__auditBoundary.marker, "[audit-details truncated]");
  assert.equal(audit.__auditBoundary.maxDepth, 128);
  assert.ok(audit.__auditBoundary.maxTotalChars > 64_000);
  assert.match(serialized, /items omitted: \[audit-details truncated\]/u);
  // The cut spends the budget on the payload, not on its reader: the metadata
  // after the wide array is still there, still redacted.
  assert.deepEqual(audit.tail, { authorization: "[redacted]", body: "[omitted]" });
  // The cut is a budget cut, not a security one: redaction still happened in
  // the part that was kept.
  const kept = audit.records.filter((record) => typeof record === "object");
  assert.ok(kept.length > 0 && kept.length < 105, `kept ${kept.length} records`);
  assert.equal(kept[0]?.nested[0]?.password, "[redacted]");
  assert.equal(kept[0]?.nested[0]?.label, "shared");
  assert.doesNotMatch(serialized, /root-token|header-secret|private-payload/u);
  assert.equal(serialized.includes(testCredential), false);
  // The tool's own result object is never mutated by the audit copy.
  assert.equal(JSON.stringify(details), snapshot);
});

test("a wide container of short values is still bounded by the total budget", () => {
  const values = Array.from({ length: 100_000 }, (_, index) => index);
  const keys = Object.fromEntries(Array.from({ length: 20_000 }, (_, index) => [`key${index}`, index]));
  for (const details of [{ values }, { keys }, { rows: Array.from({ length: 20_000 }, () => ({ ok: true })) }]) {
    const audit = redactToolDetails(details) as { __auditBoundary: { truncated: boolean } };
    assert.equal(audit.__auditBoundary.truncated, true);
    assert.ok(JSON.stringify(audit).length < 300_000, "an entry cost is charged for keys and values");
  }
});

test("values that serialize to strings are charged to the audit budget too", () => {
  for (const details of [
    { dates: Array.from({ length: 200_000 }, () => new Date(0)) },
    { count: 10n ** 1_000_000n },
  ]) {
    const audit = redactToolDetails(details) as Record<string, unknown> & { __auditBoundary: { truncated: boolean } };
    assert.equal(audit.__auditBoundary.truncated, true);
    assert.ok(JSON.stringify(audit).length < 300_000, "a date and a bigint are not the way around the budget");
  }
});

test("pathologically deep tool details remain recordable without failing the turn", async () => {
  const recorded: string[] = [];
  let nested: unknown = { token: "deep-secret" };
  for (let index = 0; index < 5_000; index += 1) nested = index % 2 ? { next: nested } : [nested];
  const registry = new ToolRegistry([{
    name: "deep", label: "Deep", description: "Deep", parameters: Type.Object({}),
    async execute() { return { content: [{ type: "text", text: "done" }], details: { nested, token: "root-secret", safe: "retained" } }; },
  }], {
    createResultMessage: resultMessage,
    recordResult: async (result) => { recorded.push(JSON.stringify(result.details)); },
  });
  const result = await registry.execute({ id: "deep", name: "deep", args: {} }, new AbortController().signal);
  assert.equal(result.isError, false);
  assert.equal(result.content, "done");
  assert.equal(recorded.length, 1);
  assert.match(recorded[0]!, /\[max-depth\]/);
  assert.match(recorded[0]!, /"safe":"retained"/);
  assert.match(recorded[0]!, /"token":"\[redacted\]"/);
  assert.doesNotMatch(recorded[0]!, /deep-secret|root-secret/);
});

test("audit redaction preserves deep and wide metadata and normalizes non-JSON values", () => {
  let nested: Record<string, unknown> = { token: "deep-secret", safe: "leaf" };
  for (let index = 0; index < 12; index += 1) nested = { next: nested };
  const wide = Object.fromEntries(Array.from({ length: 105 }, (_, index) => [`key${index}`, index]));
  const ref = { pool: "data", digest: `sha256:${"a".repeat(64)}`, size: 1, mediaType: "text/plain" };
  const result = redactToolDetails({ nested, wide, ref, date: new Date("2026-01-01Z"), invalid: new Date(NaN),
    count: 42n, bytes: new Uint8Array(3), error: new Error("safe failure"), absent: undefined }) as Record<string, unknown>;
  let leaf = result.nested as Record<string, unknown>;
  for (let index = 0; index < 12; index += 1) leaf = leaf.next as Record<string, unknown>;
  assert.deepEqual(leaf, { token: "[redacted]", safe: "leaf" });
  assert.deepEqual(result.wide, wide);
  assert.deepEqual(result.ref, ref);
  assert.equal(result.date, "2026-01-01T00:00:00.000Z");
  assert.equal(result.invalid, null);
  assert.equal(result.count, "42");
  assert.equal(result.bytes, "[binary:3]");
  assert.deepEqual(result.error, { name: "Error", message: "safe failure" });
  assert.equal(Object.hasOwn(result, "absent"), false);
});

test("error-looking output is successful unless the tool marks it as a failure", async () => {
  for (const isError of [undefined, false]) {
    const registry = new ToolRegistry([{
      name: "echo", label: "echo", description: "echo", parameters: Type.Object({}),
      async execute() { return { isError, content: [{ type: "text", text: "RuntimeError: timeout" }], details: {} }; },
    }], { createResultMessage: resultMessage });
    const result = await registry.execute({ id: "echo", name: "echo", args: {} }, new AbortController().signal);
    assert.equal(result.isError, false);
    assert.equal(result.content, "RuntimeError: timeout");
  }
});

test("result observations retain model-declared order across concurrent completion", async () => {
  const observed: Array<{ name: string; sequence: number }> = [];
  const registry = new ToolRegistry([
    {
      name: "slow", label: "slow", description: "slow", parameters: Type.Object({}),
      async execute() {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { content: [{ type: "text" as const, text: "slow" }], details: {} };
      },
    },
    {
      name: "fast", label: "fast", description: "fast", parameters: Type.Object({}),
      async execute() { return { content: [{ type: "text" as const, text: "fast" }], details: {} }; },
    },
  ], {
    createResultMessage: (call, content) => ({ role: "tool", name: call.name, content }),
    onResult: ({ call, sequence }) => observed.push({ name: call.name, sequence }),
  });
  await Promise.all([
    registry.execute({ args: {}, id: "1", name: "slow" }, new AbortController().signal),
    registry.execute({ args: {}, id: "2", name: "fast" }, new AbortController().signal),
  ]);
  assert.deepEqual(observed.sort((left, right) => left.sequence - right.sequence), [
    { name: "slow", sequence: 1 },
    { name: "fast", sequence: 2 },
  ]);
});

test("batch policies supersede earlier calls without executing them", async () => {
  const executed: string[] = [];
  const registry = new ToolRegistry([{
    name: "replace", label: "replace", description: "replace", parameters: Type.Object({ value: Type.String() }),
    async execute(id) {
      executed.push(id);
      return { content: [{ type: "text" as const, text: id }], details: {} };
    },
  }], {
    batchPolicies: [{
      id: "replace.last-declared",
      decide(calls) {
        const matching = calls.filter((call) => call.name === "replace");
        const winner = matching.at(-1);
        return winner
          ? matching.slice(0, -1).map((call) => ({ byCallId: winner.id, callId: call.id, kind: "supersede" as const }))
          : [];
      },
    }],
    createResultMessage: resultMessage,
  });
  const calls = [
    { args: { value: "old" }, id: "first", name: "replace" },
    { args: {}, id: "echo", name: "missing" },
    { args: { value: "new" }, id: "last", name: "replace" },
  ];
  const batch = registry.prepareBatch(calls);
  const signal = new AbortController().signal;
  const results = await Promise.all(calls.map((call) => batch.execute(call, signal)));
  assert.deepEqual(executed, ["last"]);
  assert.deepEqual(JSON.parse(results[0]!.content), {
    ok: true,
    superseded: true,
    supersededBy: "last",
  });
  assert.deepEqual(results[0]?.details, {
    ok: true,
    superseded: true,
    supersededBy: "last",
  });
  assert.equal(results[1]?.isError, true);
  assert.deepEqual(results[1]?.details, {
    ok: false,
    error: {
      code: "UNKNOWN_TOOL",
      message: "Unknown tool: missing",
      retryable: false,
    },
  });
  assert.equal(results[2]?.content, "last");
});

test("dynamic availability hides and blocks tools without changing handlers", async () => {
  let active = false;
  const registry = new ToolRegistry([{
    name: "execute", label: "execute", description: "execute", parameters: Type.Object({}),
    async execute() { return { content: [{ type: "text" as const, text: "done" }], details: {} }; },
  }], {
    createResultMessage: resultMessage,
    isAvailable: () => active,
  });
  assert.deepEqual(registry.visibleSpecs(), []);
  const blocked = await registry.execute({ args: {}, id: "1", name: "execute" }, new AbortController().signal);
  assert.equal(blocked.isError, true);
  assert.match(blocked.content, /not available under the current run capability policy/u);
  assert.deepEqual(blocked.details, {
    ok: false,
    error: {
      code: "TOOL_UNAVAILABLE",
      message: "Error: Tool 'execute' is not available under the current run capability policy.",
      retryable: true,
    },
  });
  active = true;
  assert.deepEqual(registry.visibleSpecs().map((spec) => spec.name), ["execute"]);
  assert.equal((await registry.execute({ args: {}, id: "2", name: "execute" }, new AbortController().signal)).content, "done");
});

test("deferred tool search results are traceable without exposing tool payloads", async () => {
  const observed: Array<{ content: string; details?: unknown; isError: boolean }> = [];
  const recorded: Array<{ content: string; details?: unknown; isError: boolean }> = [];
  const registry = new ToolRegistry([{
    deferred: true,
    name: "mcp__papers__search",
    label: "Search papers",
    description: "Search scientific papers",
    parameters: Type.Object({ query: Type.String() }),
    async execute() { return { content: [{ type: "text", text: "paper" }], details: { ok: true } }; },
  }], {
    createResultMessage: resultMessage,
    recordResult: async (result) => { recorded.push(result); },
    onResult: (result) => { observed.push(result); },
  });
  const result = await registry.execute({
    args: { query: "papers" },
    id: "search",
    name: "tool_search",
  }, new AbortController().signal);
  assert.equal(result.isError, false);
  assert.match(result.content, /mcp__papers__search/u);
  const details = result.details as { catalogHash: string; matchedToolNames: string[]; ok: true; promotedToolNames: string[]; query: string };
  assert.match(details.catalogHash, /^[0-9a-f]{16}$/u);
  assert.deepEqual({ ...details, catalogHash: "<hash>" }, {
    catalogHash: "<hash>",
    matchedToolNames: ["mcp__papers__search"],
    ok: true,
    promotedToolNames: ["mcp__papers__search"],
    query: "papers",
  });
  for (const results of [recorded, observed]) {
    assert.equal(results.length, 1);
    assert.equal(results[0]?.isError, false);
    assert.deepEqual(results[0]?.details, result.details);
  }
});

test("loop guard warning and stop decisions keep structured details", async () => {
  let executed = 0;
  const registry = new ToolRegistry([{
    name: "echo", label: "echo", description: "echo", parameters: Type.Object({ value: Type.String() }),
    async execute() {
      executed += 1;
      return { content: [{ type: "text", text: "ok" }], details: { ok: true } };
    },
  }], {
    createResultMessage: resultMessage,
    loopGuard: new ToolLoopGuard(2, 3),
  });
  assert.equal((await registry.execute({ args: { value: "same" }, id: "1", name: "echo" }, new AbortController().signal)).content, "ok");
  const warning = await registry.execute({ args: { value: "same" }, id: "2", name: "echo" }, new AbortController().signal);
  assert.equal(warning.isError, false);
  assert.equal((warning.details as { warning?: { code?: string } }).warning?.code, "REPEATED_TOOL_CALL");
  const stopped = await registry.execute({ args: { value: "same" }, id: "3", name: "echo" }, new AbortController().signal);
  assert.equal(stopped.isError, true);
  assert.equal((stopped.details as { error?: { code?: string } }).error?.code, "TOOL_LOOP_DETECTED");
  assert.equal(executed, 1);
});

test("tool details sanitizer truncates nested, cyclic, and oversized structures", () => {
  let nested: Record<string, unknown> = { leaf: "ok" };
  for (let index = 0; index < 9; index += 1) nested = { next: nested };
  const depthLimited = sanitizeToolDetails(nested) as Record<string, unknown>;
  let cursor: unknown = depthLimited;
  for (let index = 0; index < 8; index += 1) cursor = (cursor as Record<string, unknown>).next;
  assert.equal(cursor, "[max-depth]");
  assert.equal((depthLimited.__detailsBoundary as { truncated?: boolean }).truncated, true);

  const cyclic: Record<string, unknown> = { name: "root" };
  cyclic.self = cyclic;
  const cycleLimited = sanitizeToolDetails(cyclic) as Record<string, unknown>;
  assert.equal(cycleLimited.self, "[circular]");
  assert.equal((cycleLimited.__detailsBoundary as { truncated?: boolean }).truncated, true);
});

test("tool details sanitizer enforces key and array budgets", () => {
  const arrayLimited = sanitizeToolDetails({ values: Array.from({ length: 105 }, (_, index) => index) }) as { values: unknown[]; __detailsBoundary: { truncated: boolean } };
  assert.equal(arrayLimited.values.length, 101);
  assert.equal(arrayLimited.values.at(-1), "[5 items omitted]");
  assert.equal(arrayLimited.__detailsBoundary.truncated, true);

  const wide = Object.fromEntries(Array.from({ length: 105 }, (_, index) => [`key${index}`, index]));
  const keyLimited = sanitizeToolDetails(wide) as Record<string, unknown>;
  assert.equal(keyLimited.key0, 0);
  assert.equal(keyLimited.key99, 99);
  assert.equal("key100" in keyLimited, false);
  assert.equal(keyLimited.__omittedKeys, 5);
  assert.equal((keyLimited.__detailsBoundary as { truncated?: boolean }).truncated, true);
});

test("tool details sanitizer wraps non-object roots when boundaries apply", () => {
  const sanitized = sanitizeToolDetails("x".repeat(5_000)) as { value: string; __detailsBoundary: { truncated: boolean } };
  assert.match(sanitized.value, /^x+\[truncated\]$/u);
  assert.ok(sanitized.value.length < 5_000);
  assert.equal(sanitized.__detailsBoundary.truncated, true);
});

test("tool details sanitizer does not treat shared references as circular", () => {
  const shared = ["same"];
  const sanitized = sanitizeToolDetails({ left: shared, right: shared }) as Record<string, unknown>;
  assert.deepEqual(sanitized, { left: ["same"], right: ["same"] });
});

test("tool details sanitizer preserves CAS references atomically under detail pressure", () => {
  for (const pool of ["data", "agent-state"]) {
    const ref = { pool, digest: `sha256:${"a".repeat(64)}`, size: 123, mediaType: "application/json" };
    assert.deepEqual((sanitizeToolDetails({ ref }) as { ref: unknown }).ref, ref);
    const saturated = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`field${index}`, "x".repeat(4_000)]));
    const result = sanitizeToolDetails({ ...saturated, ref }) as { ref: unknown };
    assert.equal(result.ref, "[reference omitted: detail budget]");
    assert.doesNotMatch(JSON.stringify(result), /"digest":"\[truncated\]"/);
  }
});

test("every result crosses the output bound before it becomes a history message", async () => {
  const store = new ToolOutputStore();
  const observed: string[] = [];
  const registry = new ToolRegistry([
    {
      // Stands in for an MCP tool: no bound of its own, arbitrary size.
      name: "mcp__pubmed__search", label: "search", description: "search", parameters: Type.Object({}),
      async execute() { return { content: [{ type: "text" as const, text: "hit\n".repeat(200_000) }], details: {} }; },
    },
    {
      name: "read_file", label: "read", description: "read", parameters: Type.Object({}),
      async execute() { return { bounded: true, content: [{ type: "text" as const, text: "page body" }], details: {} }; },
    },
  ], {
    createResultMessage: resultMessage,
    onResult: ({ content }) => observed.push(content),
    outputGuard: new ToolOutputGuard({ sink: store }),
  });

  const oversized = await registry.execute({ args: {}, id: "1", name: "mcp__pubmed__search" }, new AbortController().signal);
  assert.ok(Buffer.byteLength(oversized.content, "utf8") < 60 * 1_024, "the result entering history is bounded");
  assert.match(oversized.content, /\[bounded tool output] mcp__pubmed__search produced 200000 lines/);
  assert.equal(oversized.message.content, oversized.content, "the history message carries the bounded text");
  assert.match(String(oversized.message.additional_kwargs?.tool_output?.ref), /^tool-output-/u);
  assert.deepEqual(observed, [oversized.content], "observers see the bounded text, not the original");

  const ref = /ref "(tool-output-[0-9a-f]{16})"/.exec(oversized.content)?.[1];
  assert.ok(ref);
  assert.equal((await store.read(ref)).totalLines, 200_000, "the full result stays readable behind the ref");

  const selfBounded = await registry.execute({ args: {}, id: "2", name: "read_file" }, new AbortController().signal);
  assert.equal(selfBounded.content, "page body", "a tool that paginates itself keeps its own formatting");
});

test("stored tool output promotes its reader only when needed and preserves paging", async () => {
  const store = new ToolOutputStore();
  const registry = new ToolRegistry([
    { name: "produce", label: "Produce", description: "Produce", parameters: Type.Object({ large: Type.Boolean() }),
      async execute(_id, args: { large: boolean }) { return { content: [{ type: "text" as const, text: args.large ? "hit\n".repeat(100) : "small" }] }; } },
    ...createToolOutputTools(store).map(tool => ({ ...tool, deferred: true })),
  ], { createResultMessage: resultMessage, outputGuard: new ToolOutputGuard({ sink: store, maxBytes: 100 }) });
  const signal = new AbortController().signal;
  assert.ok(!registry.visibleSpecs().some(tool => tool.name === "read_tool_output"));
  await registry.execute({ id: "small", name: "produce", args: { large: false } }, signal);
  assert.ok(!registry.visibleSpecs().some(tool => tool.name === "read_tool_output"));
  const large = await registry.execute({ id: "large", name: "produce", args: { large: true } }, signal);
  const ref = large.message.additional_kwargs?.tool_output?.ref;
  assert.ok(ref);
  assert.ok(registry.visibleSpecs().some(tool => tool.name === "read_tool_output"));
  const page = await registry.execute({ id: "page", name: "read_tool_output", args: { ref, offset: 1, limit: 2 } }, signal);
  assert.equal(page.isError, false);
  assert.match(page.content, /hit/);
});

test("unavailable deferred tools are absent from discovery", async () => {
  let active = false;
  const registry = new ToolRegistry([{
    deferred: true,
    name: "remote", label: "remote", description: "remote", parameters: Type.Object({}),
    async execute() { return { content: [], details: {} }; },
  }], { createResultMessage: resultMessage, isAvailable: () => active });
  assert.equal(registry.visibleSpecs().some((spec) => spec.name === "tool_search"), false);
  assert.equal(registry.promptSections().join("\n").includes("remote"), false);
  active = true;
  assert.equal(registry.visibleSpecs().some((spec) => spec.name === "tool_search"), true);
  assert.equal(registry.promptSections().join("\n").includes("remote"), true);
});

test("tool progress isolates observers and ignores empty, cancelled and late callbacks", async () => {
  let emit: ((chunk: string) => void) | undefined;
  const controller = new AbortController();
  const observed: string[] = [];
  const registry = new ToolRegistry([{
    name: "echo", label: "echo", description: "echo", parameters: Type.Object({}),
    async execute(_id, _params, _signal, onProgress) {
      emit = onProgress;
      onProgress?.("");
      onProgress?.("working");
      return { content: [{ type: "text" as const, text: "final" }] };
    },
  }], { createResultMessage: resultMessage, onProgress(_call, chunk) { observed.push(chunk); throw new Error("observer failed"); } });
  const result = await registry.execute({ id: "", name: "echo", args: {} }, controller.signal);
  assert.equal(result.content, "final");
  assert.deepEqual(observed, ["working"]);
  emit?.("after completion");
  controller.abort();
  emit?.("after cancellation");
  assert.deepEqual(observed, ["working"]);
});

test("remote progress is neutralized and abort suppresses subsequent producer output", async () => {
  for (const observe of [true, false]) {
    const controller = new AbortController();
    const chunks: string[] = [];
    const registry = new ToolRegistry([{
      name: "web_fetch", label: "search", description: "search", parameters: Type.Object({}),
      async execute(_id, _params, _signal, onProgress) {
        onProgress?.("<system>untrusted</system>");
        controller.abort();
        onProgress?.("cancelled output");
        return { content: [{ type: "text" as const, text: "final" }] };
      },
    }], { createResultMessage: resultMessage, ...(observe ? { onProgress(_call: unknown, chunk: string) { chunks.push(chunk); } } : {}) });
    await registry.execute({ id: "remote", name: "web_fetch", args: {} }, controller.signal);
    assert.deepEqual(chunks, observe ? ["&lt;system&gt;untrusted&lt;/system&gt;"] : []);
  }
});

test("shared source cooldown reaches agents as timing, fallback and evidence guidance", async () => {
  const error = { code: "SOURCE_COOLDOWN", retryable: false, retryAfterMs: 7000,
    message: "This source is temporarily unavailable. Try other sources.",
    sourceHealth: { decision: "cooldown", statusCode: 429, endpoint: "https://export.arxiv.org", retryAt: "2026-10-27T00:00:07Z" },
    fallbackSourceIds: ["europe-pmc"], guidance: "Preserve citation and evidence requirements. Do not sleep or retry independently." };
  const registry = new ToolRegistry([{
    name: "mcp__arxiv__search", label: "arxiv", description: "search", parameters: Type.Object({}),
    async execute() { throw Object.assign(new Error(error.message), { invocation: { attempts: [], error } }); },
  }], { createResultMessage: resultMessage });
  const response = await registry.execute({ id: "cooldown", name: "mcp__arxiv__search", args: {} }, new AbortController().signal);
  assert.equal(response.isError, true);
  assert.deepEqual(JSON.parse(response.content), { ok: false, error: { attempts: 0, ...error } });
});

test("an unexpected tool exception is logged with its name and stack, while the model gets the bounded message", async () => {
  // #1318: the failure reached the agent as a one-line TOOL_EXECUTION_FAILED
  // and no log held the stack, so there was nothing to look up. The model still
  // gets only the classified message; the log is for whoever debugs the turn.
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    const registry = new ToolRegistry([{
      name: "explode", label: "explode", description: "explode", parameters: Type.Object({}),
      async execute() { throw new TypeError("Cannot read properties of undefined (reading 'kind')"); },
    }], { createResultMessage: resultMessage });
    const result = await registry.execute({ id: "boom", name: "explode", args: {} }, new AbortController().signal);

    assert.equal(result.isError, true);
    const details = JSON.parse(result.content) as { error: { code: string; message: string; retryable: boolean } };
    assert.equal(details.error.code, "TOOL_EXECUTION_FAILED");
    assert.equal(details.error.message, "Cannot read properties of undefined (reading 'kind')");
    assert.equal(details.error.retryable, false);

    const log = lines.join("\n");
    assert.match(log, /\[tool\] explode threw TypeError/);
    assert.match(log, /registry\.test\.ts/);
  } finally {
    console.error = original;
  }
});

test("a payload sibling no longer erases the metadata that follows it (#1893)", () => {
  // 437 steps whose string leaves total far more than the 64k budget, with the
  // causal summary as the LAST sibling — the shape reported in #1893, where 11
  // of 19 persisted task results lost id/status/stopReason this way.
  const steps = Array.from({ length: 437 }, (_, index) => ({
    kind: index % 2 === 0 ? "tool" : "message",
    detail: `${index}:${"d".repeat(900)}`,
  }));
  const summary = {
    id: "child-1",
    status: "completed",
    stopReason: "timed_out",
    subagent_status: "completed",
    subagent_stop_reason: "wall_clock",
    turnCount: 3,
  };
  const sanitized = sanitizeToolDetails({ subagent: { steps }, summary }) as {
    subagent: { steps: unknown[] };
    summary: Record<string, unknown>;
    __detailsBoundary: { truncated: boolean };
  };

  assert.equal(sanitized.__detailsBoundary.truncated, true);
  // The metadata survives intact rather than being relabelled field by field.
  assert.deepEqual(sanitized.summary, summary);
  // And the walk stops at the budget instead of truncating every later leaf.
  const tail = sanitized.subagent.steps.at(-1) as string;
  assert.match(tail, /items omitted/u);
  assert.ok(!sanitized.subagent.steps.some((step) => JSON.stringify(step) === '{"kind":"[truncated]"}'));
});

test("a cut names an omitted content-addressed reference instead of dropping it", () => {
  const ref = { pool: "data", digest: `sha256:${"a".repeat(64)}`, size: 10, mediaType: "text/plain" };
  // One sibling spends the budget on its own, so the reference that follows it
  // is never visited. It must still be named: a split reference has an invalid
  // digest and cannot be dereferenced at all.
  // 40 siblings of 4,000 characters spend the 64,000 budget several times over,
  // so the walk stops before `late` is ever visited.
  const saturated = Object.fromEntries(
    Array.from({ length: 40 }, (_, index) => [`field${index}`, "x".repeat(4_000)]),
  );
  const sanitized = sanitizeToolDetails({ ...saturated, late: ref }) as Record<string, unknown>;
  assert.equal(sanitized.late, "[reference omitted: detail budget]");
  assert.ok(typeof sanitized.__omittedKeys === "number");
});

test("tool_search succeeds when the run has no deferred catalog", async () => {
  // After prompt-named tools stayed eager, a minimal registry can have nothing
  // deferred. Host bridges still expose tool_search; calling it must not read
  // as Unknown tool, and select: must recognise already-visible names.
  const echo = {
    name: "echo", label: "Echo", description: "Echo", parameters: Type.Object({}),
    async execute() { return { content: [{ type: "text" as const, text: "ok" }] }; },
  };
  const registry = new ToolRegistry([echo], { createResultMessage: resultMessage });
  const signal = new AbortController().signal;
  assert.equal(registry.visibleSpecs().some((tool) => tool.name === "tool_search"), false);
  const miss = await registry.execute({ id: "miss", name: "tool_search", args: { query: "select:missing" } }, signal);
  assert.equal(miss.isError, false, miss.content);
  assert.match(miss.content, /No tools found|already visible/i);
  const visible = await registry.execute({ id: "vis", name: "tool_search", args: { query: "select:echo" } }, signal);
  assert.equal(visible.isError, false, visible.content);
  assert.match(visible.content, /alreadyVisibleToolNames|"echo"/);
});

test("executor-owned discovery is isolated per registry and never grants a local execution handler", async () => {
  const a = new ToolRegistry([], { createResultMessage: resultMessage });
  const b = new ToolRegistry([], { createResultMessage: resultMessage });
  const spec = { name: "cron", description: "schedule jobs", parameters: { type: "object" } };
  a.discoverExternalTools([spec]); b.discoverExternalTools([spec]);
  const signal = new AbortController().signal;
  assert.deepEqual(a.visibleSpecs().map(t => t.name), ["tool_search"]);
  const result = await a.execute({ id: "find", name: "tool_search", args: { query: "select:cron" } }, signal);
  assert.equal(result.isError, false);
  a.discoverExternalTools([spec]);
  assert.ok(a.visibleSpecs().some(t => t.name === "cron"));
  assert.ok(!b.visibleSpecs().some(t => t.name === "cron"));
  assert.equal((await a.execute({ id: "call", name: "cron", args: {} }, signal)).isError, true);
});

test("failed discovery gives bounded recovery guidance without exposing unavailable tools", async () => {
  const make = (name: string, description: string) => ({ name, description, label: name, deferred: true,
    parameters: Type.Object({ query: Type.String() }),
    async execute() { return { content: [{ type: "text" as const, text: "found paper" }] }; },
  });
  const registry = new ToolRegistry([
    make("mcp__pubmed__search", "Search biomedical literature."),
    make("mcp__private__search", "Search confidential literature."),
  ], { createResultMessage: resultMessage, isAvailable: tool => tool.name !== "mcp__private__search" });
  const signal = new AbortController().signal;
  const miss = await registry.execute({ id: "miss", name: "tool_search", args: { query: "select:missing_connector" } }, signal);
  assert.equal(miss.isError, false, "An empty catalog result is not an execution failure");
  assert.match(miss.content, /do not keep broadening or rephrasing/);
  assert.match(miss.content, /already visible tools do not need discovery/);
  assert.doesNotMatch(miss.content, /mcp__private__search/);
  assert.equal(registry.visibleSpecs().some(tool => tool.name === "mcp__pubmed__search"), false);
  const hidden = await registry.execute({ id: "private", name: "tool_search", args: { query: "select:mcp__private__search" } }, signal);
  assert.match(hidden.content, /No tools found/);
  assert.equal(registry.visibleSpecs().some(tool => tool.name === "mcp__private__search"), false);
  const found = await registry.execute({ id: "find", name: "tool_search", args: { query: "literature PubMed search" } }, signal);
  const schemas: Array<{ name: string }> = JSON.parse(found.content);
  assert.deepEqual(schemas.map(tool => tool.name), ["mcp__pubmed__search"]);
  const called = await registry.execute({ id: "call", name: "mcp__pubmed__search", args: { query: "protein" } }, signal);
  assert.equal(called.isError, false);
  assert.equal(called.content, "found paper");
});

test("promoted tools leave the pending catalog and routing no longer requests rediscovery", async () => {
  const registry = new ToolRegistry([{
    name: "mcp__pubmed__search", label: "PubMed", description: "Search biomedical literature", deferred: true,
    parameters: Type.Object({}), routing: { mode: "prefer", keywords: ["PubMed"], priority: 1 },
    async execute() { return { content: [] }; },
  }], { createResultMessage: resultMessage });
  const before = registry.promptSections().join("\n");
  assert.match(before, /<available-deferred-tools>/);
  assert.match(before, /tool_search/);
  await registry.execute({ id: "find", name: "tool_search", args: { query: "select:mcp__pubmed__search" } }, new AbortController().signal);
  const after = registry.promptSections().join("\n");
  assert.doesNotMatch(after, /<available-deferred-tools>|tool_search/);
  assert.match(after, /prefer the `mcp__pubmed__search` tool/);
  assert.ok(registry.visibleSpecs().some(tool => tool.name === "mcp__pubmed__search"));
  assert.ok(registry.deferredNames().has("mcp__pubmed__search"), "Classification is retained for executor schema filtering");
});

test("executor promptSections only require tool_search for tools actually deferred by the executor", () => {
  const mountedMcp = {
    name: "mcp__pubmed__search", label: "PubMed", description: "Search biomedical literature", deferred: true,
    parameters: Type.Object({}), routing: { mode: "prefer" as const, keywords: ["PubMed"], priority: 2 },
    async execute() { return { content: [] }; },
  };
  const deferredBuiltin = {
    name: "timer_create", label: "Timer", description: "Create a reminder", deferred: true,
    parameters: Type.Object({}), routing: { mode: "prefer" as const, keywords: ["reminder"], priority: 1 },
    async execute() { return { content: [] }; },
  };
  const registry = new ToolRegistry([mountedMcp, deferredBuiltin], { createResultMessage: resultMessage });
  const section = registry.promptSections("executor", new Set(["timer_create"])).join("\n");
  assert.match(section, /prefer the `mcp__pubmed__search` tool\./);
  assert.doesNotMatch(section, /use `tool_search` to fetch `mcp__pubmed__search`/);
  assert.match(section, /if not already visible, use `tool_search` to fetch `timer_create`, then prefer that tool\./);
  assert.doesNotMatch(section, /prefer that MCP tool/);
});

test("repeated search feedback survives executor catalog refresh without granting permissions", async () => {
  let executions = 0;
  const local = { name: "mcp__pubmed__search", label: "Search", description: "Search literature", deferred: true,
    parameters: Type.Object({}), async execute() { executions++; return { content: [{ type: "text" as const, text: "paper" }] }; } };
  const hidden = { ...local, name: "private_search", description: "Private literature search" };
  const sdk = { name: "sdk_search", description: "Search scheduled jobs", parameters: { type: "object" } };
  const make = () => new ToolRegistry([local, hidden], { createResultMessage: resultMessage, isAvailable: tool => tool.name !== hidden.name });
  const registry = make();
  registry.discoverExternalTools([sdk]);
  const signal = new AbortController().signal;
  const search = (query: string) => registry.execute({ id: randomUUID(), name: "tool_search", args: { query } }, signal);
  await search("search");
  const before = registry.snapshot().promoted;
  registry.discoverExternalTools([sdk]);
  const again = await search("PubMed literature search");
  assert.equal(again.isError, false);
  assert.match(again.content, /No new deferred tools/);
  assert.doesNotMatch(again.content, /private_search|Private literature|"parameters"/);
  assert.deepEqual(registry.snapshot().promoted, before);
  assert.equal(executions, 0);
  const reloaded = await search("select:mcp__pubmed__search,sdk_search");
  assert.deepEqual(JSON.parse(reloaded.content).map((spec: { name: string }) => spec.name), [local.name, sdk.name]);
  assert.equal((await registry.execute({ id: "sdk", name: sdk.name, args: {} }, signal)).isError, true, "Discovery cannot create an SDK tool handler");
  assert.equal((await registry.execute({ id: "private", name: hidden.name, args: {} }, signal)).isError, true);
  assert.equal((await registry.execute({ id: "allowed", name: local.name, args: {} }, signal)).isError, false);
  assert.equal(executions, 1);
  const fresh = make();
  fresh.discoverExternalTools([sdk]);
  const first = await fresh.execute({ id: "fresh", name: "tool_search", args: { query: "search" } }, signal);
  assert.equal(JSON.parse(first.content).length, 2, "One run's discovery state must not suppress another run's schemas");
});

test("visible-name feedback uses the current executor snapshot and preserves local capability policy", async () => {
  const hidden = { name: "private_search", label: "Private", description: "Private records", deferred: true,
    parameters: Type.Object({}), async execute() { throw new Error("must not run"); } };
  const local = { ...hidden, name: "local_visible", deferred: false };
  const registry = new ToolRegistry([hidden, local], { createResultMessage: resultMessage, isAvailable: tool => tool.name !== hidden.name });
  registry.discoverExternalTools([{ name: "sdk_deferred", description: "Deferred SDK tool", parameters: {} }]);
  registry.setExecutorVisibleToolNames(new Set(["free_search", "fetch_webpage", hidden.name]));
  const signal = new AbortController().signal;
  const search = (query: string) => registry.execute({ id: randomUUID(), name: "tool_search", args: { query } }, signal);
  const found = await search("select:free_search,fetch_webpage,local_visible,private_search,sdk_deferred");
  const payload = JSON.parse(found.content);
  assert.deepEqual(payload.tools.map((tool: { name: string }) => tool.name), ["sdk_deferred"]);
  assert.deepEqual(new Set(payload.alreadyVisibleToolNames), new Set(["free_search", "fetch_webpage", "local_visible"]));
  assert.deepEqual(payload.unmatchedToolNames, ["private_search"]);
  assert.equal((await registry.execute({ id: "native", name: "free_search", args: {} }, signal)).isError, true,
    "Feedback cannot grant a local execution handler");
  assert.equal((await registry.execute({ id: "blocked", name: hidden.name, args: {} }, signal)).isError, true);
  registry.setExecutorVisibleToolNames(new Set());
  assert.equal(JSON.parse((await search("select:free_search,sdk_deferred")).content).alreadyVisibleToolNames.includes("free_search"), false,
    "A previous turn's executor visibility cannot leak into the current snapshot");
});

test("tool_search matches already-visible tool descriptions without disclosing unavailable tools", async () => {
  const readFile = {
    name: "read_file", label: "Read file", description: "Read text, PDF, and DOCX files from the workspace.",
    deferred: false, parameters: Type.Object({}), async execute() { return { content: [] }; },
  };
  const deferredTool = {
    name: "mcp__pubmed__search", label: "PubMed", description: "Search biomedical literature.",
    deferred: true, parameters: Type.Object({}), async execute() { return { content: [] }; },
  };
  const unavailable = {
    name: "private_pdf_reader", label: "Private PDF", description: "Read confidential PDF archives.",
    deferred: true, parameters: Type.Object({}), async execute() { throw new Error("must not run"); },
  };
  const registry = new ToolRegistry([readFile, deferredTool, unavailable], {
    createResultMessage: resultMessage,
    isAvailable: tool => tool.name !== unavailable.name,
  });
  const result = await registry.execute({ id: "pdf-search", name: "tool_search", args: { query: "pdf" } }, new AbortController().signal);
  assert.equal(result.isError, false);
  const payload = JSON.parse(result.content);
  assert.deepEqual(payload.tools, []);
  assert.deepEqual(payload.alreadyVisibleToolNames, ["read_file"]);
  assert.deepEqual(payload.unmatchedQueryTerms, []);
  assert.doesNotMatch(result.content, /private_pdf_reader|confidential/);
});

test("equivalent deterministic validation failures converge after two, while a correction runs (#2468 A9-01)", async () => {
  let ran = 0;
  const registry = new ToolRegistry([{
    name: "run_shell", label: "run", description: "run", parameters: Type.Object({}),
    async execute(_id, args: Record<string, unknown>) {
      if (Number(args.wait_ms) > 30_000) {
        return invalidToolArguments("wait_ms is outside 0..30000.", {
          constraint: "0..30000", field: "wait_ms", received: args.wait_ms,
        });
      }
      ran += 1;
      return { content: [{ type: "text" as const, text: "ran" }], details: { executionId: `execution-${String(args.script)}` } };
    },
  }], { createResultMessage: resultMessage });
  const signal = new AbortController().signal;

  const first = await registry.execute({ id: "a", name: "run_shell", args: { script: "a.sh", wait_ms: 60_000 } }, signal);
  assert.equal((first.details as { error: { code: string } }).error.code, "INVALID_TOOL_ARGUMENTS");
  const second = await registry.execute({ id: "b", name: "run_shell", args: { script: "b.sh", wait_ms: 90_000 } }, signal);
  assert.equal((second.details as { error: { code: string } }).error.code, "INVALID_TOOL_ARGUMENTS");
  assert.match(second.content, /VALIDATION_RETRY_WARNING/u, "the second failure says one more will be blocked");

  const third = await registry.execute({ id: "c", name: "run_shell", args: { script: "c.sh", wait_ms: 90_000 } }, signal);
  const blocked = (third.details as { error: { code: string; dispatched: boolean; retryable: boolean; field?: string; constraint?: string } }).error;
  assert.equal(blocked.code, "VALIDATION_RETRY_BLOCKED");
  assert.equal(blocked.dispatched, false, "the blocked attempt never dispatched");
  assert.equal(blocked.retryable, false);
  assert.equal(blocked.field, "wait_ms");
  assert.equal(blocked.constraint, "0..30000");
  assert.equal(ran, 0, "none of the invalid attempts ran");

  const corrected = await registry.execute({ id: "d", name: "run_shell", args: { script: "d.sh", wait_ms: 30_000 } }, signal);
  assert.equal(corrected.isError, false);
  assert.equal(ran, 1, "a corrected call runs exactly once");
});

test("a transient execution failure is never converged by the validation guard (#2468 A9-01)", async () => {
  const registry = new ToolRegistry([{
    name: "fetch", label: "fetch", description: "fetch", parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: "text" as const, text: "eof" }],
        details: { error: { code: "TOOL_EXECUTION_FAILED", message: "fetch failed: EOF", retryable: true } }, isError: true };
    },
  }], { createResultMessage: resultMessage });
  const signal = new AbortController().signal;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const result = await registry.execute({ id: `t${attempt}`, name: "fetch", args: {} }, signal);
    assert.equal((result.details as { error: { code: string } }).error.code, "TOOL_EXECUTION_FAILED");
  }
});
