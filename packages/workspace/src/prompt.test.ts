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
import { isDeferredToolName } from "@sciencediscovery/tools";


import {
  ARTIFACT_DESCRIPTION_GUIDANCE,
  BASE_WORKSPACE_SYSTEM_PROMPT,
  CITATION_CHAIN_TOOL_NAMES,
  MAIN_AGENT_FILE_REFERENCE_GUIDANCE,
  WORKSPACE_SYSTEM_PROMPT,
  WORKSPACE_SYSTEM_PROMPT_VERSION,
  buildSkillSystemSection,
  buildWorkspacePromptParts,
  buildWorkspaceSystemPrompt,
  workspaceRulesForTool,
  type RuntimeSkill,
} from "./prompt.js";

function skill(id: string, description: string): RuntimeSkill {
  return {
    content: `Instructions for ${id}`,
    description,
    hash: "a".repeat(64),
    id,
    packagePath: `$SCIENCEDISCOVERY_SKILLS_DIR/${id}`,
    readResource: async () => { throw new Error("not called"); },
    resources: [],
    revision: 1,
    version: "1.0.0",
  };
}

test("system prompt steers Python/R through run_shell, not retired run_python/run_r", () => {
  const prompt = buildWorkspaceSystemPrompt([], true);
  assert.match(prompt, /There is no run_python or run_r tool/);
  assert.match(prompt, /exactly one of command or scriptPath/);
  assert.match(prompt, /scriptPath only accepts Bash scripts/);
  assert.match(prompt, /command="python analysis\.py"/);
  assert.doesNotMatch(prompt, /scriptPath="analysis\.py"/);
  assert.match(prompt, /Prefer run_shell/);
});

test("system prompt shows produced images by path and links produced files", () => {
  const prompt = buildWorkspaceSystemPrompt([], true);
  assert.match(prompt, /!\[description\]\(figures\/result\.png\)/);
  assert.match(prompt, /\[results\.csv\]\(results\/results\.csv\)/);
  assert.match(prompt, /fill description with one sentence/);
  assert.match(prompt, /save it as an image file such as PNG/);
  assert.match(prompt, /Declare the useful ones as artifacts/);
  assert.ok(prompt.includes(MAIN_AGENT_FILE_REFERENCE_GUIDANCE));
assert.equal(WORKSPACE_SYSTEM_PROMPT_VERSION, "m8.9.12");
});

test("the file-reference guidance reaches the main agent, not a subagent", () => {
  const main = buildWorkspaceSystemPrompt();
  const subagent = buildWorkspaceSystemPrompt([], false, {
    subagent: { instructions: "Complete the delegated task autonomously.", name: "general-purpose" },
  });
  const specialist = buildWorkspaceSystemPrompt([], false, {
    specialist: { description: "Checks supplied data.", instructions: "Check the data.", name: "Data quality reviewer" },
  });
  assert.ok(main.includes(MAIN_AGENT_FILE_REFERENCE_GUIDANCE));
  assert.ok(specialist.includes(MAIN_AGENT_FILE_REFERENCE_GUIDANCE));
  assert.equal(subagent.includes(MAIN_AGENT_FILE_REFERENCE_GUIDANCE), false,
    "a subagent's answer is read without the Session workspace, so a relative path there opens nothing");
  assert.ok(subagent.includes(BASE_WORKSPACE_SYSTEM_PROMPT), "the platform rules still apply");
  // The declaration guidance is about what the subagent itself declares, and
  // its artifacts are read in the parent, so it stays.
  assert.ok(subagent.includes(ARTIFACT_DESCRIPTION_GUIDANCE));
  assert.ok(main.includes(ARTIFACT_DESCRIPTION_GUIDANCE));
});

test("prompt discourages workspace-local pip --target installs", () => {
  for (const prompt of [
    buildWorkspaceSystemPrompt(),
    buildWorkspaceSystemPrompt([], true),
    buildWorkspaceSystemPrompt([], true, { visibleToolNames: new Set(["run_shell"]) }),
    buildWorkspaceSystemPrompt([], false, { disclosedToolNames: new Set(["run_shell"]) }),
  ]) {
    assert.match(prompt, /pip install --target/);
    assert.match(prompt, /environment_create\/environment_install/);
    assert.match(prompt, /\.venv/);
  }
});

test("managed environment prompt directs mutations through governed tools", () => {
  const prompt = buildWorkspaceSystemPrompt([], true);
  assert.match(prompt, /environment_list\/environment_create\/environment_delete\/environment_install\/environment_uninstall/);
  assert.match(prompt, /shared base is read-only/i);
  assert.match(prompt, /pip supports package specs or explicitly staged local wheel files/i);
  assert.match(prompt, /managed prefixes are read-only in the sandbox; use environment_create\/install\/uninstall\/delete/i);
  assert.match(prompt, /omit unnecessary exact == pins/i);
  assert.match(prompt, /upgrade or align packages with environment_install/i);
  assert.doesNotMatch(prompt, /only the user can create, install, delete/);
  // Both the run_shell rule in WORKSPACE_RULES and the environment paragraph
  // must agree with run_shell's parameter description and prepareShell's
  // precedence: never tell the model unconditionally to select an ID, and
  // state that an active local Session selection or global default takes
  // precedence over an explicit environment_id.
  assert.match(prompt, /Omit environment_id unless a command needs a specific environment from environment_list/u);
  assert.match(prompt, /To run in a specific managed or external environment, pass run_shell an environment ID copied from environment_list/u);
  assert.match(prompt, /run_shell without environment_id uses an active external Session selection or global-default external environment on the local Runner, and otherwise uses the system Shell sandbox \(a Managed Session selection on the local Runner resolves to no environment id, i\.e\., the system Shell sandbox\)/u);
  assert.match(prompt, /on the local Runner, an active external Session selection, global-default external environment, or Managed Session selection suppresses an explicit environment_id/u);
  assert.doesNotMatch(prompt, /Select an [Ee]nvironment ID/u);
});

test("composed prompts omit unconditional environment-ID selection across visibility modes", () => {
  const prompts = [
    buildWorkspaceSystemPrompt([], true),
    buildWorkspaceSystemPrompt([], false),
    buildWorkspaceSystemPrompt([], true, { visibleToolNames: new Set(["run_shell"]) }),
    buildWorkspaceSystemPrompt([], true, { disclosedToolNames: new Set(["run_shell"]) }),
    WORKSPACE_SYSTEM_PROMPT,
    BASE_WORKSPACE_SYSTEM_PROMPT,
  ];
  for (const prompt of prompts) {
    assert.doesNotMatch(prompt, /Select an [Ee]nvironment ID/u);
    assert.match(prompt, /Omit environment_id unless a command needs a specific environment from environment_list/u);
  }
});

test("system prompt lists selected skill metadata without injecting instructions", () => {
  const prompt = buildWorkspaceSystemPrompt([{
    content: "Use the selected workflow.",
    description: "A selected workflow for testing progressive skill loading.",
    hash: "b".repeat(64),
    id: "selected-skill",
    packagePath: "$SCIENCEDISCOVERY_SKILLS_DIR/selected-skill",
    readResource: () => ({
      content: "reference",
      hash: "a".repeat(64),
      path: "references/guide.md",
      revision: 4,
      skillId: "selected-skill",
      size: 9,
    }),
    resources: [{ hash: "a".repeat(64), kind: "reference", path: "references/guide.md", size: 9 }],
    revision: 4,
    version: "2.0.0",
  }]);

  assert.match(prompt, /<skill_system>/);
  assert.match(prompt, /<name>selected-skill<\/name>/);
  assert.match(prompt, /A selected workflow for testing progressive skill loading/);
  assert.match(prompt, /<revision>4<\/revision>/);
  assert.match(prompt, /<version>2\.0\.0<\/version>/);
  assert.match(prompt, /<package_path>\$SCIENCEDISCOVERY_SKILLS_DIR\/selected-skill<\/package_path>/);
  // The advertised path must be the portable form; a literal /skills only exists under bubblewrap.
  assert.doesNotMatch(prompt, /<package_path>\/skills/);
  assert.match(prompt, /<package_hash>b{64}<\/package_hash>/);
  assert.match(prompt, /read_skill/);
  assert.doesNotMatch(prompt, /materialize_skill_resource/);
  assert.match(prompt, /complete frozen packages already exist.*\$SCIENCEDISCOVERY_SKILLS_DIR/i);
  // No bind-only literal may leak into the prompt: /skills does not exist under Seatbelt.
  assert.doesNotMatch(prompt, /(?<!\$)\{?SCIENCEDISCOVERY_SKILLS_DIR\}?[^\s]*\/skills/);
  assert.doesNotMatch(prompt, /\s\/skills\b/);
  assert.doesNotMatch(prompt, /\s\/skill-extensions\b/);
  assert.match(prompt, /Do not read a large script into context/i);
  assert.match(prompt, /search the filesystem for package resources/i);
  assert.doesNotMatch(prompt, /Use the selected workflow/);
  assert.doesNotMatch(prompt, /references\/guide\.md \(reference, 9 bytes\)/);
  assert.match(prompt, /never invent a paper or identifier/i);
  assert.match(prompt, /first call artifact_download.*later model turn call paper_extract_pdf/i);
  assert.match(prompt, /Do not issue a PDF extraction in the same turn/i);
  assert.match(prompt, /fails or returns no records, state that evidence gap/i);
  assert.doesNotMatch(prompt, /unselected-skill/);
});

test("skill disclosure falls back to read_skill when no package is staged for the agent", () => {
  const prompt = buildSkillSystemSection([{
    content: "Use the selected workflow.",
    description: "A selected workflow without a sandbox.",
    hash: "b".repeat(64),
    id: "selected-skill",
    readResource: async () => { throw new Error("not called"); },
    resources: [{ hash: "a".repeat(64), kind: "reference", path: "references/guide.md", size: 9 }],
    revision: 4,
    version: "2.0.0",
  }]);

  // A nested agent without a sandbox must not be told about a path it cannot read.
  assert.doesNotMatch(prompt, /package_path/);
  assert.doesNotMatch(prompt, /\/skills/);
  assert.doesNotMatch(prompt, /materialize_skill_resource/);
  assert.match(prompt, /call read_skill\(skillId\) with its exact name/);
  assert.match(prompt, /read_skill_resource/);
  assert.match(prompt, /Do not search the filesystem for package resources/i);
  assert.match(prompt, /<package_hash>b{64}<\/package_hash>/);
});

test("dynamic skill catalog prioritizes the current task and marks committed loads", () => {
  const prompt = buildSkillSystemSection([
    skill("protein-structure", "Analyze protein structures"),
    skill("literature-review", "Review scientific literature"),
  ], {
    latestUserInput: "Please conduct a literature review",
    loadedSkillIds: new Set(["literature-review"]),
  });
  assert.ok(prompt.indexOf("literature-review") < prompt.indexOf("protein-structure"));
  assert.match(prompt, /<name>literature-review<\/name>[\s\S]*?<loaded>true<\/loaded>/u);
  assert.doesNotMatch(prompt, /Instructions for literature-review/u);
});

test("workspace prompt exposes protected identity and governance parts", () => {
  const parts = buildWorkspacePromptParts([], true, { memoryGraphEnabled: true });
  assert.equal(parts.find((part) => part.id === "workspace.identity")?.protected, true);
  assert.equal(parts.find((part) => part.id === "environment.capabilities")?.protected, false);
  assert.match(parts.find((part) => part.id === "environment.capabilities")?.content ?? "", /Managed scientific environments/);
  const remoteParts = buildWorkspacePromptParts([], false, { remoteRunners: ["runner-1: remote"] });
  assert.match(remoteParts.find((part) => part.id === "remote-environment.capabilities")?.content ?? "", /environment_setup/);
  assert.match(remoteParts.find((part) => part.id === "remote-runner.capabilities")?.content ?? "", /runner-1/);
  assert.equal(parts.find((part) => part.id === "citation.governance")?.protected, true);
});

test("a selected Specialist replaces the default role while retaining platform rules", () => {
  const governance = {
    specialist: {
      description: "Checks supplied data for missing values.",
      instructions: "Only check the supplied data and explain each anomaly.",
      name: "Data quality reviewer",
    },
    memoryGraphEnabled: true,
  };
  const prompt = buildWorkspaceSystemPrompt([skill("data-checks", "Check supplied data")], true, governance);
  assert.ok(prompt.startsWith(BASE_WORKSPACE_SYSTEM_PROMPT));
  assert.doesNotMatch(prompt, /You are a local science analysis agent/);
  assert.doesNotMatch(prompt, /Inspect data before analyzing it/);
  assert.match(prompt, /State what you actually ran/);
  assert.match(prompt, /Only check the supplied data and explain each anomaly/);
  assert.match(prompt, /request_direct_execution/);
  assert.match(prompt, /declare_artifact/);
  assert.match(prompt, /<name>data-checks<\/name>/);
  assert.match(prompt, /Citation chain/);

  const parts = buildWorkspacePromptParts([skill("data-checks", "Check supplied data")], true, governance);
  assert.equal(parts.find((part) => part.id === "workspace.identity")?.content,
    `${BASE_WORKSPACE_SYSTEM_PROMPT} ${MAIN_AGENT_FILE_REFERENCE_GUIDANCE}`);
  assert.equal(parts.find((part) => part.id === "workspace.identity")?.protected, true);
  assert.match(parts.find((part) => part.id === "specialist.identity")?.content ?? "",
    /Only check the supplied data and explain each anomaly/);
});

test("an ordinary session retains the default science role and platform rules", () => {
  const prompt = buildWorkspaceSystemPrompt();
  assert.ok(prompt.startsWith(WORKSPACE_SYSTEM_PROMPT));
  assert.match(prompt, /You are a local science analysis agent/);
  assert.match(prompt, /Inspect data before analyzing it/);
  assert.ok(prompt.includes(BASE_WORKSPACE_SYSTEM_PROMPT));
  assert.doesNotMatch(prompt, /Applied user specialist/);
});

test("system prompt composes a subagent preset with an optional user specialist", () => {
  const prompt = buildWorkspaceSystemPrompt([], false, {
    specialist: { description: "Reviews statistical methods and assumptions.", instructions: "Check statistical assumptions.", name: "Statistics reviewer" },
    subagent: { instructions: "Complete the delegated task autonomously.", name: "general-purpose" },
  });

  assert.match(prompt, /Applied subagent preset general-purpose/);
  assert.match(prompt, /Complete the delegated task autonomously/);
  assert.doesNotMatch(prompt, /SUBAGENT MODE ACTIVE/);
  assert.match(prompt, /Applied user specialist Statistics reviewer/);
  assert.match(prompt, /Reviews statistical methods and assumptions/);
  assert.match(prompt, /Check statistical assumptions/);
  assert.ok(prompt.startsWith(BASE_WORKSPACE_SYSTEM_PROMPT));
  assert.doesNotMatch(prompt, /You are a local science analysis agent/);
  assert.doesNotMatch(prompt, /Inspect data before analyzing it/);
});

test("system prompt injects lead subagent orchestration when enabled", () => {
  const prompt = buildWorkspaceSystemPrompt([], false, {
    subagentOrchestration: true,
  });

  assert.match(prompt, /<subagent_system>/);
  assert.match(prompt, /SUBAGENT MODE ACTIVE - DECOMPOSE, DELEGATE, SYNTHESIZE/);
  assert.match(prompt, /Keep related record lookups together in one task/u);
  assert.match(prompt, /explicitly asks an available specialist.*call task with that specialistId.*short answer/u);
  assert.match(prompt, /UNLESS THE USER REQUESTED A SPECIALIST, DO NOT USE SUBAGENTS/u);
  assert.match(prompt, /Maximum 10 task calls in a single model response/);
  assert.match(prompt, /Maximum 50 task calls for the current user request\/run/);
  assert.match(prompt, /Before launching subagents, count the sub-tasks in your private reasoning/);
  assert.match(prompt, /Do not wrap a single simple action in a subagent/);
  assert.doesNotMatch(prompt, /answer the user directly/);
  assert.doesNotMatch(prompt, /If a selected skill defines a required subagent workflow/);
  assert.doesNotMatch(prompt, /RESULT SYNTHESIS/);
  assert.match(prompt, /<\/subagent_system>/);
});

test("system prompt supports custom lead subagent orchestration limits", () => {
  const prompt = buildWorkspaceSystemPrompt([], false, {
    subagentOrchestration: { maxConcurrent: 2, maxTotal: 8 },
  });

  assert.match(prompt, /Maximum 2 task calls in a single model response/);
  assert.match(prompt, /Maximum 8 task calls for the current user request\/run/);
  assert.match(prompt, /Do not ask it to repeat the complete Markdown or source package in its final reply/);
});

test("system prompt leaves the specialist routing catalog in the task schema", () => {
  const prompt = buildWorkspaceSystemPrompt([], false, {
    builtinSpecialists: [
      { description: "Searches academic sources across arXiv, PubMed, and CrossRef.", name: "literature-searcher" },
      { description: "Extracts structured evidence from source texts.", name: "evidence-extractor" },
    ],
  });

  assert.doesNotMatch(prompt, /Built-in research specialists|literature-searcher|evidence-extractor/);
});

test("system prompt omits the built-in specialists section when none are enabled", () => {
  const prompt = buildWorkspaceSystemPrompt([], false, {
    builtinSpecialists: [],
  });

  assert.doesNotMatch(prompt, /Built-in research specialists available for delegation/);
});

test("memory graph prompt lays out the citation-chain flow in order", () => {
  const prompt = buildWorkspaceSystemPrompt([], false, { memoryGraphEnabled: true });
  // The steps appear in the query_graph -> declare_evidence -> list_artifacts
  // -> declare_claim -> declare_artifact(output) -> chat-message order.
  const queryIdx = prompt.indexOf("query_graph — optional");
  const evidenceIdx = prompt.indexOf("declare_evidence —");
  const listIdx = prompt.indexOf("list_artifacts —");
  const claimIdx = prompt.indexOf("declare_claim —");
  const artifactIdx = prompt.indexOf("declare_artifact(output) —");
  const chatIdx = prompt.indexOf("Put the same aliases in the final chat message");
  assert.ok(queryIdx > -1 && evidenceIdx > queryIdx, "query_graph precedes declare_evidence");
  assert.ok(listIdx > evidenceIdx, "declare_evidence precedes list_artifacts");
  assert.ok(claimIdx > listIdx, "list_artifacts precedes declare_claim");
  assert.ok(artifactIdx > claimIdx, "declare_claim precedes declare_artifact(output)");
  assert.ok(chatIdx > artifactIdx, "declare_artifact(output) precedes the chat-message step");
  // declare_claim cites ids from the earlier steps (evidence_id, list step)
  // and requires the alias be passed in its cites_*_aliases params.
  assert.match(prompt, /cites_evidence_aliases as/i);
  assert.match(prompt, /cites_artifact_aliases as/i);
  assert.match(prompt, /from step 3/i);
  assert.match(prompt, /Every \[evidenceN\]\/\[artifactN\]\/\[sourcefileN\]\/\[dbrecordN\] token in the body MUST have a matching entry in the same declare_claim's alias params/i);
  // Alias format is fixed to evidence+number / artifact+number /
  // sourcefile+number, no other formats.
  assert.match(prompt, /evidence\+number for evidence \(e\.g\. \[evidence1\]\)/i);
  assert.match(prompt, /artifact\+number for artifacts \(e\.g\. \[artifact1\]\)/i);
  assert.match(prompt, /sourcefile\+number for uploaded data files \(e\.g\. \[sourcefile1\]\)/i);
  assert.match(prompt, /no other formats/i);
  // Same-source numbers: one declare_claims_batch call declares up to 50 claims.
  assert.match(prompt, /declare_claims_batch/i);
  assert.match(prompt, /1-50 claims/i);
  // Provenance chips remain distinct from standard scholarly citations.
  assert.match(prompt, /Academic citations are separate from provenance chips/i);
  assert.match(prompt, /standard marker such as \[1\]/i);
  assert.match(prompt, /never treat it as a substitute for \[1\]/i);
  // Silence rule: do not narrate declare/query steps to the user.
  assert.match(prompt, /Do NOT narrate these steps to the user/i);
  assert.match(prompt, /never say .*I will declare these files as artifacts/i);
});

test("the citation instructions and the tools they keep on the first turn are one list", () => {
  const part = buildWorkspacePromptParts([], false, { memoryGraphEnabled: true }).find(item => item.id === "citation.governance");
  assert.ok(part);
  for (const name of CITATION_CHAIN_TOOL_NAMES) {
    assert.match(part.content, new RegExp(`\\b${name}\\b`), `the citation instructions name ${name}`);
  }
  const deferredNamed = new Set(
    (part.content.match(/\b[a-z][a-z0-9_]*\b/g) ?? []).filter((token) => isDeferredToolName(token)),
  );
  for (const name of deferredNamed) {
    assert.equal(CITATION_CHAIN_TOOL_NAMES.includes(name), true, `deferred tool ${name} named in citation instructions must be eager`);
  }
  // The instructions also name tools that are never deferred; those need no list.
  for (const name of ["list_artifacts"]) {
    assert.ok(part.content.includes(name), name);
    assert.equal(CITATION_CHAIN_TOOL_NAMES.includes(name), false, `${name} is not deferred by the shared policy`);
  }
  assert.equal(CITATION_CHAIN_TOOL_NAMES.includes("declare_artifact"), true,
    "the deferred output tool stays eager for agents whose citation instructions name it");
});

test("memory graph prompt is absent when the feature is disabled", () => {
  const prompt = buildWorkspaceSystemPrompt([], false, { memoryGraphEnabled: false });
  assert.doesNotMatch(prompt, /Citation chain/i);
  assert.doesNotMatch(prompt, /declare_claim|declare_evidence/i);
  const scoped = buildWorkspaceSystemPrompt([], false, { memoryGraphEnabled: false, visibleToolNames: new Set(["tool_search"]) });
  assert.doesNotMatch(scoped, /declare_claim|declare_evidence/i);
});

test("system prompt preserves MCP importance and separate direct execution consent", () => {
  const prompt = buildWorkspaceSystemPrompt([], true);
  assert.match(prompt, /Call continue with your reason if nonblocking, or wait with the important sourceIds/);
  assert.match(prompt, /prefer sandbox by default/);
  assert.match(prompt, /even while the sandbox is ready/);
  assert.match(prompt, /Chat text alone is not consent/);
  assert.match(prompt, /Only a NEW run_direct_shell call with the returned scope can submit that operation/);
  assert.match(prompt, /Always Allow authorizes a direct host command like any other action/);
  assert.match(prompt, /covers later runs and child Agents of the same Session until revoked/);
});

test("network consent guidance prevents alternating single-host retries without accumulating grants", () => {
  const prompt = buildWorkspaceSystemPrompt([], false);
  assert.match(prompt, /Declare all known required hosts together up front/);
  assert.match(prompt, /approvals do not accumulate across executions/);
  assert.match(prompt, /observed denial names only hosts attempted in that execution/);
  assert.match(prompt, /reconcile prior side effects, (?:discard any old authorization, )?request the complete known host set/);
  assert.match(prompt, /(?:new token only|use only the new token) for a safe NEW execution/);
});

test("capability rules follow visible tools while identity, scope and workflow remain protected", () => {
  const governance = { memoryGraphEnabled: true, subagentOrchestration: true, workflowInstructions: "Retain the user's workflow.",
    visibleToolNames: new Set(["run_shell", "tool_search"]) };
  const before = buildWorkspaceSystemPrompt([], true, governance);
  assert.match(before, /State what you actually ran/);
  assert.match(before, /Tool discovery never grants permission/);
  assert.match(before, /Ordinary Markdown links do not replace platform citation references/);
  assert.match(before, /If no supported graph source is available, report the limitation without inventing evidence/);
  assert.match(before, /Retain the user's workflow/);
  assert.doesNotMatch(before, /Citation chain —|SUBAGENT MODE ACTIVE|Managed scientific environments|Before required sandbox HTTP access/);
  const after = buildWorkspaceSystemPrompt([], true, { ...governance,
    visibleToolNames: new Set(["run_shell", "request_sandbox_network", "declare_claim", "task", "environment_list"]) });
  assert.match(after, /Citation chain —/);
  assert.match(after, /verify the WebPage and its content in the graph/);
  assert.match(after, /SUBAGENT MODE ACTIVE/);
  assert.match(after, /Managed scientific environments/);
  assert.match(after, /Before required sandbox HTTP access/);
  assert.match(after, /consumed, foreign, or rejected authorization is never reusable/);
});

test("report language policy is protected and prefers explicit requests over the interface locale", () => {
  const defaultPrompt = buildWorkspaceSystemPrompt([], false);
  assert.match(defaultPrompt, /Output language policy: If the user or the task brief explicitly requests a language/);
  assert.match(defaultPrompt, /Otherwise write in English, the default because no interface language was supplied/);
  assert.match(defaultPrompt, /In every report artifact, state the output language and its basis/);

  const zh = buildWorkspaceSystemPrompt([], false, { outputLanguage: "zh-CN" });
  assert.match(zh, /Otherwise write in Simplified Chinese \(zh-CN\), the interface language for this run/);
  assert.match(zh, /When delegating a report to a subagent, pass any explicit language request or the resolved output language in the task brief or constraints/);
  const en = buildWorkspaceSystemPrompt([], false, { outputLanguage: "en" });
  assert.match(en, /Otherwise write in English \(en\), the interface language for this run/);

  const parts = buildWorkspacePromptParts([], false, { outputLanguage: "zh-CN" });
  const policy = parts.find((part) => part.id === "language.governance");
  assert.equal(policy?.protected, true);
  assert.match(policy?.content ?? "", /Output language policy/);

  // A subagent receives the same rule with the locale its parent run carried.
  const subagent = buildWorkspaceSystemPrompt([], false, {
    outputLanguage: "zh-CN",
    subagent: { instructions: "Write the delegated report.", name: "report-writer" },
  });
  assert.match(subagent, /Output language policy/);
  assert.match(subagent, /Simplified Chinese \(zh-CN\)/);
});

test("an external workspace Project prompt says direct host execution is unavailable", () => {
  const prompts = [
    buildWorkspaceSystemPrompt([], true, { workspaceExternalRoot: "/Users/example/project" }),
    buildWorkspaceSystemPrompt([], true, { workspaceExternalRoot: "/Users/example/project",
      visibleToolNames: new Set(["run_shell", "execution_status", "execution_cancel"]) }),
    buildWorkspaceSystemPrompt([], true, { workspaceExternalRoot: "/Users/example/project",
      disclosedToolNames: new Set(["run_shell", "execution_status"]) }),
  ];
  for (const prompt of prompts) {
    assert.match(prompt, /external host workspace folder/);
    assert.match(prompt, /Direct host execution \(request_direct_execution \/ run_direct_shell\) is not available for an external workspace Project/);
    assert.match(prompt, /run commands in the sandboxed workspace with run_shell instead/);
    assert.match(prompt, /Prefer run_shell in a sandbox/);
    // Only the direct-only rule is dropped; mixed rules keep their sandbox,
    // execution-management and timer guidance for external workspaces.
    assert.match(prompt, /Foreground wait_ms only limits how long you wait; it never kills the command/);
    assert.match(prompt, /Same-workspace shell calls share one write lock/);
    assert.match(prompt, /A completed execution or one-time timer can notify you in a later turn; inspect recorded outcomes and never replay a command merely because a notification arrived/);
    assert.match(prompt, /When an execution outcome is unknown, do not replay the command; re-synchronize it with execution_status/);
    assert.match(prompt, /call execution_cancel\(execution_id=\.\.\.\) to explicitly settle it as cancelled/);
    assert.match(prompt, /When execution readiness fails before dispatch with Session runnerRecovery=ask/);
    assert.match(prompt, /RUNNER_UNAVAILABLE with dispatched=false includes recovery and fresh diagnostics/);
    assert.doesNotMatch(prompt, /Sandbox and direct tools are peers|use request_direct_execution with runner_id|Only a NEW run_direct_shell call/);
  }
  // A managed workspace still receives the direct-execution rule.
  assert.match(buildWorkspaceSystemPrompt([], true), /Sandbox and direct tools are peers/);
});

test("runner, transfer and timer rules follow their own tools while execution safeguards remain", () => {
  const promptFor = (...names: string[]) => buildWorkspaceSystemPrompt([], true, { visibleToolNames: new Set(names) });
  const transfer = promptFor("workspace_transfer");
  assert.match(transfer, /Transfer selected files explicitly/);
  assert.doesNotMatch(transfer, /Foreground wait_ms|Use timer_create|RUNNER_UNAVAILABLE/);
  const runner = promptFor("wait_for_runner");
  assert.match(runner, /RUNNER_UNAVAILABLE/);
  assert.match(runner, /framework automatically pauses the tool/);
  assert.match(runner, /After cancellation do not resubmit/);
  assert.match(runner, /Direct execution requires separate explicit consent/);
  assert.doesNotMatch(runner, /Sandbox and direct tools are peers|Only a NEW run_direct_shell/);
  const shell = promptFor("run_shell");
  assert.match(shell, /wait_ms only limits how long you wait; it never kills the command/);
  assert.match(shell, /never replay a command merely because a notification arrived/);
  assert.match(shell, /outcome is unknown/);
  assert.doesNotMatch(shell, /Use timer_create/);
  assert.match(promptFor("timer_list"), /Use timer_create\/list\/cancel for reminders/);
  assert.match(promptFor("execution_logs"), /Discover execution_status\/execution_logs\/execution_cancel/);
  for (const name of ["request_direct_execution", "run_direct_shell"]) {
    const direct = promptFor(name);
    assert.match(direct, /Only a NEW run_direct_shell call with the returned scope/);
    assert.match(direct, /Direct consent never inherits sandbox Always Allow/);
  }
});

test("download prerequisites remain visible before PDF extraction is discovered", () => {
  const before = buildWorkspaceSystemPrompt([], false, { visibleToolNames: new Set(["artifact_download"]) });
  assert.match(before, /first call artifact_download.*later model turn call paper_extract_pdf/);
  assert.doesNotMatch(before, /Multiple independent downloads/);
  const after = buildWorkspaceSystemPrompt([], false, { visibleToolNames: new Set(["paper_extract_pdf"]) });
  assert.match(after, /Do not issue a PDF extraction in the same turn/);
});

test("disclosedToolNames filters tool rules without dropping other prompt parts", () => {
  const prompt = buildWorkspaceSystemPrompt([], true, {
    disclosedToolNames: new Set(["run_shell"]),
    memoryGraphEnabled: true,
  });
  assert.match(prompt, /You are a local science analysis agent\./);
  assert.match(prompt, /use a scientific execution tool to save useful tables or figures/);
  assert.match(prompt, /Prefer run_shell in a sandbox/);
  assert.doesNotMatch(prompt, /Use timer_create\/list\/cancel for reminders/);
  // Parts are not filtered by this input: the citation section survives.
  assert.match(prompt, /Citation chain/);
});

test("workspaceRulesForTool leaves out rules already in the fixed prompt", () => {
  assert.ok(workspaceRulesForTool("timer_create").some((rule) => rule.includes("not shell sleep")));
  assert.deepEqual(workspaceRulesForTool("no_such_tool"), []);
  const leaving = workspaceRulesForTool("timer_create", new Set(["run_shell"]));
  assert.ok(leaving.some((rule) => rule.includes("not shell sleep")));
  assert.ok(leaving.every((rule) => !rule.includes("can notify you in a later turn")));
  assert.ok(workspaceRulesForTool("write_file").some((rule) => rule.includes("edit_file for creating or updating")));
});
