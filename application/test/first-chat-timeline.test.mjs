// Pins the first-chat-timeline CLI contract.
//
// This tool exists because "the first chat takes N seconds" has two honest
// answers depending on which instrument the log offers, and a third dishonest
// one if you report only the app side. The tests below pin the parts that are
// easy to get subtly wrong:
//
//   1. marker mode  — the window and its parts come from sd-perf markers and
//                     the residual is 0 (delegates to firstChatAccounting,
//                     whose own arithmetic is pinned in perf-budget.test.ts)
//   2. http mode    — no markers at all, yet the ledger still closes; the
//                     model's share is reported BESIDE the window, never
//                     folded in, and the deltas telescope to the window
//   3. mode choice  — auto prefers markers, falls back to http and says so;
//                     --mode marker on a markerless log explains the
//                     instrument problem instead of claiming there was no chat
//   4. clock skew   — a summary whose first byte precedes its dispatch must
//                     not be rendered as a clean negative number; it reports
//                     NOT MONOTONE and exits non-zero
//   5. absence      — a launch-only log is exit 2 with a message that says
//                     there was no chat, not that the tool failed
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // test/ -> application/

function run(args) {
  return spawnSync(
    process.execPath,
    [join(here, "scripts", "first-chat-timeline.mjs"), ...args],
    { encoding: "utf8" },
  );
}

function tmpLog(text, name = "log.txt") {
  const dir = mkdtempSync(join(tmpdir(), "first-chat-timeline-test."));
  const path = join(dir, name);
  writeFileSync(path, text);
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// --- marker fixture ---------------------------------------------------------
// Mirrors the real smoke: run-enqueue enter -> agent-build -> first-byte ->
// run-end mark. 100 + 100 + 100 + 100 + 1500 + 100 + 3000 + 6900 = 11900,
// which is exactly 12:07:56.400 -> 12:08:08.300.
//
// skills-import is nested INSIDE agent-build on purpose: the raw eight segments
// do not sum to the window, and this fixture is what proves the tool never
// presents them as if they did.
const MARKER_LOG = [
  "2026-11-24T12:07:56.400Z INFO [api] event=sd-perf component=run-enqueue phase=enter elapsed=0ms",
  "2026-11-24T12:07:56.500Z INFO [api] event=sd-perf component=run-enqueue phase=done elapsed=100ms",
  "2026-11-24T12:07:56.600Z INFO [api] event=sd-perf component=run-schedule phase=enter elapsed=0ms",
  "2026-11-24T12:07:56.700Z INFO [api] event=sd-perf component=run-schedule phase=done elapsed=100ms",
  "2026-11-24T12:07:56.800Z INFO [api] event=sd-perf component=agent-build phase=enter elapsed=0ms",
  "2026-11-24T12:07:57.000Z INFO [api] event=sd-perf component=skills-import phase=enter elapsed=0ms",
  "2026-11-24T12:07:58.100Z INFO [api] event=sd-perf component=skills-import phase=done elapsed=1100ms",
  "2026-11-24T12:07:58.300Z INFO [api] event=sd-perf component=agent-build phase=done elapsed=1500ms",
  "2026-11-24T12:07:58.400Z INFO [api] event=sd-perf component=first-byte phase=enter elapsed=0ms",
  "2026-11-24T12:08:01.400Z INFO [api] event=sd-perf component=first-byte phase=done elapsed=3000ms",
  "2026-11-24T12:08:08.300Z INFO [api] event=sd-perf component=first-chat-run-end phase=mark elapsed=11900ms",
].join("\n") + "\n";

// --- http fixture -----------------------------------------------------------
// No sd-perf anywhere: this is what a packaged run looks like when the API's
// operational logger never wrote. Boundaries come from the access log and the
// gateway's own sse summary timestamps.
const HTTP_LOG = [
  // the message that opens the run
  '2026-11-24T12:10:00.000Z [stack] INFO:     127.0.0.1:1 - "POST /api/sessions/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/messages HTTP/1.1" 200 OK',
  '2026-11-24T12:10:00.100Z [stack] INFO:     127.0.0.1:1 - "GET /agent/skills HTTP/1.1" 200 OK',
  '2026-11-24T12:10:01.700Z [stack] INFO:     127.0.0.1:1 - "POST /agent/skills HTTP/1.1" 200 OK',
  '2026-11-24T12:10:01.800Z [stack] INFO:     127.0.0.1:1 - "POST /agent/runs HTTP/1.1" 200 OK',
  // the gateway probes a profile name and gets a 400 before the real call
  '2026-11-24T12:10:02.100Z [stack] INFO:     127.0.0.1:1 - "POST /llm/default/v1/chat/completions HTTP/1.1" 400 Bad Request',
  '2026-11-24T12:10:02.500Z [stack] INFO:     127.0.0.1:1 - "POST /llm/hash123/v1/chat/completions HTTP/1.1" 200 OK',
  // the summary carries its own absolute instants: dispatched 02.500,
  // first byte 05.500 (TTFT 3000), completed 08.500 (elapsed 6000)
  '2026-11-24T12:10:08.600Z [stack] [model-sse-summary] ' +
    JSON.stringify({
      requestId: "model-1",
      endpoint: "http://example.invalid",
      protocol: "openai-chat-completions",
      model: "some-model",
      attempts: 1,
      retries: 0,
      httpStatus: 200,
      startedAt: "2026-11-24T12:10:02.500Z",
      dispatchedAt: "2026-11-24T12:10:02.500Z",
      headersAt: "2026-11-24T12:10:05.500Z",
      firstByteAt: "2026-11-24T12:10:05.500Z",
      firstRecordAt: "2026-11-24T12:10:05.500Z",
      completedAt: "2026-11-24T12:10:08.500Z",
      elapsedMs: 6000,
      timeToHeadersMs: 3000,
      timeToFirstByteMs: 3000,
      timeToFirstRecordMs: 3000,
      transportChunks: 5,
      bytes: 1000,
      sseRecords: 10,
      sseParseErrors: 0,
      hasText: true,
      hasToolCalls: false,
    }),
  // run terminal: window closes 900ms after the model finished
  "2026-11-24T12:10:09.400Z [stack:err] INFO:     run-binding release run=1234 agent=main:sess swarm_session=sess terminal=True",
].join("\n") + "\n";

test("marker mode reports the window, the disjoint parts, and residual 0", () => {
  const { path, cleanup } = tmpLog(MARKER_LOG);
  try {
    const r = run([path]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /mode: marker/);
    assert.match(r.stdout, /window {2}11900ms/);
    assert.match(r.stdout, /residual\s+\+?0/);
    // the nested segments are labelled as already-contained, never summed
    assert.match(r.stdout, /never added/);
  } finally {
    cleanup();
  }
});

test("http mode closes the ledger without any sd-perf marker", () => {
  const { path, cleanup } = tmpLog(HTTP_LOG);
  try {
    const r = run([path]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /mode: http/);
    assert.match(r.stdout, /no sd-perf markers found/);
    assert.match(r.stdout, /window {2}9400ms/);
    assert.match(r.stdout, /residual\s+\+?0ms/);
  } finally {
    cleanup();
  }
});

test("http mode reports the model's share beside the window, never folded into it", () => {
  const { path, cleanup } = tmpLog(HTTP_LOG);
  try {
    const r = run([path]);
    // The whole point of the tool: a reader must be able to say "of the 9.4s,
    // 6.0s was the model". If this line ever disappears, the report silently
    // degrades to the app-side number that made a real 8s chat look like 3.6s.
    assert.match(r.stdout, /model {3}6000ms/);
    assert.match(r.stdout, /app {5}3400ms/);
    assert.match(r.stdout, /63\.8% of the window/);
  } finally {
    cleanup();
  }
});

test("http mode surfaces the 400 probes as fixed overhead, not as a fault", () => {
  const { path, cleanup } = tmpLog(HTTP_LOG);
  try {
    const r = run([path]);
    assert.match(r.stdout, /1 request\(s\) got 400 before the 200/);
    assert.match(r.stdout, /not a fault/);
  } finally {
    cleanup();
  }
});

test("auto prefers markers when both instruments could read the log", () => {
  // A log carrying markers AND access-log lines: marker mode must win, because
  // it is the finer instrument.
  const { path, cleanup } = tmpLog(MARKER_LOG + HTTP_LOG);
  try {
    const r = run([path]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /mode: marker/);
    assert.doesNotMatch(r.stdout, /mode: http/);
  } finally {
    cleanup();
  }
});

test("--mode marker on a markerless log names the instrument problem", () => {
  const { path, cleanup } = tmpLog(HTTP_LOG);
  try {
    const r = run([path, "--mode", "marker"]);
    assert.equal(r.status, 2);
    // It must NOT tell the operator to go find a log containing a message —
    // this log HAS a message; the requested instrument is what is missing.
    assert.match(r.stderr, /carries no sd-perf markers/);
    assert.match(r.stderr, /use --mode http/);
    assert.doesNotMatch(r.stderr, /no first-chat run/);
  } finally {
    cleanup();
  }
});

test("a skimming clock is reported as NOT MONOTONE, never as a negative stage", () => {
  // firstByteAt moved BEFORE dispatch: the access log and the gateway summary
  // disagree on order. The deltas still telescope to the window (so a naive
  // residual check would pass), which is exactly why this must be its own
  // finding with a non-zero exit.
  const skewed = HTTP_LOG.replace(
    '"firstByteAt":"2026-11-24T12:10:05.500Z"',
    '"firstByteAt":"2026-11-24T12:10:01.500Z"',
  ).replace('"timeToFirstByteMs":3000', '"timeToFirstByteMs":-1000');
  const { path, cleanup } = tmpLog(skewed);
  try {
    const r = run([path]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /NOT MONOTONE/);
    assert.match(r.stdout, /does not|DOES NOT CLOSE/);
    // No tidy residual may be printed for a chain that is out of order.
    assert.match(r.stdout, /residual\s+—/);
  } finally {
    cleanup();
  }
});

test("a launch-only log is exit 2 and says there was no chat", () => {
  const launchOnly = "2026-11-24T12:00:00.000Z [perf] module-load elapsed=0ms\n";
  const { path, cleanup } = tmpLog(launchOnly);
  try {
    const r = run([path]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /no first-chat run/);
  } finally {
    cleanup();
  }
});

test("--json emits the same ledger the text report renders", () => {
  const { path, cleanup } = tmpLog(HTTP_LOG);
  try {
    const r = run([path, "--json"]);
    assert.equal(r.status, 0, r.stderr);
    const doc = JSON.parse(r.stdout);
    assert.equal(doc.mode, "http");
    assert.equal(doc.ledger.windowMs, 9400);
    assert.equal(doc.ledger.modelMs, 6000);
    assert.equal(doc.ledger.residualMs, 0);
    assert.equal(doc.ledger.monotone, true);
  } finally {
    cleanup();
  }
});

test("--session picks by 1-based order and rejects an out-of-range index", () => {
  const twoRuns = HTTP_LOG + HTTP_LOG.replace(/2026-11-24T12:10/g, "2026-11-24T12:20");
  const { path, cleanup } = tmpLog(twoRuns);
  try {
    const first = run([path, "--json", "--session", "1"]);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(JSON.parse(first.stdout).index, 1);
    assert.equal(JSON.parse(first.stdout).total, 2);

    const bad = run([path, "--session", "9"]);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /out of range 1\.\.2/);
  } finally {
    cleanup();
  }
});

test("usage errors are exit 2 with the usage line", () => {
  const none = run([]);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /usage: node scripts\/first-chat-timeline\.mjs/);

  const missing = run(["/definitely/not/here.log"]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /cannot read/);
});
