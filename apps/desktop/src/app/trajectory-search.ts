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
 * Search and fold helpers for the trajectory ledger. They are pure: the view
 * decides which strings a row shows, and these decide what a query matches and
 * which rows the toolbar's call fold owns.
 */

import { isLedgerEntry, type LedgerEntry, type LedgerRow } from "./trajectory-ledger.js";

/** Join the fields a row shows into one lower-case haystack. Blank parts add nothing. */
export function searchableText(parts: readonly (string | undefined | null)[]): string {
  return parts
    .filter((part): part is string => typeof part === "string" && part.trim() !== "")
    .join("\n")
    .toLowerCase();
}

/** Whether `haystack` contains the trimmed query, ignoring case. An empty query matches. */
export function matchesQuery(haystack: string, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return needle === "" || haystack.includes(needle);
}

/**
 * A tool call or result folds with its call group. A delegation row keeps its
 * own expand control, so the call fold never hides it.
 */
export function foldsWithCall(row: LedgerRow): boolean {
  return (row.kind === "tool" || row.kind === "tool-result") && row.subagentId === undefined;
}

/**
 * Whether a sub-agent has any recorded row the search box would show. Only
 * ledger entries count: a thinking or state record that the table folds into
 * another row cannot produce a visible hit on its own.
 */
export function entriesMatch(entries: readonly LedgerEntry[], query: string, agentLabel?: string): boolean {
  if (query.trim() === "") return false;
  return entries.some((entry) => isLedgerEntry(entry)
    && matchesQuery(searchableText([entry.label, entry.preview, entry.status, agentLabel]), query));
}
