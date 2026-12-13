// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { posix } from "node:path";
import MarkdownIt from "markdown-it";
import { parse as parseYaml } from "yaml";

const markdown = new MarkdownIt({ html: true });
type Token = ReturnType<typeof markdown.parse>[number];

/** Blank a SKILL.md frontmatter in place so the body keeps its line numbers. */
function markdownBody(source: string, path: string): string {
  return path === "SKILL.md" ? source.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u,
    header => "\n".repeat(header.split("\n").length - 1)) : source;
}

/** Documentation templates such as [record](<record.url>) are not files. */
function templatePlaceholders(body: string): Set<string> {
  return new Set([...body.matchAll(/<([a-z][a-z_]*\.url)>/giu)].map(match => match[1] ?? ""));
}

type PackageTarget = { kind: "external" } | { kind: "invalid" } | { kind: "file"; resolved: string };

/** Classify one link target: an external/anchor/template reference, a malformed URL, or a package path. */
function packageTarget(target: string | number | null, path: string, placeholders: ReadonlySet<string>): PackageTarget {
  if (typeof target !== "string" || !target || /^(?:[a-z][a-z\d+.-]*:|\/\/|\/|#)/iu.test(target)) return { kind: "external" };
  let decoded: string;
  try { decoded = decodeURIComponent(target.split(/[?#]/u, 1)[0] ?? ""); }
  catch { return { kind: "invalid" }; }
  if (!decoded || /^<[a-z][a-z_]*\.url>$/iu.test(decoded) || placeholders.has(decoded)) return { kind: "external" };
  return { kind: "file", resolved: posix.normalize(posix.join(posix.dirname(path), decoded)) };
}

function walkTokens(body: string, visit: (token: Token) => void): void {
  const tokens = markdown.parse(body, {});
  const walk = (items: typeof tokens) => {
    for (const token of items) {
      visit(token);
      if (token.children) walk(token.children);
    }
  };
  walk(tokens);
}

function tokenTargets(token: Token): Array<string | number | null> {
  if (token.type === "link_open") return [token.attrGet("href")];
  if (token.type === "image") return [token.attrGet("src")];
  if (token.type === "html_inline" || token.type === "html_block") {
    return [...token.content.matchAll(/<(?:a|img)\b[^>]*?\b(?:href|src)\s*=\s*["']([^"']+)["']/giu)].map(match => match[1] ?? null);
  }
  return [];
}

/**
 * The package-relative paths a Markdown file links to, resolved the way
 * `validateSkillMarkdown` resolves them. External URLs, anchors and templates
 * are not files, so they are absent; a caller decides what each path must
 * resolve to.
 */
export function markdownResourceTargets(source: string, path = "SKILL.md"): string[] {
  const body = markdownBody(source, path);
  const placeholders = templatePlaceholders(body);
  const targets = new Set<string>();
  walkTokens(body, (token) => {
    for (const target of tokenTargets(token)) {
      const resolved = packageTarget(target, path, placeholders);
      if (resolved.kind === "file") targets.add(resolved.resolved);
    }
  });
  return [...targets];
}

/** Validate package-local references without treating examples or URLs as resources. */
export function validateSkillMarkdown(files: ReadonlyMap<string, Buffer>, allowMissingLinks = false): string[] {
  const errors: string[] = [];
  for (const [path, bytes] of files) {
    const extension = posix.extname(path).toLowerCase();
    if (![".md", ".json", ".yaml", ".yml"].includes(extension)) continue;
    let source: string;
    try { source = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { errors.push(`${path}: invalid UTF-8`); continue; }
    if (extension !== ".md") {
      try { if (extension === ".json") JSON.parse(source); else parseYaml(source); }
      catch { errors.push(`${path}: invalid ${extension === ".json" ? "JSON" : "YAML"} resource`); }
      continue;
    }
    const body = markdownBody(source, path);
    const placeholders = templatePlaceholders(body);
    walkTokens(body, (token) => {
      if (token.type === "fence" && token.map) {
        const [start, end] = token.map;
        // The parser includes a closing fence in map, but not in content.
        // Unclosed fences consume through EOF (including indented lookalikes).
        const contentLines = token.content ? token.content.split("\n").length - (token.content.endsWith("\n") ? 1 : 0) : 0;
        if (end - start !== contentLines + 2) {
          errors.push(`${path}:${start + 1}: unclosed code fence`);
        }
      }
      for (const target of tokenTargets(token)) {
        const resolved = packageTarget(target, path, placeholders);
        if (resolved.kind === "invalid") errors.push(`${path}: invalid resource URL ${String(target)}`);
        else if (!allowMissingLinks && resolved.kind === "file" && !files.has(resolved.resolved)
          && ![...files.keys()].some(file => file.startsWith(`${resolved.resolved}/`))) {
          errors.push(`${path}: missing resource ${String(target)}`);
        }
      }
    });
  }
  return errors;
}


/** Lightweight CI entry: it never imports catalog storage or built workspace packages. */
export function validateSkillSourceMetadata(bytes: Buffer, directoryName: string): void {
  const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const header = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u);
  if (!header) throw new Error(`${directoryName}: missing YAML frontmatter`);
  const value: unknown = parseYaml(header[1] ?? "", { maxAliasCount: 20 });
  if (!value || typeof value !== "object" || !("name" in value) || value.name !== directoryName
    || directoryName.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(directoryName)) {
    throw new Error(`${directoryName}: name must match its directory and contain 1-64 lowercase letters, digits or single hyphens`);
  }
  if (!("description" in value) || typeof value.description !== "string" || !value.description.trim() || value.description.length > 1024) {
    throw new Error(`${directoryName}: description must contain 1-1024 characters`);
  }
}
