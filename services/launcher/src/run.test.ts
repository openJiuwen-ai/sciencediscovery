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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";


import { envFileArgument } from "./cli.js";
import { parseInvocation, USAGE } from "./cli-options.js";
import { runCommand, thinkingChanges, thinkingRefusal, buildInferenceOverride, buildAgentLimits } from "./run.js";
import { ControlPlaneClient, type SessionThinkingControls } from "./control-plane-client.js";
import type { ServeSettings } from "./serve.js";

const cwd = "/opt/sciencediscovery";

const baseSettings = (overrides: Partial<ServeSettings> = {}): ServeSettings => ({
  bwrapPath: "bwrap",
  dataDir: join(cwd, ".sciencediscovery-data"),
  host: "127.0.0.1",
  port: 4310,
  runnerHost: "127.0.0.1",
  runnerPort: 4311,
  scientificEnvironments: false,
  skipSandboxCheck: false,
  executor: "native",
  ...overrides,
});

describe("run option parsing", () => {
  test("recognizes run and seeds empty run settings", () => {
    const inv = parseInvocation(["run"], {}, cwd);
    assert.equal(inv.command, "run");
    assert.deepEqual(inv.runSettings, { stdin: false, autoApprove: false, serve: false });
  });

  test("--serve asks run to start a local service and is off by default", () => {
    assert.equal(parseInvocation(["run"], {}, cwd).runSettings?.serve, false);
    assert.equal(parseInvocation(["run", "--serve"], {}, cwd).runSettings?.serve, true);
    assert.equal(parseInvocation(["run", "--auto-approve", "--serve"], {}, cwd).runSettings?.autoApprove, true);
  });

  test("positional argument becomes the problem text", () => {
    const inv = parseInvocation(["run", "什么是相对论"], {}, cwd);
    assert.equal(inv.runSettings?.positional, "什么是相对论");
  });

  test("only the first positional is captured; the rest would be unknown options", () => {
    const inv = parseInvocation(["run", "first"], {}, cwd);
    assert.equal(inv.runSettings?.positional, "first");
    assert.throws(() => parseInvocation(["run", "first", "second"], {}, cwd), /Unknown option/);
  });

  test("--content and --stdin", () => {
    const a = parseInvocation(["run", "--content", "hello"], {}, cwd);
    assert.equal(a.runSettings?.input, "hello");
    const b = parseInvocation(["run", "--stdin"], {}, cwd);
    assert.equal(b.runSettings?.stdin, true);
  });

  test("env and data-dir options are recognized only outside another option's value", () => {
    const args = ["run", "--content", "--env-file", "--model", "--data-dir", "--auto-approve"];
    assert.equal(envFileArgument(args, cwd), undefined);
    const invocation = parseInvocation(args, {}, cwd);
    assert.equal(invocation.runSettings?.input, "--env-file");
    assert.equal(invocation.runSettings?.modelId, "--data-dir");
    assert.equal(invocation.usesDefaultDataDir, true);
    const withEnvFile = [...args, "--env-file", "fixture.env"];
    assert.equal(envFileArgument(withEnvFile, cwd), resolve(cwd, "fixture.env"));
    assert.equal(parseInvocation(withEnvFile, {}, cwd).envFile, resolve(cwd, "fixture.env"));
  });

  test("parses session/project/model/skills/connectors/review/token/output", () => {
    const inv = parseInvocation(
      ["run", "--session", "s1", "--project", "p1", "--model", "m1", "--skills", "a,b", "--connectors", "c,d", "--review", "manual", "--token", "tok", "--output", "jsonl", "问题"],
      {},
      cwd,
    );
    const r = inv.runSettings!;
    assert.equal(r.sessionId, "s1");
    assert.equal(r.projectId, "p1");
    assert.equal(r.modelId, "m1");
    assert.equal(r.skills, "a,b");
    assert.equal(r.connectors, "c,d");
    assert.equal(r.review, "manual");
    assert.equal(r.token, "tok");
    assert.equal(r.output, "jsonl");
    assert.equal(r.positional, "问题");
  });

  test("--auto-approve flag and --approval always_allow", () => {
    assert.equal(parseInvocation(["run", "--auto-approve", "q"], {}, cwd).runSettings?.autoApprove, true);
    assert.equal(parseInvocation(["run", "--approval", "always_allow", "q"], {}, cwd).runSettings?.approval, "always_allow");
  });

  test("--timeout parses a positive number and rejects bad values", () => {
    assert.equal(parseInvocation(["run", "--timeout", "5000", "q"], {}, cwd).runSettings?.timeout, 5000);
    assert.throws(() => parseInvocation(["run", "--timeout", "abc", "q"], {}, cwd), /must be a positive number/);
    assert.throws(() => parseInvocation(["run", "--timeout", "-1", "q"], {}, cwd), /must be a positive number/);
    assert.throws(() => parseInvocation(["run", "--timeout"], {}, cwd), /requires a value/);
  });

  test("rejects bad --approval / --output / --review values", () => {
    assert.throws(() => parseInvocation(["run", "--approval", "yes", "q"], {}, cwd), /must be ask_for_dangerous or always_allow/);
    assert.throws(() => parseInvocation(["run", "--output", "csv", "q"], {}, cwd), /must be jsonl, json or text/);
    assert.throws(() => parseInvocation(["run", "--review", "fast", "q"], {}, cwd), /must be auto or manual/);
  });

  test("input must be exactly one of positional / --content / --stdin", () => {
    assert.throws(() => parseInvocation(["run", "--content", "x", "--stdin"], {}, cwd), /exactly one of/);
    assert.throws(() => parseInvocation(["run", "positional", "--content", "x"], {}, cwd), /exactly one of/);
  });

  test("run still accepts --data-dir / --host / --port (reused from serve)", () => {
    const inv = parseInvocation(["run", "--data-dir", "state", "--host", "127.0.0.1", "--port", "9999", "q"], {}, cwd);
    assert.equal(inv.settings.dataDir, "/opt/sciencediscovery/state");
    assert.equal(inv.settings.host, "127.0.0.1");
    assert.equal(inv.settings.port, 9999);
  });

  test("USAGE advertises the run command and run options", () => {
    assert.match(USAGE, /run \[input\] \[options\]/);
    assert.match(USAGE, /--content <text>/);
    assert.match(USAGE, /--auto-approve/);
    assert.match(USAGE, /--thinking <off\|auto\|on>/);
    assert.match(USAGE, /--effort <level>/);
  });

  test("--effort and --thinking take only the levels and switches the product knows", () => {
    const inv = parseInvocation(["run", "--effort", "xhigh", "--thinking", "on", "q"], {}, cwd);
    assert.equal(inv.runSettings?.effort, "xhigh");
    assert.equal(inv.runSettings?.thinking, "on");
    assert.equal(parseInvocation(["run", "--thinking", "off", "q"], {}, cwd).runSettings?.thinking, "off");
    assert.throws(() => parseInvocation(["run", "--effort", "extreme", "q"], {}, cwd), /--effort must be one of low, medium, high, xhigh, max/);
    assert.throws(() => parseInvocation(["run", "--thinking", "enabled", "q"], {}, cwd), /--thinking must be off, auto or on/);
    assert.throws(() => parseInvocation(["run", "--effort"], {}, cwd), /requires a value/);
    assert.throws(() => parseInvocation(["serve", "--effort", "high"], {}, cwd), /requires the run command/);
  });

  test("an effort with thinking off or auto is a contradiction, not a guess", () => {
    assert.throws(() => parseInvocation(["run", "--effort", "high", "--thinking", "off", "q"], {}, cwd), /needs thinking on/);
    assert.throws(() => parseInvocation(["run", "--thinking", "auto", "--effort", "high", "q"], {}, cwd), /needs thinking on/);
  });

  // #3168: the CLI flags are assembled into the run's `agentLimits` request field.
  test("buildAgentLimits maps the four run flags to the request field", () => {
    const settings = { stdin: false, autoApprove: false };
    assert.equal(buildAgentLimits(settings, {}), undefined, "no flags means no limits");
    assert.deepEqual(
      buildAgentLimits({ ...settings, maxTurns: 3, allowedTools: "web_search, read_file", noSubagents: true, noHumanInput: true }, {}),
      { maxModelTurns: 3, allowedToolNames: ["web_search", "read_file"], disableSubagents: true, disableHumanInput: true },
    );
    // Blank tool names are dropped, and the whole thing stays absent when nothing remains.
    assert.equal(buildAgentLimits({ ...settings, allowedTools: "  , " }, {}), undefined);
    assert.deepEqual(buildAgentLimits({ ...settings, allowedTools: "web_search" }, {}), { allowedToolNames: ["web_search"] });
    // JSON input may carry agentLimits; an explicit flag wins over it.
    assert.deepEqual(
      buildAgentLimits({ ...settings, maxTurns: 2 }, { agentLimits: { maxModelTurns: 9, disableSubagents: true } }),
      { maxModelTurns: 2, disableSubagents: true },
    );
  });
});

describe("thinking against the session's model", () => {
  const deepseek: SessionThinkingControls = {
    efforts: ["high", "max"], modelId: "m1", modelName: "DeepSeek", modes: ["auto", "enabled", "disabled"], supported: true,
  };

  test("accepts exactly the composer's choices for the model", () => {
    assert.equal(thinkingRefusal(deepseek, { effort: "max" }), undefined);
    assert.equal(thinkingRefusal(deepseek, { thinking: "off" }), undefined);
    assert.equal(thinkingRefusal(deepseek, { thinking: "auto" }), undefined);
    assert.equal(thinkingRefusal(deepseek, { effort: "high", thinking: "on" }), undefined);
  });

  test("names the levels the model does accept when it refuses one", () => {
    assert.equal(thinkingRefusal(deepseek, { effort: "low" }), 'Model "DeepSeek" does not accept --effort low; it accepts high, max');
  });

  test("refuses a switch the model lacks, and an effort on a model without levels", () => {
    const kimi = { ...deepseek, efforts: ["low", "high", "max"], modelName: "Kimi K3", modes: ["auto", "enabled"] };
    assert.equal(thinkingRefusal(kimi, { thinking: "off" }), 'Model "Kimi K3" does not accept --thinking off; it accepts auto, on');
    const qwen = { ...deepseek, efforts: [], modelName: "Qwen" };
    assert.equal(thinkingRefusal(qwen, { thinking: "on" }), undefined);
    assert.equal(thinkingRefusal(qwen, { effort: "high" }), 'Model "Qwen" has no effort levels; use --thinking on instead of --effort');
  });

  test("refuses a model with no thinking control, and a session with no model", () => {
    const plain = { efforts: [], modelId: "m2", modelName: "GPT", modes: [], supported: false };
    assert.equal(thinkingRefusal(plain, { thinking: "auto" }), 'Model "GPT" has no thinking control, so --thinking and --effort cannot be applied');
    assert.match(thinkingRefusal({ efforts: [], modes: [], supported: false }, { effort: "high" }) ?? "", /need a model/);
  });

  test("an effort turns thinking on; a switch alone leaves the effort as it was", () => {
    assert.deepEqual(thinkingChanges({ effort: "max" }), { thinkingEffort: "max", thinkingMode: "enabled" });
    assert.deepEqual(thinkingChanges({ thinking: "off" }), { thinkingMode: "disabled" });
    assert.deepEqual(thinkingChanges({ thinking: "on" }), { thinkingMode: "enabled" });
  });
});

describe("run with --effort / --thinking", () => {
  const controls: SessionThinkingControls = {
    efforts: ["high", "max"], modelId: "m1", modelName: "DeepSeek", modes: ["auto", "enabled", "disabled"], supported: true,
  };

  function mockServe(t: import("node:test").TestContext, mockStream = true) {
    const stdout: string[] = [];
    const updates: unknown[] = [];
    const runs: unknown[] = [];
    let controlReads = 0;
    t.mock.method(process.stdout, "write", (chunk: unknown) => { stdout.push(String(chunk)); return true; });
    t.mock.method(process.stderr, "write", () => true);
    t.mock.method(ControlPlaneClient.prototype, "health", async () => true);
    t.mock.method(ControlPlaneClient.prototype, "getSessionThinkingControls", async () => { controlReads += 1; return controls; });
    t.mock.method(ControlPlaneClient.prototype, "updateSession", async (_session: string, body: unknown) => { updates.push(body); return {}; });
    t.mock.method(ControlPlaneClient.prototype, "createRun", async (_session: string, body: unknown) => { runs.push(body); return { id: "run", status: "running" }; });
    t.mock.method(ControlPlaneClient.prototype, "getSessionUsage", async () => ({}));
    if (mockStream) t.mock.method(ControlPlaneClient.prototype, "subscribeRunEvents", async (
      _session: string, _run: string, _after: number, onEvent: (event: unknown) => void,
    ) => { onEvent({ type: "run.completed", message: { content: "answer" } }); });
    return { controlReads: () => controlReads, runs, stdout, updates };
  }

  const run = (extra: Partial<import("./cli-options.js").RunSettings>) => runCommand({
    settings: baseSettings(), baseEnv: {},
    runSettings: { stdin: false, autoApprove: true, input: "sweep", output: "jsonl", token: "test-token", sessionId: "session", serve: false, ...extra },
  }, () => {});

  test("an accepted effort is saved on the session before the run starts", async (t) => {
    const serve = mockServe(t);
    assert.equal((await run({ effort: "max" })).exitCode, 0);
    assert.deepEqual(serve.updates, [{ approvalMode: "always_allow" }, { thinkingEffort: "max", thinkingMode: "enabled" }]);
    assert.equal(serve.runs.length, 1);
  });

  test("a refused effort fails the command with an explicit error and starts no run", async (t) => {
    const serve = mockServe(t);
    assert.equal((await run({ effort: "low" })).exitCode, 1);
    const error = serve.stdout.join("").trim().split("\n").map((line) => JSON.parse(line)).find((event) => event.type === "error");
    assert.deepEqual(error, {
      type: "error", code: "THINKING_NOT_ACCEPTED", sessionId: "session",
      message: 'Model "DeepSeek" does not accept --effort low; it accepts high, max',
    });
    assert.deepEqual(serve.updates, [{ approvalMode: "always_allow" }]);
    assert.equal(serve.runs.length, 0);
  });

  test("#3170 the model call policy reaches the createRun request: JSON input, then flags override it, absent when empty", async (t) => {
    const serve = mockServe(t);
    const policyOf = (body: unknown) => (body as { modelCallPolicy?: unknown }).modelCallPolicy;
    // Neither a flag nor an input object: the field is not sent at all, so older backends see no change.
    assert.equal((await run({})).exitCode, 0);
    assert.equal(policyOf(serve.runs[0]), undefined);
    // Flags map onto the policy's wire names.
    assert.equal((await run({ noAuxiliaryCalls: true, modelRetries: 0 })).exitCode, 0);
    assert.deepEqual(policyOf(serve.runs[1]), { disableAuxiliaryCalls: true, modelRequestRetries: 0 });
    // A JSON input object is accepted, and a flag overrides the same key in it.
    assert.equal((await run({ modelRetries: 2 })).exitCode, 0);
    assert.deepEqual(policyOf(serve.runs[2]), { modelRequestRetries: 2 });
    assert.equal((await run({ input: "{\"modelCallPolicy\":{\"disableAuxiliaryCalls\":false,\"maxTokensPerCall\":4096}}", modelRetries: 3 })).exitCode, 0);
    assert.equal(serve.runs.length, 4);
  });

  const disconnects = [
    ["EOF", "running"], ["EOF", "completed"], ["EOF", "failed"], ["EOF", "cancelled"],
    ["reset", "running"], ["reset", "completed"],
  ] as const;
  for (const [ending, status] of disconnects) {
    test(`an SSE ${ending} without a terminal event reconciles a ${status} run`, async (t) => {
      const serve = mockServe(t, false);
      const cursors: number[] = [];
      t.mock.method(ControlPlaneClient.prototype, "getRun", async () => ({ status, error: "fixture failure" }));
      t.mock.method(globalThis, "fetch", async (input: string) => {
        const after = Number(new URL(input).searchParams.get("after"));
        cursors.push(after);
        const headers = { "content-type": "text/event-stream" };
        if (after === 0) {
          const frames = 'id: 8\ndata: {"type":"run.started"}\n\ndata: {"type":"agent.registered"}\n\n';
          if (ending === "EOF") return new Response(frames, { headers });
          let delivered = false;
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (delivered) throw new Error("fixture connection reset");
              controller.enqueue(new TextEncoder().encode(frames));
              delivered = true;
            },
          }, { highWaterMark: 0 });
          return new Response(body, { headers });
        }
        const frames = status === "completed" && after === 8
          ? 'id: 9\ndata: {"type":"run.completed","message":{"content":"replayed answer"},"files":[{"path":"answer.txt"}]}\n\n'
          : "";
        return new Response(frames, { headers });
      });
      const result = await run({});
      assert.equal(result.exitCode, status === "completed" ? 0 : status === "cancelled" ? 130 : 1);
      // Every finished run is replayed once more, resuming after the last frame
      // the live stream delivered, to recover its structured terminal event: a
      // cancellation carries `stopReason` and the reply produced before the
      // cancel just as a failure carries its own outcome.
      assert.deepEqual(cursors, [0, 8]);
      const events = serve.stdout.join("").trim().split("\n").map((line) => JSON.parse(line));
      const summary = events.find((event) => event.type === "result");
      assert.equal(summary.status, status === "running" ? "failed" : status);
      if (status === "running" && ending === "EOF") assert.match(summary.error, /without a final result.*running/);
      if (status === "running" && ending === "reset") {
        assert.equal(summary.error, "fixture connection reset");
        assert.deepEqual(events.find((event) => event.type === "error"), {
          type: "error", code: "STREAM_ERROR", message: "fixture connection reset", runId: "run", sessionId: "session",
        });
      }
      if (status === "completed") {
        assert.equal(summary.content, "replayed answer");
        assert.deepEqual(summary.files, [{ path: "answer.txt" }]);
        assert.equal(events.some((event) => event.type === "error"), false);
      }
    });
  }

  test("#3171 a disconnected run keeps the persisted stop reason and reply instead of reporting a bare failure", async (t) => {
    const serve = mockServe(t, false);
    t.mock.method(ControlPlaneClient.prototype, "getRun", async () => ({ status: "failed", error: "Agent exceeded maxTurns=2" }));
    let subscription = 0;
    t.mock.method(globalThis, "fetch", async (input: string) => {
      const headers = { "content-type": "text/event-stream" };
      subscription += 1;
      // The live stream drops before the terminal event; the replay resumes
      // after the last delivered frame (4) and carries only the terminal one.
      const frames = subscription === 1
        ? 'id: 4\ndata: {"type":"agent.registered"}\n\n'
        : 'id: 5\ndata: {"type":"run.failed","error":"Agent exceeded maxTurns=2","errorCode":"semantic-error","stopReason":"turn_limit","finalReply":{"text":"Here is my reasoning so far.","turn":1}}\n\n';
      return new Response(frames, { headers });
    });
    const result = await run({});
    assert.equal(result.exitCode, 1);
    const events = serve.stdout.join("").trim().split("\n").map((line) => JSON.parse(line));
    const summary = events.find((event) => event.type === "result");
    assert.equal(summary.status, "failed");
    assert.equal(summary.stopReason, "turn_limit", "the persisted reason survives the disconnect");
    // The CLI `result` record carries the reply text; the turn it was produced
    // on stays in the structured event the API persisted.
    assert.equal(summary.finalReply, "Here is my reasoning so far.");
    // The replay resumed after the last delivered frame, so nothing the live
    // stream already printed is emitted a second time.
    assert.equal(events.filter((event) => event.type === "agent.registered").length, 1);
  });

  test("#3171 a first stream that delivered no frame still replays the persisted terminal event", async (t) => {
    const serve = mockServe(t, false);
    t.mock.method(ControlPlaneClient.prototype, "getRun", async () => ({ status: "failed", error: "unrecovered output limit" }));
    const cursors: number[] = [];
    t.mock.method(globalThis, "fetch", async (input: string) => {
      cursors.push(Number(new URL(input).searchParams.get("after")));
      // The live subscription fails before it delivers a frame. That leaves the
      // cursor at 0, which is not evidence that no history was persisted: the
      // replay starts from the same cursor and carries the terminal event.
      if (cursors.length === 1) throw new Error("fixture connection refused");
      const frames = 'id: 3\ndata: {"type":"run.failed","error":"unrecovered output limit","errorCode":"output-limit","stopReason":"token_truncated","finalReply":{"text":"The first half of the answer","turn":1}}\n\n';
      return new Response(frames, { headers: { "content-type": "text/event-stream" } });
    });
    const result = await run({});
    assert.equal(result.exitCode, 1);
    assert.deepEqual(cursors, [0, 0], "the replay resumes from the cursor the empty live stream left");
    const summary = serve.stdout.join("").trim().split("\n").map((line) => JSON.parse(line)).find((event) => event.type === "result");
    assert.equal(summary.stopReason, "token_truncated", "the persisted reason is not lost to the empty first stream");
    assert.equal(summary.finalReply, "The first half of the answer");
  });

  test("#3171 a disconnected cancelled run recovers the reply produced before the cancel", async (t) => {
    const serve = mockServe(t, false);
    t.mock.method(ControlPlaneClient.prototype, "getRun", async () => ({ status: "cancelled" }));
    let subscription = 0;
    t.mock.method(globalThis, "fetch", async () => {
      subscription += 1;
      const headers = { "content-type": "text/event-stream" };
      const frames = subscription === 1
        ? 'id: 6\ndata: {"type":"assistant.delta","delta":"Let me look"}\n\n'
        : 'id: 7\ndata: {"type":"run.cancelled","reason":"Run cancelled","runId":"run","stopReason":"cancelled","finalReply":{"text":"Let me look","turn":1}}\n\n';
      return new Response(frames, { headers });
    });
    const result = await run({});
    assert.equal(result.exitCode, 130);
    const events = serve.stdout.join("").trim().split("\n").map((line) => JSON.parse(line));
    const summary = events.find((event) => event.type === "result");
    assert.equal(summary.status, "cancelled");
    assert.equal(summary.stopReason, "cancelled");
    assert.equal(summary.finalReply, "Let me look", "the persisted cancellation carries the reply; the bare synthetic one would report null");
    assert.equal(events.filter((event) => event.type === "run.cancelled").length, 1, "the replayed event is the only terminal cancellation");
  });

  test("#3171 a replay that delivered the terminal frame and then broke off is not completed with a second terminal event", async (t) => {
    const serve = mockServe(t, false);
    t.mock.method(ControlPlaneClient.prototype, "getRun", async () => ({ status: "failed", error: "Agent exceeded maxTurns=2" }));
    let subscription = 0;
    t.mock.method(globalThis, "fetch", async () => {
      subscription += 1;
      const headers = { "content-type": "text/event-stream" };
      if (subscription === 1) return new Response('id: 4\ndata: {"type":"agent.registered"}\n\n', { headers });
      // The replay emits the terminal frame, then the connection resets before
      // the body ends.
      let delivered = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (delivered) throw new Error("fixture connection reset");
          controller.enqueue(new TextEncoder().encode('id: 5\ndata: {"type":"run.failed","error":"Agent exceeded maxTurns=2","errorCode":"semantic-error","stopReason":"turn_limit","finalReply":{"text":"Here is my reasoning so far.","turn":1}}\n\n'));
          delivered = true;
        },
      }, { highWaterMark: 0 });
      return new Response(body, { headers });
    });
    const result = await run({});
    assert.equal(result.exitCode, 1);
    const events = serve.stdout.join("").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(events.filter((event) => event.type === "error").length, 1, "the failure is reported once, not once from the replay and once from the synthetic fallback");
    const summary = events.find((event) => event.type === "result");
    assert.equal(summary.stopReason, "turn_limit", "the structured outcome the replay delivered survives the reset that followed it");
    assert.equal(summary.finalReply, "Here is my reasoning so far.");
  });

  test("without either flag the session's thinking is neither read nor written", async (t) => {
    const serve = mockServe(t);
    assert.equal((await run({})).exitCode, 0);
    assert.equal(serve.controlReads(), 0);
    assert.deepEqual(serve.updates, [{ approvalMode: "always_allow" }]);
  });
});

describe("run command against an unreachable serve", () => {
  test("returns exit 1 and emits a valid jsonl error on stdout", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "run-test-"));
    const stdoutChunks: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    const originalIsTty = process.stdout.isTTY;
    // 伪装成非 TTY,走 jsonl 模式(无 auto-approve 也会因非交互拒启,所以给 auto-approve)
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;

    try {
      const result = await runCommand(
        {
          // port 1 上没有服务,health 必失败
          settings: baseSettings({ dataDir, port: 1 }),
          runSettings: { stdin: false, autoApprove: true, input: "hello", output: "jsonl", serve: false },
          baseEnv: {},
        },
        () => {},
      );
      assert.equal(result.exitCode, 1);
    } finally {
      process.stdout.write = originalWrite;
      Object.defineProperty(process.stdout, "isTTY", { value: originalIsTty, configurable: true });
    }

    const lines = stdoutChunks.join("").split("\n").filter(Boolean);
    assert.ok(lines.length >= 1, "expected at least one jsonl line on stdout");
    for (const line of lines) {
      const parsed = JSON.parse(line) as { type?: string };
      assert.equal(typeof parsed.type, "string", `stdout line is not valid jsonl: ${line}`);
    }
    const errorLine = lines.find((l) => (JSON.parse(l) as { type?: string }).type === "error");
    assert.ok(errorLine, "expected an error event line");
    assert.match((JSON.parse(errorLine as string) as { code?: string }).code ?? "", /ECONNREFUSED/);
  });

  test("non-interactive without --auto-approve refuses to start (exit 1)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "run-test-"));
    const stdoutChunks: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;

    try {
      const result = await runCommand(
        {
          settings: baseSettings({ dataDir, port: 1 }),
          runSettings: { stdin: false, autoApprove: false, input: "hello", output: "jsonl", serve: false },
          baseEnv: {},
        },
        () => {},
      );
      assert.equal(result.exitCode, 1);
      const lines = stdoutChunks.join("").split("\n").filter(Boolean);
      const errorLine = lines.find((l) => (JSON.parse(l) as { type?: string }).type === "error");
      assert.ok(errorLine, "expected an error event for the refusal");
      assert.match((JSON.parse(errorLine as string) as { code?: string }).code ?? "", /NON_INTERACTIVE_NO_AUTO_APPROVE/);
    } finally {
      process.stdout.write = originalWrite;
    }
  });
});


describe("tool progress rendering", () => {
  for (const output of ["text", "jsonl"] as const) {
    test(`${output} keeps final output and JSONL preserves progress`, async (t) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      t.mock.method(process.stdout, "write", (chunk: unknown) => { stdout.push(String(chunk)); return true; });
      t.mock.method(process.stderr, "write", (chunk: unknown) => { stderr.push(String(chunk)); return true; });
      t.mock.method(ControlPlaneClient.prototype, "health", async () => true);
      t.mock.method(ControlPlaneClient.prototype, "updateSession", async () => ({}));
      t.mock.method(ControlPlaneClient.prototype, "createRun", async () => ({ id: "run", status: "running" }));
      t.mock.method(ControlPlaneClient.prototype, "getSessionUsage", async () => ({}));
      const events = [
        { type: "tool.output", toolCallId: "shell", chunk: "evidence", progress: true },
        { type: "tool.output", toolCallId: "shell", chunk: '{"stdout":"evidence","exitCode":0}' },
        { type: "tool.output", toolCallId: "silent", chunk: "silent tool result" },
        { type: "run.completed", message: { content: "answer" } },
      ];
      t.mock.method(ControlPlaneClient.prototype, "subscribeRunEvents", async (
        _session: string, _run: string, _after: number, onEvent: (event: unknown) => void,
      ) => { events.forEach(onEvent); });
      const result = await runCommand({
        settings: baseSettings(), baseEnv: {},
        runSettings: { stdin: false, autoApprove: true, input: "inspect evidence", output, token: "test-token", sessionId: "session", serve: false },
      }, () => {});
      assert.equal(result.exitCode, 0);
      if (output === "text") {
        assert.equal(stderr.join(""), '{"stdout":"evidence","exitCode":0}silent tool result');
      } else {
        const toolEvents = stdout.join("").trim().split("\n").map(line => JSON.parse(line))
          .filter(event => event.type === "tool.output");
        assert.deepEqual(toolEvents, events.slice(0, 3));
        assert.equal(stderr.join(""), "");
      }
    });
  }
});

describe("run interrupted just after POST /runs answered", () => {
  type Lab = {
    stdout: string[];
    stderr: string[];
    cancelled: string[];
    polled: string[];
    subscriptions: () => number;
    run: (output: "jsonl" | "text") => Promise<{ exitCode: number }>;
  };
  function lab(t: import("node:test").TestContext, options: { cancelStatus?: string; cancelError?: string; terminal?: string } = {}): Lab {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const cancelled: string[] = [];
    const polled: string[] = [];
    let subscriptions = 0;
    t.mock.method(process.stdout, "write", (chunk: unknown) => { stdout.push(String(chunk)); return true; });
    t.mock.method(process.stderr, "write", (chunk: unknown) => { stderr.push(String(chunk)); return true; });
    t.mock.method(ControlPlaneClient.prototype, "health", async () => true);
    t.mock.method(ControlPlaneClient.prototype, "updateSession", async () => ({}));
    // The signal lands after the response is on its way back: the mock raises
    // SIGINT and only then hands the created Run to the caller.
    t.mock.method(ControlPlaneClient.prototype, "createRun", async () => { process.emit("SIGINT"); return { id: "run", status: "running" }; });
    t.mock.method(ControlPlaneClient.prototype, "cancelRun", async (_session: string, runId: string) => {
      cancelled.push(runId);
      if (options.cancelError) throw new Error(options.cancelError);
      return { id: runId, status: options.cancelStatus ?? "running" };
    });
    t.mock.method(ControlPlaneClient.prototype, "waitForTerminalRun", async (_session: string, runId: string) => {
      polled.push(runId);
      return { id: runId, status: options.terminal ?? "cancelled" };
    });
    t.mock.method(ControlPlaneClient.prototype, "getSessionUsage", async () => ({}));
    t.mock.method(ControlPlaneClient.prototype, "subscribeRunEvents", async () => { subscriptions += 1; });
    return {
      stdout, stderr, cancelled, polled,
      subscriptions: () => subscriptions,
      run: (output) => runCommand({
        settings: baseSettings(), baseEnv: {},
        runSettings: { stdin: false, autoApprove: true, input: "sweep", output, token: "test-token", sessionId: "session", serve: true },
      }, () => {}),
    };
  }

  test("the created Run is cancelled through the bounded confirmation and the INTERRUPTED line says the backend confirmed it", async (t) => {
    const fixture = lab(t);
    assert.equal((await fixture.run("jsonl")).exitCode, 130);
    assert.deepEqual(fixture.cancelled, ["run"], "the Run that was created is asked to stop");
    assert.deepEqual(fixture.polled, ["run"], "and the stop is confirmed by a terminal status");
    assert.equal(fixture.subscriptions(), 0, "the Run is never streamed");
    const events = fixture.stdout.join("").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(events.find((event) => event.type === "error"), {
      type: "error", message: "run interrupted", code: "INTERRUPTED", stopConfirmed: true, finalStatus: "cancelled",
    });
  });

  test("an unconfirmed stop is reported with its reason instead of a false assurance", async (t) => {
    const fixture = lab(t, { cancelError: "POST /cancel timed out" });
    assert.equal((await fixture.run("jsonl")).exitCode, 130);
    assert.deepEqual(fixture.cancelled, ["run"]);
    assert.deepEqual(fixture.polled, [], "no status poll after a failed cancel request");
    const events = fixture.stdout.join("").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(events.find((event) => event.type === "error"), {
      type: "error", message: "run interrupted", code: "INTERRUPTED", stopConfirmed: false, finalStatus: null, stopConfirmReason: "POST /cancel timed out",
    });
  });

  test("text output names the backend's answer on stderr", async (t) => {
    const fixture = lab(t);
    assert.equal((await fixture.run("text")).exitCode, 130);
    assert.match(fixture.stderr.join(""), /\[run\] interrupted; the backend reports cancelled/u);
  });

  test("a signal that aborts POST /runs in flight creates nothing to cancel", async (t) => {
    const fixture = lab(t);
    t.mock.method(ControlPlaneClient.prototype, "createRun", async () => { process.emit("SIGINT"); throw new Error("This operation was aborted"); });
    assert.equal((await fixture.run("jsonl")).exitCode, 130);
    assert.deepEqual(fixture.cancelled, [], "no Run id exists yet, so nothing is cancelled");
    const events = fixture.stdout.join("").trim().split("\n").map((line) => JSON.parse(line));
    const error = events.find((event) => event.type === "error");
    assert.equal(error.code, "INTERRUPTED");
    assert.equal("stopConfirmed" in error, false, "no stop fields without a Run");
  });
});

describe("per-run inference override (Issue #3167)", () => {
  test("buildInferenceOverride prefers CLI flags over environment variables", () => {
    assert.deepEqual(buildInferenceOverride({
      inferenceUrl: "http://127.0.0.1:9000/sessions/A/v1",
      inferenceModel: "cli-model",
      inferenceToken: "cli-token",
    }, {}), { baseUrl: "http://127.0.0.1:9000/sessions/A/v1", model: "cli-model", apiToken: "cli-token" });
    assert.deepEqual(buildInferenceOverride({}, {
      SCIENCE_DISCOVERY_INFERENCE_URL: "http://127.0.0.1:9000/sessions/B/v1",
      SCIENCE_DISCOVERY_INFERENCE_MODEL: "env-model",
      SCIENCE_DISCOVERY_INFERENCE_TOKEN: "env-token",
    }), { baseUrl: "http://127.0.0.1:9000/sessions/B/v1", model: "env-model", apiToken: "env-token" });
  });

  test("buildInferenceOverride returns undefined without a URL", () => {
    assert.equal(buildInferenceOverride({}, {}), undefined);
    assert.equal(buildInferenceOverride({ inferenceModel: "m", inferenceToken: "t" }, {}), undefined);
  });

  test("runCommand sends the override in the run request only, never to the session", async (t) => {
    const stdout: string[] = [];
    const updates: unknown[] = [];
    const runs: unknown[] = [];
    t.mock.method(process.stdout, "write", (chunk: unknown) => { stdout.push(String(chunk)); return true; });
    t.mock.method(process.stderr, "write", () => true);
    t.mock.method(ControlPlaneClient.prototype, "health", async () => true);
    t.mock.method(ControlPlaneClient.prototype, "updateSession", async (_session: string, body: unknown) => { updates.push(body); return {}; });
    t.mock.method(ControlPlaneClient.prototype, "createRun", async (_session: string, body: unknown) => { runs.push(body); return { id: "run", status: "running" }; });
    t.mock.method(ControlPlaneClient.prototype, "getSessionUsage", async () => ({}));
    t.mock.method(ControlPlaneClient.prototype, "subscribeRunEvents", async (
      _session: string, _run: string, _after: number, onEvent: (event: unknown) => void,
    ) => { onEvent({ type: "run.completed", message: { content: "answer" } }); });
    const result = await runCommand({
      settings: baseSettings(), baseEnv: {},
      runSettings: {
        stdin: false, autoApprove: true, input: "solve", output: "jsonl", token: "test-token", sessionId: "session", serve: false,
        inferenceUrl: "http://127.0.0.1:9000/sessions/A/v1", inferenceModel: "m", inferenceToken: "tok",
      },
    }, () => {});
    assert.equal(result.exitCode, 0);
    assert.equal(runs.length, 1);
    assert.deepEqual((runs[0] as { inferenceOverride?: unknown }).inferenceOverride, {
      baseUrl: "http://127.0.0.1:9000/sessions/A/v1", model: "m", apiToken: "tok",
    });
    // The session settings must not carry the override (it is run-scoped).
    assert.deepEqual(updates, [{ approvalMode: "always_allow" }]);
  });
});
