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
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";

import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { planNativeSkill } from "../../../../config/hyperbot/stage-native-skills.mjs";
import { closeApiServer, createApiServer } from "../http/index.js";
import { offlineMcpTransport } from "../mcp/offline-transport.fixture.js";
import type { ServerConfig } from "../bootstrap/config.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
const authorization = { authorization: "Bearer test-token" };

function testConfig(dataDir: string): ServerConfig {
  return {
    authToken: "test-token",
    dataDir,
    gatewayIdleTimeoutMs: 240_000,
    gatewayTurnTimeoutMs: 0,
    host: "127.0.0.1",
    kernelIdleTimeoutMs: 0,
    modelCatalogPath: resolve(dataDir, "model-catalog/absent.json"),
    paperPythonPath: resolve(dataDir, "no-python"),
    paperWorkerPath: resolve(dataDir, "no-worker"),
    permissionWaitTimeoutMs: 0,
    port: 0,
    runnerExecTimeoutMs: 0,
    runnerMaxOutputBytes: 1_000_000,
    runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-test-token",
    runnerUrl: "http://127.0.0.1:1",
    sshConfigPath: resolve(dataDir, "ssh-config"),
    staticDir: resolve(dataDir, "missing-web-dist"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
    memoryGraph: { url: "http://127.0.0.1:1", internalToken: "test" },
    evolve: { url: "", internalToken: "" },
  };
}

/** A repository root whose bundled skills are the two Hyperbot stages. */
async function temporaryRepository(): Promise<string> {
  const root = resolve(process.cwd(), ".tmp", "hyperbot-skills-api");
  await mkdir(root, { recursive: true });
  const repository = await mkdtemp(join(root, "repo-"));
  for (const [name, description] of [
    ["literature-searcher", "Search the literature for evidence."],
    ["report-writer", "Write a report from verified results."],
  ] as const) {
    await mkdir(resolve(repository, "skills", name), { recursive: true });
    await writeFile(resolve(repository, "skills", name, "SKILL.md"), [
      "---",
      `name: ${name}`,
      `description: ${description}`,
      "---",
      "",
    ].join("\n"));
  }
  // A directory Hyperbot stages that is not a ScienceDiscovery catalog skill.
  await mkdir(resolve(repository, "skills", "extra-helper"), { recursive: true });
  await writeFile(resolve(repository, "skills", "extra-helper", "SKILL.md"), [
    "---",
    "name: extra-helper",
    "description: A skill only Hyperbot knows.",
    "---",
    "",
  ].join("\n"));
  return repository;
}

async function startApi(context: TestContext, repository: string): Promise<{ origin: string; dataDir: string }> {
  const dataDir = resolve(repository, "data");
  await mkdir(dataDir, { recursive: true });
  const server = createApiServer(testConfig(dataDir), { mcpTransport: offlineMcpTransport, repositoryRoot: repository });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(async () => {
    await closeApiServer(server);
    await rm(repository, { force: true, maxRetries: 10, recursive: true, retryDelay: 50 });
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const deadline = Date.now() + 30_000;
  let response = await fetch(`${origin}/health`);
  while (response.status !== 200 && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 100));
    response = await fetch(`${origin}/health`);
  }
  assert.equal(response.status, 200);
  return { origin, dataDir };
}

test("Hyperbot's own skills are listed and switched through the shared state file", async (context) => {
  const previous = {
    executor: process.env.SCIENCE_AGENT_EXECUTOR,
    state: process.env.SCIENCE_AGENT_HYPERBOT_SKILLS_STATE,
    root: process.env.SCIENCE_AGENT_HYPERBOT_SKILLS_ROOT,
  };
  process.env.SCIENCE_AGENT_EXECUTOR = "hyperbot";
  delete process.env.SCIENCE_AGENT_HYPERBOT_SKILLS_STATE;
  delete process.env.SCIENCE_AGENT_HYPERBOT_SKILLS_ROOT;
  context.after(() => {
    if (previous.executor === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR;
    else process.env.SCIENCE_AGENT_EXECUTOR = previous.executor;
    if (previous.state === undefined) delete process.env.SCIENCE_AGENT_HYPERBOT_SKILLS_STATE;
    else process.env.SCIENCE_AGENT_HYPERBOT_SKILLS_STATE = previous.state;
    if (previous.root === undefined) delete process.env.SCIENCE_AGENT_HYPERBOT_SKILLS_ROOT;
    else process.env.SCIENCE_AGENT_HYPERBOT_SKILLS_ROOT = previous.root;
  });
  const repository = await temporaryRepository();
  const { origin, dataDir } = await startApi(context, repository);

  const listed = await fetch(`${origin}/api/jiuwenswarm/skills`, { headers: authorization });
  assert.equal(listed.status, 200);
  const answer = await listed.json() as { backend: string; skills: Array<Record<string, unknown>> };
  assert.equal(answer.backend, "hyperbot");
  const literature = answer.skills.find((skill) => skill.name === "literature-searcher");
  assert.deepEqual(literature, {
    name: "literature-searcher",
    skillId: "literature-searcher",
    description: "Search the literature for evidence.",
    enabled: true,
    source: "sciencediscovery",
  });
  const extra = answer.skills.find((skill) => skill.name === "extra-helper");
  assert.deepEqual(extra, {
    name: "extra-helper",
    description: "A skill only Hyperbot knows.",
    enabled: true,
    source: "builtin",
  });

  const statePath = resolve(dataDir, "hyperbot", "skills-state.json");
  const disabled = await fetch(`${origin}/api/jiuwenswarm/skills-by-id/literature-searcher`, {
    method: "PUT",
    headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(disabled.status, 200, await disabled.clone().text());
  assert.deepEqual(await disabled.json(), { enabled: false, name: "literature-searcher", skillId: "literature-searcher" });
  assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")), { version: 1, disabled: ["literature-searcher"] });

  const enabled = await fetch(`${origin}/api/jiuwenswarm/skills/report-writer`, {
    method: "PUT",
    headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(enabled.status, 200);
  assert.deepEqual(await enabled.json(), { enabled: false, name: "report-writer" });

  const batch = await fetch(`${origin}/api/jiuwenswarm/skills-batch`, {
    method: "PUT",
    headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({
      enabled: true,
      targets: [{ name: "literature-searcher" }, { skillId: "report-writer" }, { skillId: "no-such-skill" }],
    }),
  });
  assert.equal(batch.status, 200);
  const batchAnswer = await batch.json() as { enabled: boolean; results: Array<{ ok: boolean; error?: string }> };
  assert.equal(batchAnswer.enabled, true);
  assert.deepEqual(batchAnswer.results.map((result) => result.ok), [true, true, false]);
  assert.equal(batchAnswer.results[2]?.error, "Skill not found: no-such-skill");
  assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")), { version: 1, disabled: [] });

  const refreshed = await fetch(`${origin}/api/jiuwenswarm/skills`, { headers: authorization });
  const refreshedAnswer = await refreshed.json() as { backend: string; skills: Array<{ name: string; enabled: boolean }> };
  assert.equal(refreshedAnswer.skills.find((skill) => skill.name === "literature-searcher")?.enabled, true);
  assert.equal(refreshedAnswer.skills.find((skill) => skill.name === "report-writer")?.enabled, true);

  const missing = await fetch(`${origin}/api/jiuwenswarm/skills-by-id/idea-tree-team`, {
    method: "PUT",
    headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(missing.status, 404);
  const missingByName = await fetch(`${origin}/api/jiuwenswarm/skills/not-a-skill`, {
    method: "PUT",
    headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(missingByName.status, 404);
});

test("managed skill packages are listed and switched alongside Hyperbot's bundled skills", async (context) => {
  const previous = {
    executor: process.env.SCIENCE_AGENT_EXECUTOR,
    state: process.env.SCIENCE_AGENT_HYPERBOT_SKILLS_STATE,
    root: process.env.SCIENCE_AGENT_HYPERBOT_SKILLS_ROOT,
  };
  process.env.SCIENCE_AGENT_EXECUTOR = "hyperbot";
  delete process.env.SCIENCE_AGENT_HYPERBOT_SKILLS_STATE;
  delete process.env.SCIENCE_AGENT_HYPERBOT_SKILLS_ROOT;
  context.after(() => {
    if (previous.executor === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR;
    else process.env.SCIENCE_AGENT_EXECUTOR = previous.executor;
    if (previous.state === undefined) delete process.env.SCIENCE_AGENT_HYPERBOT_SKILLS_STATE;
    else process.env.SCIENCE_AGENT_HYPERBOT_SKILLS_STATE = previous.state;
    if (previous.root === undefined) delete process.env.SCIENCE_AGENT_HYPERBOT_SKILLS_ROOT;
    else process.env.SCIENCE_AGENT_HYPERBOT_SKILLS_ROOT = previous.root;
  });
  const repository = await temporaryRepository();
  const dataDir = resolve(repository, "data");
  const writeManaged = async (id: string, markdown: string) => {
    const packageRoot = resolve(dataDir, "skills", id, "revisions", "1", "package");
    await mkdir(packageRoot, { recursive: true });
    await writeFile(resolve(packageRoot, "SKILL.md"), markdown);
  };
  await writeManaged("review", "---\nname: review\ndescription: Review a draft\n---\n\nReview the draft.\n");
  // Hyperbot's catalog rules reject an empty description on a short document;
  // the package stays in the catalog but must not be offered as a switchable skill.
  await writeManaged("broken", "---\nname: broken\n---\n\nNo description.\n");
  // A capable Hyperbot server accepts documents up to 48 KiB without
  // splitting, so a package in that range must carry a valid original header;
  // the listing validates conservatively against that largest window.
  await writeManaged("legacy-split", `---\nname: legacy-split\n---\n\n${"x".repeat(8_000)}\n`);
  await writeManaged("long-valid", `---\nname: long-valid\ndescription: Long but valid\n---\n\n${"x".repeat(8_000)}\n`);
  // Above 48 KiB every supported server splits the document and generates a
  // header whose description falls back to the name.
  await writeManaged("oversized", `---\nname: oversized\n---\n\n${"x".repeat(50_000)}\n`);
  // Frontmatter is parsed with the catalog's YAML semantics, including block
  // scalars, indented plain values, spaced/quoted keys and quoted or escaped
  // multi-line descriptions.
  await writeManaged("folded", "---\nname: folded\ndescription: >\n  Folded\n  description\n---\n\nBody.\n");
  await writeManaged("indented", "---\nname: indented\ndescription:\n  Indented block\n---\n\nBody.\n");
  await writeManaged("key-spaces", "---\nname: key-spaces\ndescription : Spaced description\n---\n\nBody.\n");
  await writeManaged("quoted-key", "---\n\"name\": quoted-key\n\"description\": \"Quoted description\"\n---\n\nBody.\n");
  await writeManaged("multiline-quoted",
    `---\nname: multiline-quoted\ndescription: "Caf\\xE9\n  au lait"\n---\n\n${"x".repeat(50_000)}\n`);
  await writeManaged("escaped",
    `---\nname: escaped\ndescription: "escaped \\"quote\\" and \\u4e2d"\n---\n\n${"x".repeat(50_000)}\n`);
  // Split packages get a generated header. String descriptions that YAML
  // would read as booleans/null/numbers must stay quoted strings.
  for (const value of ["true", "null", "123"]) {
    await writeManaged(`oversized-${value}`,
      `---\nname: oversized-${value}\ndescription: "${value}"\n---\n\n${"x".repeat(50_000)}\n`);
  }
  const managedIds = [
    "broken", "escaped", "folded", "indented", "key-spaces", "legacy-split", "long-valid",
    "multiline-quoted", "oversized", "oversized-123", "oversized-null", "oversized-true", "quoted-key", "review",
  ];
  await writeFile(resolve(dataDir, "skills", "catalog.json"), JSON.stringify({
    schemaVersion: 1,
    managed: Object.fromEntries(managedIds.map((id) => [id, { currentRevision: 1 }])),
  }));
  const { origin } = await startApi(context, repository);

  const listed = await fetch(`${origin}/api/jiuwenswarm/skills`, { headers: authorization });
  assert.equal(listed.status, 200);
  const answer = await listed.json() as { backend: string; skills: Array<Record<string, unknown>> };
  assert.equal(answer.backend, "hyperbot");
  assert.deepEqual(answer.skills.find((skill) => skill.name === "review"), {
    name: "review",
    skillId: "review",
    description: "Review a draft",
    enabled: true,
    source: "sciencediscovery",
  });
  assert.equal(answer.skills.some((skill) => skill.name === "broken"), false);
  assert.equal(answer.skills.some((skill) => skill.name === "legacy-split"), false);
  assert.deepEqual(answer.skills.find((skill) => skill.name === "long-valid"), {
    name: "long-valid",
    skillId: "long-valid",
    description: "Long but valid",
    enabled: true,
    source: "sciencediscovery",
  });
  assert.deepEqual(answer.skills.find((skill) => skill.name === "oversized"), {
    name: "oversized",
    skillId: "oversized",
    description: "oversized",
    enabled: true,
    source: "sciencediscovery",
  });
  assert.equal(
    answer.skills.find((skill) => skill.name === "folded")?.description,
    "Folded description",
  );
  assert.equal(
    answer.skills.find((skill) => skill.name === "indented")?.description,
    "Indented block",
  );
  const yamlDescriptions: Record<string, string> = {
    escaped: 'escaped "quote" and 中',
    "key-spaces": "Spaced description",
    "multiline-quoted": "Café au lait",
    "oversized-123": "123",
    "oversized-null": "null",
    "oversized-true": "true",
    "quoted-key": "Quoted description",
  };
  for (const [name, description] of Object.entries(yamlDescriptions)) {
    assert.equal(answer.skills.find((skill) => skill.name === name)?.description, description, name);
  }
  // The listing and the extension's staging must agree on every package.
  const readLimits = { documentBytes: 49_152, resourceBytes: 16_384 };
  for (const id of managedIds) {
    const bytes = await readFile(resolve(dataDir, "skills", id, "revisions", "1", "package", "SKILL.md"));
    let staged = true;
    try {
      planNativeSkill(id, new Map([["SKILL.md", bytes]]), readLimits);
    } catch {
      staged = false;
    }
    assert.equal(answer.skills.some((skill) => skill.name === id), staged, `${id} listing matches staging`);
  }

  const statePath = resolve(dataDir, "hyperbot", "skills-state.json");
  const disabled = await fetch(`${origin}/api/jiuwenswarm/skills-by-id/review`, {
    method: "PUT",
    headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(disabled.status, 200, await disabled.clone().text());
  assert.deepEqual(await disabled.json(), { enabled: false, name: "review", skillId: "review" });
  assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")), { version: 1, disabled: ["review"] });

  const enabledByName = await fetch(`${origin}/api/jiuwenswarm/skills/review`, {
    method: "PUT",
    headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(enabledByName.status, 200);
  assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")), { version: 1, disabled: [] });

  const batch = await fetch(`${origin}/api/jiuwenswarm/skills-batch`, {
    method: "PUT",
    headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({ enabled: false, targets: [{ name: "review" }, { skillId: "broken" }] }),
  });
  assert.equal(batch.status, 200);
  const batchAnswer = await batch.json() as { results: Array<{ ok: boolean; error?: string }> };
  assert.deepEqual(batchAnswer.results.map((result) => result.ok), [true, false]);
  assert.equal(batchAnswer.results[1]?.error, "Skill not found: broken");

  const rejected = await fetch(`${origin}/api/jiuwenswarm/skills-by-id/broken`, {
    method: "PUT",
    headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(rejected.status, 404);
  const rejectedLegacy = await fetch(`${origin}/api/jiuwenswarm/skills-by-id/legacy-split`, {
    method: "PUT",
    headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(rejectedLegacy.status, 404);

  // Deleting a disabled managed package clears its switch state so a future
  // package with the same id does not inherit "disabled".
  assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")), { version: 1, disabled: ["review"] });
  const deleted = await fetch(`${origin}/api/skills/review`, { method: "DELETE", headers: authorization });
  assert.equal(deleted.status, 200, await deleted.clone().text());
  assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")), { version: 1, disabled: [] });
});

test("an unset executor reports the Hyperbot skill list", async (context) => {
  const previous = {
    executor: process.env.SCIENCE_AGENT_EXECUTOR,
    adapter: process.env.SCIENCE_AGENT_ADAPTER_URL,
  };
  delete process.env.SCIENCE_AGENT_EXECUTOR;
  delete process.env.SCIENCE_AGENT_ADAPTER_URL;
  context.after(() => {
    if (previous.executor === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR;
    else process.env.SCIENCE_AGENT_EXECUTOR = previous.executor;
    if (previous.adapter === undefined) delete process.env.SCIENCE_AGENT_ADAPTER_URL;
    else process.env.SCIENCE_AGENT_ADAPTER_URL = previous.adapter;
  });
  const repository = await temporaryRepository();
  const { origin } = await startApi(context, repository);
  const listed = await fetch(`${origin}/api/jiuwenswarm/skills`, { headers: authorization });
  assert.equal(listed.status, 200);
  assert.deepEqual(await listed.json(), {
    backend: "hyperbot",
    skills: [
      { name: "extra-helper", description: "A skill only Hyperbot knows.", enabled: true, source: "builtin" },
      { name: "literature-searcher", description: "Search the literature for evidence.", enabled: true, source: "sciencediscovery", skillId: "literature-searcher" },
      { name: "report-writer", description: "Write a report from verified results.", enabled: true, source: "sciencediscovery", skillId: "report-writer" },
    ],
  });
});
