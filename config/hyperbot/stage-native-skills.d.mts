// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

export const NATIVE_SKILL_LIMIT: number;
export const NATIVE_SKILL_MAX_BYTES: number;
export const NATIVE_SKILL_RESOURCE_MAX_BYTES: number;
export const NATIVE_SKILL_RESOURCE_LIMIT: number;
export const NATIVE_SKILL_RESOURCE_PATH_MAX: number;
export const NATIVE_SKILL_RESOURCE_PATH: RegExp;
export const NATIVE_SKILL_OMIT: readonly string[];
export const NATIVE_SKILL_IGNORED_DIRECTORIES: ReadonlySet<string>;
export const NATIVE_SKILL_UNCARRIABLE_LINKS: Readonly<Record<string, Readonly<Record<string, string>>>>;

export interface NativeSkillPlan {
  split: boolean;
  guide?: string;
  truncated: boolean;
  staged: Array<{ path: string; content: string; source: string | null }>;
  attached: Array<{ path: string; source: string | null; bytes: number }>;
  omitted: Array<{ path: string; reason: string }>;
}

/** `files` maps package-relative POSIX paths to their bytes, or to null for a file too large to read. */
export function planNativeSkill(name: string, files: ReadonlyMap<string, Uint8Array | null>): NativeSkillPlan;

export interface NativeSkillGrant {
  botId: string;
  userId: string;
  applicationId?: string;
}

export interface StagedSkillDocument {
  name: string;
  file: URL;
  grants: NativeSkillGrant[];
  resources: Array<{ path: string; file: URL }>;
}

export function stageNativeSkills(options: {
  skillsRoot: string;
  cacheDir: string;
  grants: readonly NativeSkillGrant[];
  omit?: readonly string[];
  limit?: number;
}): Promise<StagedSkillDocument[]>;
