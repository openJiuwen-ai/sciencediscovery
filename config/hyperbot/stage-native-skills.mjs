// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

import { mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import {
  MAX_NATIVE_DOCUMENT_BYTES,
  SKILL_FRONTMATTER_MAX_BYTES,
  SKILL_FRONTMATTER_PATTERN,
  generatedSkillHeader,
  normalizeSkillField,
  parseSkillFrontmatterFields,
} from "./skill-frontmatter.mjs";

/** Soft advisory only: upstream #95 lazy skill discovery has no hard preload cap. */
export const NATIVE_SKILL_LIMIT = 256;
/** Main SKILL.md body budget used by @hyperbot/skills. */
export const NATIVE_SKILL_MAX_BYTES = 7168;
/** Per-resource budget used by @hyperbot/skills. */
export const NATIVE_SKILL_RESOURCE_MAX_BYTES = 4096;
export const NATIVE_SKILL_RESOURCE_LIMIT = 12;
const MAX_NATIVE_RESOURCE_BYTES = 16_384;
const MAX_NATIVE_BUNDLE_BYTES = 65_536;

/** Older servers export no capability, so their staging limits stay unchanged. */
export function nativeSkillReadLimits(capability) {
  if (!capability || capability.version !== 1
    || !Number.isSafeInteger(capability.maxDocumentBytes) || capability.maxDocumentBytes < NATIVE_SKILL_MAX_BYTES
    || !Number.isSafeInteger(capability.maxResourceBytes) || capability.maxResourceBytes < NATIVE_SKILL_RESOURCE_MAX_BYTES
    || !Number.isSafeInteger(capability.maxBundleBytes) || capability.maxBundleBytes < MAX_NATIVE_BUNDLE_BYTES) return undefined;
  return { documentBytes: Math.min(capability.maxDocumentBytes, MAX_NATIVE_DOCUMENT_BYTES),
    resourceBytes: Math.min(capability.maxResourceBytes, MAX_NATIVE_RESOURCE_BYTES) };
}
/** @hyperbot/skills drops a whole Skill whose resource path is longer than this. */
export const NATIVE_SKILL_RESOURCE_PATH_MAX = 88;
/** The only paths @hyperbot/skills accepts as an attached resource. */
export const NATIVE_SKILL_RESOURCE_PATH = /^(?:references|assets|scripts)\/(?:[A-Za-z0-9][A-Za-z0-9_.-]*\/)*[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const RESOURCE_ROOTS = Object.freeze(["references", "assets", "scripts"]);
/** Directories the Skill catalog never treats as package content (packages/specialist/src/skills.ts). */
export const NATIVE_SKILL_IGNORED_DIRECTORIES = Object.freeze(new Set([".git", ".hg", ".svn", "node_modules", "__pycache__", ".venv"]));
/** Room a split resource keeps for the pointer to its next chunk. */
const CONTINUATION_BYTES = 160;
/** Nothing larger can be attached, so a file this big is reported by size alone. */
const MAX_READABLE_RESOURCE_BYTES = NATIVE_SKILL_RESOURCE_LIMIT * NATIVE_SKILL_RESOURCE_MAX_BYTES;
/**
 * Omit list kept for opt-out staging. Empty by default now that Hyperbot
 * discovers Skills on demand (search_skills / read_skill) instead of preloading.
 */
export const NATIVE_SKILL_OMIT = Object.freeze([]);

const validName = /^[a-z0-9][a-z0-9-]{0,63}$/;
const decoder = new TextDecoder("utf-8", { fatal: true });

function parseFrontmatter(text) {
  const match = SKILL_FRONTMATTER_PATTERN.exec(text);
  if (!match) return { body: text, name: "", description: "" };
  const fields = parseSkillFrontmatterFields(match[1]);
  return {
    body: text.slice(match[0].length),
    name: normalizeSkillField(fields.name),
    description: normalizeSkillField(fields.description),
  };
}

function validateNativeFrontmatter(name, text) {
  const match = SKILL_FRONTMATTER_PATTERN.exec(text);
  if (!match) throw new Error(`${name}/SKILL.md: missing complete YAML frontmatter`);
  const bytes = Buffer.byteLength(match[0], "utf8");
  if (bytes > SKILL_FRONTMATTER_MAX_BYTES) {
    throw new Error(`${name}/SKILL.md: frontmatter is ${bytes} bytes, over Hyperbot's ${SKILL_FRONTMATTER_MAX_BYTES}-byte catalog limit`);
  }
  const fields = parseSkillFrontmatterFields(match[1]);
  const headerName = normalizeSkillField(fields.name);
  const headerDescription = normalizeSkillField(fields.description);
  // The same header contract the API listing applies, so the settings page
  // and Hyperbot agree on which packages exist. The split path generates a
  // fresh header from the name and description fallback and is checked there.
  if (headerName !== name) {
    throw new Error(`${name}/SKILL.md: frontmatter name must match the skill directory`);
  }
  if (!headerDescription) {
    throw new Error(`${name}/SKILL.md: frontmatter description must be a non-empty string`);
  }
}

/** @hyperbot/skills reads every file as UTF-8 text and rejects a NUL byte. */
function decodeText(bytes) {
  const text = decoder.decode(bytes);
  if (text.includes("\0")) throw new Error("Skill resource contains a NUL byte");
  return text;
}

/** Split UTF-8 text into chunks that each stay within maxBytes. */
function splitUtf8(text, maxBytes, maxParts, firstBytes = maxBytes) {
  const bytes = Buffer.from(text, "utf8");
  const parts = [];
  let offset = 0;
  while (offset < bytes.length && parts.length < maxParts) {
    let end = Math.min(offset + (parts.length ? maxBytes : firstBytes), bytes.length);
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
  const truncated = offset < bytes.length;
  if (truncated) {
    const marker = Buffer.from("\n…truncated for Hyperbot native Skill resource limits.\n", "utf8");
    const budget = Math.max(0, maxBytes - marker.length);
    const head = Buffer.from(parts[parts.length - 1], "utf8").subarray(0, budget);
    parts[parts.length - 1] = Buffer.concat([head, marker]).toString("utf8");
  }
  for (const [index, part] of parts.entries()) {
    if (Buffer.byteLength(part, "utf8") > (index ? maxBytes : firstBytes)) {
      throw new Error("Native Skill resource split exceeded the byte budget");
    }
  }
  return { parts, truncated };
}

/**
 * Split an oversized Markdown resource into readable chunks. The first chunk
 * keeps the package path so a link to it still resolves; each chunk points at
 * its successor. Returns undefined when the text cannot fit the slot budget.
 */
function chunkMarkdown(path, text, resourceBytes = NATIVE_SKILL_RESOURCE_MAX_BYTES) {
  const { parts, truncated } = splitUtf8(text, resourceBytes - CONTINUATION_BYTES, NATIVE_SKILL_RESOURCE_LIMIT);
  if (truncated) return undefined;
  const extension = posix.extname(path);
  const stem = posix.basename(path, extension);
  const directory = posix.dirname(path);
  const chunkPath = (index) => index === 0 ? path
    : `${directory}/${stem}.part-${String(index + 1).padStart(2, "0")}${extension}`;
  return parts.map((content, index) => ({
    path: chunkPath(index),
    content: index + 1 < parts.length
      ? `${content}\n…continued in ${chunkPath(index + 1)} (read it with read_skill and the same name).\n`
      : content,
  }));
}

/** Documents to read first, then assets, then scripts; stable within a root. */
function resourceOrder(paths) {
  const rank = (path) => RESOURCE_ROOTS.indexOf(path.split("/")[0]);
  return [...paths].filter(path => rank(path) >= 0)
    .sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Fit one package into Hyperbot's native catalog limits without touching the
 * filesystem. `files` maps package-relative POSIX paths to their bytes, or to
 * null for a file too large to read.
 *
 * @hyperbot/skills drops a whole Skill whose resource breaks a limit, so every
 * declared resource here satisfies them and anything that does not fit is
 * reported in `omitted` instead. `staged` lists the files to write under the
 * cache; a resource with no staged file is served from the package itself.
 */
export function planNativeSkill(name, files, readLimits) {
  const documentBytes = readLimits?.documentBytes ?? NATIVE_SKILL_MAX_BYTES;
  const resourceBytes = readLimits?.resourceBytes ?? NATIVE_SKILL_RESOURCE_MAX_BYTES;
  if (!Number.isSafeInteger(documentBytes) || documentBytes < NATIVE_SKILL_MAX_BYTES || documentBytes > MAX_NATIVE_DOCUMENT_BYTES
    || !Number.isSafeInteger(resourceBytes) || resourceBytes < NATIVE_SKILL_RESOURCE_MAX_BYTES || resourceBytes > MAX_NATIVE_RESOURCE_BYTES) throw new Error("Invalid native Skill read limits");
  const main = files.get("SKILL.md");
  if (!main) throw new Error(`${name}: missing SKILL.md`);
  if (main.byteLength < 1) throw new Error(`${name}: SKILL.md is empty`);
  const text = decodeText(main);
  const split = main.byteLength > documentBytes;
  if (!split) validateNativeFrontmatter(name, text);
  const staged = [];
  const attached = [];
  const omitted = [];
  const taken = new Set();
  let attachedBytes = 0;
  // Bigger source files keep the legacy body split instead of silently
  // increasing how much mandatory instruction text can fit in one Skill.
  const remainingBytes = () => MAX_NATIVE_BUNDLE_BYTES - (split ? NATIVE_SKILL_MAX_BYTES : main.byteLength) - attachedBytes;
  const declare = (path, source, bytes) => {
    taken.add(path.toLowerCase());
    attached.push({ path, source, bytes });
    attachedBytes += bytes;
  };
  let header = null;
  let firstBody = "";
  let bodyParts = [];
  let truncated = false;
  const continuation = (paths) => [
    "",
    "<!-- native-skill-continuation -->",
    "The Skill instructions continue below. Before acting, finish reading these body pages in order with read_skill and the same name:",
    ...paths.map(path => `- ${path}`),
    "Other attached paths are this package's own resources; read only those needed for the task.",
    "<!-- /native-skill-continuation -->",
    "",
  ].join("\n");
  if (split) {
    header = parseFrontmatter(text);
    const prefix = generatedSkillHeader(name, header.description || name);
    validateNativeFrontmatter(name, prefix);
    // The first native read should contain real instructions, not just an index.
    // Reserve the longest possible continuation so the main page always fits.
    const firstBytes = NATIVE_SKILL_MAX_BYTES - Buffer.byteLength(prefix + continuation(
      Array.from({ length: NATIVE_SKILL_RESOURCE_LIMIT }, (_, index) => `references/part-${String(index + 1).padStart(2, "0")}.md`),
    ), "utf8");
    if (firstBytes < 4) throw new Error(`Skill header for ${name} leaves no room for instructions`);
    const body = splitUtf8(header.body, NATIVE_SKILL_RESOURCE_MAX_BYTES, NATIVE_SKILL_RESOURCE_LIMIT + 1, firstBytes);
    truncated = body.truncated;
    [firstBody = ""] = body.parts;
    bodyParts = body.parts.slice(1).map((content, index) => ({
      path: `references/part-${String(index + 1).padStart(2, "0")}.md`, content,
    }));
    for (const part of bodyParts) declare(part.path, null, Buffer.byteLength(part.content, "utf8"));
  }
  for (const path of resourceOrder(files.keys())) {
    const bytes = files.get(path);
    const free = NATIVE_SKILL_RESOURCE_LIMIT - attached.length;
    if (!NATIVE_SKILL_RESOURCE_PATH.test(path) || path.length > NATIVE_SKILL_RESOURCE_PATH_MAX) {
      omitted.push({ path, reason: "invalid-path" });
      continue;
    }
    if (!bytes || bytes.byteLength > MAX_READABLE_RESOURCE_BYTES) {
      omitted.push({ path, reason: "oversized" });
      continue;
    }
    let content;
    try { content = decodeText(bytes); }
    catch { omitted.push({ path, reason: "not-text" }); continue; }
    if (bytes.byteLength < 1) {
      omitted.push({ path, reason: "empty" });
      continue;
    }
    if (bytes.byteLength <= resourceBytes) {
      if (taken.has(path.toLowerCase())) { omitted.push({ path, reason: "conflict" }); continue; }
      if (free < 1 || bytes.byteLength > remainingBytes()) { omitted.push({ path, reason: "budget" }); continue; }
      declare(path, path, bytes.byteLength);
      continue;
    }
    // Only Markdown is split: a partial script must never pass for a runnable one.
    const chunks = posix.extname(path).toLowerCase() === ".md" ? chunkMarkdown(path, content, resourceBytes) : undefined;
    if (!chunks) { omitted.push({ path, reason: "oversized" }); continue; }
    if (chunks.length > free || chunks.reduce((size, chunk) => size + Buffer.byteLength(chunk.content), 0) > remainingBytes()) { omitted.push({ path, reason: "budget" }); continue; }
    if (chunks.some(chunk => taken.has(chunk.path.toLowerCase()))) { omitted.push({ path, reason: "conflict" }); continue; }
    for (const chunk of chunks) {
      staged.push({ ...chunk, source: path });
      declare(chunk.path, path, Buffer.byteLength(chunk.content, "utf8"));
    }
  }
  let guide;
  if (split) {
    guide = generatedSkillHeader(name, header.description || name)
      + continuation(bodyParts.map(({ path }) => path)) + firstBody;
    if (Buffer.byteLength(guide, "utf8") > NATIVE_SKILL_MAX_BYTES) {
      throw new Error(`Staged guide for ${name} still exceeds the native Skill budget`);
    }
    staged.unshift({ path: "SKILL.md", content: guide, source: null });
    staged.push(...bodyParts.map(part => ({ ...part, source: null })));
  }
  return { split, guide, truncated, staged, attached, omitted };
}

/** Collect one resource root. A symlink is never a resource: Hyperbot rejects indirect paths. */
async function readPackageResources(skillDir, directory, files) {
  let entries;
  try { entries = await readdir(join(skillDir, directory), { withFileTypes: true }); }
  catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return;
    throw error;
  }
  for (const entry of entries) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!NATIVE_SKILL_IGNORED_DIRECTORIES.has(entry.name)) await readPackageResources(skillDir, path, files);
      continue;
    }
    if (!entry.isFile()) continue;
    const { size } = await stat(join(skillDir, path));
    files.set(path, size > MAX_READABLE_RESOURCE_BYTES ? null : await readFile(join(skillDir, path)));
  }
}

/** Format a single startup warning for unexpected native Skill losses;
 *  intentionally unsplit oversized scripts stay silent. */
export function formatNativeSkillOmissionWarning({ name, omitted, truncated }) {
  const unexpected = omitted.filter(({ path, reason }) => !(reason === "oversized" && path.startsWith("scripts/")));
  if (!truncated && !unexpected.length) return undefined;
  const parts = [
    ...(truncated ? ["SKILL.md truncated to fit native resource slots"] : []),
    ...(unexpected.length ? [`omitted ${unexpected.map(({ path, reason }) => `${path} (${reason})`).join(", ")}`] : []),
  ];
  return `[hyperbot-skills] ${name}: ${parts.join("; ")}`;
}

/**
 * Build Hyperbot SkillDocument entries from ScienceDiscovery's bundled skills.
 * Documents are contributed as skillSources; platform skillCatalogPlugin exposes
 * read_skill (and search_skills when the catalog is large). Skills that fit the
 * native byte budget are staged as-is. Oversized skills retain the beginning
 * in SKILL.md plus references/part-NN.md continuations under cacheDir. Package
 * resources under references/, assets/ and scripts/ are attached under their
 * package paths for as many slots as the catalog leaves.
 */
export async function stageNativeSkills({ skillsRoot, cacheDir, grants, omit = NATIVE_SKILL_OMIT, limit = NATIVE_SKILL_LIMIT, readLimits, onOmitted }) {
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
    const skillDir = join(resolvedSkillsRoot, name);
    const files = new Map([["SKILL.md", await readFile(join(skillDir, "SKILL.md"))]]);
    for (const root of RESOURCE_ROOTS) await readPackageResources(skillDir, root, files);
    const plan = planNativeSkill(name, files, readLimits);
    if (onOmitted && (plan.truncated || plan.omitted.length)) {
      onOmitted({ name, omitted: plan.omitted, truncated: plan.truncated });
    }
    for (const { path, content } of plan.staged) {
      const file = join(resolvedCacheDir, name, path);
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, content, { mode: 0o600 });
    }
    const staged = new Map(plan.staged.map(({ path }) => [path, join(resolvedCacheDir, name, path)]));
    documents.push({
      name,
      file: pathToFileURL(plan.split ? staged.get("SKILL.md") : join(skillDir, "SKILL.md")),
      grants: grants.map((grant) => ({ ...grant })),
      ...(readLimits ? { readLimits: { ...readLimits } } : {}),
      resources: plan.attached.map(({ path, source }) => ({
        path,
        file: pathToFileURL(staged.get(path) ?? join(skillDir, source)),
      })),
    });
  }
  if (!documents.length) throw new Error("Native Skills staging produced no Skill documents");
  return documents;
}
