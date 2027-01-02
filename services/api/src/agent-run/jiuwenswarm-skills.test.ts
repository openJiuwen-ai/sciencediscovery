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

import assert from "node:assert/strict";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

import { SKILL_SWITCH_CONCURRENCY, importSkillsToJiuwenSwarm, listJiuwenSwarmSkills, setJiuwenSwarmLanguage, setJiuwenSwarmSkillEnabled, setJiuwenSwarmSkillsEnabled, skillLoadedBy } from "./jiuwenswarm-skills.js";

const ids = new Map([["evolve-design", "evolve-design"], ["sciencediscovery-skill-creator", "skill-creator"]]);

test("skill_tool on a skill's SKILL.md, or read_file of it, loads that skill", () => {
  assert.equal(skillLoadedBy({ name: "skill_tool", args: { skill_name: "evolve-design" } }, ids), "evolve-design");
  assert.equal(skillLoadedBy({ name: "skill_tool", args: { skill_name: "sciencediscovery-skill-creator", relative_file_path: "SKILL.md" } }, ids), "skill-creator");
  assert.equal(skillLoadedBy({ name: "read_file", args: { file_path: "/home/jiuwenswarm-user/.jiuwenswarm-instances/x/agent/workspace/skills/evolve-design/SKILL.md" } }, ids), "evolve-design");
});

test("a supporting file, another skill or another tool is not a load", () => {
  assert.equal(skillLoadedBy({ name: "skill_tool", args: { skill_name: "evolve-design", relative_file_path: "references/a.md" } }, ids), undefined);
  assert.equal(skillLoadedBy({ name: "skill_tool", args: { skill_name: "skill-creator" } }, ids), undefined, "JiuwenSwarm's own skill-creator is not ours");
  assert.equal(skillLoadedBy({ name: "read_file", args: { file_path: "/w/notes/SKILL.md" } }, ids), undefined);
  assert.equal(skillLoadedBy({ name: "bash", args: { command: "cat skills/evolve-design/SKILL.md" } }, ids), undefined);
});

test("an adapter that cannot install skills leaves them all ours", async () => {
  const failing = (async () => new Response("down", { status: 502 })) as unknown as typeof fetch;
  const imported = await importSkillsToJiuwenSwarm({ adapterUrl: "http://a", fetch: failing }, [{ id: "x", hash: "h" }], "/skill-packages");
  assert.equal(imported.size, 0);
});

test("the skill list and the on/off switch go to the adapter with its token", async () => {
  const calls: Array<{ url: string; method: string; body?: string; auth?: string }> = [];
  const fake = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: String(init.method), body: init.body as string | undefined, auth: (init.headers as Record<string, string>).authorization });
    return new Response(JSON.stringify(url.endsWith("/agent/skills") ? { skills: [{ name: "xlsx", description: "d", enabled: true, source: "builtin" }] } : { name: "xlsx", enabled: false }));
  }) as unknown as typeof fetch;
  const config = { adapterUrl: "http://a", adapterToken: "t", fetch: fake };
  assert.deepEqual(await listJiuwenSwarmSkills(config), [{ name: "xlsx", description: "d", enabled: true, source: "builtin" }]);
  await setJiuwenSwarmSkillEnabled(config, "xlsx", false);
  assert.deepEqual(calls, [
    { url: "http://a/agent/skills", method: "GET", body: undefined, auth: "Bearer t" },
    { url: "http://a/agent/skills/xlsx/enabled", method: "POST", body: JSON.stringify({ enabled: false }), auth: "Bearer t" },
  ]);
});

test("a refused switch is an error, not silence", async () => {
  const refusing = (async () => new Response("no", { status: 502 })) as unknown as typeof fetch;
  await assert.rejects(setJiuwenSwarmSkillEnabled({ adapterUrl: "http://a", fetch: refusing }, "xlsx", false), /HTTP 502/);
});

test("a bulk switch sends a page of skills a few at a time, not one after another", async () => {
  const names = Array.from({ length: 9 }, (_, index) => `skill-${index}`);
  let inFlight = 0;
  let peak = 0;
  const calls: string[] = [];
  const fake = (async (url: string) => {
    calls.push(url);
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    // Long enough for the next worker to start, which a serial loop never does.
    await new Promise((done) => setTimeout(done, 5));
    inFlight -= 1;
    return url.includes("/skill-3/") ? new Response("no", { status: 502 }) : new Response("{}");
  }) as unknown as typeof fetch;
  const outcomes = await setJiuwenSwarmSkillsEnabled({ adapterUrl: "http://a", fetch: fake }, names, false);
  assert.equal(calls.length, 9);
  assert.equal(peak, SKILL_SWITCH_CONCURRENCY, "switches overlap, up to the bound");
  assert.deepEqual(outcomes.map((outcome) => outcome.name), names, "one outcome per skill, in request order");
  const refused = outcomes.filter((outcome) => outcome.error !== undefined);
  assert.equal(refused.length, 1, "one refusal does not hide the others' work");
  assert.equal(refused[0]!.name, "skill-3");
  assert.match(refused[0]!.error!, /HTTP 502/);
  assert.equal(outcomes[0]!.error, undefined);
});

test("a bulk switch with no skills sends nothing", async () => {
  let calls = 0;
  const fake = (async () => { calls += 1; return new Response("{}"); }) as unknown as typeof fetch;
  assert.deepEqual(await setJiuwenSwarmSkillsEnabled({ adapterUrl: "http://a", fetch: fake }, [], true), []);
  assert.equal(calls, 0);
});

test("the UI's language is sent to the adapter as JiuwenSwarm's", async () => {
  const calls: Array<{ url: string; body?: string }> = [];
  const fake = (async (url: string, init: RequestInit) => { calls.push({ url, body: init.body as string }); return new Response("{}"); }) as unknown as typeof fetch;
  await setJiuwenSwarmLanguage({ adapterUrl: "http://a", fetch: fake }, "en");
  assert.deepEqual(calls, [{ url: "http://a/agent/language", body: JSON.stringify({ language: "en" }) }]);
});

test("skill import fallback reports partial failures and omitted answers without raw adapter errors", async () => {
  const observed: unknown[] = [];
  const imported = await importSkillsToJiuwenSwarm({ adapterUrl: "http://adapter.test", fetch: async () => Response.json({
    skills: { good: { name: "sdk-good" }, bad: { error: "private diagnostic" }, extra: { name: "not-requested" } },
  }) }, ["good", "bad", "missing"].map(id => ({ id, hash: "hash" })), "/snapshots", undefined, event => observed.push(event));
  assert.deepEqual([...imported], [["good", "sdk-good"]]);
  assert.deepEqual(observed, [
    { skillId: "bad", stage: "available", reason: "import-failed" },
    { skillId: "missing", stage: "available", reason: "missing-import-result" },
  ]);
  observed.length = 0;
  await importSkillsToJiuwenSwarm({ adapterUrl: "http://adapter.test", fetch: async () => { throw new Error("private diagnostic"); } },
    [{ id: "bad", hash: "hash" }], "/snapshots", undefined, event => observed.push(event));
  assert.deepEqual(observed, [{ skillId: "bad", stage: "available", reason: "import-failed" }]);
  const controller = new AbortController();
  controller.abort();
  observed.length = 0;
  await importSkillsToJiuwenSwarm({ adapterUrl: "http://adapter.test", fetch: async () => { throw new Error("aborted"); } },
    [{ id: "bad", hash: "hash" }], "/snapshots", controller.signal, event => observed.push(event));
  assert.deepEqual(observed, []);
});


test("a failing fallback observer cannot turn an import failure into a thrown error", async () => {
  const imported = await importSkillsToJiuwenSwarm({ adapterUrl: "http://adapter.test", fetch: async () => Response.json({ skills: {} }) },
    [{ id: "missing", hash: "hash" }], "/snapshots", undefined, () => { throw new Error("observer failed"); });
  assert.equal(imported.size, 0);
});
