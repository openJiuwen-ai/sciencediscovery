// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

import { readFileSync } from "node:fs";

/** Format of the file the API writes for Hyperbot's skill switches. Keep in
 *  step with `services/api/src/agent-run/hyperbot-skills.ts`. */
export const SKILL_SWITCH_STATE_VERSION = 1;

const warned = new Set();

function warnOnce(path, message) {
  if (warned.has(path)) return;
  warned.add(path);
  console.warn(`[hyperbot] ignoring skill switch state ${path}: ${message}`);
}

/**
 * Disabled skill names from the shared state file. A missing or unreadable
 * file leaves every staged skill enabled, which is the default before anyone
 * touches a switch. Read synchronously because Hyperbot's skill source is a
 * synchronous function called for every tool catalog lookup.
 */
export function readDisabledSkillNames(statePath) {
  if (!statePath) return new Set();
  let raw;
  try {
    raw = readFileSync(statePath, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") warnOnce(statePath, error instanceof Error ? error.message : String(error));
    return new Set();
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || parsed.version !== SKILL_SWITCH_STATE_VERSION
      || !Array.isArray(parsed.disabled) || parsed.disabled.some((name) => typeof name !== "string")) {
      warnOnce(statePath, "unsupported state format");
      return new Set();
    }
    return new Set(parsed.disabled);
  } catch (error) {
    warnOnce(statePath, error instanceof Error ? error.message : String(error));
    return new Set();
  }
}

/**
 * A Hyperbot `SkillSource` that filters staged documents by the shared switch
 * state on every lookup, so toggling a skill in the product applies to the
 * running Hyperbot service without a restart. An optional second source
 * (managed skill packages) is filtered by the same state.
 */
export function skillSwitchSource(documents, statePath, managedSource) {
  if (!statePath && !managedSource) return () => documents;
  return (scope) => {
    const disabled = readDisabledSkillNames(statePath);
    const bundled = disabled.size ? documents.filter((document) => !disabled.has(document.name)) : documents;
    if (!managedSource) return bundled;
    const managed = managedSource(scope, disabled);
    if (!managed.length) return bundled;
    // A managed package never shadows a bundled skill of the same name.
    const bundledNames = new Set(documents.map((document) => document.name));
    const extra = managed.filter((document) => !disabled.has(document.name) && !bundledNames.has(document.name));
    return extra.length ? [...bundled, ...extra] : bundled;
  };
}
