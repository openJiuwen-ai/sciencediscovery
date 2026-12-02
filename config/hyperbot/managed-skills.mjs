// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  NATIVE_SKILL_IGNORED_DIRECTORIES,
  NATIVE_SKILL_OMIT,
  NATIVE_SKILL_RESOURCE_LIMIT,
  NATIVE_SKILL_RESOURCE_MAX_BYTES,
  NATIVE_SKILL_RESOURCE_PATH,
  NATIVE_SKILL_RESOURCE_PATH_MAX,
  planNativeSkill,
} from "./stage-native-skills.mjs";

const VALID_SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RESOURCE_ROOTS = Object.freeze(["references", "assets", "scripts"]);
/** Same bound the async stager uses before a resource is read into memory. */
const MAX_READABLE_RESOURCE_BYTES = NATIVE_SKILL_RESOURCE_LIMIT * NATIVE_SKILL_RESOURCE_MAX_BYTES;
/** Same file cap the skill catalog validates a package against (`SKILL_LIMITS.files`). */
const MAX_PACKAGE_FILES = 500;
/** Directory entries visited before a package is refused, so a hostile tree
 *  cannot stall Hyperbot's synchronous catalog lookup. */
const MAX_PACKAGE_ENTRIES = 2_000;

/** Synchronous twin of `readPackageResources` in stage-native-skills.mjs. */
function readPackageResourcesSync(skillDir, directory, files, state) {
  let entries;
  try {
    entries = readdirSync(join(skillDir, directory), { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return;
    throw error;
  }
  state.entries += entries.length;
  if (state.entries > MAX_PACKAGE_ENTRIES) throw new Error(`${skillDir}: package has too many entries`);
  for (const entry of entries) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!NATIVE_SKILL_IGNORED_DIRECTORIES.has(entry.name)) readPackageResourcesSync(skillDir, path, files, state);
      continue;
    }
    if (!entry.isFile()) continue;
    // Only paths Hyperbot can attach are read; the rest would be omitted anyway.
    if (!NATIVE_SKILL_RESOURCE_PATH.test(path) || path.length > NATIVE_SKILL_RESOURCE_PATH_MAX) continue;
    if (files.size >= MAX_PACKAGE_FILES) throw new Error(`${skillDir}: package has too many files`);
    const full = join(skillDir, path);
    const { size } = statSync(full);
    files.set(path, size > MAX_READABLE_RESOURCE_BYTES ? null : readFileSync(full));
  }
}

function readManagedPackage(skillDir) {
  const files = new Map([["SKILL.md", readFileSync(join(skillDir, "SKILL.md"))]]);
  const state = { entries: 0 };
  for (const root of RESOURCE_ROOTS) readPackageResourcesSync(skillDir, root, files, state);
  return files;
}

/** Stage one managed package revision using the same planning and header
 *  validation as bundled skills. */
function stageManagedSkill(name, files, skillDir, cacheDir, revision, grants, readLimits) {
  const plan = planNativeSkill(name, files, readLimits);
  const staged = new Map();
  for (const { path, content } of plan.staged) {
    const file = join(cacheDir, "managed", name, String(revision), path);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, content, { mode: 0o600 });
    staged.set(path, file);
  }
  return {
    name,
    file: pathToFileURL(plan.split ? staged.get("SKILL.md") : join(skillDir, "SKILL.md")),
    grants: grants.map((grant) => ({ ...grant })),
    ...(readLimits ? { readLimits: { ...readLimits } } : {}),
    resources: plan.attached.map(({ path, source }) => ({
      path,
      file: pathToFileURL(staged.get(path) ?? join(skillDir, source)),
    })),
  };
}

/** The catalog publishes the immutable package and its hash in one rename. */
function publishedPackageHash(revisionDir) {
  try {
    const metadata = JSON.parse(readFileSync(join(revisionDir, "revision.json"), "utf8"));
    const hash = metadata?.hash;
    return typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash) ? hash : undefined;
  } catch {
    return undefined;
  }
}

/** Older revisions may have no published hash. Include nested resource changes
 * in their identity even when the package directory's metadata stays the same. */
function packageSignature(skillDir, files) {
  const hash = createHash("sha256").update(`${skillDir}\0`);
  for (const path of [...files.keys()].sort()) {
    const content = files.get(path);
    // Include the byte length to delimit binary data and distinguish a file
    // skipped by the size limit from an empty file.
    hash.update(`${path}\0${content?.byteLength ?? -1}\0`);
    if (content) hash.update(content);
  }
  return hash.digest("hex");
}

/**
 * Build a dynamic Hyperbot SkillSource for the user's managed skill packages.
 *
 * Managed packages live in the product's skill catalog root
 * (`<dataDir>/skills/<id>/revisions/<revision>/package`). Hyperbot is not
 * restarted when the user creates, imports, edits or deletes one, so the
 * catalog index is read on every lookup and a package is staged only when its
 * revision or on-disk identity changes. A malformed or unstageable package is
 * skipped rather than hiding the other skills; its failed signature is
 * remembered until the package changes, so every catalog lookup does not
 * retry it.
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
      const revisionDir = join(managedSkillsRoot, id, "revisions", String(revision));
      let skillDir;
      let files;
      let signature;
      try {
        skillDir = realpathSync(join(revisionDir, "package"));
        const hash = publishedPackageHash(revisionDir);
        if (hash === undefined) {
          files = readManagedPackage(skillDir);
          signature = packageSignature(skillDir, files);
        } else {
          signature = `published:${skillDir}\0${hash}`;
        }
      } catch {
        cache.delete(id);
        continue;
      }
      let cached = cache.get(id);
      if (!cached || cached.revision !== revision || cached.signature !== signature) {
        try {
          files ??= readManagedPackage(skillDir);
        } catch {
          cache.delete(id);
          continue;
        }
        const previous = cached;
        try {
          const resolvedCacheDir = realpathSync(cacheDir);
          // Clear staged files from a replaced package so split parts from an
          // older revision or older content cannot linger under the same path.
          rmSync(join(resolvedCacheDir, "managed", id, String(revision)), { recursive: true, force: true });
          if (previous && previous.revision !== revision) {
            rmSync(join(resolvedCacheDir, "managed", id, String(previous.revision)), { recursive: true, force: true });
          }
          cached = {
            revision,
            signature,
            document: stageManagedSkill(id, files, skillDir, resolvedCacheDir, revision, grants, readLimits),
          };
        } catch {
          cached = { revision, signature };
        }
        cache.set(id, cached);
      }
      if (cached.document && !disabled.has(id)) documents.push(cached.document);
    }
    for (const id of cache.keys()) if (!active.has(id)) cache.delete(id);
    return documents;
  };
}
