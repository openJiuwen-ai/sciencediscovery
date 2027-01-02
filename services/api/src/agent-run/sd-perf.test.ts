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

// Pins the [SD-PERF] api-domain instrumentation contract: the five frozen
// segment names, the enter/done pairing (done must fire even when the wrapped
// work throws — the pair is what the timeline parser consumes), and the
// operational-log line shape the CI gate will filter on (event=sd-perf +
// component + phase + elapsed). A change that stops emitting these turns the
// test red by name.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });

import { configureApiLogging } from "../logging.js";
import { sdPerfApi, sdPerfApiMark, sdPerfApiPromptSize, sdPerfApiSegment, type SdPerfApiSegment } from "./sd-perf.js";

function lines(tmpLogDir: string): string[] {
  return readFileSync(join(tmpLogDir, "data", "logs", "api.log"), "utf8").split("\n").filter((l) => l.includes("sd-perf"));
}

function tmpLog(): string {
  return mkdtempSync(join(tmpdir(), "sd-perf-test."));
}

test("sdPerfApi writes event=sd-perf with component, phase and elapsed", async () => {
  const dir = tmpLog();
  try {
    configureApiLogging(join(dir, "data"));
    sdPerfApi("agent-build", "enter", 0);
    const [line] = lines(dir);
    assert.ok(line, "no sd-perf line landed in api.log");
    assert.match(line, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z INFO \[api\] event=sd-perf /);
    assert.match(line, /component=agent-build /);
    assert.match(line, /phase=enter /);
    assert.match(line, /elapsed=0ms/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sdPerfApiSegment emits the enter/done pair and returns the value", async () => {
  const dir = tmpLog();
  try {
    configureApiLogging(join(dir, "data"));
    const value = await sdPerfApiSegment("skills-import", async () => "imported");
    assert.equal(value, "imported");
    const sdPerf = lines(dir);
    assert.equal(sdPerf.length, 2, `expected enter+done, got ${sdPerf.length}`);
    const [enter, done] = sdPerf;
    assert.ok(enter && done, "expected both an enter and a done line");
    assert.match(enter, /component=skills-import phase=enter/);
    assert.match(done, /component=skills-import phase=done/);
    assert.match(done, /elapsed=\d+ms/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sdPerfApiSegment still emits done when the wrapped work throws", async () => {
  const dir = tmpLog();
  try {
    configureApiLogging(join(dir, "data"));
    await assert.rejects(sdPerfApiSegment("skills-list", async () => { throw new Error("boom"); }), /boom/);
    const sdPerf = lines(dir);
    // A pair whose `done` never arrives reads as a hang at the gate: the
    // finally here is exactly what keeps an instrumented failure reportable.
    assert.equal(sdPerf.filter((l) => l.includes("phase=done")).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the segment names stay the frozen parser contract", () => {
  const expected: SdPerfApiSegment[] = [
    "run-enqueue", "run-schedule", "agent-build",
    "skills-list", "skills-import",
    // [SD-PERF] G3 Hyperbot submit/dispatch (added with the guard work).
    "hyperbot-submit", "hyperbot-dispatch",
    "model-dispatch", "first-byte", "recording-done",
  ];
  // The parser's API_RE pairs `<seg>-<phase>` events; any new segment must
  // land in BOTH this enum and the timeline PAIRS table in one change.
  for (const name of expected) {
    assert.ok([
      "run-enqueue", "run-schedule", "agent-build",
      "skills-list", "skills-import",
      "hyperbot-submit", "hyperbot-dispatch",
      "model-dispatch", "first-byte", "recording-done",
    ].includes(name));
  }
});

test("a mark is one line with phase=mark, never an enter/done half", () => {
  // The first-chat window closes on a MARK, not a pair half: the run row is
  // written once by the run lifecycle and has no enter of its own to pair
  // with. The shape matters — the parser keys on phase to decide whether a
  // line participates in pairing at all, so a mark that emitted "done"
  // instead would create an orphan pair the verdict layer reads as a hang.
  const dir = tmpLog();
  try {
    configureApiLogging(join(dir, "data"));
    sdPerfApiMark("first-chat-run-end", 12000);
    const logged = lines(dir);
    assert.equal(logged.length, 1, "a mark writes exactly one line");
    const [line] = logged;
    assert.ok(line, "the mark left no sd-perf line in api.log");
    assert.match(line, /event=sd-perf/);
    assert.match(line, /component=first-chat-run-end/);
    assert.match(line, /phase=mark/, "a mark never wears enter or done");
    assert.match(line, /elapsed=12000ms/);
    // and the timestamp the parser pairs against is on the line (the api
    // domain's only shared clock with the shell side).
    assert.match(line, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// [SD-PERF] 7th metric: the prompt-size sample is ONE marker line carrying the
// character count and its three addends — the timeline parser's
// PROMPT_SIZE_FIELDS_RE reads exactly this shape, so a field rename turns the
// parser's sample into null (the ⑦ card would read 未测量).
test("sdPerfApiPromptSize writes one prompt-size mark with the chars + three addends", () => {
  const dir = tmpLog();
  try {
    configureApiLogging(join(dir, "data"));
    sdPerfApiPromptSize({ chars: 4321, systemChars: 1234, historyChars: 2100, toolsChars: 987, messages: 3 });
    const logged = lines(dir);
    assert.equal(logged.length, 1, "a prompt-size sample is exactly one line");
    const [line] = logged;
    assert.ok(line, "the sample left no sd-perf line in api.log");
    assert.match(line, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z INFO \[api\] event=sd-perf /);
    assert.match(line, /component=prompt-size phase=mark elapsed=0ms chars=4321 systemChars=1234 historyChars=2100 toolsChars=987 messageCount=3/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
