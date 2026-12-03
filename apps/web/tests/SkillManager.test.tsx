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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import type { SkillDescriptor, SkillLibraryUpdateProposal, SkillLibraryVersion } from "@sciencediscovery/schema";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import type { ApiClient } from "../src/api.js";
import { normalizeGitSkillLocation, requestFromDraft, SkillManager, validateSkillDraft } from "../src/SkillManager.js";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const skill = {
  currentRevision: 1,
  description: "Read-only built-in evidence workflow",
  diagnostics: [],
  hash: "a".repeat(64),
  id: "life-science-evidence-brief",
  name: "life-science-evidence-brief",
  readOnly: true,
  resourceSummary: { bytes: 0, files: 0, kinds: { asset: 0, other: 0, reference: 0, script: 0 } },
  source: "built-in",
  version: "1.1.0",
} satisfies SkillDescriptor;

test("validates portable Agent Skills authoring fields", () => {
  assert.equal(validateSkillDraft({
    allowedTools: "",
    compatibility: "",
    description: "A valid portable skill.",
    instructions: "# Instructions",
    license: "",
    metadata: {},
    name: "portable-skill",
    version: "1.0.0",
  }), undefined);
  assert.match(validateSkillDraft({
    allowedTools: "",
    compatibility: "",
    description: "A valid portable skill.",
    instructions: "# Instructions",
    license: "",
    metadata: {},
    name: "Invalid_name",
    version: "",
  }) ?? "", /lowercase letters/);
});

test("packages manually authored reference and script resources with the Skill", () => {
  const request = requestFromDraft({
    allowedTools: "read_file",
    compatibility: "Portable text resources",
    description: "A Skill with supporting files.",
    instructions: "# Instructions\n\nRead the bundled reference.",
    license: "MIT",
    metadata: {},
    name: "skill-with-resources",
    resources: [
      { content: "# Guide", id: 1, path: "references/guide.md" },
      { content: "print('ok')", id: 2, path: "scripts/helper.py" },
    ],
    version: "1.0.0",
  });

  assert.deepEqual(request.resources, [
    { content: "# Guide", path: "references/guide.md" },
    { content: "print('ok')", path: "scripts/helper.py" },
  ]);
  assert.equal(request.metadata?.version, "1.0.0");
});

test("adapts a GitHub marketplace folder link into repository, ref, and search path", () => {
  assert.deepEqual(normalizeGitSkillLocation({
    ref: "",
    repositoryUrl: "https://github.com/anthropics/skills/tree/main/skills",
    subdirectory: "",
  }), {
    adapted: true,
    ref: "main",
    repositoryUrl: "https://github.com/anthropics/skills.git",
    subdirectory: "skills",
  });
  assert.deepEqual(normalizeGitSkillLocation({
    ref: "release",
    repositoryUrl: "https://github.com/anthropics/skills/tree/main/skills",
    subdirectory: "skills/pdf",
  }), {
    adapted: true,
    ref: "release",
    repositoryUrl: "https://github.com/anthropics/skills.git",
    subdirectory: "skills/pdf",
  });
});

test("renders a compact searchable Skill list with grouped create and import actions", () => {
  const html = renderToStaticMarkup(createElement(SkillManager, {
    client: {} as ApiClient,
    onCatalogChange: () => undefined,
    onError: () => undefined,
    sessionId: "session-1",
    skills: [skill],
  }));

  assert.match(html, /Skill manager/);
  assert.match(html, /role="tab"/);
  assert.match(html, />Skills</);
  assert.match(html, />Libraries</);
  assert.doesNotMatch(html, /Create, import, review, and maintain portable agent workflows/);
  assert.match(html, /aria-label="Search skills"/);
  assert.match(html, /Create Skill/);
  assert.match(html, /Blank Skill/);
  assert.match(html, /SKILL.md or ZIP/);
  assert.match(html, />Folder</);
  assert.match(html, /Open Skills Explorer/);
  assert.match(html, /aria-label="Import skill folder"/);
  assert.match(html, /webkitdirectory=""/);
  assert.match(html, /Describe workflow/);
  assert.match(html, /Distill current Session/);
  assert.match(html, /Git repository/);
  assert.match(html, /life-science-evidence-brief/);
  assert.match(html, /Built-in/);
  assert.match(html, /aria-label="Skill catalog"/);
  assert.match(html, /aria-label="Open life-science-evidence-brief in Skills Explorer"/);
  assert.doesNotMatch(html, /SKILL\.md instructions/);
  assert.doesNotMatch(html, /Package hash/);
});

test("enables folder import only when the browser exposes directory selection", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  try {
    for (const supported of [false, true]) {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: { createElement: () => supported ? { webkitdirectory: false } : {} },
      });
      const html = renderToStaticMarkup(createElement(SkillManager, {
        client: {} as ApiClient,
        onCatalogChange: () => undefined,
        onError: () => undefined,
        skills: [],
      }));
      const folderButton = html.match(/<button[^>]*><span class="skill-action-icon">□<\/span>.*?<\/button>/)?.[0];
      assert.ok(folderButton);
      assert.equal(folderButton.includes('disabled=""'), !supported);
      assert.match(folderButton, supported ? /picker rejects folders, use ZIP or Git/ : /Folder selection is unavailable.*ZIP or Git/);
      assert.match(html, /SKILL.md or ZIP/);
      assert.match(html, /Git repository/);
    }
  } finally {
    if (original) Object.defineProperty(globalThis, "document", original);
    else Reflect.deleteProperty(globalThis, "document");
  }
});

test("opens the clicked Skill directly in the dedicated Explorer", async () => {
  const client = {
    listSkillReviewDrafts: async () => [],
    listSkillVersions: async () => [],
  } as ApiClient;
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(createElement(SkillManager, {
      client,
      onCatalogChange: () => undefined,
      onError: (message) => assert.fail(message),
      skills: [skill],
    }));
  });

  const row = renderer!.root.findByProps({
    "aria-label": `Open ${skill.name} in Skills Explorer`,
  });
  await act(async () => row.props.onClick());

  assert.equal(renderer!.root.findAllByProps({ "aria-label": "Skill resource explorer" }).length, 1);
  assert.equal(renderer!.root.findAllByProps({ className: "skill-detail" }).length, 0);
  await act(async () => renderer!.unmount());
});

test("blank Skill authoring exposes packaged reference resources", async () => {
  const client = {
    listSkillReviewDrafts: async () => [],
  } as ApiClient;
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(createElement(SkillManager, {
      client,
      onCatalogChange: () => undefined,
      onError: (message) => assert.fail(message),
      skills: [skill],
    }));
  });

  const blankSkill = renderer!.root.findAllByType("button").find((button) => (
    button.findAllByType("strong").some((strong) => strong.children.join("") === "Blank Skill")
  ));
  assert.ok(blankSkill);
  await act(async () => blankSkill.props.onClick({ currentTarget: { closest: () => undefined } }));
  const tabs = renderer!.root.findByProps({ "aria-label": "Create Skill sections" });
  const resourcesTab = tabs.findAllByType("button")[1]!;
  await act(async () => resourcesTab.props.onClick());
  const addReference = renderer!.root.findAllByType("button").find((button) => button.children.includes(" Reference"));
  assert.ok(addReference);
  await act(async () => addReference.props.onClick());

  assert.equal(renderer!.root.findByProps({ "aria-label": "Resource 1 path" }).props.value, "references/guide.md");
  assert.equal(renderer!.root.findByProps({ "aria-label": "Resource 1 content" }).props.value, "# Reference\n\n");
  assert.equal(renderer!.root.findAllByProps({ "aria-label": "Remove resource references/guide.md" }).length, 1);
  await act(async () => renderer!.unmount());
});

test("renders skill library cards with pinned head version metadata", async () => {
  const client = {
    listSkillLibraries: async () => [{
      createdAt: "2026-01-01T00:00:00.000Z",
      headVersionId: "version-alpha",
      id: "evaluation-skills",
      name: "Evaluation Skills",
      updatedAt: "2026-01-02T00:00:00.000Z",
    }],
    listSkillLibraryVersions: async () => [{
      author: { kind: "user" as const },
      contentHash: "abcdef1234567890",
      createdAt: "2026-01-02T00:00:00.000Z",
      id: "version-alpha",
      libraryId: "evaluation-skills",
      skills: [
        { description: "Alpha", hash: "a".repeat(64), id: "alpha-skill", version: "1.0.0" },
        { description: "Beta", hash: "b".repeat(64), id: "beta-skill", version: "1.0.0" },
      ],
    }],
    listSkillLibraryProposals: async (): Promise<SkillLibraryUpdateProposal[]> => [{
      createdAt: "2026-01-03T00:00:00.000Z",
      id: "proposal-alpha",
      libraryId: "evaluation-skills",
      rationale: "A reusable evaluation workflow was discovered.",
      request: {
        author: { kind: "self-evolution" },
        baseVersionId: "version-alpha",
        dryRun: true,
        operations: [{ package: { files: [{ content: "---\nname: gamma-skill\ndescription: Gamma\n---\n\nUse gamma.\n", path: "SKILL.md" }] }, type: "upsert" }],
      },
      result: {
        conflicts: [],
        diagnostics: [],
        diff: { added: [{ skillId: "gamma-skill" }], deleted: [], modified: [] },
        dryRun: true,
      },
      sourceRefs: [{ id: "run-1", kind: "run" }],
      status: "pending",
      updatedAt: "2026-01-03T00:00:00.000Z",
    }],
    publishSkillLibraryProposal: async () => { throw new Error("not used"); },
    publishSkillLibraryProposals: async () => { throw new Error("not used"); },
    rejectSkillLibraryProposal: async () => { throw new Error("not used"); },
  } as Partial<ApiClient> as ApiClient;
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(createElement(SkillManager, {
      client,
      initialView: "libraries",
      onCatalogChange: () => undefined,
      onError: () => undefined,
      skills: [skill],
    }));
  });
  await act(async () => undefined);

  const text = JSON.stringify(renderer!.toJSON()).replace(/","/g, "");
  assert.match(text, /Evaluation Skills/);
  assert.match(text, /Latest version/);
  assert.match(text, /2 skills/);
  assert.match(text, /abcdef123456/);
  assert.match(text, /Proposals/);
  assert.match(text, /1 pending · 0 published · 0 rejected/);
  assert.match(text, /gamma-skill/);
  assert.equal(renderer!.root.findAllByProps({ className: "skill-library-grid" }).length, 1);
  assert.equal(renderer!.root.findAllByProps({ className: "skill-library-card active" }).length, 1);
  assert.equal(renderer!.root.findAllByProps({ "aria-label": "Skill library summary" }).length, 1);
  assert.equal(renderer!.root.findAllByProps({ className: "skill-library-create" }).length, 0);
  const newLibrary = renderer!.root.findAllByType("button").find((button) => button.children.includes("New library"));
  assert.ok(newLibrary);
  await act(async () => newLibrary.props.onClick());
  assert.equal(renderer!.root.findAllByProps({ className: "skill-library-create" }).length, 1);
  const cancel = renderer!.root.findAllByType("button").find((button) => button.children.includes("Cancel"));
  assert.ok(cancel);
  await act(async () => cancel.props.onClick());
  assert.equal(renderer!.root.findAllByProps({ className: "skill-library-create" }).length, 0);
  await act(async () => renderer!.unmount());
});

test("library summary counts pending proposals across libraries", async () => {
  const client = {
    listSkillLibraries: async () => [
      { createdAt: "2026-01-01", id: "first", name: "First", updatedAt: "2026-01-01" },
      { createdAt: "2026-01-01", id: "second", name: "Second", updatedAt: "2026-01-01" },
    ],
    listSkillLibraryVersions: async () => [],
    listSkillLibraryProposals: async (): Promise<SkillLibraryUpdateProposal[]> => [{
      createdAt: "2026-01-03", id: "proposal-second", libraryId: "second", rationale: "Pending",
      request: { author: { kind: "self-evolution" }, dryRun: true, operations: [] },
      result: { conflicts: [], diagnostics: [], diff: { added: [], deleted: [], modified: [] }, dryRun: true },
      sourceRefs: [], status: "pending", updatedAt: "2026-01-03",
    }],
  } as Partial<ApiClient> as ApiClient;
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(createElement(SkillManager, {
      client, initialView: "libraries", onCatalogChange: () => undefined,
      onError: (reason) => assert.fail(String(reason)), skills: [skill],
    }));
  });
  await act(async () => undefined);

  const summary = renderer!.root.findByProps({ "aria-label": "Skill library summary" });
  const proposalStat = summary.findAllByType("span").find((span) =>
    span.findAllByType("small").some((small) => small.children.join("") === "Proposals"));
  assert.ok(proposalStat);
  assert.equal(proposalStat.findByType("strong").children.join(""), "1");
  assert.equal(renderer!.root.findAllByProps({ className: "skill-library-proposal" }).length, 0);
  await act(async () => renderer!.unmount());
});

test("with the JiuwenSwarm backend a tab lists its skills, ours and its own, each with an on/off switch", async () => {
  const toggled: Array<[string, boolean]> = [];
  const client = {
    listSkillReviewDrafts: async () => [],
    listJiuwenSwarmSkills: async () => ({ backend: "jiuwenswarm", skills: [
      { name: "evolve-design", description: "Evolve things.", enabled: true, source: "sciencediscovery", skillId: "evolve-design" },
      { name: "sciencediscovery-skill-creator", description: "Create skills.", enabled: true, source: "sciencediscovery", skillId: "skill-creator" },
      { name: "xlsx", description: "Spreadsheets.", enabled: true, source: "builtin" },
    ] }),
    setJiuwenSwarmSkillEnabled: async (name: string, enabled: boolean) => { toggled.push([name, enabled]); return { name, enabled }; },
  } as unknown as ApiClient;
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(createElement(SkillManager, { client, onCatalogChange: () => undefined, onError: (message) => assert.fail(message), skills: [skill] }));
  });
  const tab = renderer!.root.findAll((node) => node.type === "button" && node.props.role === "tab" && node.children.includes("In JiuwenSwarm"));
  assert.equal(tab.length, 1);
  await act(async () => tab[0]!.props.onClick());
  const text = JSON.stringify(renderer!.toJSON());
  for (const expected of ["xlsx", "JiuwenSwarm built-in", "sciencediscovery-skill-creator", "renamed because JiuwenSwarm has a skill of that name", "one set for every session"]) {
    assert.ok(text.includes(expected), `shows ${expected}`);
  }
  const xlsx = renderer!.root.findByProps({ "aria-label": "Use xlsx" });
  await act(async () => xlsx.props.onChange());
  assert.deepEqual(toggled, [["xlsx", false]]);
  assert.equal(renderer!.root.findByProps({ "aria-label": "Use xlsx" }).props.checked, false);
  await act(async () => renderer!.unmount());
});

test("with the built-in backend there is no JiuwenSwarm tab", async () => {
  const client = {
    listSkillReviewDrafts: async () => [],
    listJiuwenSwarmSkills: async () => ({ backend: "native", skills: [] }),
  } as unknown as ApiClient;
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(createElement(SkillManager, { client, onCatalogChange: () => undefined, onError: (message) => assert.fail(message), skills: [skill] }));
  });
  assert.equal(JSON.stringify(renderer!.toJSON()).includes("In JiuwenSwarm"), false);
  await act(async () => renderer!.unmount());
});

test("renders published proposals with their version and publishes only pending ones", async () => {
  const versionOne = "aaaaaaaa-1111-4111-8111-111111111111";
  const versionTwo = "bbbbbbbb-2222-4222-8222-222222222222";
  const versionThree = "cccccccc-3333-4333-8333-333333333333";
  let versions: SkillLibraryVersion[] = [
    {
      author: { kind: "user" as const },
      contentHash: "1111",
      createdAt: "2026-01-01T00:00:00.000Z",
      id: versionOne,
      libraryId: "evaluation-skills",
      skills: [{ description: "Alpha", hash: "a".repeat(64), id: "alpha-skill", version: "1.0.0" }],
    },
    {
      author: { kind: "user" as const },
      contentHash: "2222",
      createdAt: "2026-01-02T00:00:00.000Z",
      id: versionTwo,
      libraryId: "evaluation-skills",
      skills: [
        { description: "Alpha", hash: "a".repeat(64), id: "alpha-skill", version: "1.0.0" },
        { description: "Beta", hash: "b".repeat(64), id: "beta-skill", version: "1.0.0" },
      ],
    },
  ];
  const baseProposal = {
    createdAt: "2026-01-03T00:00:00.000Z",
    libraryId: "evaluation-skills",
    request: { author: { kind: "self-evolution" as const }, dryRun: true as const, operations: [] },
    result: { conflicts: [], diagnostics: [], diff: { added: [{ skillId: "gamma-skill" }], deleted: [], modified: [] }, dryRun: true },
    sourceRefs: [],
    updatedAt: "2026-01-03T00:00:00.000Z",
  };
  let proposals: SkillLibraryUpdateProposal[] = [
    {
      ...baseProposal,
      id: "published-proposal-1",
      publishedVersionId: versionOne,
      rationale: "Alpha was published earlier.",
      status: "published",
    },
    {
      ...baseProposal,
      id: "pending-proposal-2",
      rationale: "Add gamma.",
      status: "pending",
    },
  ];
  const publishedIds: string[][] = [];
  let individualPublishes = 0;
  const client = {
    listSkillLibraries: async () => [{
      createdAt: "2026-01-01T00:00:00.000Z",
      headVersionId: versionTwo,
      id: "evaluation-skills",
      name: "Evaluation Skills",
      updatedAt: "2026-01-02T00:00:00.000Z",
    }],
    listSkillLibraryVersions: async () => versions,
    listSkillLibraryProposals: async () => proposals,
    publishSkillLibraryProposal: async () => { individualPublishes += 1; throw new Error("published proposals must not be republished individually from the UI"); },
    publishSkillLibraryProposals: async (ids: string[]) => {
      publishedIds.push(ids);
      const newVersion = {
        author: { kind: "self-evolution" as const },
        contentHash: "3333",
        createdAt: "2026-01-04T00:00:00.000Z",
        id: versionThree,
        libraryId: "evaluation-skills",
        skills: [
          { description: "Alpha", hash: "a".repeat(64), id: "alpha-skill", version: "1.0.0" },
          { description: "Beta", hash: "b".repeat(64), id: "beta-skill", version: "1.0.0" },
          { description: "Gamma", hash: "c".repeat(64), id: "gamma-skill", version: "1.0.0" },
        ],
      };
      versions = [...versions, newVersion];
      proposals = proposals.map((proposal) => ids.includes(proposal.id)
        ? { ...proposal, status: "published" as const, publishedVersionId: versionThree, updatedAt: "2026-01-04T00:00:00.000Z" }
        : proposal);
      return {
        proposals: proposals.filter((proposal) => ids.includes(proposal.id)),
        result: { conflicts: [], diagnostics: [], diff: { added: [{ skillId: "gamma-skill" }], deleted: [], modified: [] }, dryRun: false, version: newVersion },
      };
    },
    rejectSkillLibraryProposal: async () => { throw new Error("not used"); },
  } as Partial<ApiClient> as ApiClient;
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(createElement(SkillManager, {
      client, initialView: "libraries", onCatalogChange: () => undefined,
      onError: (reason) => assert.fail(String(reason)), skills: [skill],
    }));
  });
  await act(async () => undefined);

  const text = JSON.stringify(renderer!.toJSON());
  assert.match(text, /published/);
  assert.match(text, /Alpha was published earlier/);
  assert.equal(renderer!.root.findAllByProps({ className: "skill-library-proposal published" }).length, 1);
  assert.equal(renderer!.root.findAllByProps({ className: "skill-library-proposal pending" }).length, 1);

  const summary = renderer!.root.findByProps({ "aria-label": "Skill library summary" });
  const publishedStat = summary.findAllByType("span").find((span) =>
    span.findAllByType("small").some((small) => small.children.join("") === "Published"));
  assert.ok(publishedStat);
  assert.equal(publishedStat.findByType("strong").children.join(""), "1");

  const versionLink = renderer!.root.findAllByType("button").find((button) => button.children.includes("Published in version aaaaaaaa"));
  assert.ok(versionLink);
  await act(async () => versionLink.props.onClick());
  assert.match(JSON.stringify(renderer!.toJSON()), /Skills in version aaaaaaaa/);
  assert.equal(renderer!.root.findByProps({ "aria-label": "View published SKILL.md for alpha-skill" }).props.disabled, false);

  const selectAll = renderer!.root.findAllByType("input").find((input) => input.props.type === "checkbox" && input.props.checked === false);
  assert.ok(selectAll);
  await act(async () => selectAll.props.onChange({ target: { checked: true } }));
  const publishSelected = renderer!.root.findAllByType("button").find((button) => button.children.includes("Publish selected"));
  assert.ok(publishSelected);
  await act(async () => publishSelected.props.onClick());
  await act(async () => undefined);

  assert.deepEqual(publishedIds, [["pending-proposal-2"]]);
  assert.equal(individualPublishes, 0);
  assert.match(JSON.stringify(renderer!.toJSON()), /Published 1 proposal\(s\) as version cccccccc/);
  await act(async () => renderer!.unmount());
});

test("lists a published version's skills and shows its SKILL.md source", async () => {
  const versionId = "dddddddd-4444-4444-8444-444444444444";
  const client = {
    listSkillLibraries: async () => [{
      createdAt: "2026-01-01T00:00:00.000Z",
      headVersionId: versionId,
      id: "evaluation-skills",
      name: "Evaluation Skills",
      updatedAt: "2026-01-02T00:00:00.000Z",
    }],
    listSkillLibraryVersions: async () => [{
      author: { kind: "user" as const },
      contentHash: "abcd",
      createdAt: "2026-01-02T00:00:00.000Z",
      id: versionId,
      libraryId: "evaluation-skills",
      skills: [{ description: "A published alpha workflow.", hash: "a".repeat(64), id: "alpha-skill", version: "1.0.0" }],
    }],
    listSkillLibraryProposals: async () => [],
    getSkillLibraryVersionSkill: async () => ({
      files: [
        { hash: "1".repeat(64), path: "SKILL.md", size: 42 },
        { hash: "2".repeat(64), path: "references/guide.md", size: 10 },
      ],
      libraryId: "evaluation-skills",
      skill: { description: "A published alpha workflow.", hash: "a".repeat(64), id: "alpha-skill", version: "1.0.0" },
      versionContentHash: "abcd",
      versionId,
    }),
    getSkillLibraryVersionSkillFile: async () => ({
      content: "# Alpha source\n\nRead the published source.\n",
      encoding: "utf8" as const,
      hash: "1".repeat(64),
      path: "SKILL.md",
      size: 42,
    }),
    publishSkillLibraryProposal: async () => { throw new Error("not used"); },
    publishSkillLibraryProposals: async () => { throw new Error("not used"); },
    rejectSkillLibraryProposal: async () => { throw new Error("not used"); },
  } as Partial<ApiClient> as ApiClient;
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(createElement(SkillManager, {
      client, initialView: "libraries", onCatalogChange: () => undefined,
      onError: (reason) => assert.fail(String(reason)), skills: [skill],
    }));
  });
  await act(async () => undefined);

  assert.match(JSON.stringify(renderer!.toJSON()), /A published alpha workflow\./);
  assert.match(JSON.stringify(renderer!.toJSON()), /Skills in version dddddddd/);
  const view = renderer!.root.findByProps({ "aria-label": "View published SKILL.md for alpha-skill" });
  await act(async () => view.props.onClick());
  await act(async () => undefined);

  const source = renderer!.root.findByProps({ "aria-label": "Published skill source for alpha-skill" });
  assert.match(source.findAllByType("pre")[0]!.children.join(""), /# Alpha source/);
  assert.match(source.findAllByType("p").map((paragraph) => paragraph.children.join("")).join(" "), /Package files \(2\)/);
  assert.equal(source.findAllByType("button").some((button) => button.children.includes("Download SKILL.md")), true);
  await act(async () => renderer!.unmount());
});

test("publishing an already-published proposal shows its version without an error", async () => {
  const versionId = "eeeeeeee-5555-4555-8555-555555555555";
  const proposalId = "pending-already-published";
  let proposals: SkillLibraryUpdateProposal[] = [{
    createdAt: "2026-01-03T00:00:00.000Z",
    id: proposalId,
    libraryId: "evaluation-skills",
    rationale: "A concurrent publish already merged this proposal.",
    request: { author: { kind: "self-evolution" }, dryRun: true, operations: [] },
    result: { conflicts: [], diagnostics: [], diff: { added: [], deleted: [], modified: [] }, dryRun: true },
    sourceRefs: [],
    status: "pending",
    updatedAt: "2026-01-03T00:00:00.000Z",
  }];
  const client = {
    listSkillLibraries: async () => [{
      createdAt: "2026-01-01T00:00:00.000Z",
      headVersionId: versionId,
      id: "evaluation-skills",
      name: "Evaluation Skills",
      updatedAt: "2026-01-02T00:00:00.000Z",
    }],
    listSkillLibraryVersions: async () => [{
      author: { kind: "user" as const },
      contentHash: "abcd",
      createdAt: "2026-01-02T00:00:00.000Z",
      id: versionId,
      libraryId: "evaluation-skills",
      skills: [{ description: "Alpha", hash: "a".repeat(64), id: "alpha-skill", version: "1.0.0" }],
    }],
    listSkillLibraryProposals: async () => proposals,
    publishSkillLibraryProposal: async (id: string) => {
      assert.equal(id, proposalId);
      proposals = proposals.map((proposal) => ({
        ...proposal,
        publishedVersionId: versionId,
        status: "published" as const,
        updatedAt: "2026-01-04T00:00:00.000Z",
      }));
      return {
        proposal: proposals[0]!,
        // Already published: the API returns no new version and creates nothing.
        result: { conflicts: [], diagnostics: [], diff: { added: [], deleted: [], modified: [] }, dryRun: false },
      };
    },
    publishSkillLibraryProposals: async () => { throw new Error("not used"); },
    rejectSkillLibraryProposal: async () => { throw new Error("not used"); },
  } as Partial<ApiClient> as ApiClient;
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(createElement(SkillManager, {
      client, initialView: "libraries", onCatalogChange: () => undefined,
      onError: (reason) => assert.fail(String(reason)), skills: [skill],
    }));
  });
  await act(async () => undefined);

  const publish = renderer!.root.findAllByType("button").find((button) => button.children.length === 1 && button.children[0] === "Publish");
  assert.ok(publish);
  await act(async () => publish.props.onClick());
  await act(async () => undefined);

  const status = renderer!.root.findByProps({ role: "status" });
  assert.match(status.children.join(""), /Proposal pending- is already published in version eeeeeeee\./);
  assert.match(JSON.stringify(renderer!.toJSON()), /Published in version eeeeeeee/);
  await act(async () => renderer!.unmount());
});
