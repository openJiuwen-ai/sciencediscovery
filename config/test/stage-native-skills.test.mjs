// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

import assert from "node:assert/strict";
import { realpathSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createTest } from "../../test/support/tagged/compat.mjs";
import {
  NATIVE_SKILL_LIMIT, NATIVE_SKILL_MAX_BYTES, NATIVE_SKILL_OMIT, NATIVE_SKILL_RESOURCE_LIMIT,
  NATIVE_SKILL_RESOURCE_MAX_BYTES, NATIVE_SKILL_RESOURCE_PATH, NATIVE_SKILL_RESOURCE_PATH_MAX,
  nativeSkillReadLimits, planNativeSkill, stageNativeSkills,
} from "../hyperbot/stage-native-skills.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const capability = { version: 1, maxDocumentBytes: 32_768, maxResourceBytes: 16_384, maxBundleBytes: 65_536 };

test("native read capacity is enabled only for a compatible server capability", () => {
  for (const missing of [undefined, null, {}, { ...capability, version: 2 }, { ...capability, maxBundleBytes: 1 },
    { ...capability, maxDocumentBytes: NaN }, { ...capability, maxResourceBytes: 1 }]) {
    assert.equal(nativeSkillReadLimits(missing), undefined);
  }
  assert.deepEqual(nativeSkillReadLimits(capability), { documentBytes: 32_768, resourceBytes: 16_384 });
  assert.deepEqual(nativeSkillReadLimits({ ...capability, maxDocumentBytes: 1_000_000 }),
    { documentBytes: 32_768, resourceBytes: 16_384 }, "a server cannot make SD stage unlimited documents");
});

test("capable servers receive full research Skills while old servers split only oversized documents", async t => {
  const cacheDir = await mkdtemp(join(tmpdir(), "sd-skill-capacity-"));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const readLimits = nativeSkillReadLimits(capability);
  const documents = await stageNativeSkills({ skillsRoot: join(root, "skills"), cacheDir,
    grants: [{ botId: "bot", userId: "user" }], readLimits });
  for (const name of ["evidence-extractor", "literature-searcher", "code-engineer", "result-evaluator", "report-writer"]) {
    const document = documents.find(document => document.name === name);
    assert.ok(document);
    const original = await readFile(join(root, "skills", name, "SKILL.md"));
    assert.equal(planNativeSkill(name, new Map([["SKILL.md", original]])).split, original.byteLength > NATIVE_SKILL_MAX_BYTES, name);
    assert.equal(planNativeSkill(name, new Map([["SKILL.md", original]]), readLimits).split, false);
    assert.deepEqual(await readFile(document.file), original, "the native loader gets the complete original file");
    assert.deepEqual(document.readLimits, readLimits);
    assert.equal(document.resources.some(resource => /^references\/part-/.test(resource.path)), false);
  }
  for (const document of documents) {
    let bytes = (await readFile(document.file)).byteLength;
    assert.ok(bytes <= readLimits.documentBytes);
    for (const resource of document.resources) {
      const body = await readFile(resource.file);
      assert.ok(body.byteLength <= readLimits.resourceBytes);
      bytes += body.byteLength;
    }
    assert.ok(bytes <= capability.maxBundleBytes, document.name);
  }
});

test("expanded staging preserves bundle limits and does not grow the legacy mandatory-body capacity", () => {
  const readLimits = nativeSkillReadLimits(capability);
  const main = Buffer.from(`---\nname: probe\ndescription: Probe\n---\n${"x".repeat(30_000)}`);
  const plan = planNativeSkill("probe", new Map([["SKILL.md", main],
    ...["a", "b", "c"].map(name => [`references/${name}.md`, Buffer.from("r".repeat(16_000))])]), readLimits);
  assert.equal(plan.split, false);
  assert.equal(plan.attached.length, 2);
  assert.deepEqual(plan.omitted, [{ path: "references/c.md", reason: "budget" }]);
  const giant = new Map([["SKILL.md", Buffer.from(`---\nname: probe\ndescription: Probe\n---\n${"x".repeat(40_000)}`)]]);
  assert.deepEqual(planNativeSkill("probe", giant, readLimits), planNativeSkill("probe", giant));
  assert.throws(() => planNativeSkill("probe", giant, { documentBytes: 1_000_000, resourceBytes: 4096 }), /Invalid/);
});

test("long Markdown references use negotiated pages without losing their original path or text", () => {
  const text = "条件🧪\n".repeat(2000);
  const files = new Map([
    ["SKILL.md", Buffer.from("---\nname: probe\ndescription: Probe\n---\nUse references/workflow.md\n")],
    ["references/workflow.md", Buffer.from(text)],
  ]);
  const old = planNativeSkill("probe", files);
  const current = planNativeSkill("probe", files, nativeSkillReadLimits(capability));
  assert.ok(current.attached.length < old.attached.length);
  assert.equal(current.attached[0].path, "references/workflow.md");
  assert.equal(current.staged.map(chunk => chunk.content.replace(/\n…continued in [^\n]+\n$/, "")).join(""), text);
  assert.ok(current.staged.every(chunk => Buffer.byteLength(chunk.content) <= 16_384));
});

test("stageNativeSkills fits in Hyperbot limits and splits oversized bodies", async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), "sd-stage-skills-"));
  try {
    const documents = await stageNativeSkills({
      skillsRoot: join(root, "skills"),
      cacheDir,
      grants: [{ botId: "bot-fixture", userId: "user-fixture" }],
    });
    assert.ok(documents.length >= 1 && documents.length <= NATIVE_SKILL_LIMIT);
    assert.equal(documents.some(({ name }) => NATIVE_SKILL_OMIT.includes(name)), false);
    const names = new Set(documents.map(({ name }) => name));
    assert.ok(names.has("computation-reviewer"));
    assert.ok(names.has("skill-creator"), "lazy discovery can stage skill-creator too");
    assert.ok(names.has("evolve-design"), "oversized research skills stay available via split resources");
    const evolve = documents.find(({ name }) => name === "evolve-design");
    assert.ok(evolve?.resources?.length);
    const guide = await readFile(evolve.file, "utf8");
    assert.ok(Buffer.byteLength(guide, "utf8") <= NATIVE_SKILL_MAX_BYTES);
    assert.match(guide, /references\/part-01\.md/);
    for (const resource of evolve.resources ?? []) {
      const body = await readFile(resource.file, "utf8");
      assert.ok(Buffer.byteLength(body, "utf8") <= 4096, resource.path);
    }
    for (const document of documents) {
      assert.deepEqual(document.grants, [{ botId: "bot-fixture", userId: "user-fixture" }]);
      const main = await readFile(document.file, "utf8");
      assert.ok(Buffer.byteLength(main, "utf8") <= NATIVE_SKILL_MAX_BYTES, document.name);
      const mainPath = fileURLToPath(document.file);
      assert.equal(mainPath, realpathSync(mainPath), `${document.name} SKILL.md must be realpath'd`);
      // @hyperbot/skills drops the whole Skill when one resource breaks a catalog rule.
      const paths = document.resources.map(({ path }) => path);
      assert.ok(paths.length <= NATIVE_SKILL_RESOURCE_LIMIT, `${document.name} stays within the slot budget`);
      assert.equal(new Set(paths.map(path => path.toLowerCase())).size, paths.length, `${document.name} has no duplicate resource path`);
      for (const resource of document.resources) {
        assert.match(resource.path, NATIVE_SKILL_RESOURCE_PATH, `${document.name}/${resource.path}`);
        assert.ok(resource.path.length <= NATIVE_SKILL_RESOURCE_PATH_MAX, `${document.name}/${resource.path}`);
        const resourcePath = fileURLToPath(resource.file);
        assert.equal(resourcePath, realpathSync(resourcePath), `${document.name}/${resource.path} must be realpath'd`);
        const size = statSync(resourcePath).size;
        assert.ok(size >= 1 && size <= NATIVE_SKILL_RESOURCE_MAX_BYTES, `${document.name}/${resource.path} is ${size} bytes`);
      }
    }
    assert.ok(
      documents.some((document) => (document.resources?.length ?? 0) > 0),
      "at least one oversized skill should stage split resources under the realpath cache",
    );

    // Package resources keep their package paths, so a link in SKILL.md still resolves.
    const byName = new Map(documents.map((document) => [document.name, document]));
    const pathsOf = (name) => byName.get(name).resources.map(({ path }) => path);
    const screening = byName.get("assessment-screening");
    assert.deepEqual(pathsOf("assessment-screening"), [
      "references/rubric-agent-a.md", "references/rubric-agent-b.md",
      "references/rubric-agent-c.md", "references/rubric-overall.md",
    ]);
    for (const { path, file } of screening.resources) {
      assert.equal(fileURLToPath(file), join(root, "skills", "assessment-screening", path), "a whole resource is served from the package");
    }
    // An oversized Markdown reference is split; its first chunk keeps the linked path.
    const team = pathsOf("science-research-team");
    assert.ok(team.includes("references/analysis-principles.md"));
    assert.deepEqual(team.filter(path => path.startsWith("references/workflow")),
      ["references/workflow.md", ...team.filter(path => /^references\/workflow\.part-\d\d\.md$/.test(path))]);
    const workflow = await readFile(byName.get("science-research-team").resources.find(({ path }) => path === "references/workflow.md").file, "utf8");
    assert.match(workflow, /…continued in references\/workflow\.part-02\.md/);
    const lastChunk = await readFile(byName.get("science-research-team").resources.at(-1).file, "utf8");
    assert.doesNotMatch(lastChunk, /…continued in/);
    assert.ok(pathsOf("insight-aggregator").includes("references/cross-validation-guide.md"));
    assert.ok(pathsOf("code-engineer").includes("references/lmfit-conf-interval.md"));
    assert.equal(pathsOf("code-engineer").includes("scripts/execute.py"), false, "an oversized script is never split into a runnable-looking fragment");
    const evaluator = byName.get("evolve-design").resources.filter(({ path }) => path.startsWith("references/custom-script"));
    assert.deepEqual(evaluator.map(({ path }) => path), [
      "references/custom-script.md", "references/custom-script.part-02.md", "references/custom-script.part-03.md",
    ]);
    const chunks = await Promise.all(evaluator.map(({ file }) => readFile(file, "utf8")));
    assert.match(chunks[0], /…continued in references\/custom-script\.part-02\.md/);
    assert.match(chunks[1], /…continued in references\/custom-script\.part-03\.md/);
    const original = await readFile(join(root, "skills/evolve-design/references/custom-script.md"), "utf8");
    assert.equal(chunks.map(chunk => chunk.replace(/\n…continued in [^\n]+\n$/, "")).join(""), original);
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test("planNativeSkill carries the package resources that fit and reports the rest", () => {
  const files = new Map([
    ["SKILL.md", Buffer.from("---\nname: probe\ndescription: Probe.\n---\n\n# Probe\n\nSee [guide](references/guide.md).\n")],
    ["references/guide.md", Buffer.from("g".repeat(5_000))],
    ["references/notes.md", Buffer.from("notes")],
    ["scripts/tool.py", Buffer.from("print(1)\n")],
    ["scripts/big.py", Buffer.from("b".repeat(5_000))],
    ["scripts/blob.bin", Buffer.from([0xff, 0xfe])],
    ["scripts/empty.txt", Buffer.alloc(0)],
    ["scripts/__pycache__/tool.cpython-310.pyc", Buffer.from("cache")],
    ["agents/role.md", Buffer.from("role")],
  ]);
  const plan = planNativeSkill("probe", files);
  assert.equal(plan.split, false);
  assert.equal(plan.guide, undefined);
  assert.deepEqual(plan.staged.map(({ path }) => path), ["references/guide.md", "references/guide.part-02.md"]);
  assert.deepEqual(plan.attached.map(({ path, source }) => [path, source]), [
    ["references/guide.md", "references/guide.md"],
    ["references/guide.part-02.md", "references/guide.md"],
    ["references/notes.md", "references/notes.md"],
    ["scripts/tool.py", "scripts/tool.py"],
  ]);
  const [first, second] = plan.staged;
  assert.equal(first.path, "references/guide.md");
  assert.match(first.content, /…continued in references\/guide\.part-02\.md/);
  assert.ok(Buffer.byteLength(first.content, "utf8") <= NATIVE_SKILL_RESOURCE_MAX_BYTES);
  assert.equal(second.path, "references/guide.part-02.md");
  assert.doesNotMatch(second.content, /…continued in/);
  assert.deepEqual(plan.omitted, [
    { path: "scripts/__pycache__/tool.cpython-310.pyc", reason: "invalid-path" },
    { path: "scripts/big.py", reason: "oversized" },
    { path: "scripts/blob.bin", reason: "not-text" },
    { path: "scripts/empty.txt", reason: "empty" },
  ]);
});

test("planNativeSkill keeps a split body, its resources and the slot budget consistent", () => {
  const body = "x".repeat(9_000);
  const paths = Array.from({ length: NATIVE_SKILL_RESOURCE_LIMIT },
    (_, index) => `references/source-${String(index + 1).padStart(2, "0")}.md`);
  const files = new Map([
    ["SKILL.md", Buffer.from(`---\nname: probe\ndescription: Probe.\n---\n\n${body}`)],
    ["references/part-01.md", Buffer.from("collides with a body part")],
    ...paths.map(path => [path, Buffer.from(path)]),
  ]);
  const plan = planNativeSkill("probe", files);
  assert.equal(plan.split, true);
  assert.equal(plan.truncated, false);
  assert.deepEqual(plan.attached.map(({ path }) => path), [
    "references/part-01.md",
    ...paths.slice(0, -1),
  ]);
  assert.deepEqual(plan.omitted, [
    { path: "references/part-01.md", reason: "conflict" },
    { path: paths.at(-1), reason: "budget" },
  ]);
  assert.deepEqual(plan.staged.map(({ path }) => path), ["SKILL.md", "references/part-01.md"]);
  assert.ok(Buffer.byteLength(plan.guide, "utf8") <= NATIVE_SKILL_MAX_BYTES);
  assert.match(plan.guide, /- references\/part-01\.md/);
  assert.match(plan.guide, /this package's own resources/);
  const firstBody = plan.guide.split("<!-- /native-skill-continuation -->\n")[1];
  assert.ok(firstBody.length > NATIVE_SKILL_RESOURCE_MAX_BYTES, "the first read uses the larger main-page budget");
  assert.equal(firstBody + plan.staged[1].content, `\n${body}`, "instructions remain complete and ordered");
});

test("native first-page packing preserves every builtin body and Unicode without an index-only read", async () => {
  const names = ["literature-searcher", "evidence-extractor", "code-engineer", "result-evaluator", "report-writer"];
  const cases = await Promise.all(names.map(async name => ({ name,
    text: await readFile(join(root, "skills", name, "SKILL.md"), "utf8") })));
  cases.push({ name: "unicode", text: `---\nname: unicode\ndescription: Unicode.\n---\n${"分组🧪と比較\n".repeat(1000)}` });
  for (const { name, text } of cases) {
    const plan = planNativeSkill(name, new Map([["SKILL.md", Buffer.from(text)]]));
    assert.equal(plan.truncated, false, name);
    if (Buffer.byteLength(text) <= NATIVE_SKILL_MAX_BYTES) {
      assert.equal(plan.split, false, name);
      assert.equal(plan.guide, undefined, name);
      assert.deepEqual(plan.staged, [], name);
      continue;
    }
    assert.equal(plan.split, true, name);
    const first = plan.guide.split("<!-- /native-skill-continuation -->\n")[1];
    const rest = plan.staged.filter(file => /^references\/part-\d\d\.md$/.test(file.path));
    assert.equal(first + rest.map(file => file.content).join(""), text.slice(text.indexOf("\n---\n") + 5), name);
    const legacyReads = 1 + Math.ceil(Buffer.byteLength(text.slice(text.indexOf("\n---\n") + 5)) / NATIVE_SKILL_RESOURCE_MAX_BYTES);
    assert.ok(1 + rest.length < legacyReads, `${name}: packing reduces required native reads`);
    assert.ok(Buffer.byteLength(plan.guide) <= NATIVE_SKILL_MAX_BYTES);
    for (const file of rest) assert.ok(Buffer.byteLength(file.content) <= NATIVE_SKILL_RESOURCE_MAX_BYTES);
  }
});

test("planNativeSkill reports a body that cannot fit the native resource slots", () => {
  const files = new Map([
    ["SKILL.md", Buffer.from(`---\nname: probe\ndescription: Probe.\n---\n\n${"x".repeat(NATIVE_SKILL_MAX_BYTES + NATIVE_SKILL_RESOURCE_LIMIT * NATIVE_SKILL_RESOURCE_MAX_BYTES + 1)}`)],
    ["references/a.md", Buffer.from("a")],
  ]);
  const plan = planNativeSkill("probe", files);
  assert.equal(plan.truncated, true);
  assert.equal(plan.attached.length, NATIVE_SKILL_RESOURCE_LIMIT);
  assert.deepEqual(plan.omitted, [{ path: "references/a.md", reason: "budget" }]);
  assert.equal(plan.staged.slice(1).every(({ content }) => Buffer.byteLength(content, "utf8") <= NATIVE_SKILL_RESOURCE_MAX_BYTES), true);
});
