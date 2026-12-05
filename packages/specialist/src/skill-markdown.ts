// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { posix } from "node:path";
import MarkdownIt from "markdown-it";
import { parse as parseYaml } from "yaml";

const markdown = new MarkdownIt({ html: true });

/** Validate package-local references without treating examples or URLs as resources. */
export function validateSkillMarkdown(files: ReadonlyMap<string, Buffer>): string[] {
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
    const body = path === "SKILL.md" ? source.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u,
      header => "\n".repeat(header.split("\n").length - 1)) : source;
    const tokens = markdown.parse(body, {});
    const placeholders = new Set([...body.matchAll(/<([a-z][a-z_]*\.url)>/giu)].map(match => match[1]));
    const checkTarget = (target: string | number | null) => {
      if (typeof target !== "string" || !target || /^(?:[a-z][a-z\d+.-]*:|\/\/|\/|#)/iu.test(target)) return;
      let decoded: string;
      try { decoded = decodeURIComponent(target.split(/[?#]/u, 1)[0] ?? ""); }
      catch { errors.push(`${path}: invalid resource URL ${target}`); return; }
      // Documentation templates such as [record](<record.url>) are not files.
      if (!decoded || /^<[a-z][a-z_]*\.url>$/iu.test(decoded) || placeholders.has(decoded)) return;
      const resolved = posix.normalize(posix.join(posix.dirname(path), decoded));
      if (!files.has(resolved) && ![...files.keys()].some(file => file.startsWith(`${resolved}/`))) errors.push(`${path}: missing resource ${target}`);
    };
    const visit = (items: typeof tokens) => {
      for (const token of items) {
        if (token.type === "fence" && token.map) {
          const [start, end] = token.map;
          // The parser includes a closing fence in map, but not in content.
          // Unclosed fences consume through EOF (including indented lookalikes).
          const contentLines = token.content ? token.content.split("\n").length - (token.content.endsWith("\n") ? 1 : 0) : 0;
          if (end - start !== contentLines + 2) {
            errors.push(`${path}:${start + 1}: unclosed code fence`);
          }
        }
        if (token.type === "link_open") checkTarget(token.attrGet("href"));
        if (token.type === "image") checkTarget(token.attrGet("src"));
        if (token.type === "html_inline" || token.type === "html_block") {
          for (const match of token.content.matchAll(/<(?:a|img)\b[^>]*?\b(?:href|src)\s*=\s*["']([^"']+)["']/giu)) checkTarget(match[1] ?? null);
        }
        if (token.children) visit(token.children);
      }
    };
    visit(tokens);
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
