// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/** Domain skills bundled with the first-party Specialist catalog. */
export const BUNDLED_SKILL_IDS = [
  "adversarial-review",
  "antibody-design",
  "assessment-screening",
  "claim-testing",
  "code-engineer",
  "computation-reviewer",
  "citation-reviewer",
  "creative-material-design",
  "derivation-planning",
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
  "stevin-mathematics",
  "structure-pocket-inspection",
  "verbatim-citation",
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
  "adversarial-review": "1.0.0",
  "antibody-design": "1.0.0",
  "assessment-screening": "1.0.0",
  "claim-testing": "1.0.0",
  "code-engineer": "1.0.0",
  "computation-reviewer": "1.0.0",
  "citation-reviewer": "1.0.0",
  "creative-material-design": "1.0.0",
  "derivation-planning": "1.0.0",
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
  "stevin-mathematics": "1.0.0",
  "structure-pocket-inspection": "1.0.0",
  "verbatim-citation": "1.0.0",
};
