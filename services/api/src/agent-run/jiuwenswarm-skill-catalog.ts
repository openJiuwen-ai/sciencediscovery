// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

export interface SessionSkill {
  id?: string;
  name: string;
  description: string;
  loader: "skill_tool" | "read_skill";
}

export interface SkillCatalogEntry {
  id?: string;
  /** Defaults to id; the presence of id also records read_skill fallback availability. */
  name?: string;
  description?: string;
  /** Defaults to skill_tool. */
  loader?: SessionSkill["loader"];
}

// A character budget for descriptions, not a token estimate or a limit on available skills.
const DESCRIPTION_CHARACTER_BUDGET = 12_000;

/** Keep complete trigger descriptions while they fit; retain every name and loader on overflow. */
export function skillCatalogEntries(skills: readonly SessionSkill[], descriptionBudget = DESCRIPTION_CHARACTER_BUDGET): SkillCatalogEntry[] {
  const entries = skills.map(skill => ({
    ...(skill.id !== undefined ? { id: skill.id } : {}),
    ...(skill.name !== skill.id ? { name: skill.name } : {}),
    ...(skill.loader !== "skill_tool" ? { loader: skill.loader } : {}),
  }));
  // Prefer shorter complete descriptions over cutting off another skill's trigger conditions.
  const descriptions = skills.map((skill, index) => ({
    index, text: typeof skill.description === "string" ? skill.description.replace(/\s+/gu, " ").trim() : "",
  })).map(entry => ({ ...entry, length: Array.from(entry.text).length }))
    .sort((a, b) => a.length - b.length || a.index - b.index);
  let remaining = Number.isFinite(descriptionBudget) ? Math.max(0, Math.trunc(descriptionBudget)) : DESCRIPTION_CHARACTER_BUDGET;
  const included = new Map<number, string>();
  for (const description of descriptions) {
    if (description.text && description.length <= remaining) {
      included.set(description.index, description.text);
      remaining -= description.length;
    }
  }
  return entries.map((entry, index) => {
    const description = included.get(index);
    return description === undefined ? entry : { ...entry, description };
  });
}

/** Metadata is available up front; existing loaders fetch instructions and referenced resources. */
export function sessionSkillSection(skills: readonly SessionSkill[]): string {
  if (!skills.length) return "";
  return [
    "The following catalog lists this run's allowed skills. Omitted name equals id; omitted loader means skill_tool. Load a matching skill's instructions directly: skill_tool uses name; read_skill uses id. An id permits read_skill fallback if SDK loading fails; entries without id have no such fallback. Descriptions explain purpose and trigger conditions, not the skill instructions. Some descriptions may be omitted to fit the catalog budget; those skills remain available by name through their loader. Load referenced resources only as needed.",
    "Match the user's task to a skill's purpose and trigger conditions before loading it. Availability alone is not a request to start a workflow. Start team orchestration, iterative evolution or skill creation only when the user requests that workflow; a general question alone is insufficient. Skill loading does not grant execution permission or override the user's constraints.",
    `<session_sdk_skills>\n${JSON.stringify(skillCatalogEntries(skills))}\n</session_sdk_skills>`,
  ].join("\n");
}
