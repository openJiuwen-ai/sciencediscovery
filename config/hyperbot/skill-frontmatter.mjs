// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const configDir = dirname(fileURLToPath(import.meta.url));

/**
 * The catalog parses frontmatter with the `yaml` package (`parseSkillMarkdown`
 * in packages/specialist/src/skills.ts). Load the same parser here instead of
 * keeping a hand-written YAML subset that drifts from it. In the packaged
 * Linux payload only the deployed API service carries node_modules, and in a
 * desktop install node_modules sits at the backend root, so resolve from the
 * API manifest as well as from this file.
 */
function loadYaml() {
  for (const base of [
    import.meta.url,
    resolve(configDir, "../../services/api/package.json"),
    resolve(configDir, "../../package.json"),
  ]) {
    try {
      const yaml = createRequire(base)("yaml");
      if (typeof yaml.parseDocument === "function") return yaml;
    } catch { /* try the next resolution base */ }
  }
  throw new Error("ScienceDiscovery Hyperbot skill staging could not resolve the yaml parser");
}

const { parseDocument } = loadYaml();

/** Same frontmatter delimiters the catalog accepts and Hyperbot stages. */
export const SKILL_FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/;
/** Metadata read window of the oldest supported Hyperbot catalog. */
export const SKILL_FRONTMATTER_MAX_BYTES = 2048;
/** Largest document window a Hyperbot server can negotiate (capability v1
 *  `maxDocumentBytes`). Both the extension and the API listing treat a
 *  document at or below this size as unsplit. */
export const MAX_NATIVE_DOCUMENT_BYTES = 32_768;

export function normalizeSkillField(value) {
  return typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
}

/**
 * Parse top-level `name` and `description` with the catalog's YAML semantics
 * (`schema: "core"`, `maxAliasCount: 20`), so quoted/spaced keys, block
 * scalars and multi-line/escaped strings resolve the same way in the settings
 * listing and in Hyperbot's staging. Invalid YAML yields empty fields.
 */
export function parseSkillFrontmatterFields(header) {
  try {
    const document = parseDocument(header, { schema: "core" });
    if (document.errors.length > 0) return { description: "", name: "" };
    const value = document.toJS({ maxAliasCount: 20 });
    if (!value || typeof value !== "object" || Array.isArray(value)) return { description: "", name: "" };
    const record = value;
    return { description: normalizeSkillField(record.description), name: normalizeSkillField(record.name) };
  } catch {
    return { description: "", name: "" };
  }
}

/** Render a description as one YAML scalar that parses back as the same
 *  string. Plain strings keep the readable unquoted form; reserved words such
 *  as `true`, `null` and `123`, or values that would change meaning, are
 *  quoted instead. */
export function skillDescriptionScalar(description) {
  if (/^[A-Za-z0-9][A-Za-z0-9 .,;!?()'"\/_-]*$/u.test(description)) {
    try {
      const document = parseDocument(`description: ${description}\n`, { schema: "core" });
      if (document.errors.length === 0) {
        const value = document.toJS({ maxAliasCount: 20 });
        if (value && typeof value === "object" && value.description === description) return description;
      }
    } catch { /* quote below */ }
  }
  return JSON.stringify(description);
}

/** The header `planNativeSkill` generates for a split document. */
export function generatedSkillHeader(name, description) {
  return `---\nname: ${name}\ndescription: ${skillDescriptionScalar(description)}\n---\n`;
}

/** The description the generated split header resolves to, or undefined when
 *  the generated header would still violate Hyperbot's catalog rules. */
export function splitSkillHeaderDescription(name, description) {
  const header = generatedSkillHeader(name, description);
  const match = SKILL_FRONTMATTER_PATTERN.exec(header);
  if (!match || Buffer.byteLength(match[0], "utf8") > SKILL_FRONTMATTER_MAX_BYTES) return undefined;
  const fields = parseSkillFrontmatterFields(match[1]);
  if (fields.name !== name || !fields.description) return undefined;
  return fields.description;
}
