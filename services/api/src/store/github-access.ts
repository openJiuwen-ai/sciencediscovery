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

import { normalizeGithubSandboxToken } from "@sciencediscovery/schema";

/**
 * Stable code for a refused GitHub access settings body. The HTTP catch-all
 * maps it to 400 from the code, not from the wording of a validator message
 * that a later edit could reword.
 */
export const INVALID_GITHUB_ACCESS_SETTINGS = "INVALID_GITHUB_ACCESS_SETTINGS";

function reject(message: string): Error {
  return Object.assign(new Error(message), { code: INVALID_GITHUB_ACCESS_SETTINGS });
}

/**
 * Normalize a `PUT /api/github-access-settings` body into the next stored
 * token: `null` removes the token, a string replaces it.
 *
 * Only `token` is accepted; an unknown key is refused rather than ignored so a
 * client cannot believe it changed a setting the server never read.
 */
export function normalizeGithubAccessUpdate(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw reject("Request body must be a JSON object");
  }
  const body = value as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (key !== "token") throw reject(`Unknown GitHub access setting: ${key}`);
  }
  if (!("token" in body)) throw reject("The GitHub access setting token is required");
  if (body.token === null) return null;
  if (typeof body.token !== "string") throw reject("Not a GitHub token");
  try {
    return normalizeGithubSandboxToken(body.token);
  } catch (error) {
    throw reject(error instanceof Error ? error.message : "Not a GitHub token");
  }
}
