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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parse as parseYaml } from "yaml";

import { BUILT_IN_VERSIONS, STEVIN_MATHEMATICS_SKILLS } from "./bundled-skills.js";
import { validateMathematicsSkillSource, validateSkillMarkdown, validateSkillSourceMetadata } from "./skill-markdown.js";

/**
 * The five mathematics-method Skills restate the agents of the Stevin
 * workspace, which is Apache-2.0. The prose is the deliverable, so what is
 * pinned here is what a reader can check without judging prose: the
 * frontmatter, the license and the exact commit the method was read at, the
 * package references each SKILL.md carries, and that the package validates as
 * a Skill package.
 */
const MATHEMATICS_SKILLS = STEVIN_MATHEMATICS_SKILLS.ids;

const references: Readonly<Record<(typeof MATHEMATICS_SKILLS)[number], readonly string[]>> = {
  "adversarial-review": ["references/attack-order.md"],
  "claim-testing": ["references/program-contract.md"],
  "derivation-planning": ["references/derivation-steps.md"],
  "stevin-mathematics": ["references/conducting.md", "references/row-record.md", "references/stevin-source.md"],
  "verbatim-citation": ["references/citation-record.md"],
};

const skillRoot = (id: string) => new URL(`../../../skills/${id}/`, import.meta.url);

function frontmatter(source: string): Record<string, unknown> {
  const header = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u);
  assert.ok(header, "SKILL.md must start with YAML frontmatter");
  return parseYaml(header[1] ?? "") as Record<string, unknown>;
}

test("the five mathematics Skills record their Stevin license and commit", async () => {
  for (const id of MATHEMATICS_SKILLS) {
    const bytes = await readFile(new URL("SKILL.md", skillRoot(id)));
    validateSkillSourceMetadata(bytes, id);
    validateMathematicsSkillSource(bytes, id);
    const metadata = frontmatter(bytes.toString("utf8")).metadata as Record<string, unknown>;
    assert.equal(metadata.commit, STEVIN_MATHEMATICS_SKILLS.commit, `${id}: the package pins the one recorded Stevin commit`);
    assert.equal(metadata.version, BUILT_IN_VERSIONS[id], `${id}: the package declares the version the registry serves`);
    // Only the Skill that conducts a page restates Stevin's tools and its
    // workspace notes; the four method Skills restate prompts alone.
    const conducts = id === "stevin-mathematics";
    assert.equal(typeof metadata["source-prompts"], "string", `${id}: records the prompts it restates`);
    assert.equal(metadata["source-tools"] !== undefined, conducts, `${id}: source-tools only on stevin-mathematics`);
    assert.equal(metadata["source-files"] !== undefined, conducts, `${id}: source-files only on stevin-mathematics`);
  }
});

test("each Stevin prompt a method section restates is recorded on that Skill", async () => {
  // A section that restates a prompt names it in the Skill's own
  // source-prompts, so the drift check for that Skill sees it move.
  const sections: ReadonlyArray<readonly [(typeof MATHEMATICS_SKILLS)[number], string, string]> = [
    ["claim-testing", "## Testing whether two statements are the same", "EXPERIMENTER_SAME"],
    ["verbatim-citation", "## Naming a theorem", "SENSE_CHECK_NAMED"],
  ];
  for (const [id, heading, prompt] of sections) {
    const source = await readFile(new URL("SKILL.md", skillRoot(id)), "utf8");
    assert.ok(source.includes(heading), `${id}: has the section ${heading}`);
    const prompts = String((frontmatter(source).metadata as Record<string, unknown>)["source-prompts"]).split(/\s+/u);
    assert.ok(prompts.includes(prompt), `${id}: source-prompts names ${prompt}`);
  }
});

test("the pin rejects an unpinned, wrongly licensed or moved package", async () => {
  const id = "adversarial-review";
  const source = (await readFile(new URL("SKILL.md", skillRoot(id)), "utf8"));
  const withPin = (commit: string, license: string = STEVIN_MATHEMATICS_SKILLS.license, url: string = STEVIN_MATHEMATICS_SKILLS.source) =>
    Buffer.from(source
      .replace(/^license: .*$/mu, `license: ${license}`)
      .replace(/^  source: .*$/mu, `  source: ${url}`)
      .replace(/^  commit: .*$/mu, `  commit: ${commit}`));

  assert.doesNotThrow(() => validateMathematicsSkillSource(withPin(STEVIN_MATHEMATICS_SKILLS.commit), id));
  assert.throws(() => validateMathematicsSkillSource(withPin("main"), id), /metadata\.commit must pin [0-9a-f]{40}/u);
  assert.throws(() => validateMathematicsSkillSource(withPin(STEVIN_MATHEMATICS_SKILLS.commit, "MIT"), id), /license must be Apache-2\.0/u);
  assert.throws(() => validateMathematicsSkillSource(withPin(STEVIN_MATHEMATICS_SKILLS.commit, STEVIN_MATHEMATICS_SKILLS.license, "https://example.com/stevin"), id),
    /metadata\.source must be https:\/\/github\.com\/ThinkFlowLab\/stevin/u);
  const withMetadata = (key: string, value: string | null) => {
    const line = new RegExp(`^  ${key}: .*\\n`, "mu");
    const text = line.test(source) ? source.replace(line, value === null ? "" : `  ${key}: ${value}\n`)
      : source.replace(/^(  commit: .*\n)/mu, `$1  ${key}: ${value}\n`);
    return Buffer.from(text);
  };
  assert.throws(() => validateMathematicsSkillSource(withMetadata("source-prompts", null), id), /metadata\.source-prompts must be/u);
  assert.throws(() => validateMathematicsSkillSource(withMetadata("source-prompts", "attack"), id), /metadata\.source-prompts must be/u);
  assert.throws(() => validateMathematicsSkillSource(withMetadata("source-tools", "page-read"), id), /metadata\.source-tools must be/u);
  assert.throws(() => validateMathematicsSkillSource(withMetadata("source-files", "../agents/workspace.md"), id), /metadata\.source-files must be/u);
  assert.doesNotThrow(() => validateMathematicsSkillSource(withMetadata("source-files", "agents/workspace.md"), id));
  // A package outside the pin is not asked for one.
  assert.doesNotThrow(() => validateMathematicsSkillSource(Buffer.from("---\nname: evolve-design\ndescription: x\n---\n"), "evolve-design"));
});

test("each mathematics Skill ships the references its SKILL.md links, and they are readable", async () => {
  for (const id of MATHEMATICS_SKILLS) {
    const files = new Map<string, Buffer>();
    files.set("SKILL.md", await readFile(new URL("SKILL.md", skillRoot(id))));
    for (const path of references[id]) {
      const bytes = await readFile(new URL(path, skillRoot(id)));
      assert.ok(bytes.toString("utf8").trim(), `${id}/${path} must not be empty`);
      files.set(path, bytes);
    }
    // Every declared reference exists, and no link points at a resource the
    // package does not carry.
    assert.deepEqual(validateSkillMarkdown(files), [], `${id}: the package's Markdown links resolve inside the package`);
    const body = files.get("SKILL.md")!.toString("utf8");
    for (const path of references[id]) {
      const escaped = path.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      assert.match(body, new RegExp(`\\]\\(${escaped}\\)`, "u"), `${id}: SKILL.md links ${path}`);
    }
  }
});

test("a declared reference that the package does not carry is a package error", async () => {
  const id = "adversarial-review";
  const source = await readFile(new URL("SKILL.md", skillRoot(id)), "utf8");
  const withoutReference = new Map<string, Buffer>([["SKILL.md", Buffer.from(source)]]);
  assert.deepEqual(validateSkillMarkdown(withoutReference), ["SKILL.md: missing resource references/attack-order.md"]);
});
