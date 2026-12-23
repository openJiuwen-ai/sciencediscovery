// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { StringDecoder } from "node:string_decoder";
import type { TestContext } from "node:test";
import type { ComposerReference, Project, ScientificArtifact, SessionDetail, SessionRun, SessionRunEvent } from "../../packages/schema/src/index.js";
import { nativeArtifactFixture, waitFor } from "../../services/api/src/native-artifact.fixture.js";
import { ownedHttp, sandboxedRunnerFixture } from "../../services/api/src/http.fixture.js";
import { repositoryPath } from "../helpers/repository.js";
import { createTest } from "../support/tagged/compat.mjs";
import { verifySwarmRuntime } from "./swarm-runtime.fixture.js";

const { test, before } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "swarm:required", "status:external"],
});
before(verifySwarmRuntime);

type CliLine = { type: string; runId?: string; sessionId?: string; status?: string; content?: string | null; error?: string; usage?: unknown };
type NetworkCall = { method: string | undefined; path: string; after: number };

function copyUntil(source: IncomingMessage, target: ServerResponse, type: string, include: boolean, onCut: (sequence: number) => Promise<void>) {
  const decoder = new StringDecoder("utf8");
  let remainder = "";
  let cut = false;
  source.on("data", (chunk: Buffer) => {
    remainder += decoder.write(chunk);
    const frames = remainder.split("\n\n");
    remainder = frames.pop() ?? "";
    for (const frame of frames) {
      const event = frame.split("\n").find(line => line.startsWith("data: "));
      if (event && (JSON.parse(event.slice(6)) as { type: string }).type === type) {
        const id = Number(frame.split("\n").find(line => line.startsWith("id: "))?.slice(4));
        if (include) target.write(frame + "\n\n");
        cut = true;
        source.destroy();
        void onCut(id).then(() => target.end()).catch(error => target.destroy(error));
        return;
      }
      target.write(frame + "\n\n");
    }
  });
  source.once("end", () => { if (!cut && !target.writableEnded) target.end(remainder + decoder.end()); });
}

async function setup(t: TestContext, boundary?: {
  cut?: { type: string; include: boolean };
  refuseAfterCompletion?: boolean;
  refuseUsage?: boolean;
}) {
  // F16 (issue #1690): the CLI's `--auto-approve` switches the Session to
  // `always_allow`, which requires a provider with a proven sandbox.
  const runner = await sandboxedRunnerFixture(t);
  const f = await nativeArtifactFixture(t, { runnerUrl: runner.url });
  const session = `/api/sessions/${f.sessionId}`;
  const runPath = `${session}/runs`;
  const selected = await f.api.json(session, { enabledSkillIds: [], skillSelectionMode: "selected" }, "PATCH");
  assert.equal(selected.status, 200, await selected.clone().text());
  const read = async <T>(path: string) => {
    const response = await f.api.request(path);
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as T;
  };
  const calls: NetworkCall[] = [];
  const cuts: number[] = [];
  const errors: Error[] = [];
  const service = await ownedHttp((request, response) => {
    const url = new URL(request.url!, f.api.origin);
    const call = { method: request.method, path: url.pathname, after: Number(url.searchParams.get("after") ?? "0") };
    calls.push(call);
    if (boundary?.refuseUsage && call.path.endsWith("/usage")) {
      response.writeHead(503, { "content-type": "application/json" }).end('{"error":"Owned usage projection is temporarily unavailable"}');
      return;
    }
    const firstStream = calls.filter(candidate => candidate.path.endsWith("/events")).length === 1 && call.path.endsWith("/events");
    if (firstStream && boundary?.refuseAfterCompletion) {
      void waitFor(() => read<SessionRun>(call.path.slice(0, -"/events".length)), run => run.status === "completed").then(() => {
        response.writeHead(503, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "Owned stream unavailable until replay" }));
      }).catch(error => { errors.push(error); response.destroy(error); });
      return;
    }
    const outgoing = httpRequest(url, { method: request.method, headers: request.headers }, upstream => {
      response.writeHead(upstream.statusCode!, upstream.headers);
      if (firstStream && boundary?.cut) {
        const cut = boundary.cut;
        copyUntil(upstream, response, cut.type, cut.include, async sequence => {
          cuts.push(sequence);
          if (cut.type !== "run.cancelled") return;
          // The event can be broadcast before getRun exposes the persisted
          // status. Shut the stream only once the status fallback is ready.
          const path = call.path.slice(0, -"/events".length);
          try {
            await waitFor(() => read<SessionRun>(path), run => run.status === "cancelled");
          } catch (error) {
            errors.push(error instanceof Error ? error : new Error(String(error)));
            throw error;
          }
        });
      } else {
        upstream.pipe(response);
      }
    });
    response.once("close", () => outgoing.destroy());
    outgoing.once("error", error => {
      if (response.destroyed || response.writableEnded) return;
      errors.push(error);
      response.destroy(error);
    });
    request.pipe(outgoing);
  });
  t.after(async () => { await service.close(); assert.deepEqual(errors, []); });
  const invoke = (options: string[] = [], { stdin, output = "jsonl", automaticProject = false }: {
    stdin?: string;
    output?: "jsonl" | "text";
    automaticProject?: boolean;
  } = {}) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(SCIENCE_|SCIENTIFIC_ENVS$|NODE_OPTIONS$)/iu.test(name)));
    const child = spawn(process.execPath, [
      "--import", import.meta.resolve("tsx"), repositoryPath("services/launcher/src/main.ts"), "run",
      "--host", "127.0.0.1", "--port", new URL(service.url).port, "--token", f.api.config.authToken, "--data-dir", f.api.root,
      ...(automaticProject ? [] : ["--session", f.sessionId]), "--auto-approve", "--output", output, ...options,
      stdin === undefined ? "Report the owned paired instrument readings." : "--stdin",
    ], { cwd: f.api.root, stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"], env });
    if (stdin !== undefined) child.stdin?.end(stdin);
    let stdout = "";
    let stderr = "";
    assert.ok(child.stdout);
    assert.ok(child.stderr);
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const completed = new Promise<{ code: number | null; signal: NodeJS.Signals | null; lines: CliLine[]; stdout: string; stderr: string }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        try {
          const lines = output === "jsonl" ? stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as CliLine) : [];
          resolve({ code, signal, lines, stdout, stderr });
        }
        catch (error) { reject(error); }
      });
    });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
    return { child, completed };
  };
  const runs = () => read<SessionRun[]>(runPath);
  const modelWaiting = () => waitFor(async () => f.pending.length, count => count === 1);
  const streamCalls = () => calls.filter(call => call.path.endsWith("/events"));
  const admissions = () => calls.filter(call => call.path === runPath && call.method === "POST");
  const cancellations = () => calls.filter(call => call.path.endsWith("/cancel") && call.method === "POST");
  const settled = (status: SessionRun["status"]) => waitFor(runs, rows => rows.length === 1 && rows[0]?.status === status);
  const cancel = async (id: string) => {
    const response = await f.api.json(`${runPath}/${id}/cancel`, {}, "POST");
    assert.ok(response.ok, await response.clone().text());
  };
  const events = (id: string) => read<SessionRunEvent[]>(`${runPath}/${id}/events`);
  const detail = () => read<SessionDetail>(session);
  const usageCalls = () => calls.filter(call => call.path.endsWith("/usage"));
  return { ...f, invoke, cuts, modelWaiting, streamCalls, admissions, cancellations, read, runs, settled, cancel, events, detail, usageCalls };
}

function result(lines: CliLine[]) {
  const final = lines.filter(line => line.type === "result");
  assert.equal(final.length, 1);
  return final[0]!;
}

test("the real Launcher resumes a dropped Swarm event stream after the durable response cursor without admitting a second run", async t => {
  const f = await setup(t, { cut: { type: "assistant.response.settled", include: true } });
  const output = await f.invoke().completed;
  const cuts = f.cuts;
  assert.equal(cuts.length, 1);
  assert.ok(Number.isSafeInteger(cuts[0]) && cuts[0]! > 0);
  const final = result(output.lines);
  assert.equal(output.code, 0, final.error ?? output.stderr);
  assert.equal(output.lines.filter(row => row.type === "assistant.response.settled").length, 1);
  assert.equal(output.lines.filter(row => row.type === "run.completed").length, 1);
  assert.deepEqual(f.streamCalls().map(row => row.after), [0, cuts[0]]);
  assert.equal(f.admissions().length, 1);
  assert.equal(final.runId, (await f.runs())[0]?.id);
  assert.equal(final.content, "The owned task is complete.");
});

test("a failed first Launcher subscription recovers a completed Swarm answer and reuses its stored run identity", async t => {
  const f = await setup(t, { refuseAfterCompletion: true });
  const output = await f.invoke().completed;
  assert.equal(output.code, 0, output.stderr);
  const [run] = await f.settled("completed");
  assert.equal(result(output.lines).runId, run?.id);
  assert.equal(result(output.lines).content, "The owned task is complete.");
  assert.equal(output.lines.filter(row => row.type === "error").length, 0);
  assert.equal(output.lines.filter(row => row.type === "run.completed").length, 1);
  assert.equal(f.admissions().length, 1);
  assert.deepEqual(f.streamCalls().map(row => row.after), [0, 0]);
});

test("a Swarm cancellation hidden by a closed event stream is recovered from the persisted outcome with exit 130", async t => {
  const f = await setup(t, { cut: { type: "run.cancelled", include: false } });
  f.control.hold = true;
  const cli = f.invoke();
  await f.modelWaiting();
  const [run] = await f.runs();
  assert.ok(run);
  await f.cancel(run.id);
  const output = await cli.completed;
  assert.equal(output.code, 130, output.stderr);
  assert.equal(result(output.lines).status, "cancelled");
  assert.equal(result(output.lines).runId, run.id);
  assert.equal(f.cuts.length, 1);
  assert.equal(f.streamCalls().length, 1);
  assert.equal(f.admissions().length, 1);
  assert.equal((await f.events(run.id)).filter(row => row.event.type === "run.cancelled").length, 1);
  assert.equal((await f.detail()).messages.filter(row => row.role === "assistant").length, 0);
});

test("SIGINT at the real Launcher stops its active Swarm run and reports cancellation through JSONL", async t => {
  const f = await setup(t);
  f.control.hold = true;
  const cli = f.invoke();
  await f.modelWaiting();
  await waitFor(async () => f.streamCalls().length, count => count === 1);
  assert.equal(cli.child.kill("SIGINT"), true);
  const output = await cli.completed;
  assert.equal(output.signal, null);
  assert.equal(output.code, 130, output.stderr);
  const [run] = await f.settled("cancelled");
  assert.equal(result(output.lines).runId, run?.id);
  assert.equal(result(output.lines).status, "cancelled");
  assert.deepEqual(f.cancellations().map(row => row.path), [`/api/sessions/${f.sessionId}/runs/${run?.id}/cancel`]);
});

test("the Launcher wall-clock timeout stops a held Swarm model while preserving its own timed_out outcome", async t => {
  const f = await setup(t);
  f.control.hold = true;
  const cli = f.invoke(["--timeout", "8000"]);
  await f.modelWaiting();
  const output = await cli.completed;
  assert.equal(output.code, 1, output.stderr);
  assert.equal(result(output.lines).status, "timed_out");
  assert.equal(result(output.lines).content, null);
  const [run] = await f.settled("cancelled");
  assert.equal(result(output.lines).runId, run?.id);
  assert.equal(f.cancellations().length, 1);
  assert.equal((await f.detail()).messages.filter(row => row.role === "assistant").length, 0);
});

test("Launcher JSON on stdin preserves the Unicode prompt and resolved Artifact reference through a live Swarm turn", async t => {
  const f = await setup(t);
  const name = await f.upload("reference-observation.txt", "Calibrated response 0.81");
  const artifact = (await f.read<ScientificArtifact[]>(`/api/sessions/${f.sessionId}/artifacts`)).find(row => row.logicalName === name);
  assert.ok(artifact);
  const prompt = "比较本次观测与已保存的参考线 α。";
  const reference: ComposerReference = { kind: "artifact", id: artifact.id, label: "client-side alias" };
  const output = await f.invoke([], { stdin: JSON.stringify({ content: prompt, references: [reference] }) }).completed;
  assert.equal(output.code, 0, output.stderr);
  const [run] = await f.settled("completed");
  assert.equal(run?.prompt, prompt);
  assert.deepEqual(run?.references.map(row => [row.id, row.label]), [[artifact.id, name]]);
  assert.equal(result(output.lines).runId, run?.id);
  assert.ok(f.modelRequests.some(request => JSON.stringify(request.messages).includes(prompt) && JSON.stringify(request.messages).includes(`artifact_id=${artifact.id}`)));
});

test("Launcher treats non-JSON text beginning with a brace as the literal Swarm prompt", async t => {
  const f = await setup(t);
  const input = "{lab reading\n第二项测量：0.18}";
  const output = await f.invoke([], { stdin: input }).completed;
  assert.equal(output.code, 0, output.stderr);
  const [run] = await f.settled("completed");
  assert.equal(run?.prompt, input);
  assert.deepEqual(run?.references, []);
  const encoded = JSON.stringify(input).slice(1, -1);
  const userInputs = f.modelRequests.flatMap(request => request.messages as Array<{ role: string; content: string }>)
    .filter(row => row.role === "user").map(row => row.content);
  assert.ok(userInputs.some(content => content.includes(input) || content.includes(encoded)));
});

test("Launcher text mode writes the durable Swarm answer once and reports completion", async t => {
  const f = await setup(t);
  const answer = "本次配对测量 α = 0.842。";
  f.wireReplies.set(0, { text: answer });
  const output = await f.invoke([], { output: "text" }).completed;
  assert.equal(output.code, 0, output.stderr);
  const [run] = await f.settled("completed");
  const saved = (await f.detail()).messages.find(row => row.id === run?.assistantMessageId);
  assert.equal(saved?.content, answer);
  assert.equal(output.stdout.split(answer).length, 2);
  assert.match(output.stdout + output.stderr, /\[run\] completed/u);
  assert.equal(f.admissions().length, 1);
});

test("Launcher reports the actual successful Swarm answer when only the usage read fails", async t => {
  const f = await setup(t, { refuseUsage: true });
  const output = await f.invoke().completed;
  assert.equal(output.code, 0, output.stderr);
  const [run] = await f.settled("completed");
  const final = result(output.lines);
  assert.equal(final.runId, run?.id);
  assert.equal(final.content, "The owned task is complete.");
  assert.equal(final.usage, null);
  assert.equal(f.usageCalls().length, 1);
  const usage = await f.read<{ invocations: Array<{ runId: string }> }>(`/api/sessions/${f.sessionId}/usage`);
  assert.ok(usage.invocations.some(row => row.runId === run?.id));
});

test("Launcher reports one failed run and the actual provider rejection when Swarm cannot complete", async t => {
  const f = await setup(t);
  f.control.fail = true;
  const output = await f.invoke().completed;
  assert.equal(output.code, 1, output.stderr);
  const [run] = await f.settled("failed");
  const final = result(output.lines);
  assert.equal(final.runId, run?.id);
  assert.equal(final.status, "failed");
  assert.equal(final.content, null);
  assert.match(final.error ?? "", /401|credential refusal|Unauthorized/u);
  assert.equal(output.lines.filter(row => row.type === "error").length, 1);
  assert.equal(f.modelRequests.length, 1);
  assert.equal(f.admissions().length, 1);
});

test("two automatic Launcher Swarm runs reuse the CLI project and persist separate conversations", async t => {
  const f = await setup(t);
  const first = await f.invoke([], { stdin: "Record the first calibration.", automaticProject: true }).completed;
  const second = await f.invoke([], { stdin: "Record the later calibration.", automaticProject: true }).completed;
  assert.equal(first.code, 0, first.stderr);
  assert.equal(second.code, 0, second.stderr);
  const left = result(first.lines);
  const right = result(second.lines);
  assert.ok(left.sessionId && right.sessionId);
  assert.notEqual(left.sessionId, right.sessionId);
  const projects = (await f.read<Project[]>("/api/projects")).filter(row => row.name === "cli");
  assert.equal(projects.length, 1);
  for (const [receipt, prompt] of [[left, "Record the first calibration."], [right, "Record the later calibration."]] as const) {
    const stored = await f.read<SessionDetail>(`/api/sessions/${receipt.sessionId}`);
    assert.equal(stored.projectId, projects[0]?.id);
    assert.deepEqual(stored.messages.filter(row => row.role === "user").map(row => row.content), [prompt]);
    assert.equal(stored.messages.filter(row => row.role === "assistant").length, 1);
  }
});
