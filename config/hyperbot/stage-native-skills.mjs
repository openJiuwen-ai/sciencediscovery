// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Soft advisory only: upstream #95 lazy skill discovery has no hard preload cap. */
export const NATIVE_SKILL_LIMIT = 256;
/** Main SKILL.md body budget used by @hyperbot/skills. */
export const NATIVE_SKILL_MAX_BYTES = 7168;
/** Per-resource budget used by @hyperbot/skills. */
export const NATIVE_SKILL_RESOURCE_MAX_BYTES = 4096;
export const NATIVE_SKILL_RESOURCE_LIMIT = 8;
/**
 * Omit list kept for opt-out staging. Empty by default now that Hyperbot
 * discovers Skills on demand (search_skills / read_skill) instead of preloading.
 */
export const NATIVE_SKILL_OMIT = Object.freeze([]);

const validName = /^[a-z0-9][a-z0-9-]{0,63}$/;

function parseFrontmatter(text) {
  if (!text.startsWith("---\n")) return { body: text, name: "", description: "" };
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) return { body: text, name: "", description: "" };
  const header = text.slice(4, end);
  const body = text.slice(end + 5);
  const name = /^name:\s*(.+)$/m.exec(header)?.[1]?.trim() ?? "";
  const description = /^description:\s*(.+)$/m.exec(header)?.[1]?.trim() ?? "";
  return { body, name, description };
}

/** Split UTF-8 text into chunks that each stay within maxBytes. */
function splitUtf8(text, maxBytes, maxParts) {
  const bytes = Buffer.from(text, "utf8");
  const parts = [];
  let offset = 0;
  while (offset < bytes.length && parts.length < maxParts) {
    let end = Math.min(offset + maxBytes, bytes.length);
    if (end < bytes.length) {
      // Prefer breaking on a newline within the last 25% of the window.
      const window = bytes.subarray(offset, end);
      const minKeep = Math.floor(window.length * 0.75);
      let breakAt = -1;
      for (let i = window.length - 1; i >= minKeep; i -= 1) {
        if (window[i] === 0x0a) { breakAt = i + 1; break; }
      }
      if (breakAt > 0) end = offset + breakAt;
      else {
        // Avoid splitting a UTF-8 codepoint.
        while (end > offset && (bytes[end] & 0xc0) === 0x80) end -= 1;
      }
    }
    if (end <= offset) end = Math.min(offset + maxBytes, bytes.length);
    parts.push(bytes.subarray(offset, end).toString("utf8"));
    offset = end;
  }
  if (offset < bytes.length) {
    const marker = Buffer.from("\n…truncated for Hyperbot native Skill resource limits.\n", "utf8");
    const budget = Math.max(0, maxBytes - marker.length);
    const head = Buffer.from(parts[parts.length - 1], "utf8").subarray(0, budget);
    parts[parts.length - 1] = Buffer.concat([head, marker]).toString("utf8");
  }
  for (const part of parts) {
    if (Buffer.byteLength(part, "utf8") > maxBytes) {
      throw new Error("Native Skill resource split exceeded the byte budget");
    }
  }
  return parts;
}

/**
 * Build Hyperbot SkillDocument entries from ScienceDiscovery's bundled skills.
 * Documents are contributed as skillSources; platform skillCatalogPlugin exposes
 * read_skill (and search_skills when the catalog is large). Skills that fit the
 * native byte budget are staged as-is. Oversized skills are rewritten into a
 * short SKILL.md plus references/part-NN.md resources under cacheDir.
 */
export async function stageNativeSkills({ skillsRoot, cacheDir, grants, omit = NATIVE_SKILL_OMIT, limit = NATIVE_SKILL_LIMIT }) {
  if (!grants?.length) throw new Error("Native Skills require at least one Bot/user grant");
  // Hyperbot's skill catalog rejects any file URL whose path is not already
  // realpath'd ("Indirect skill path"). On macOS /tmp and /var are symlinks, so
  // resolve both roots before emitting file:// URLs for SKILL.md and splits.
  const resolvedSkillsRoot = await realpath(skillsRoot);
  const names = (await readdir(resolvedSkillsRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && validName.test(entry.name) && !omit.includes(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  if (names.length > limit) {
    throw new Error(`Native Skills staging found ${names.length} skills after omit; refusing more than ${limit} (raise limit if intentional)`);
  }
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const resolvedCacheDir = await realpath(cacheDir);
  const documents = [];
  for (const name of names) {
    const source = join(resolvedSkillsRoot, name, "SKILL.md");
    const text = await readFile(source, "utf8");
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes <= NATIVE_SKILL_MAX_BYTES) {
      documents.push({ name, file: pathToFileURL(source), grants: grants.map((grant) => ({ ...grant })) });
      continue;
    }
    const { body, description } = parseFrontmatter(text);
    const parts = splitUtf8(body, NATIVE_SKILL_RESOURCE_MAX_BYTES, NATIVE_SKILL_RESOURCE_LIMIT);
    const skillDir = join(resolvedCacheDir, name);
    const references = join(skillDir, "references");
    await mkdir(references, { recursive: true, mode: 0o700 });
    const resources = [];
    for (const [index, part] of parts.entries()) {
      const relative = `references/part-${String(index + 1).padStart(2, "0")}.md`;
      const file = join(skillDir, relative);
      await writeFile(file, part, { mode: 0o600 });
      resources.push({ path: relative, file: pathToFileURL(file) });
    }
    const guide = [
      "---",
      `name: ${name}`,
      `description: ${description || name}`,
      "---",
      "",
      `# ${name}`,
      "",
      "This Skill exceeds Hyperbot's single-file native Skill budget, so its body is split into attached resources.",
      "Call `read_skill` again with the same `name` and one of these `path` values, in order:",
      ...resources.map(({ path }) => `- ${path}`),
      "",
    ].join("\n");
    if (Buffer.byteLength(guide, "utf8") > NATIVE_SKILL_MAX_BYTES) {
      throw new Error(`Staged guide for ${name} still exceeds the native Skill budget`);
    }
    const skillFile = join(skillDir, "SKILL.md");
    await writeFile(skillFile, guide, { mode: 0o600 });
    documents.push({
      name,
      file: pathToFileURL(skillFile),
      grants: grants.map((grant) => ({ ...grant })),
      resources,
    });
  }
  if (!documents.length) throw new Error("Native Skills staging produced no Skill documents");
  return documents;
}
