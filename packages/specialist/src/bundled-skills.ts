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
  "foldmetrics-confidence-report",
  "idea-tree-team",
  "insight-aggregator",
  "life-science-evidence-brief",
  "literature-searcher",
  "pdb-interface-contacts",
  "pdb-structure-qc",
  "protenix-input-builder",
  "report-writer",
  "result-evaluator",
  "science-research-team",
  "skill-creator",
  "structure-pocket-inspection",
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
  "foldmetrics-confidence-report": "1.0.1",
  "idea-tree-team": "4.0.0",
  "insight-aggregator": "1.0.0",
  "life-science-evidence-brief": "1.3.0",
  "literature-searcher": "1.0.0",
  "pdb-interface-contacts": "1.0.1",
  "pdb-structure-qc": "1.0.1",
  "protenix-input-builder": "1.0.1",
  "report-writer": "1.0.0",
  "result-evaluator": "1.0.0",
  "science-research-team": "1.2.0",
  "skill-creator": "1.3.0",
  "structure-pocket-inspection": "1.0.0",
};
