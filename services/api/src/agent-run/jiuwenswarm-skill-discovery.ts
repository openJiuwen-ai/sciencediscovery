// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { Type } from "typebox";
import type { AgentTool } from "@sciencediscovery/tools";

export interface DiscoverableSkill {
  id?: string;
  name: string;
  description: string;
  loader: "skill_tool" | "read_skill";
}

export interface SkillIndexEntry {
  id?: string;
  /** Defaults to id when omitted; id also records whether read_skill fallback exists. */
  name?: string;
  description: string;
  /** Defaults to skill_tool in the prompt index only. */
  loader?: DiscoverableSkill["loader"];
}

/** A deterministic index excerpt; discovery retains complete, explicit loading metadata. */
export function skillIndexEntry(skill: DiscoverableSkill): SkillIndexEntry {
  const text = typeof skill.description === "string" ? skill.description.replace(/\s+/gu, " ").trim() : "";
  const sentence = text.split(/[.!?](?:\s|$)|[。！？]/u)[0] ?? text;
  const points = Array.from(sentence);
  return {
    ...(skill.id !== undefined ? { id: skill.id } : {}),
    ...(skill.name !== skill.id ? { name: skill.name } : {}),
    description: points.length > 120 ? `${points.slice(0, 120).join("")}…` : sentence,
    ...(skill.loader !== "skill_tool" ? { loader: skill.loader } : {}),
  };
}

const parameters = Type.Object({
  query: Type.String({ minLength: 1, maxLength: 256, description: "Keywords, or select:name-or-id,name-or-id for exact selection." }),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, default: 5 })),
});

/** The callback is run-local and already filtered by global switches and expert scope. */
export function createSkillDiscoveryTool(catalog: () => readonly DiscoverableSkill[]): AgentTool<typeof parameters> {
  return {
    name: "discover_skills", label: "Discover skills",
    description: "Find skills in this run's allowed catalog. Returns full descriptions and loader metadata, not skill instructions. Load a selected result with skill_tool or read_skill; explicit skill names may be loaded directly without discovery.",
    parameters,
    isConcurrencySafe: () => true,
    execute: async (_id, args) => {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const limit = args.limit ?? 5;
      if (!query || query.length > 256 || !Number.isInteger(limit) || limit < 1 || limit > 10) {
        return { isError: true, content: [{ type: "text", text: "Expected a nonempty query up to 256 characters and limit from 1 to 10." }] };
      }
      const exact = query.startsWith("select:") ? new Set(query.slice(7).split(",").map(value => value.trim().toLowerCase()).filter(Boolean)) : undefined;
      const terms = query.toLowerCase().split(/\s+/u);
      const scored = catalog().map(skill => {
        const name = skill.name.toLowerCase(), id = skill.id?.toLowerCase();
        const text = `${name} ${id ?? ""} ${skill.description.toLowerCase()}`;
        const matches = exact ? exact.has(name) || Boolean(id && exact.has(id)) : terms.every(term => text.includes(term));
        const score = terms.reduce((sum, term) => sum + (name.includes(term) || id?.includes(term) ? 2 : 1), 0);
        return { skill, matches, score };
      }).filter(item => item.matches).sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));
      const result = { skills: scored.slice(0, limit).map(item => item.skill), total: scored.length, truncated: scored.length > limit };
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  };
}
