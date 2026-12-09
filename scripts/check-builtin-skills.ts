// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  NATIVE_SKILL_IGNORED_DIRECTORIES, NATIVE_SKILL_MAX_BYTES, NATIVE_SKILL_RESOURCE_LIMIT, NATIVE_SKILL_RESOURCE_MAX_BYTES,
  NATIVE_SKILL_RESOURCE_PATH, NATIVE_SKILL_RESOURCE_PATH_MAX, NATIVE_SKILL_UNCARRIABLE_LINKS,
  planNativeSkill, type NativeSkillPlan,
} from "../config/hyperbot/stage-native-skills.mjs";
import { BUILTIN_SPECIALISTS, validateBuiltinSpecialistSkills } from "../packages/specialist/src/builtins.js";
import { BUNDLED_SKILL_IDS } from "../packages/specialist/src/bundled-skills.js";
import { markdownResourceTargets, validateSkillMarkdown, validateSkillSourceMetadata } from "../packages/specialist/src/skill-markdown.js";

/**
 * Re-derive what the native catalog will serve, independently of the planner.
 * @hyperbot/skills drops a whole Skill when one declared resource breaks a
 * limit, so a staged document that fails here would be invisible at runtime.
 */
function nativeCatalogErrors(id: string, plan: NativeSkillPlan, files: ReadonlyMap<string, Buffer>): string[] {
  const errors: string[] = [];
  const paths = plan.attached.map(({ path }) => path);
  if (paths.length > NATIVE_SKILL_RESOURCE_LIMIT) errors.push(`${id}: ${paths.length} native resources exceed the ${NATIVE_SKILL_RESOURCE_LIMIT}-slot budget`);
  if (new Set(paths.map(path => path.toLowerCase())).size !== paths.length) errors.push(`${id}: duplicate native resource paths`);
  for (const { path, source } of plan.attached) {
    const staged = plan.staged.find(entry => entry.path === path);
    const bytes = staged ? Buffer.from(staged.content, "utf8") : source ? files.get(source) : undefined;
    if (!bytes) { errors.push(`${id}: ${path} is attached but has no content`); continue; }
    if (!NATIVE_SKILL_RESOURCE_PATH.test(path) || path.length > NATIVE_SKILL_RESOURCE_PATH_MAX) errors.push(`${id}: ${path} is not a resource path Hyperbot accepts`);
    if (bytes.byteLength < 1 || bytes.byteLength > NATIVE_SKILL_RESOURCE_MAX_BYTES) errors.push(`${id}: ${path} is ${bytes.byteLength} bytes, outside 1-${NATIVE_SKILL_RESOURCE_MAX_BYTES}`);
    try {
      if (new TextDecoder("utf-8", { fatal: true }).decode(bytes).includes("\0")) throw new Error("NUL byte");
    } catch { errors.push(`${id}: ${path} is not UTF-8 text without NUL`); }
  }
  if (plan.truncated) errors.push(`${id}: the SKILL.md body does not fit ${NATIVE_SKILL_RESOURCE_LIMIT} native resource slots`);
  return errors;
}

const root = resolve(process.cwd(), "skills");
const directories = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
if (JSON.stringify(directories) !== JSON.stringify([...BUNDLED_SKILL_IDS].sort())) throw new Error("Bundled skill registry differs from skills/ directories");
const mappingErrors = validateBuiltinSpecialistSkills(BUILTIN_SPECIALISTS, new Set(directories));
if (mappingErrors.length) throw new Error(mappingErrors.join("\n"));
const exceptions: string[] = [];
let attachedCount = 0;
let omittedCount = 0;
for (const id of directories) {
  const files = new Map<string, Buffer>();
  async function read(directory: string): Promise<void> {
    for (const entry of await readdir(resolve(root, id, directory), { withFileTypes: true })) {
      const path = directory ? `${directory}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new Error(`${id}/${path}: symbolic links are not package resources`);
      if (entry.isDirectory()) { if (!NATIVE_SKILL_IGNORED_DIRECTORIES.has(entry.name)) await read(path); }
      else if (entry.isFile()) files.set(path, await readFile(resolve(root, id, path)));
    }
  }
  await read("");
  const main = files.get("SKILL.md");
  if (!main) throw new Error(`${id}: missing SKILL.md`);
  validateSkillSourceMetadata(main, id);
  const errors = validateSkillMarkdown(files);
  if (errors.length) throw new Error(`${id}: ${errors.join("; ")}`);

  // The Hyperbot backend serves these packages through its native read_skill.
  const plan = planNativeSkill(id, files);
  const catalogErrors = nativeCatalogErrors(id, plan, files);
  if (catalogErrors.length) throw new Error(catalogErrors.join("\n"));
  if (plan.split) {
    if (!plan.guide) throw new Error(`${id}: a split SKILL.md has no staged guide`);
    const guide = Buffer.from(plan.guide, "utf8");
    if (guide.byteLength > NATIVE_SKILL_MAX_BYTES) throw new Error(`${id}: the staged guide is ${guide.byteLength} bytes, over ${NATIVE_SKILL_MAX_BYTES}`);
    validateSkillSourceMetadata(guide, id);
  }
  const declared = new Set(plan.attached.map(({ path }) => path));
  const uncarriable: Record<string, string> = NATIVE_SKILL_UNCARRIABLE_LINKS[id] ?? {};
  // Every Markdown the catalog serves must not send the model to a path it cannot read.
  const carried = new Set(["SKILL.md", ...plan.attached.map(({ source }) => source)
    .filter((source): source is string => typeof source === "string" && source.endsWith(".md"))]);
  for (const path of carried) {
    const bytes = files.get(path);
    if (!bytes) throw new Error(`${id}: ${path} is attached but missing from the package`);
    for (const target of markdownResourceTargets(bytes.toString("utf8"), path)) {
      if (declared.has(target)) continue;
      if (Object.hasOwn(uncarriable, target)) { exceptions.push(`${id}: ${target} (${uncarriable[target]})`); continue; }
      const reason = plan.omitted.find(omitted => omitted.path === target)?.reason;
      throw new Error(`${id}: ${path} links ${target}, which Hyperbot's native read_skill cannot serve (${reason ?? "outside references/, assets/ and scripts/"})`);
    }
  }
  for (const target of Object.keys(uncarriable)) {
    if (declared.has(target)) throw new Error(`${id}: ${target} is served natively; remove its uncarriable-link exception`);
  }
  attachedCount += plan.attached.length;
  omittedCount += plan.omitted.length;
}
console.log(`Bundled skills passed (${directories.length} packages, ${BUILTIN_SPECIALISTS.length} specialist mappings, ${attachedCount} native resources).`);
if (omittedCount) console.log(`${omittedCount} package resources stay off the native catalog (oversized, non-text, or beyond the slot budget); scripts remain runnable from the package path.`);
for (const exception of exceptions) console.log(`Uncarriable link exception: ${exception}`);
