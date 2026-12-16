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

import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import type { JiuwenSwarmSkill, JiuwenSwarmSkillSwitchResult, JiuwenSwarmSkillSwitchTarget } from "@sciencediscovery/schema";
import { parseDocument } from "yaml";

/** Format of the file the Hyperbot host extension reads on every skill catalog
 *  lookup. Keep in step with `config/hyperbot/skill-switch-state.mjs`. */
export const HYPERBOT_SKILL_SWITCH_STATE_VERSION = 1;

/** Same name rule `stageNativeSkills` accepts for a staged directory. */
const VALID_SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/;
/** Hyperbot reads the catalog header through this fixed window. */
const MAX_FRONTMATTER_BYTES = 2048;
/** Largest document window a Hyperbot server can negotiate (capability v1
 *  `maxDocumentBytes`, see `MAX_NATIVE_DOCUMENT_BYTES` in
 *  `config/hyperbot/stage-native-skills.mjs`). A document up to this size may
 *  be validated without splitting, so the listing only treats larger
 *  documents as split. That keeps it from advertising a package a capable
 *  server would reject. */
const MAX_NATIVE_DOCUMENT_BYTES = 32_768;
const decoder = new TextDecoder("utf-8", { fatal: true });

export class HyperbotSkillNotFoundError extends Error {
  constructor(readonly skillName: string) {
    super(`Skill not found: ${skillName}`);
    this.name = "HyperbotSkillNotFoundError";
  }
}

/** Where the shared on/off state lives. The Hyperbot host extension reads the
 *  same file through `SCIENCE_AGENT_HYPERBOT_SKILLS_STATE`. */
export function hyperbotSkillsStatePath(dataDir: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.SCIENCE_AGENT_HYPERBOT_SKILLS_STATE?.trim() || join(dataDir, "hyperbot", "skills-state.json");
}

/** The directory Hyperbot stages as its native skill catalog. */
export function hyperbotSkillsRoot(repositoryRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.SCIENCE_AGENT_HYPERBOT_SKILLS_ROOT?.trim();
  return configured ? resolve(configured) : join(repositoryRoot, "skills");
}

function normalizeField(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
}

/** Parse frontmatter with the catalog's YAML semantics (`parseSkillMarkdown`
 *  uses `yaml` with the core schema), so block scalars such as `>` and `|`
 *  and indented plain values resolve to the text the user wrote. */
function frontmatterFields(header: string): { description: string; name: string } {
  try {
    const document = parseDocument(header, { schema: "core" });
    if (document.errors.length > 0) return { description: "", name: "" };
    const value = document.toJS({ maxAliasCount: 20 }) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return { description: "", name: "" };
    const record = value as Record<string, unknown>;
    return { description: normalizeField(record.description), name: normalizeField(record.name) };
  } catch {
    return { description: "", name: "" };
  }
}

/** Same generated header `planNativeSkill` builds for a split document. */
function generatedSkillHeader(name: string, description: string): string {
  const scalar = /^[A-Za-z0-9][A-Za-z0-9 .,;!?()'"\/_-]*$/u.test(description)
    ? description
    : JSON.stringify(description);
  return `---\nname: ${name}\ndescription: ${scalar}\n---\n`;
}

/** The header `planNativeSkill` generates for a split document, validated the
 *  same way `validateNativeFrontmatter` validates it. */
function splitSkillDescription(name: string, description: string): string | undefined {
  const header = generatedSkillHeader(name, description);
  const match = FRONTMATTER.exec(header);
  if (!match || Buffer.byteLength(match[0], "utf8") > MAX_FRONTMATTER_BYTES) return undefined;
  const fields = frontmatterFields(match[1]!);
  if (fields.name !== name || !fields.description) return undefined;
  return fields.description;
}

/** The description Hyperbot's catalog shows for a package, or undefined when
 *  Hyperbot cannot load it. Mirrors `planNativeSkill` /
 *  `validateNativeFrontmatter` in `config/hyperbot/stage-native-skills.mjs`:
 *  a document larger than any server's document window is split and gets a
 *  generated header whose description falls back to the name; a smaller one
 *  keeps its original header, which must fit Hyperbot's 2048-byte window,
 *  match the directory name, and carry a non-empty description. */
function hyperbotSkillDescription(bytes: Buffer, name: string): string | undefined {
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    return undefined;
  }
  if (bytes.byteLength === 0 || text.includes("\0")) return undefined;
  const match = FRONTMATTER.exec(text);
  if (bytes.byteLength > MAX_NATIVE_DOCUMENT_BYTES) {
    const fields = match ? frontmatterFields(match[1]!) : { description: "", name: "" };
    return splitSkillDescription(name, fields.description || name);
  }
  if (!match || Buffer.byteLength(match[0], "utf8") > MAX_FRONTMATTER_BYTES) return undefined;
  const fields = frontmatterFields(match[1]!);
  if (fields.name !== name) return undefined;
  return fields.description || undefined;
}

/** Disabled skill names from the shared state file; missing or malformed means
 *  every staged skill stays enabled. */
export async function readHyperbotSkillSwitchState(statePath: string): Promise<Set<string>> {
  let raw: string;
  try {
    raw = await readFile(statePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw error;
  }
  try {
    const parsed = JSON.parse(raw) as { disabled?: unknown; version?: unknown };
    if (parsed.version !== HYPERBOT_SKILL_SWITCH_STATE_VERSION || !Array.isArray(parsed.disabled)
      || parsed.disabled.some((name) => typeof name !== "string")) return new Set();
    return new Set(parsed.disabled as string[]);
  } catch {
    return new Set();
  }
}

let stateWriteQueue: Promise<unknown> = Promise.resolve();

function serializeStateWrite<T>(task: () => Promise<T>): Promise<T> {
  const next = stateWriteQueue.then(task, task);
  stateWriteQueue = next.then(() => undefined, () => undefined);
  return next;
}

/** Write the disabled-name set atomically; callers hold the serialization
 *  queue so two concurrent requests cannot lose a change. */
async function writeHyperbotSkillSwitchState(statePath: string, disabled: ReadonlySet<string>): Promise<void> {
  await mkdir(dirname(statePath), { recursive: true });
  const temporary = `${statePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify({
      version: HYPERBOT_SKILL_SWITCH_STATE_VERSION,
      disabled: [...disabled].sort(),
    }, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, statePath);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Apply one or more switches to the shared state file atomically. */
export async function setHyperbotSkillSwitches(
  statePath: string,
  updates: ReadonlyArray<{ enabled: boolean; name: string }>,
): Promise<Set<string>> {
  return serializeStateWrite(async () => {
    const disabled = await readHyperbotSkillSwitchState(statePath);
    for (const { enabled, name } of updates) {
      if (enabled) disabled.delete(name);
      else disabled.add(name);
    }
    await writeHyperbotSkillSwitchState(statePath, disabled);
    return disabled;
  });
}

/** Drop a deleted skill's name from the shared state so a later package with
 *  the same id does not inherit a saved "disabled". No file is written when
 *  the name is absent. */
export async function forgetHyperbotSkillSwitch(statePath: string, name: string): Promise<void> {
  return serializeStateWrite(async () => {
    const disabled = await readHyperbotSkillSwitchState(statePath);
    if (!disabled.delete(name)) return;
    await writeHyperbotSkillSwitchState(statePath, disabled);
  });
}

export interface HyperbotManagedSkill {
  currentRevision: number;
  id: string;
}

export interface HyperbotSkillListOptions {
  /** ScienceDiscovery catalog ids; a staged skill whose name is one of them is
   *  reported as that catalog skill, so the settings page merges the row. */
  catalogIds?: ReadonlySet<string>;
  /** Managed packages the user created or imported into the skill catalog.
   *  Hyperbot loads them through the same dynamic skill source as its bundled
   *  skills, so they are listed and switched alongside them. */
  managedSkills?: readonly HyperbotManagedSkill[];
  /** The catalog root that holds `<id>/revisions/<revision>/package`. */
  managedSkillsRoot?: string;
  skillsRoot: string;
  statePath: string;
}

/** The skills Hyperbot can actually load, bundled and managed, with their on/off state. */
export async function listHyperbotSkills(options: HyperbotSkillListOptions): Promise<JiuwenSwarmSkill[]> {
  const disabled = await readHyperbotSkillSwitchState(options.statePath);
  let entries: Dirent[];
  try {
    entries = await readdir(options.skillsRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") entries = [];
    else throw error;
  }
  const names = entries
    .filter((entry) => entry.isDirectory() && VALID_SKILL_NAME.test(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
  const skills: JiuwenSwarmSkill[] = [];
  for (const name of names) {
    let bytes: Buffer;
    try {
      bytes = await readFile(join(options.skillsRoot, name, "SKILL.md"));
    } catch {
      continue;
    }
    const description = hyperbotSkillDescription(bytes, name);
    if (description === undefined) continue;
    const catalogId = options.catalogIds?.has(name) === true;
    skills.push({
      name,
      description,
      enabled: !disabled.has(name),
      source: catalogId ? "sciencediscovery" : "builtin",
      ...(catalogId ? { skillId: name } : {}),
    });
  }
  if (options.managedSkills?.length && options.managedSkillsRoot) {
    const listed = new Set(skills.map((skill) => skill.name));
    for (const managed of options.managedSkills) {
      if (!VALID_SKILL_NAME.test(managed.id) || !Number.isInteger(managed.currentRevision)
        || managed.currentRevision < 1 || listed.has(managed.id)) continue;
      let bytes: Buffer;
      try {
        bytes = await readFile(join(
          options.managedSkillsRoot,
          managed.id,
          "revisions",
          String(managed.currentRevision),
          "package",
          "SKILL.md",
        ));
      } catch {
        continue;
      }
      const description = hyperbotSkillDescription(bytes, managed.id);
      if (description === undefined) continue;
      skills.push({
        name: managed.id,
        description,
        enabled: !disabled.has(managed.id),
        source: "sciencediscovery",
        skillId: managed.id,
      });
    }
  }
  return skills.sort((left, right) => left.name.localeCompare(right.name));
}

export async function setHyperbotSkillEnabled(options: HyperbotSkillListOptions & {
  enabled: boolean;
  name: string;
}): Promise<void> {
  const listed = await listHyperbotSkills(options);
  if (!listed.some((skill) => skill.name === options.name)) throw new HyperbotSkillNotFoundError(options.name);
  await setHyperbotSkillSwitches(options.statePath, [{ name: options.name, enabled: options.enabled }]);
}

/** Apply one state to many targets, reporting unknown targets per row so the
 *  rest of a bulk action still lands. */
export async function switchHyperbotSkills(options: HyperbotSkillListOptions & {
  enabled: boolean;
  targets: readonly JiuwenSwarmSkillSwitchTarget[];
}): Promise<JiuwenSwarmSkillSwitchResult[]> {
  const listed = await listHyperbotSkills(options);
  const byName = new Map(listed.map((skill) => [skill.name, skill]));
  const byId = new Map(listed.flatMap((skill) => skill.skillId === undefined ? [] : [[skill.skillId, skill] as const]));
  const results: JiuwenSwarmSkillSwitchResult[] = options.targets.map((target) => ({
    ...(target.name === undefined ? {} : { name: target.name }),
    ...(target.skillId === undefined ? {} : { skillId: target.skillId }),
    ok: true,
  }));
  const updates: string[] = [];
  for (const [index, target] of options.targets.entries()) {
    const skill = target.name !== undefined
      ? byName.get(target.name)
      : target.skillId !== undefined ? byId.get(target.skillId) : undefined;
    if (skill) {
      updates.push(skill.name);
      continue;
    }
    const label = target.name ?? target.skillId ?? "";
    results[index] = { ...results[index]!, ok: false, error: `Skill not found: ${label}` };
  }
  if (updates.length) {
    await setHyperbotSkillSwitches(options.statePath, updates.map((name) => ({ name, enabled: options.enabled })));
  }
  return results;
}
