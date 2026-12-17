// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/**
 * The body `GET /api/sessions/:id/settings` answers with.
 *
 * `RuntimeSettingsDetails` requires all three top-level objects. The desktop
 * reads `effective.modelId` during its background settings refresh, so a body
 * that omits `effective` crashes React render and unmounts the app.
 */
export interface SessionSettingsFixture {
  effective: Record<string, unknown>;
  overrides: Record<string, unknown>;
  sources: Record<string, unknown>;
}

export function sessionSettingsDetails(
  options: Partial<SessionSettingsFixture> = {},
): SessionSettingsFixture {
  return {
    effective: { ...options.effective },
    overrides: { ...options.overrides },
    sources: { ...options.sources },
  };
}

export function isCompleteSessionSettings(value: unknown): value is SessionSettingsFixture {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const details = value as Record<string, unknown>;
  return ["effective", "overrides", "sources"].every((field) => {
    const part = details[field];
    return part !== null && typeof part === "object" && !Array.isArray(part);
  });
}
