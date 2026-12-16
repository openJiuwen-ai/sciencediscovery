// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

import { mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  NATIVE_SKILL_IGNORED_DIRECTORIES,
  NATIVE_SKILL_OMIT,
  NATIVE_SKILL_RESOURCE_LIMIT,
  NATIVE_SKILL_RESOURCE_MAX_BYTES,
  planNativeSkill,
} from "./stage-native-skills.mjs";

const VALID_SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RESOURCE_ROOTS = Object.freeze(["references", "assets", "scripts"]);
/** Same bound the async stager uses before a resource is read into memory. */
const MAX_READABLE_RESOURCE_BYTES = NATIVE_SKILL_RESOURCE_LIMIT * NATIVE_SKILL_RESOURCE_MAX_BYTES;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/;
const MAX_FRONTMATTER_BYTES = 2048;
const decoder = new TextDecoder("utf-8", { fatal: true });

function frontmatterField(header, key) {
  return new RegExp(`^${key}:[ \\t]*(.+)$`, "m").exec(header)?.[1]?.trim().replace(/^["']|["']$/g, "") ?? "";
}

/** Same catalog contract the API listing enforces, so a package is only staged
 *  when the settings page can list and switch it too. */
function validateManagedFrontmatter(name, text) {
  const match = FRONTMATTER.exec(text);
  if (!match) throw new Error(`${name}/SKILL.md: missing complete YAML frontmatter`);
  const bytes = Buffer.byteLength(match[0], "utf8");
  if (bytes > MAX_FRONTMATTER_BYTES) {
    throw new Error(`${name}/SKILL.md: frontmatter is ${bytes} bytes, over Hyperbot's ${MAX_FRONTMATTER_BYTES}-byte catalog limit`);
  }
  const header = match[1];
  if (frontmatterField(header, "name") !== name) {
    throw new Error(`${name}/SKILL.md: frontmatter name must match the package id`);
  }
  if (!frontmatterField(header, "description")) {
    throw new Error(`${name}/SKILL.md: description must be a non-empty string`);
  }
}

/** Synchronous twin of `readPackageResources` in stage-native-skills.mjs. */
function readPackageResourcesSync(skillDir, directory, files) {
  let entries;
  try {
    entries = readdirSync(join(skillDir, directory), { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return;
    throw error;
  }
  for (const entry of entries) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!NATIVE_SKILL_IGNORED_DIRECTORIES.has(entry.name)) readPackageResourcesSync(skillDir, path, files);
      continue;
    }
    if (!entry.isFile()) continue;
    const full = join(skillDir, path);
    const { size } = statSync(full);
    files.set(path, size > MAX_READABLE_RESOURCE_BYTES ? null : readFileSync(full));
  }
}

/** Stage one managed package revision into a Hyperbot SkillDocument, reusing
 *  the same size/resource planning the bundled skills go through. */
function stageManagedSkill(name, skillDir, cacheDir, revision, grants, readLimits) {
  const main = readFileSync(join(skillDir, "SKILL.md"));
  validateManagedFrontmatter(name, decoder.decode(main));
  const files = new Map([["SKILL.md", main]]);
  for (const root of RESOURCE_ROOTS) readPackageResourcesSync(skillDir, root, files);
  const plan = planNativeSkill(name, files, readLimits);
  const resolvedCacheDir = realpathSync(cacheDir);
  const staged = new Map();
  for (const { path, content } of plan.staged) {
    const file = join(resolvedCacheDir, "managed", name, String(revision), path);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, content, { mode: 0o600 });
    staged.set(path, file);
  }
  const resolvedSkillDir = realpathSync(skillDir);
  return {
    name,
    file: pathToFileURL(plan.split ? staged.get("SKILL.md") : join(resolvedSkillDir, "SKILL.md")),
    grants: grants.map((grant) => ({ ...grant })),
    ...(readLimits ? { readLimits: { ...readLimits } } : {}),
    resources: plan.attached.map(({ path, source }) => ({
      path,
      file: pathToFileURL(staged.get(path) ?? join(resolvedSkillDir, source)),
    })),
  };
}

/**
 * Build a dynamic Hyperbot SkillSource for the user's managed skill packages.
 *
 * Managed packages live in the product's skill catalog root
 * (`<dataDir>/skills/<id>/revisions/<revision>/package`). Hyperbot is not
 * restarted when the user creates, imports, edits or deletes one, so the
 * catalog index is read on every lookup and a package is staged only when its
 * revision changes. A malformed or unstageable package is skipped rather than
 * hiding the other skills; its failed revision is remembered until the user
 * changes the package, so every catalog lookup does not retry it.
 */
export function managedSkillSource({ grants, cacheDir, managedSkillsRoot, readLimits }) {
  if (!managedSkillsRoot) return () => [];
  const cache = new Map();
  return (_scope, disabled = new Set()) => {
    let catalog;
    try {
      catalog = JSON.parse(readFileSync(join(managedSkillsRoot, "catalog.json"), "utf8"));
    } catch {
      cache.clear();
      return [];
    }
    if (!catalog || typeof catalog !== "object" || catalog.schemaVersion !== 1
      || !catalog.managed || typeof catalog.managed !== "object" || Array.isArray(catalog.managed)) {
      cache.clear();
      return [];
    }
    const documents = [];
    const active = new Set();
    for (const [id, entry] of Object.entries(catalog.managed)) {
      if (!VALID_SKILL_NAME.test(id) || NATIVE_SKILL_OMIT.includes(id)) continue;
      const revision = Number(entry?.currentRevision);
      if (!Number.isInteger(revision) || revision < 1) continue;
      active.add(id);
      let cached = cache.get(id);
      if (!cached || cached.revision !== revision) {
        try {
          cached = {
            revision,
            document: stageManagedSkill(id, join(managedSkillsRoot, id, "revisions", String(revision), "package"),
              cacheDir, revision, grants, readLimits),
          };
        } catch {
          cached = { revision };
        }
        cache.set(id, cached);
      }
      if (cached.document && !disabled.has(id)) documents.push(cached.document);
    }
    for (const id of cache.keys()) if (!active.has(id)) cache.delete(id);
    return documents;
  };
}
