// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { ScientificArtifact, SessionRun, SessionRunEvent } from "../../packages/schema/src/index.js";
import { nativeArtifactFixture } from "../../services/api/src/native-artifact.fixture.js";
import { createTest } from "../support/tagged/compat.mjs";
import { verifySwarmRuntime } from "./swarm-runtime.fixture.js";

const { test, before } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "swarm:required", "status:external"],
});
before(verifySwarmRuntime);

const sourceBytes = "Sample calibration α\n0.881\n";
type Message = { role: string; content: string; tool_call_id?: string };

async function setup(t: Parameters<typeof nativeArtifactFixture>[0]) {
  const f = await nativeArtifactFixture(t);
  const path = await f.upload("input-calibration.txt", sourceBytes);
  const scope = `/api/sessions/${f.sessionId}`;
  const artifacts = await f.api.request(`${scope}/artifacts`);
  assert.equal(artifacts.status, 200);
  const saved = (await artifacts.json() as ScientificArtifact[]).find(row => row.logicalName === path);
  assert.ok(saved);
  const copy = (destination: string, id: string) => ({ id, name: "materialize_artifact",
    arguments: { artifact_id: saved.id, version: saved.currentVersion, path: destination } });
  const file = (name: string) => f.api.request(`${scope}/file?${new URLSearchParams({ path: name })}`);
  const events = async (run: SessionRun) => {
    const response = await f.api.request(`${scope}/runs/${run.id}/events`);
    assert.equal(response.status, 200);
    return await response.json() as SessionRunEvent[];
  };
  const supplied = () => f.modelRequests.flatMap(row => row.messages as Message[]);
  const statuses = async (...names: string[]) => await Promise.all(names.map(async name => (await file(name)).status));
  const completedCopies = async (run: SessionRun) => (await events(run)).flatMap(row =>
    row.event.type === "tool.completed" && row.event.trace.name === "materialize_artifact" && row.event.trace.status === "completed" ? [row.event.trace.id] : []);
  return { ...f, copy, completedCopies, events, file, path, statuses, supplied };
}

test("Swarm rejects a mixed malformed provider batch before publishing a valid sibling and dispatches only the corrected copy", async t => {
  const f = await setup(t);
  const malformed = { ...f.copy("malformed-copy.txt", "malformed-copy"), rawArguments: '{"path":' };
  f.planned.push([malformed, f.copy("unreissued-copy.txt", "valid-sibling")], f.copy("corrected-copy.txt", "corrected-copy"));
  const run = await f.settle(await f.start("Make a verified copy of the local calibration."));
  assert.equal(run.status, "completed", run.error ?? "");
  assert.equal(f.planned.length, 0);
  assert.deepEqual(await f.statuses("malformed-copy.txt", "unreissued-copy.txt", "corrected-copy.txt"), [404, 404, 200]);
  assert.equal(await (await f.file("corrected-copy.txt")).text(), sourceBytes);
  assert.deepEqual(await f.completedCopies(run), ["corrected-copy"]);
  assert.ok(f.supplied().some(row => row.role === "user" && row.content.includes("Tool argument recovery 1/2") && row.content.includes("invalid_tool_arguments")));
  assert.ok(f.supplied().every(row => row.tool_call_id !== "valid-sibling"));
});

test("exhausted Swarm argument recovery keeps all withheld publications absent and the Session accepts a later corrected run", async t => {
  const f = await setup(t);
  const blocked = ["blocked-first.txt", "blocked-second.txt", "blocked-third.txt"];
  for (const [index, name] of blocked.entries()) {
    const malformed = { ...f.copy("invalid-copy.txt", `bad-${index}`), rawArguments: '{"path":' };
    f.planned.push([f.copy(name, `sibling-${index}`), malformed]);
  }
  const failed = await f.settle(await f.start("Attempt to publish the local calibration with malformed provider arguments."));
  assert.equal(failed.status, "failed");
  assert.match(failed.error ?? "", /invalid tool arguments|withheld tool calls/u);
  assert.equal(f.planned.length, 0);
  assert.deepEqual(await f.completedCopies(failed), []);
  assert.deepEqual(await f.statuses(...blocked, "invalid-copy.txt"), [404, 404, 404, 404]);
  assert.equal(await (await f.file(f.path)).text(), sourceBytes);
  assert.ok(f.supplied().some(row => row.role === "user" && row.content.includes("Tool argument recovery 2/2")));
  f.planned.push(f.copy("verified-copy.txt", "verified-copy"));
  const later = await f.settle(await f.start("Publish the valid local calibration as a new operation."));
  assert.equal(later.status, "completed", later.error ?? "");
  assert.notEqual(later.id, failed.id);
  assert.deepEqual(await f.completedCopies(later), ["verified-copy"]);
  assert.equal(await (await f.file("verified-copy.txt")).text(), sourceBytes);
  assert.deepEqual(await f.statuses(...blocked), [404, 404, 404]);
});

test("Swarm recovers a missing required delegation prompt without publishing another call from the incomplete response", async t => {
  const f = await setup(t);
  f.planned.push([
    { id: "omitted-delegation-prompt", name: "task", arguments: { description: "Review the calibration" } },
    f.copy("withheld-for-missing-field.txt", "withheld-copy"),
  ], { id: "restored-read-path", name: "read_file", arguments: { path: f.path } });
  const run = await f.settle(await f.start("Read the local calibration and repair any missing file selection."));
  assert.equal(run.status, "completed", run.error ?? "");
  const attempts = f.supplied();
  assert.ok(attempts.some(row => row.role === "user" && row.content.includes("missing required argument: prompt")));
  assert.ok(attempts.every(row => row.tool_call_id !== "omitted-delegation-prompt" && row.tool_call_id !== "withheld-copy"));
  assert.ok(!(await f.events(run)).some(row => row.event.type === "tool.completed" && row.event.trace.name === "task"));
  assert.equal(attempts.filter(row => row.tool_call_id === "restored-read-path").length, 1);
  assert.match(attempts.find(row => row.tool_call_id === "restored-read-path")?.content ?? "", /Sample calibration α/u);
  assert.deepEqual(await f.completedCopies(run), []);
  assert.deepEqual(await f.statuses("withheld-for-missing-field.txt"), [404]);
});

test("Swarm gives a structured delegation error at the missing-field retry limit and only executes the final valid sibling", async t => {
  const f = await setup(t);
  const names = ["withheld-first.txt", "withheld-second.txt", "accepted-final.txt"];
  for (const [index, name] of names.entries()) {
    f.planned.push([
      { id: `incomplete-task-${index}`, name: "task", arguments: { description: "Review the calibration" } },
      f.copy(name, `copy-attempt-${index}`),
    ]);
  }
  const run = await f.settle(await f.start("Review the calibration and retain the independently valid file copy."));
  assert.equal(run.status, "completed", run.error ?? "");
  const attempts = f.supplied();
  assert.ok(attempts.some(row => row.role === "user" && row.content.includes("Tool argument recovery 2/2")));
  assert.ok(attempts.every(row => row.tool_call_id !== "incomplete-task-0" && row.tool_call_id !== "incomplete-task-1"));
  const final = attempts.find(row => row.tool_call_id === "incomplete-task-2");
  assert.ok(final);
  assert.match(final.content, /INVALID_TOOL_ARGUMENTS/u);
  assert.match(final.content, /prompt/u);
  assert.deepEqual(await f.completedCopies(run), ["copy-attempt-2"]);
  assert.deepEqual(await f.statuses(...names), [404, 404, 200]);
  assert.equal(await (await f.file("accepted-final.txt")).text(), sourceBytes);
});
