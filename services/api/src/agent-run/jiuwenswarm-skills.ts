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

import type { SkillFallbackObservation } from "@sciencediscovery/schema";
import { join } from "node:path";

import type { JiuwenSwarmSkill } from "@sciencediscovery/schema";

import type { JiuwenSwarmAgentConfig } from "./jiuwenswarm-agent.js";

/**
 * A run's skills, installed in JiuwenSwarm.
 *
 * With the JiuwenSwarm backend its own skill mechanism is used: its prompt lists the installed skills and the
 * model loads one with `skill_tool` (or reads its SKILL.md). The frozen packages the API staged for the run
 * are imported there through the adapter (`skills.import_local`); a skill whose name JiuwenSwarm already uses
 * is installed as `sciencediscovery-<id>`.
 *
 * Returns, by skill id, the name JiuwenSwarm lists it under. A skill missing from the answer was not
 * imported, and the run offers it the ScienceDiscovery way. Never throws.
 */
export async function importSkillsToJiuwenSwarm(
  config: Pick<JiuwenSwarmAgentConfig, "adapterToken" | "adapterUrl" | "fetch">,
  skills: ReadonlyArray<{ hash: string; id: string }>,
  packagesRoot: string,
  signal?: AbortSignal,
  onFallback?: (observation: SkillFallbackObservation) => void,
): Promise<Map<string, string>> {
  const imported = new Map<string, string>();
  if (!skills.length) return imported;
  let failed = false;
  const refused = new Set<string>();
  try {
    const response = await (config.fetch ?? fetch)(`${config.adapterUrl}/agent/skills`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(config.adapterToken ? { authorization: `Bearer ${config.adapterToken}` } : {}),
      },
      body: JSON.stringify({ skills: skills.map(({ hash, id }) => ({ hash, id, path: join(packagesRoot, id) })) }),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} ${(await response.text().catch(() => "")).slice(0, 200)}`);
    const answer = await response.json() as { skills?: Record<string, { error?: string; name?: string }> };
    for (const { id } of skills) {
      const result = answer.skills?.[id];
      if (result?.name) imported.set(id, result.name);
      else {
        if (result?.error) refused.add(id);
        console.warn(`[jiuwenswarm] skill ${id} stays with ScienceDiscovery: ${result?.error ?? "not imported"}`);
      }
    }
  } catch (error) {
    failed = true;
    console.warn(`[jiuwenswarm] could not install the run's skills in JiuwenSwarm: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!signal?.aborted) for (const { id } of skills) {
    if (!imported.has(id)) {
      try { onFallback?.({ skillId: id, stage: "available", reason: failed || refused.has(id) ? "import-failed" : "missing-import-result" }); }
      catch { /* Observation must not prevent the existing compatibility fallback. */ }
    }
  }
  return imported;
}

/**
 * The skill a JiuwenSwarm tool call loaded, by ScienceDiscovery id: `skill_tool` on a skill's SKILL.md, or
 * `read_file` of `.../<name>/SKILL.md`. `ids` maps JiuwenSwarm's names to ours.
 */
export function skillLoadedBy(call: { args: unknown; name: string }, ids: ReadonlyMap<string, string>): string | undefined {
  const args = (call.args ?? {}) as Record<string, unknown>;
  if (call.name === "skill_tool") {
    const file = typeof args.relative_file_path === "string" && args.relative_file_path.trim() ? args.relative_file_path.trim() : "SKILL.md";
    return file.replace(/^\.\//, "") === "SKILL.md" && typeof args.skill_name === "string" ? ids.get(args.skill_name.trim()) : undefined;
  }
  if (call.name === "read_file") {
    const path = [args.file_path, args.path].find((value): value is string => typeof value === "string");
    const name = path?.replaceAll("\\", "/").match(/\/skills\/([^/]+)\/SKILL\.md$/)?.[1];
    return name ? ids.get(name) : undefined;
  }
  return undefined;
}

async function adapterCall<T>(config: Pick<JiuwenSwarmAgentConfig, "adapterToken" | "adapterUrl" | "fetch">, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await (config.fetch ?? fetch)(`${config.adapterUrl}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(config.adapterToken ? { authorization: `Bearer ${config.adapterToken}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw new Error(`JiuwenSwarm (through the adapter) answered HTTP ${response.status}: ${(await response.text().catch(() => "")).slice(0, 200)}`);
  return await response.json() as T;
}

/** Every skill JiuwenSwarm has installed and whether it is on. */
export async function listJiuwenSwarmSkills(
  config: Pick<JiuwenSwarmAgentConfig, "adapterToken" | "adapterUrl" | "fetch">,
  signal?: AbortSignal,
): Promise<JiuwenSwarmSkill[]> {
  return (await adapterCall<{ skills?: JiuwenSwarmSkill[] }>(config, "/agent/skills", undefined, signal)).skills ?? [];
}

/** Switch one of JiuwenSwarm's skills on or off. It is one setting for every session; sessions started afterwards see it. */
export async function setJiuwenSwarmSkillEnabled(
  config: Pick<JiuwenSwarmAgentConfig, "adapterToken" | "adapterUrl" | "fetch">, name: string, enabled: boolean,
  signal?: AbortSignal,
): Promise<void> {
  await adapterCall(config, `/agent/skills/${encodeURIComponent(name)}/enabled`, { enabled }, signal);
}

/**
 * How many switches one bulk action sends at once.
 *
 * The adapter toggles one skill per management call, so a page of 31 skills is
 * 31 switches however the request is shaped. Sent one after another they took
 * seconds, which is what made the bulk buttons feel frozen. Bounded rather
 * than unbounded: they share one JiuwenSwarm, and a page can list hundreds of
 * skills.
 */
export const SKILL_SWITCH_CONCURRENCY = 6;

/** One switched skill and, when JiuwenSwarm refused it, why. */
export interface JiuwenSwarmSkillSwitchOutcome {
  error?: string;
  name: string;
}

/**
 * Switch several installed skills to one state at once, and report every
 * refusal instead of stopping at the first.
 *
 * A bulk action is a UI convenience over one setting: one skill JiuwenSwarm
 * refuses must not leave the rest unswitched. The caller reports the failures
 * per skill so the page can roll back exactly those rows; nothing here retries.
 */
export async function setJiuwenSwarmSkillsEnabled(
  config: Pick<JiuwenSwarmAgentConfig, "adapterToken" | "adapterUrl" | "fetch">,
  names: readonly string[],
  enabled: boolean,
  signal?: AbortSignal,
): Promise<JiuwenSwarmSkillSwitchOutcome[]> {
  const outcomes: JiuwenSwarmSkillSwitchOutcome[] = new Array(names.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < names.length) {
      const index = next++;
      const name = names[index]!;
      try {
        await setJiuwenSwarmSkillEnabled(config, name, enabled, signal);
        outcomes[index] = { name };
      } catch (error) {
        outcomes[index] = { name, error: error instanceof Error ? error.message : String(error) };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SKILL_SWITCH_CONCURRENCY, names.length) }, worker));
  return outcomes;
}

/**
 * JiuwenSwarm's language, from the UI's: its own prompt, rails and tools, and the language it asks the model to
 * answer in. One setting for every session (sessions started afterwards use it).
 */
export async function setJiuwenSwarmLanguage(
  config: Pick<JiuwenSwarmAgentConfig, "adapterToken" | "adapterUrl" | "fetch">, language: "en" | "zh",
): Promise<void> {
  await adapterCall(config, "/agent/language", { language });
}
