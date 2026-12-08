// Pins the sd-mock-hyperbot fixture contract used by the Windows Hyperbot
// package perf smoke: port 0 bind, Bearer auth, host-executions + SSE that
// reaches succeeded with a model.call_started for the fixed-route modelId.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "..", "scripts", "sd-mock-hyperbot.mjs");
const token = "sd-smoke-hyperbot-fixture-token";

async function startStub(extraEnv = {}) {
  const dir = await mkdtemp(join(tmpdir(), "sd-mock-hyperbot-"));
  const logPath = join(dir, "out.log");
  const out = createWriteStream(logPath);
  await once(out, "open");
  const child = spawn(process.execPath, [script, "0"], {
    stdio: ["ignore", out, "pipe"],
    env: { ...process.env, ...extraEnv },
  });
  let port = null;
  for (let i = 0; i < 50; i++) {
    if (child.exitCode !== null) break;
    try {
      const txt = await readFile(logPath, "utf8");
      const m = /listening on 127\.0\.0\.1:(\d+)/.exec(txt);
      if (m) { port = m[1]; break; }
    } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  return { child, port, dir, logPath };
}

async function stopStub(handle) {
  if (handle.child.exitCode === null) {
    handle.child.kill("SIGTERM");
    await Promise.race([once(handle.child, "exit"), new Promise((r) => setTimeout(r, 1000))]);
    if (handle.child.exitCode === null) handle.child.kill("SIGKILL");
  }
  await rm(handle.dir, { recursive: true, force: true });
}

test("sd-mock-hyperbot binds port 0 and completes a fixed-route host execution", async () => {
  const handle = await startStub();
  try {
    assert.ok(handle.port, `stub did not print a bound port (log ${handle.logPath})`);
    const base = `http://127.0.0.1:${handle.port}`;
    const externalId = "sd-fixture-external";
    const submit = await fetch(`${base}/v1/host-executions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ version: 1, externalId, input: "smoke", modelRoute: "science-text" }),
    });
    assert.equal(submit.status, 202);
    const submitted = await submit.json();
    assert.equal(submitted.externalId, externalId);
    assert.equal(submitted.run.state, "queued");

    const events = await fetch(`${base}/v1/host-executions/${externalId}/events`, {
      headers: { authorization: `Bearer ${token}`, accept: "text/event-stream", "last-event-id": "0" },
    });
    assert.equal(events.status, 200);
    assert.match(events.headers.get("content-type") || "", /text\/event-stream/);
    const body = await events.text();
    assert.match(body, /"type":"model\.call_started"/);
    assert.match(body, /"modelId":"sd-mock"/);
    assert.match(body, /"purpose":"agent"/);
    assert.match(body, /"type":"run\.state_changed"/);
    assert.match(body, /"state":"succeeded"/);

    const view = await fetch(`${base}/v1/host-executions/${externalId}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(view.status, 200);
    const settled = await view.json();
    assert.equal(settled.run.state, "succeeded");
    assert.equal(settled.run.output, "smoke-first-chat-ok");
  } finally {
    await stopStub(handle);
  }
});

test("sd-mock-hyperbot rejects missing Bearer and honors SD_MOCK_HYPERBOT_MODEL", async () => {
  const handle = await startStub({ SD_MOCK_HYPERBOT_MODEL: "custom-model" });
  try {
    assert.ok(handle.port);
    const base = `http://127.0.0.1:${handle.port}`;
    const denied = await fetch(`${base}/v1/host-executions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(denied.status, 401);

    const submit = await fetch(`${base}/v1/host-executions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ externalId: "x1", input: "hi", modelRoute: "science-text" }),
    });
    assert.equal(submit.status, 202);
    const events = await fetch(`${base}/v1/host-executions/x1/events`, {
      headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
    });
    const body = await events.text();
    assert.match(body, /"modelId":"custom-model"/);
  } finally {
    await stopStub(handle);
  }
});
