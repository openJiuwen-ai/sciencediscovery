// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/** Domain skills bundled with the first-party Specialist catalog. */
export const BUNDLED_SKILL_IDS = [
  "antibody-design",
  "assessment-screening",
  "code-engineer",
  "computation-reviewer",
  "citation-reviewer",
  "creative-material-design",
  "evidence-extractor",
  "evolve-design",
  "idea-tree-team",
  "insight-aggregator",
  "life-science-evidence-brief",
  "literature-searcher",
  "report-writer",
  "result-evaluator",
  "science-research-team",
  "skill-creator",
  "structure-pocket-inspection",
  // Mathematics-method Skills, restating the agents of the Stevin workspace.
  "derivation-planning",
  "adversarial-review",
  "verbatim-citation",
  "claim-testing",
  "stevin-mathematics",
] as const;

/** Legacy role packages remain loadable only after explicit enablement. */
export const DEFAULT_DISABLED_BUNDLED_SKILL_IDS: readonly string[] = Object.freeze([
  "creative-material-design", "assessment-screening", "insight-aggregator",
]);

export const SKILL_LIMITS = {
  archiveBytes: 25 * 1024 * 1024,
  extractedBytes: 50 * 1024 * 1024,
  files: 500,
  resourceBytes: 10 * 1024 * 1024,
  runtimeTextBytes: 1024 * 1024,
  skillMarkdownBytes: 512 * 1024,
} as const;

export const BUILT_IN_VERSIONS: Record<(typeof BUNDLED_SKILL_IDS)[number], string> = {
  "antibody-design": "1.0.0",
  "assessment-screening": "1.0.0",
  "code-engineer": "1.0.0",
  "computation-reviewer": "1.0.0",
  "citation-reviewer": "1.0.0",
  "creative-material-design": "1.0.0",
  "evidence-extractor": "1.0.0",
  "evolve-design": "1.1.0",
  "idea-tree-team": "4.0.0",
  "insight-aggregator": "1.0.0",
  "life-science-evidence-brief": "1.3.0",
  "literature-searcher": "1.0.0",
  "report-writer": "1.0.0",
  "result-evaluator": "1.0.0",
  "science-research-team": "1.1.0",
  "skill-creator": "1.3.0",
  "structure-pocket-inspection": "1.0.0",
  "derivation-planning": "1.0.0",
  "adversarial-review": "1.0.0",
  "verbatim-citation": "1.0.0",
  "claim-testing": "1.0.0",
  "stevin-mathematics": "1.0.0",
};

/**
 * The mathematics-method Skills restate the agents of the Stevin workspace,
 * which is Apache-2.0. Each package records that license and the exact commit
 * whose prompts it was written against, so a reader can tell which upstream
 * prose the method came from and when it was read. Bumping the commit is a
 * change to the five SKILL.md files together (see the developer docs).
 */
export const STEVIN_MATHEMATICS_SKILLS = Object.freeze({
  commit: "f94c95504267c89103d7775022bd070d45231c1d",
  ids: Object.freeze([
    "adversarial-review",
    "claim-testing",
    "derivation-planning",
    "stevin-mathematics",
    "verbatim-citation",
  ] as const),
  license: "Apache-2.0",
  source: "https://github.com/ThinkFlowLab/stevin",
});
