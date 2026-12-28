// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import type { Project, Session, SessionDetail, SessionRun } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { repositoryPath } from "../../../test/helpers/repository.js";
import { nativeArtifactFixture } from "./native-artifact.fixture.js";
import { sandboxedRunnerFixture } from "./http.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

type Fixture = Awaited<ReturnType<typeof cliFixture>>;
type RecordLine = { type: string; sessionId?: string; projectId?: string; runId?: string; code?: string; status?: string; content?: string; message?: string; baseUrl?: string };

async function checked<T>(response: Response, status = 200) {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function cliFixture(t: TestContext) {
  // F16: the CLI's `--auto-approve` and structured `approvalMode: always_allow`
  // require a provider with a proven sandbox; the stub reports the Linux
  // bubblewrap semantics these cases run under.
  const runner = await sandboxedRunnerFixture(t);
  const fixture = await nativeArtifactFixture(t, { runnerUrl: runner.url });
  const { api } = fixture;
  const cwd = resolve(api.root, "owned-cli-cwd");
  await mkdir(cwd);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(SCIENCE_|SCIENTIFIC_ENVS$|NODE_OPTIONS$)/iu.test(name)));
  const invoke = (args: string[], options: {
    input?: string | Buffer[];
    connection?: boolean;
    env?: NodeJS.ProcessEnv;
  } = {}) => new Promise<{ code: number; stdout: string; stderr: string }>((done, reject) => {
    const connection = (options.connection ?? true)
      ? ["--host", "127.0.0.1", "--port", new URL(api.origin).port, "--data-dir", api.root, "--token", api.config.authToken] : [];
    const child = execFile(process.execPath, [
      "--import", import.meta.resolve("tsx"), repositoryPath("services/launcher/src/main.ts"), "run", ...connection, ...args,
    ], { cwd, env: { ...env, ...options.env }, timeout: 30_000, windowsHide: true },
    (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") return reject(error);
      done({ code: typeof error?.code === "number" ? error.code : 0, stdout, stderr });
    });
    child.stdin?.on("error", reject);
    if (Array.isArray(options.input)) {
      for (const bytes of options.input) child.stdin?.write(bytes);
      child.stdin?.end();
    } else {
      child.stdin?.end(options.input);
    }
  });
  return { ...fixture, invoke, cwd };
}

function records(stdout: string): RecordLine[] {
  return stdout.trim().split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line) as RecordLine);
}

function completed(output: Awaited<ReturnType<Fixture["invoke"]>>) {
  assert.equal(output.code, 0, output.stderr + output.stdout);
  const results = records(output.stdout).filter(line => line.type === "result");
  assert.equal(results.length, 1);
  const result = results[0]!;
  assert.equal(result.status, "completed");
  assert.equal(result.content, "The owned task is complete.");
  assert.ok(result.sessionId);
  assert.ok(result.runId);
  return { ...result, sessionId: result.sessionId, runId: result.runId };
}

async function detail(f: Fixture, id: string = f.sessionId) {
  return checked<SessionDetail>(await f.api.request(`/api/sessions/${id}`));
}

async function modelId(f: Fixture) {
  const models = await checked<Array<{ id: string; name: string }>>(await f.api.request("/api/models"));
  const model = models.find(value => value.name === "owned native artifact");
  assert.ok(model);
  return model.id;
}

test("a piped UTF-8 prompt with newlines reaches the real model and durable transcript intact", async t => {
  const f = await cliFixture(t);
  const prompt = "测量结果 🧪 かくにん\n第二行保留";
  const bytes = Buffer.from(prompt);
  const split = bytes.indexOf(Buffer.from("🧪")) + 2;
  const result = completed(await f.invoke(["--auto-approve", "--session", f.sessionId, "--stdin"], {
    input: [bytes.subarray(0, split), bytes.subarray(split)],
  }));
  assert.equal(result.sessionId, f.sessionId);
  assert.equal((await detail(f)).messages.find(message => message.role === "user")?.content, prompt);
  assert.ok(f.modelRequests.some(request => JSON.stringify(request.messages).includes("测量结果 🧪")));
});

test("structured stdin resolves artifact context through the real project and records the canonical reference", async t => {
  const f = await cliFixture(t);
  await f.upload("owned-cli-note.md", "Owned measurement for reference resolution.");
  const items = await checked<Array<{ id: string; name: string }>>(await f.api.request(`/api/projects/${f.project.id}/artifacts`));
  const artifact = items.find(item => item.name === "owned-cli-note.md");
  assert.ok(artifact);
  completed(await f.invoke(["--stdin"], { input: JSON.stringify({
    content: "Use the reference for a calibrated answer.",
    approvalMode: "always_allow",
    sessionId: f.sessionId,
    references: [{ kind: "artifact", label: "unverified client label", id: artifact.id }],
  }) }));
  const reference = (await detail(f)).messages.find(message => message.role === "user")?.references?.[0];
  assert.equal(reference?.id, artifact.id);
  assert.equal(reference?.label, "owned-cli-note.md");
  assert.equal(reference?.projectId, f.project.id);
  assert.ok(f.modelRequests.some(request => JSON.stringify(request.messages).includes(`artifact_id=${artifact.id}`)));
});

test("a brace-led scientific note with unparseable JSON is preserved as plain problem text", async t => {
  const f = await cliFixture(t);
  const prompt = "{t: measurement window, x: observed values}\nEstimate the mean of x.";
  completed(await f.invoke(["--auto-approve", "--session", f.sessionId, "--content", prompt]));
  assert.equal((await detail(f)).messages.find(message => message.role === "user")?.content, prompt);
  assert.equal(f.modelRequests.length, 1);
});

test("the session option overrides a conflicting structured-input session without adding a run to that other session", async t => {
  const f = await cliFixture(t);
  const other = await checked<Session>(await f.api.json(`/api/projects/${f.project.id}/sessions`, {
    title: "Structured input session", modelId: await modelId(f),
  }, "POST"), 201);
  const output = await f.invoke(["--session", f.sessionId, "--stdin"], { input: JSON.stringify({
    content: "CLI session precedence marker.",
    sessionId: other.id, approvalMode: "always_allow",
  }) });
  assert.equal(completed(output).sessionId, f.sessionId);
  assert.equal((await detail(f)).messages[0]?.content, "CLI session precedence marker.");
  assert.deepEqual((await detail(f, other.id)).messages, []);
  assert.deepEqual(await checked<SessionRun[]>(await f.api.request(`/api/sessions/${other.id}/runs`)), []);
});

test("a project option starts a new session using the selected model and review mode", async t => {
  const f = await cliFixture(t);
  const model = await modelId(f);
  const result = completed(await f.invoke([
    "--project", f.project.id, "--model", model, "--review", "manual", "--auto-approve", "Follow up in a new session.",
  ]));
  assert.notEqual(result.sessionId, f.sessionId);
  const saved = await detail(f, result.sessionId);
  assert.equal(saved.projectId, f.project.id);
  assert.equal(saved.reviewMode, "manual");
  const run = await checked<SessionRun>(await f.api.request(`/api/sessions/${result.sessionId}/runs/${result.runId}`));
  assert.equal(run.settingsSnapshot.modelId, model);
  assert.deepEqual((await detail(f)).messages, []);
});

test("two invocations without a project reuse one CLI project with one durable conversation per invocation", async t => {
  const f = await cliFixture(t);
  const model = await modelId(f);
  await checked(await f.api.json("/api/settings", { modelId: model }));
  const first = completed(await f.invoke(["--auto-approve", "--model", model, "First default CLI conversation."]));
  await f.api.stop();
  await f.api.start();
  const second = completed(await f.invoke(["--auto-approve", "--model", model, "Second default CLI conversation."]));
  const projects = await checked<Project[]>(await f.api.request("/api/projects"));
  const cli = projects.filter(project => project.name === "cli");
  assert.equal(cli.length, 1);
  assert.notEqual(first.sessionId, second.sessionId);
  const sessions = await checked<Session[]>(await f.api.request(`/api/projects/${cli[0]!.id}/sessions`));
  assert.deepEqual(new Set(sessions.map(session => session.id)), new Set([first.sessionId, second.sessionId]));
});

test("non-interactive execution without approval intent exits before altering the existing session or calling the model", async t => {
  const f = await cliFixture(t);
  const before = await detail(f);
  const output = await f.invoke(["--session", f.sessionId, "Do not admit a governance-ambiguous task."]);
  assert.equal(output.code, 1);
  assert.deepEqual(records(output.stdout).map(item => [item.type, item.code]), [["error", "NON_INTERACTIVE_NO_AUTO_APPROVE"]]);
  assert.deepEqual(await detail(f), before);
  assert.equal(f.modelRequests.length, 0);
});

test("a restored conversation accepts a CLI follow-up under its original identity and retains its earlier text", async t => {
  const f = await cliFixture(t);
  const prior = completed(await f.invoke(["--session", f.sessionId, "--auto-approve", "Initial CLI observation."]));
  await checked(await f.api.request(`/api/sessions/${f.sessionId}/archive`, { method: "POST" }));
  await f.api.stop();
  await f.api.start();
  await checked(await f.api.request(`/api/sessions/${f.sessionId}/restore`, { method: "POST" }));
  const followup = completed(await f.invoke(["--session", f.sessionId, "--auto-approve", "CLI follow-up after restoring."]));
  assert.equal(followup.sessionId, prior.sessionId);
  assert.notEqual(followup.runId, prior.runId);
  assert.deepEqual((await detail(f)).messages.filter(message => message.role === "user").map(message => message.content),
    ["Initial CLI observation.", "CLI follow-up after restoring."]);
  assert.ok(f.modelRequests.some(request => JSON.stringify(request.messages).includes("Initial CLI observation.")
    && JSON.stringify(request.messages).includes("CLI follow-up after restoring.")));
});

test("the real model refusing credentials makes the CLI fail with one error and the same persisted run identity", async t => {
  const f = await cliFixture(t);
  f.control.fail = true;
  const output = await f.invoke(["--session", f.sessionId, "--auto-approve", "Task receiving an upstream refusal."]);
  assert.equal(output.code, 1);
  const events = records(output.stdout);
  const failures = events.filter(item => item.type === "error");
  assert.equal(failures.length, 1);
  assert.match(failures[0]?.message ?? "", /owned credential refusal/);
  const final = events.find(item => item.type === "result");
  assert.equal(final?.status, "failed");
  assert.ok(final?.runId);
  assert.equal(final.runId, failures[0]?.runId);
  const run = await checked<SessionRun>(await f.api.request(`/api/sessions/${f.sessionId}/runs/${final.runId}`));
  assert.equal(run.status, "failed");
  assert.ok(!(await detail(f)).messages.some(item => item.content === "The owned task is complete."));
});

test("explicit text mode emits the streamed assistant answer once and places progress messages on stderr", async t => {
  const f = await cliFixture(t);
  const output = await f.invoke(["--session", f.sessionId, "--auto-approve", "--output", "text", "Summarize in text mode."]);
  assert.equal(output.code, 0, output.stderr);
  assert.equal(output.stdout.trim(), "The owned task is complete.");
  assert.match(output.stderr, /\[run\] completed/);
  assert.match(output.stderr, /\[status\] run\.started/);
  assert.equal((await detail(f)).messages.at(-1)?.content, output.stdout.trim());
});

test("a relative explicit env file selects the running API while a process credential takes precedence over file values", async t => {
  const f = await cliFixture(t);
  const port = new URL(f.api.origin).port;
  await writeFile(resolve(f.cwd, ".env"), "SCIENCE_AGENT_PORT=1\n");
  await writeFile(resolve(f.cwd, "owned connection.env"),
    `export SCIENCE_AGENT_PORT="${port}"\nSCIENCE_AGENT_AUTH_TOKEN='not the correct credential'\n`);
  const output = await f.invoke([
    "--env-file", "owned connection.env", "--session", f.sessionId, "--auto-approve", "Read an explicit settings file.",
  ], { connection: false, env: { SCIENCE_AGENT_AUTH_TOKEN: f.api.config.authToken } });
  assert.equal(completed(output).sessionId, f.sessionId);
  assert.equal(records(output.stdout).find(line => line.type === "meta")?.baseUrl, f.api.origin);
  assert.doesNotMatch(output.stdout, /not the correct credential|owned-control-token/);
});

test("the CLI reads the persisted installation token when no explicit credential is available", async t => {
  const f = await cliFixture(t);
  const data = resolve(f.cwd, "installed data");
  const secrets = resolve(data, "secrets");
  await mkdir(secrets, { recursive: true });
  const path = resolve(secrets, "auth-token");
  const stored = ` ${f.api.config.authToken}\r\n`;
  await writeFile(path, stored);
  const output = await f.invoke([
    "--data-dir", data, "--port", new URL(f.api.origin).port,
    "--session", f.sessionId, "--auto-approve", "Use the installed credential.",
  ], { connection: false });
  assert.equal(completed(output).sessionId, f.sessionId);
  assert.equal(await readFile(path, "utf8"), stored);
  assert.doesNotMatch(output.stderr + output.stdout, /owned-control-token/);
});
