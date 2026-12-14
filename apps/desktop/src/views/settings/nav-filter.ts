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
 * Which settings pages a query keeps, and which category each one belongs to.
 *
 * The directory is a tree of pages grouped into categories, so a reader who
 * knows the name of the page they want otherwise has to walk it to find them
 * (#1814). This module is the rule behind the box above that tree: a page
 * matches when the query is in its label or its description, a category
 * survives only with at least one matching page, and the order the tree
 * already has is never rearranged. A page with an empty description (About)
 * is matched by its label alone.
 */

export interface SettingsGroupText {
  description: string;
  label: string;
}

export interface SettingsCategoryShape<Id extends string, Group extends string> {
  groups: readonly Group[];
  id: Id;
}

/** The text a query is matched against: the label and the description. */
function haystack(text: SettingsGroupText): string {
  return `${text.label} ${text.description}`;
}

export function settingsGroupMatches(query: string, text: SettingsGroupText): boolean {
  const needle = query.trim().toLowerCase();
  return needle === "" || haystack(text).toLowerCase().includes(needle);
}

/**
 * The categories to draw for a query, in their original order.
 *
 * An empty query returns the whole tree untouched — the filter must not be able
 * to change what a reader sees when they have not typed anything.
 */
export function filterSettingsGroups<Id extends string, Group extends string>(
  query: string,
  text: Record<Group, SettingsGroupText>,
  categories: ReadonlyArray<SettingsCategoryShape<Id, Group>>,
): Array<{ groups: Group[]; id: Id }> {
  const kept = categories.map((category) => ({
    groups: category.groups.filter((group) => settingsGroupMatches(query, text[group])),
    id: category.id,
  }));
  return query.trim() === "" ? kept : kept.filter((category) => category.groups.length > 0);
}

/** Every page a query keeps, in the order the tree draws them. */
export function filteredSettingsGroups<Id extends string, Group extends string>(
  query: string,
  text: Record<Group, SettingsGroupText>,
  categories: ReadonlyArray<SettingsCategoryShape<Id, Group>>,
): Group[] {
  return filterSettingsGroups(query, text, categories).flatMap((category) => category.groups);
}
