// Pins the sd-mock-model fixture contract (F34, round-16): port 0 must
// let the kernel assign AND bind atomically (no bind→close→listen TOCTOU
// window — the old probe could hand the smoke a port another process took
// between the probe and the listen, leaving a registered-but-dead
// endpoint), and the actually-bound port must be printed on stdout for
// the smoke to read.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as net from "node:net";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // test/ -> application/

function startMock(args) {
  const logPath = join(tmpdir(), `sd-mock-test.${process.pid}.${Date.now()}.log`);
  const child = spawn(process.execPath, [join(here, "scripts", "sd-mock-model.mjs"), ...args], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (c) => { out += c; });
  child.stderr.on("data", (c) => { out += c; });
  return { child, getOut: () => out, logPath };
}

function waitFor(child, out, predicate, timeoutMs = 5000) {
  const start = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      if (predicate()) return resolve(true);
      if (Date.now() - start > timeoutMs) return resolve(false);
      setTimeout(tick, 50);
    };
    tick();
  });
}

test("port 0: the kernel-assigned port is printed on stdout and serves the SSE chain", async () => {
  const { child, getOut } = startMock(["0"]);
  try {
    const listening = await waitFor(child, getOut, () => /listening on 127\.0\.0\.1:(\d+)/.test(getOut()));
    assert.ok(listening, `mock printed its bound port: ${getOut()}`);
    const port = Number(getOut().match(/listening on 127\.0\.0\.1:(\d+)/)[1]);
    assert.ok(port > 0, "the assigned port is a real port number");
    // the endpoint actually serves the OpenAI-compatible SSE chain
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "sd-mock", messages: [] }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes("data: {"));
    assert.ok(text.includes("[DONE]"), "the stream closes with [DONE]");
    assert.ok(text.includes("smoke-first-chat-ok"), "the fixed answer rides the first delta");
  } finally {
    child.kill("SIGTERM");
  }
});

test("a non-numeric port argument is a usage error (exit 2), never a silent listen", async () => {
  const { child, getOut } = startMock(["not-a-port"]);
  const code = await new Promise((resolve) => child.on("exit", (c) => resolve(c)));
  assert.equal(code, 2);
  assert.ok(getOut().includes("usage"), `the usage message prints: ${getOut()}`);
});

test("an explicit port binds the exact port asked for; two port-0 instances never collide", async () => {
  // F41: this test's own title used to claim the explicit-port path while
  // only starting two port-0 instances — the explicit branch and the
  // non-numeric guard were never exercised. Pick a genuinely free port
  // (kernel-assigned), then ask for it BY NUMBER.
  const freePort = await new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
  const { child, getOut } = startMock([String(freePort)]);
  try {
    const listening = await waitFor(child, getOut, () => new RegExp(`listening on 127\\.0\\.0\\.1:${freePort}\\b`).test(getOut()));
    assert.ok(listening, `the mock bound the EXPLICIT port it was given: ${getOut()}`);
    const res = await fetch(`http://127.0.0.1:${freePort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "sd-mock", messages: [] }),
    });
    assert.equal(res.status, 200, "the explicit port serves the SSE chain");
  } finally {
    child.kill("SIGTERM");
  }
  // the TOCTOU half stays: two port-0 instances never report the same port
  const { child: a, getOut: getA } = startMock(["0"]);
  const { child: b, getOut: getB } = startMock(["0"]);
  try {
    const la = await waitFor(a, getA, () => /listening on 127\.0\.0\.1:(\d+)/.test(getA()));
    const lb = await waitFor(b, getB, () => /listening on 127\.0\.0\.1:(\d+)/.test(getB()));
    assert.ok(la && lb, "both instances listen");
    const pa = getA().match(/listening on 127\.0\.0\.1:(\d+)/)[1];
    const pb = getB().match(/listening on 127\.0\.0\.1:(\d+)/)[1];
    assert.notEqual(pa, pb, "two kernel-assigned ports never collide");
  } finally {
    a.kill("SIGTERM");
    b.kill("SIGTERM");
  }
});
