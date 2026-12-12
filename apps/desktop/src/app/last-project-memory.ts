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

import {
  LAST_PROJECT_STORAGE_KEY,
  readStoredText,
  writeStoredText,
  type ReadableStorage,
} from "../state/storage.js";

/**
 * The Project new conversations start in (#2267), across restarts.
 *
 * The concrete id is stored, including the inbox id when the user explicitly
 * chose 无项目: a value that is present therefore means "the user picked this",
 * while an absent key means "never picked" and lets the caller keep the fresh
 * install's inbox default. A remembered Project the current list no longer
 * holds is ignored rather than handed to the server, so deleting a Project and
 * starting again lands in the inbox instead of failing the first message.
 */
export function resolveRememberedProject(
  remembered: string | undefined,
  projects: readonly { id: string }[],
  inboxId: string,
): string {
  if (remembered === undefined) return inboxId;
  if (remembered === inboxId) return remembered;
  return projects.some((project) => project.id === remembered) ? remembered : inboxId;
}

/** The Project the last conversation was in, or `undefined` when none is remembered. */
export function readRememberedProject(storage: ReadableStorage | undefined): string | undefined {
  if (!storage) return undefined;
  return readStoredText(storage, LAST_PROJECT_STORAGE_KEY) ?? undefined;
}

/** Remember a real adoption of a Project; `undefined` forgets a stale value. */
export function writeRememberedProject(storage: ReadableStorage | undefined, projectId: string | undefined): void {
  if (!storage) return;
  if (projectId) writeStoredText(storage, LAST_PROJECT_STORAGE_KEY, projectId);
  else storage.removeItem?.(LAST_PROJECT_STORAGE_KEY);
}
