// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

export const SKILL_FRONTMATTER_PATTERN: RegExp;
export const SKILL_FRONTMATTER_MAX_BYTES: number;
export const MAX_NATIVE_DOCUMENT_BYTES: number;

export interface SkillFrontmatterFields {
  description: string;
  name: string;
}

export function normalizeSkillField(value: unknown): string;
export function parseSkillFrontmatterFields(header: string): SkillFrontmatterFields;
export function skillDescriptionScalar(description: string): string;
export function generatedSkillHeader(name: string, description: string): string;
export function splitSkillHeaderDescription(name: string, description: string): string | undefined;
