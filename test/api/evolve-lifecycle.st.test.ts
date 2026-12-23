// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.

/**
 * Evolve run lifecycle through the public HTTP API.
 *
 * The unit routes tests mount the handlers on a bare server with a fake
 * sidecar. This case starts the built API and the real Evolve sidecar instead,
 * then drives the four lifecycle paths a browser exercises against a real
 * search: a short run streamed over SSE, stopping a run that is holding a model
 * call, resuming the event stream with `?after=`, and retrying a failed run.
 *
 * The model is a loopback deepseek-wire SSE fixture owned by the test, so no
 * external service is reached and the same provider can be switched between
 * "produce a valid candidate" and "spend the output budget on hidden thinking".
 */

import { createTest } from "../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap", "model:mock"],
});
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanupTempDir } from "../../services/api/src/testing/temp-dir.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const pythonOverride = process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON?.trim();

/**
 * The UT slice provisions the service venv; the ST slice only builds the
 * repository. `uv run` creates or reuses the project environment in either
 * case, and an operator can point at an interpreter of their own. Runs inside
 * the test, so collection stays static.
 */
function sidecarCommand(): { command: string; args: string[] } {
  const args = ["-m", "uvicorn", "sciencediscovery_evolve.server:app", "--host", "127.0.0.1", "--port", "0"];
  if (pythonOverride) return { command: pythonOverride, args };
  return {
    command: "uv",
    args: ["run", "--frozen", "--project", "services/evolve", "--extra", "test", "--extra", "candidates", "python", ...args],
  };
}

const baselinePath = "baseline.py";
const baselineSource = "def solve(case):\n    return 0.4\n";
const baselineHash = createHash("sha256").update(baselineSource).digest("hex");

// The evaluator is the one the journey uses: per-call deadlines so a hostile
// candidate cannot hold the whole evaluation open, and a single mean score.
const evaluatorSource = `import os, json, traceback
import evaluator_support
shards = os.environ['SCIENCE_AGENT_SHARDS'].split(',')
scores, failures = [], []
try:
    import candidate
except Exception:
    result = {'valid': False, 'metrics': {'score': 0}, 'error': traceback.format_exc()}
else:
    for shard in shards:
        try:
            scores.append(float(evaluator_support.call_with_deadline(candidate.solve, int(shard), timeout=2.0)))
        except evaluator_support.DeadlineExceeded as error:
            failures.append('case %s: %s' % (shard, error))
        except Exception:
            failures.append('case %s: %s' % (shard, traceback.format_exc()))
    result = {'valid': True,
              'metrics': {'score': sum(scores) / len(scores) if scores else 0.0},
              'error': '; '.join(failures)}
with open(os.environ['SCIENCE_AGENT_RESULT'], 'w') as output:
    json.dump(result, output)
`;

type ScenarioKind = "success" | "cancel" | "capped";
interface Scenario {
  algorithm: string;
  calls: number;
  held?: import("node:http").ServerResponse;
  kind: ScenarioKind;
  name: string;
}
interface Service { child: ReturnType<typeof spawn>; closed: boolean; error: Error | null; log: string; name: string; url: string }

function sse(response: import("node:http").ServerResponse, delta: object, finish = "stop", completion = 20): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 10, completion_tokens: completion, total_tokens: completion + 10 } })}\n\n`);
  response.end("data: [DONE]\n\n");
}

test("evolve run lifecycle: SSE, stop, resume and retry", { timeout: 300000 }, async () => {
  const root = await mkdtemp(resolve(tmpdir(), "sd-evolve-lifecycle-"));
  const data = resolve(root, "data");
  await mkdir(data, { recursive: true });
  const token = randomUUID(), internal = randomUUID(), providerKey = randomUUID();
  const children: Service[] = [];
  const redact = (value: unknown): string => String(value).replaceAll(token, "[redacted]")
    .replaceAll(internal, "[redacted]").replaceAll(providerKey, "[redacted]");
  const logs = (): string => children.map((state) => `--- ${state.name} ---\n${state.log.slice(-4000)}`).join("\n");
  let origin = "";
  let providerFailure: Error | undefined;

  const until = async <T>(check: () => Promise<T | null | undefined> | T | null | undefined, timeout = 30000): Promise<T> => {
    const end = Date.now() + timeout;
    for (;;) {
      if (providerFailure) throw providerFailure;
      const result = await check();
      if (result) return result as T;
      if (Date.now() >= end) throw new Error("Timed out waiting for the product outcome");
      await new Promise((done) => setTimeout(done, 40));
    }
  };

  const start = async (command: string, args: string[], env: Record<string, string>, pattern: RegExp, name: string): Promise<string> => {
    const child = spawn(command, args, {
      cwd: repoRoot,
      env: { PATH: process.env.PATH, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const state: Service = { child, closed: false, error: null, log: "", name, url: "" };
    children.push(state);
    child.on("error", (error) => { state.error = error; });
    child.on("close", () => { state.closed = true; });
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on("data", (chunk) => {
        state.log += redact(chunk);
        state.url ||= chunk.toString().match(pattern)?.[1] ?? "";
      });
    }
    return until(() => {
      if (state.error || child.exitCode !== null) {
        throw new Error(`${name} unavailable: ${state.error ?? state.log.slice(-4000)}`);
      }
      return state.url;
    }, 120000);
  };

  const call = async (path: string, body?: unknown, method: string = body === undefined ? "GET" : "POST"): Promise<{ body: any; status: number; text: string }> => {
    const response = await fetch(origin + path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60000),
    });
    const text = await response.text();
    assert.ok(response.ok, `${path}: ${response.status} ${text}`);
    return { body: JSON.parse(text), status: response.status, text };
  };
  const api = async (path: string, body?: unknown, method?: string): Promise<any> => (await call(path, body, method)).body;

  const readSse = async (path: string): Promise<Array<{ event: { type: string }; sequence: number }>> => {
    const response = await fetch(origin + path, {
      headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
      signal: AbortSignal.timeout(120000),
    });
    const body = await response.text();
    assert.equal(response.status, 200, `${path}: ${body}`);
    return body.split("\n\n").filter((frame) => frame.trim()).map((frame) => {
      const line = frame.split("\n").find((item) => item.startsWith("data: "));
      assert.ok(line, `frame without data: ${frame}`);
      return JSON.parse(line.slice(6));
    });
  };

  // Both Agent turns and candidate requests carry the session's model name.
  // A late request from an earlier search must never satisfy another stop check.
  const scenarios = new Map<string, Scenario>();
  const provider = createServer(async (request, response) => {
    try {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      assert.equal(request.headers.authorization, `Bearer ${providerKey}`);
      assert.equal(body.stream, true);
      const scenario = scenarios.get(body.model);
      assert.ok(scenario, `Unexpected lifecycle model: ${body.model}`);
      const main = Boolean(body.tools?.length);
      if (main) {
        const lastUser = body.messages.findLastIndex((message: { role: string }) => message.role === "user");
        // A completion wake reports the previous search without submitting another.
        if (JSON.stringify(body.messages.slice(lastUser)).includes("[Execution notifications]")) {
          sse(response, { role: "assistant", content: "Background search finished." });
          return;
        }
        const results = body.messages.slice(lastUser + 1).filter((message: { role: string }) => message.role === "tool");
        const intent = results.length === 0
          ? { name: "get_evolve_budget", arguments: {} }
          : results.length === 1
            ? {
              name: "create_evolve_run",
              arguments: {
                algorithm: scenario.algorithm,
                mode: "custom_script",
                statement: "Improve the deterministic bounded score",
                howScored: "Mean solve value on held-out cases",
                startingPointPath: baselinePath,
                evaluatorSource,
                split: { gateShards: 8, rolloutShards: 4, testShards: 2, seed: 0, shardRows: 1, trainRows: null },
                expansions: 4,
                workers: 1,
              },
            }
            : undefined;
        sse(response, intent
          ? { role: "assistant", tool_calls: [{ index: 0, id: randomUUID(), type: "function", function: { name: intent.name, arguments: JSON.stringify(intent.arguments) } }] }
          : { role: "assistant", content: "Background search submitted." }, intent ? "tool_calls" : "stop");
        return;
      }
      scenario.calls += 1;
      if (scenario.kind === "cancel") {
        assert.ok(!scenario.held, `Duplicate held request for ${scenario.name}`);
        scenario.held = response;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.flushHeaders();
        response.write(": waiting for a candidate\n\n");
        return;
      }
      if (scenario.kind === "capped") {
        // Spend the whole output budget on hidden thinking and say nothing:
        // the path the real sidecar records as a failed search.
        sse(response, { role: "assistant", content: "" }, "length", body.max_tokens);
        return;
      }
      sse(response, { role: "assistant", content: `\`\`\`python\n"""Improved candidate ${scenario.calls}."""\ndef solve(case):\n    return ${0.5 + scenario.calls / 100}\n\`\`\`` });
    } catch (error) {
      providerFailure = error instanceof Error ? error : new Error(String(error));
      response.writeHead(500).end(redact(error));
    }
  });
  await new Promise<void>((done) => provider.listen(0, "127.0.0.1", () => done()));
  const providerUrl = `http://127.0.0.1:${(provider.address() as import("node:net").AddressInfo).port}/v1`;

  // F16 (issue #1690): switching a Session to `always_allow` requires a provider
  // with a proven sandbox. Point the built API at a loopback Runner stub that
  // reports the Linux bubblewrap capability this suite runs under; every other
  // path is 404, the same as the unreachable default for the paths this suite
  // does not use.
  const runner = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://runner.test");
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (url.pathname === "/execution-capability") {
      return send(200, { checkedAt: new Date().toISOString(), dependencyAvailable: true, instanceId: "evolve-lifecycle-runner",
        ready: true, reason: "ready", sandbox: "bubblewrap", sandboxUsable: true });
    }
    if (url.pathname === "/health") {
      return send(200, { status: "ok", sandbox: "bubblewrap", scientificEnvs: { available: false, enabled: false } });
    }
    send(404, {});
  });
  await new Promise<void>((done) => runner.listen(0, "127.0.0.1", () => done()));
  const runnerUrl = `http://127.0.0.1:${(runner.address() as import("node:net").AddressInfo).port}`;

  try {
    // 1. Built API and the real sidecar, plus a loopback model.
    const sidecarRun = sidecarCommand();
    const sidecar = await start(sidecarRun.command, sidecarRun.args,
      {
        PYTHONPATH: resolve(repoRoot, "services/evolve/src"),
        SCIENCE_AGENT_DATA_DIR: data,
        SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN: internal,
      },
      /Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/,
      "sidecar");
    assert.equal((await fetch(`${sidecar}/health`)).status, 200);

    const reservation = createServer();
    await new Promise<void>((done) => reservation.listen(0, "127.0.0.1", () => done()));
    const port = (reservation.address() as import("node:net").AddressInfo).port;
    await new Promise<void>((done) => reservation.close(() => done()));
    origin = await start(process.execPath, [resolve(repoRoot, "services/api/dist/server.js")], {
      SCIENCE_AGENT_DATA_DIR: data,
      SCIENCE_AGENT_AUTH_TOKEN: token,
      SCIENCE_AGENT_PORT: String(port),
      SCIENCE_AGENT_HOST: "127.0.0.1",
      SCIENCE_AGENT_EVOLVE_URL: sidecar,
      SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN: internal,
      SCIENCE_AGENT_RUNNER_URL: runnerUrl,
      SCIENCE_AGENT_SAMPLE_SESSION: "0",
      SCIENCE_AGENT_MODEL_CATALOG_PATH: resolve(root, "absent-catalog"),
      SCIENCE_AGENT_USAGE_EXCHANGE_RATES_ENABLED: "0",
      SCIENTIFIC_ENVS: "0",
    }, /listening on (http:\/\/127\.0\.0\.1:\d+)/, "api");
    await until(async () => {
      const health = await fetch(`${origin}/health`);
      if (health.status === 503) {
        assert.equal((await health.json()).liveness, "starting");
        return false;
      }
      assert.equal(health.status, 200);
      return true;
    });

    const project = await api("/api/projects", { name: "Evolve lifecycle ST" });

    const settled = async (sessionId: string, runId: string, timeout = 90000): Promise<any> =>
      until(async () => {
        const runs = await api(`/api/evolve/runs?sessionId=${sessionId}`);
        const run = runs.find((item: { id: string }) => item.id === runId);
        if (!run) throw new Error(`run ${runId} disappeared from the session list`);
        return ["pending", "running"].includes(run.status) ? null : run;
      }, timeout);

    const submit = async (current: Scenario) => {
      const modelName = `synthetic-${current.name}`;
      scenarios.set(modelName, current);
      const model = await api("/api/models", {
        name: `Synthetic DeepSeek ${current.name}`,
        model: modelName,
        baseUrl: providerUrl,
        apiProtocol: "openai-chat-completions",
        apiVariant: "deepseek",
        apiToken: providerKey,
        proxyPolicy: "none",
        thinkingMode: "enabled",
        thinkingEffort: "low",
      });
      const created = await api(`/api/projects/${project.id}/sessions`, { title: current.name });
      const session = await api(`/api/sessions/${created.id}`, {
        modelId: model.id,
        thinkingMode: "enabled",
        thinkingEffort: "low",
        enabledConnectorIds: [],
        enabledSkillIds: [],
        semanticReviewEnabled: false,
      }, "PATCH");
      await api(`/api/sessions/${session.id}`, { approvalMode: "always_allow" }, "PATCH");
      await api(`/api/sessions/${session.id}/reviewer-specialist/settings`, {
        automaticReviewEnabled: false,
        level: "quick",
      }, "PUT");

      const scope = `/api/sessions/${session.id}`;
      const form = new FormData();
      form.append("files", new Blob([baselineSource], { type: "text/x-python" }), baselinePath);
      const uploaded = await fetch(`${origin}${scope}/workspace/upload`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: form,
        signal: AbortSignal.timeout(15000),
      });
      const uploadText = await uploaded.text();
      assert.equal(uploaded.status, 201, uploadText);
      const upload = JSON.parse(uploadText);
      assert.equal(upload.uploaded[0].hash, baselineHash);

      const response = await fetch(`${origin}${scope}/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ content: `Start ${current.algorithm} background search ${current.name}.` }),
        signal: AbortSignal.timeout(120000),
      });
      assert.equal(response.status, 200);
      const stream = await response.text();
      if (providerFailure) throw providerFailure;
      assert.match(stream, /"type":"run.completed"/);
      assert.doesNotMatch(stream, /"type":"run.failed"/);

      const run = (await api(`/api/evolve/runs?sessionId=${session.id}`))[0];
      if (!run) {
        const relevant = stream.split("\n\n")
          .filter((frame) => /tool_execution_end|run\.failed|"error"/.test(frame))
          .join("\n\n");
        throw new Error(`no evolve run after the turn: ${(relevant || stream).slice(-8000)}`);
      }
      return { run, session, scenario: current };
    };

    // 2. A short real search, followed over SSE.
    const success = await submit({ algorithm: "puct", calls: 0, kind: "success", name: "short-search" });
    const liveEvents = await readSse(`/api/evolve/runs/${success.run.id}/events`);
    const types = liveEvents.map((record) => record.event.type);
    assert.ok(types.includes("search_started"), `search_started missing from ${JSON.stringify(types)}`);
    assert.ok(types.includes("expanded"), `no candidate event in ${JSON.stringify(types)}`);
    const finished = await settled(success.session.id, success.run.id);
    assert.equal(finished.status, "succeeded", JSON.stringify(finished));

    // 3. Stop a run that is holding a model call, then stop it again.
    const running = await submit({ algorithm: "puct", calls: 0, kind: "cancel", name: "held-search" });
    const held = await until(() => running.scenario.held, 60000);
    assert.equal(held.closed, false);
    const stopAccepted = await call(`/api/evolve/runs/${running.run.id}/stop`, {}, "POST");
    assert.equal(stopAccepted.status, 202);
    assert.equal(stopAccepted.body.stopping, true);
    const stoppedRecord = await settled(running.session.id, running.run.id);
    assert.equal(stoppedRecord.status, "stopped", JSON.stringify(stoppedRecord));
    await until(() => held.closed, 15000);
    const stopAgain = await call(`/api/evolve/runs/${running.run.id}/stop`, {}, "POST");
    assert.equal(stopAgain.status, 200);
    assert.equal(stopAgain.body.id, running.run.id);
    assert.equal(stopAgain.body.status, "stopped");

    // 3b. Deleting the Session stops the search it still owns. The delete guard
    // only knows conversation runs, so this is the path that used to leave the
    // sidecar expanding against a Session nobody could open.
    const owned = await submit({ algorithm: "puct", calls: 0, kind: "cancel", name: "delete-owned-search" });
    const ownedHeld = await until(() => owned.scenario.held, 60000);
    assert.equal(ownedHeld.closed, false);
    const removed = await call(`/api/sessions/${owned.session.id}`, { confirmationId: owned.session.id }, "DELETE");
    assert.equal(removed.status, 200, removed.text);
    const removedRecord = await settled(owned.session.id, owned.run.id);
    assert.equal(removedRecord.status, "stopped", JSON.stringify(removedRecord));
    await until(() => ownedHeld.closed, 15000);

    // 4. Resume the stream from a sequence number; malformed cursors are 400.
    const all = await api(`/api/evolve/runs/${success.run.id}/events`) as Array<{ event: { type: string }; sequence: number }>;
    assert.ok(all.length > 1, "a settled run should have more than one event");
    const after = all[Math.floor(all.length / 2)]!.sequence;
    const replay = await readSse(`/api/evolve/runs/${success.run.id}/events?after=${after}`);
    assert.ok(replay.length > 0, "a mid-stream cursor should still replay the tail");
    assert.deepEqual(replay.map((record) => record.sequence), all.filter((record) => record.sequence > after).map((record) => record.sequence));
    assert.ok(replay.every((record) => record.sequence > after), "resume replayed an event the client already had");
    const bad = await fetch(`${origin}/api/evolve/runs/${success.run.id}/events?after=abc`, {
      headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
    });
    assert.equal(bad.status, 400, await bad.text());

    // 5. A failed run can be retried from its frozen goal.
    const failed = await submit({ algorithm: "openevolve", calls: 0, kind: "capped", name: "capped-search" });
    const failedRecord = await settled(failed.session.id, failed.run.id);
    assert.equal(failedRecord.status, "failed", JSON.stringify(failedRecord));
    failed.scenario.kind = "success";
    failed.scenario.calls = 0;
    const retry = await call(`/api/evolve/runs/${failed.run.id}/retry`, {}, "POST");
    assert.equal(retry.status, 201);
    const retried = retry.body;
    assert.notEqual(retried.id, failed.run.id);
    assert.equal(retried.retryOfRunId, failed.run.id);
    assert.equal((await settled(failed.session.id, retried.id)).status, "succeeded");
    const searches = await api(`/api/evolve/runs?sessionId=${success.session.id}`);
    assert.deepEqual(searches.map((run: { id: string }) => run.id), [success.run.id], "Completion must not start another search");
  } catch (error) {
    const detail = error instanceof Error ? error.stack ?? error.message : String(error);
    throw new Error(`${detail}\n${logs()}`);
  } finally {
    try {
      for (const state of children.reverse()) {
        state.child.kill("SIGTERM");
        const end = Date.now() + 5000;
        while (!state.closed && Date.now() < end) await new Promise((done) => setTimeout(done, 40));
        if (!state.closed) state.child.kill("SIGKILL");
      }
    } finally {
      try {
        provider.closeAllConnections();
        await new Promise<void>((done) => provider.close(() => done()));
        runner.closeAllConnections();
        await new Promise<void>((done) => runner.close(() => done()));
      } finally {
        await cleanupTempDir(root, { label: "evolve-lifecycle dataDir" });
      }
    }
  }
});
