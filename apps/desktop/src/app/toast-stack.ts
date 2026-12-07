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

import type { Toast } from "./use-workspace.js";

/** How many rows the viewport shows before it folds the older ones away (#1828).
 *  Three fit above the composer at the desktop's smallest supported window and
 *  are still enough to read the newest failures in the order they arrived. */
export const TOAST_VISIBLE_LIMIT = 3;

/**
 * Add one message to the stack.
 *
 * A batch failure reports one toast per file, so ten identical sentences can
 * arrive in a row and bury the composer. A repeat of the row above — same
 * sentence, same tone — is folded into it and counted instead of starting a
 * second row. The row keeps its id and its clock: the count tells the reader
 * how many failures there were, while the time it has left is still the time
 * of the row already on screen (#1828/#1803).
 *
 * Only the row directly above can be folded: the same sentence after a
 * different one is a new event in a new context and earns its own row.
 */
export function pushToast(list: readonly Toast[], entry: Toast): Toast[] {
  const last = list[list.length - 1];
  if (last !== undefined && last.message === entry.message && last.tone === entry.tone) {
    return [...list.slice(0, -1), { ...last, count: last.count + 1 }];
  }
  return [...list, entry];
}
