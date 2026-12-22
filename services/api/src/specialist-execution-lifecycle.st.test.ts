// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { CreateSpecialistRequest, Session, SessionRun, Specialist, Subagent } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { waitFor } from "./native-artifact.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "agent:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

type Fixture = Awaited<ReturnType<typeof agentArtifactFixture>>;
type Wire = {
  messages?: Array<{ role: string; content: string }>;
  tools?: Array<{ function: { name: string; description?: string; parameters?: unknown } }>;
};

async function json<T>(response: Response, status: number): Promise<T> {
  const text = await response.text();
  assert.equal(response.status, status, text);
  return JSON.parse(text) as T;
}

async function role(f: Fixture, name: string, options: Partial<CreateSpecialistRequest> = {}) {
  return json<Specialist>(await f.api.json("/api/specialists", {
    name, description: `Calibrate ${name} from owned measurements.`, instructions: `Follow ${name} calibration instructions.`, ...options,
  }, "POST"), 201);
}

async function bind(f: Fixture, specialistId: string | null) {
  return json<Session>(await f.api.json(`/api/sessions/${f.sessionId}`, { specialistId }, "PATCH"), 200);
}

async function run(f: Fixture, label: string, sessionId = f.sessionId) {
  const path = `/api/sessions/${sessionId}/runs`;
  const start = f.modelRequests.length;
  const created = await json<SessionRun>(await f.api.json(path, { content: `Verify owned measurements for ${label}.` }, "POST"), 201);
  const settled = await waitFor(async () => json<SessionRun>(await f.api.request(`${path}/${created.id}`), 200),
    row => !["queued", "running"].includes(row.status));
  assert.equal(settled.status, "completed", settled.error ?? label);
  const wire = f.modelRequests.slice(start) as Wire[];
  assert.ok(wire.length);
  return { wire, settled };
}

function prompt(wire: Wire) {
  return wire.messages?.filter(item => item.role === "system").map(item => item.content).join("\n") ?? "";
}

function task(wire: Wire) {
  const found = wire.tools?.find(item => item.function.name === "task")?.function;
  assert.ok(found, "The main model must be able to delegate");
  return found;
}

function delegate(f: Fixture, description: string, options: Record<string, unknown> = {}) {
  f.planned.push({ name: "task", arguments: {
    description, prompt: "Compare the owned calibration observations and return the final result.",
    ...options,
  } });
}

async function children(f: Fixture) {
  return json<Subagent[]>(await f.api.request(`/api/sessions/${f.sessionId}/subagents`), 200);
}

test("a bound Specialist provides instructions to the lead model while its conversation starters stay out of the request", async t => {
  const f = await agentArtifactFixture(t);
  const example = "Starter for an unrelated calibration experiment";
  const specialist = await role(f, "Primary reviewer", { promptExamples: [example] });
  const bound = await bind(f, specialist.id);
  assert.equal(bound.specialistId, specialist.id);
  const { wire } = await run(f, "the specialist instructions");
  assert.ok(prompt(wire[0]!).includes(specialist.instructions));
  assert.doesNotMatch(JSON.stringify(wire), new RegExp(example));
});

test("editing a bound Specialist updates the next lead request after API restart and retains the binding identity", async t => {
  const f = await agentArtifactFixture(t);
  const specialist = await role(f, "Revision reviewer");
  await bind(f, specialist.id);
  const initial = await run(f, "the original role revision");
  assert.ok(prompt(initial.wire[0]!).includes(specialist.instructions));
  const instructions = "Verify against the corrected calibration revision.";
  await json(await f.api.json(`/api/specialists/${specialist.id}`, { instructions }), 200);
  await f.api.stop();
  await f.api.start();
  const stored = await json<Session>(await f.api.request(`/api/sessions/${f.sessionId}`), 200);
  assert.equal(stored.specialistId, specialist.id);
  const revised = await run(f, "the corrected role revision");
  assert.ok(prompt(revised.wire[0]!).includes(instructions));
  assert.ok(!prompt(revised.wire[0]!).includes(specialist.instructions));
});

test("clearing a session Specialist restores its unbound model prompt after restart", async t => {
  const f = await agentArtifactFixture(t);
  const specialist = await role(f, "Removable reviewer");
  await bind(f, specialist.id);
  assert.ok(prompt((await run(f, "the bound role")).wire[0]!).includes(specialist.instructions));
  assert.equal((await bind(f, null)).specialistId, undefined);
  await f.api.stop();
  await f.api.start();
  assert.equal((await json<Session>(await f.api.request(`/api/sessions/${f.sessionId}`), 200)).specialistId, undefined);
  const restored = await run(f, "the unbound role");
  assert.ok(!prompt(restored.wire[0]!).includes(specialist.instructions));
});

test("an all-capability Specialist joins its skills and connectors with the session selections in the stored run", async t => {
  const f = await agentArtifactFixture(t);
  const specialist = await role(f, "Extending reviewer", {
    capabilityAccess: "all", connectorIds: ["pubmed"], enabledSkillIds: ["code-engineer"],
  });
  await json(await f.api.json(`/api/sessions/${f.sessionId}`, {
    specialistId: specialist.id, enabledConnectorIds: ["arxiv"], enabledSkillIds: ["report-writer"], skillSelectionMode: "selected",
  }, "PATCH"), 200);
  const { settled } = await run(f, "the inherited capability union");
  assert.deepEqual(new Set(settled.settingsSnapshot.enabledSkillIds), new Set(["code-engineer", "report-writer"]));
  assert.deepEqual(new Set(settled.settingsSnapshot.enabledConnectorIds), new Set(["arxiv", "pubmed"]));
});

test("a specific-capability Specialist can remove all inherited tools and skills from one run without altering the session choices", async t => {
  const f = await agentArtifactFixture(t);
  const specialist = await role(f, "Capability-limited reviewer", { capabilityAccess: "specific" });
  await json(await f.api.json(`/api/sessions/${f.sessionId}`, {
    specialistId: specialist.id, enabledConnectorIds: ["arxiv"], enabledSkillIds: ["report-writer"], skillSelectionMode: "selected",
  }, "PATCH"), 200);
  const limited = await run(f, "the narrow capability policy");
  assert.deepEqual(limited.settled.settingsSnapshot.enabledSkillIds, []);
  assert.deepEqual(limited.settled.settingsSnapshot.enabledConnectorIds, []);
  await bind(f, null);
  const restored = await run(f, "the existing session defaults");
  assert.deepEqual(restored.settled.settingsSnapshot.enabledSkillIds, ["report-writer"]);
  assert.deepEqual(restored.settled.settingsSnapshot.enabledConnectorIds, ["arxiv"]);
});

test("a disabled Specialist disappears from the actual task schema and returns there after re-enabling across API restart", async t => {
  const f = await agentArtifactFixture(t);
  const specialist = await role(f, "Catalog toggle reviewer");
  const path = `/api/specialists/${specialist.id}`;
  const initial = await run(f, "the enabled task option");
  assert.ok(JSON.stringify(task(initial.wire[0]!).parameters).includes(specialist.id));
  await json(await f.api.json(path, { enabled: false }), 200);
  await f.api.stop();
  await f.api.start();
  const disabled = await run(f, "the hidden task option");
  assert.ok(!JSON.stringify(task(disabled.wire[0]!)).includes(specialist.id));
  await json(await f.api.json(path, { enabled: true }), 200);
  const recovered = await run(f, "the restored task option");
  assert.ok(JSON.stringify(task(recovered.wire[0]!).parameters).includes(specialist.id));
});

test("a delegated child inherits the bound role when the model does not select a Specialist explicitly", async t => {
  const f = await agentArtifactFixture(t);
  const specialist = await role(f, "Inherited child reviewer");
  await bind(f, specialist.id);
  delegate(f, "Owned comparison using inherited role");
  const { wire, settled } = await run(f, "child role inheritance");
  const childWire = wire.find(item => prompt(item).includes("Applied subagent preset"));
  assert.ok(childWire);
  assert.ok(prompt(childWire).includes(specialist.instructions));
  const [child] = await children(f);
  assert.equal(child?.parentTurnId, settled.id);
  assert.equal(child?.input.specialistId, specialist.id);
  assert.equal(child?.status, "completed");
});

test("an explicit child Specialist replaces the inherited role for that child while the lead keeps its own instructions", async t => {
  const f = await agentArtifactFixture(t);
  const lead = await role(f, "Lead calibration reviewer");
  const selected = await role(f, "Independent child reviewer");
  await bind(f, lead.id);
  delegate(f, "Owned explicit child role", { specialistId: selected.id });
  const { wire } = await run(f, "the explicit role override");
  const childWire = wire.find(item => prompt(item).includes("Applied subagent preset"));
  assert.ok(childWire);
  assert.ok(prompt(wire[0]!).includes(lead.instructions));
  assert.ok(!prompt(wire[0]!).includes(selected.instructions));
  assert.ok(prompt(childWire).includes(selected.instructions));
  assert.ok(!prompt(childWire).includes(lead.instructions));
  assert.equal((await children(f))[0]?.specialistId, selected.id);
});

test("a completed delegation keeps its Specialist config hash after an edit while the next child records the revised hash", async t => {
  const f = await agentArtifactFixture(t);
  const specialist = await role(f, "Versioned child reviewer");
  delegate(f, "Owned child on the original revision", { specialistId: specialist.id });
  await run(f, "the original child hash");
  const [first] = await children(f);
  assert.ok(first?.specialistConfigHash);
  await json(await f.api.json(`/api/specialists/${specialist.id}`, { instructions: "Use only the corrected calibration." }), 200);
  delegate(f, "Owned child on the corrected revision", { specialistId: specialist.id });
  await run(f, "the revised child hash");
  await f.api.stop();
  await f.api.start();
  const records = await children(f);
  assert.equal(records.length, 2);
  assert.equal(records[0]?.specialistConfigHash, first.specialistConfigHash);
  assert.ok(records[1]?.specialistConfigHash);
  assert.notEqual(records[1].specialistConfigHash, first.specialistConfigHash);
});

test("a session binding prevents deleting a Specialist until the binding is removed and catalog deletion then survives restart", async t => {
  const f = await agentArtifactFixture(t);
  const specialist = await role(f, "Session deletion reviewer");
  const path = `/api/specialists/${specialist.id}`;
  await bind(f, specialist.id);
  const refused = await f.api.request(path, { method: "DELETE" });
  assert.match((await json<{ error: string }>(refused, 400)).error, /referenced by a Session/);
  await bind(f, null);
  assert.deepEqual(await json(await f.api.request(path, { method: "DELETE" }), 200), { deleted: specialist.id });
  await f.api.stop();
  await f.api.start();
  const catalog = await json<Specialist[]>(await f.api.request("/api/specialists"), 200);
  assert.equal(catalog.some(item => item.id === specialist.id), false);
});

test("a persisted child reference protects an otherwise unbound Specialist from deletion after API restart", async t => {
  const f = await agentArtifactFixture(t);
  const specialist = await role(f, "Child deletion reviewer");
  delegate(f, "Owned completed child referencing the role", { specialistId: specialist.id });
  await run(f, "the durable specialist reference");
  await f.api.stop();
  await f.api.start();
  const refused = await f.api.request(`/api/specialists/${specialist.id}`, { method: "DELETE" });
  assert.match((await json<{ error: string }>(refused, 400)).error, /referenced by a Session or subagent/);
  assert.equal((await children(f))[0]?.specialistId, specialist.id);
  assert.equal((await json<Session>(await f.api.request(`/api/sessions/${f.sessionId}`), 200)).specialistId, undefined);
});
