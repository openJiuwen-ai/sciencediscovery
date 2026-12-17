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

import type { SkillDescriptor, SkillMarketplaceInstallation } from "@sciencediscovery/schema";

import { isUsableSkillName } from "@sciencediscovery/specialist";

/**
 * How one hub listing stands against the installed catalog.
 *
 * A Skill is matched by name, because the name is its id in the catalog and the
 * one thing both sides agree on. The hub's own id for it is a category path
 * that changes when the hub files the Skill under another discipline, so it
 * would report a Skill as new the day the hub moved it.
 */
export function projectInstallation(
  listing: { name: string; sha256: string },
  installed: SkillDescriptor | undefined,
): SkillMarketplaceInstallation {
  if (!isUsableSkillName(listing.name)) return { kind: "incompatible", reason: "name-rule" };
  if (!installed) return { kind: "not-installed" };
  // A built-in or a Skill from an upload owns the name without ever having come
  // from the hub, so there is nothing here for the hub to update.
  if (installed.source === "built-in" || !installed.skillHub) return { kind: "name-taken", skillId: installed.id };
  return {
    kind: "installed",
    locallyModified: installed.currentRevision !== installed.skillHub.revision,
    revision: installed.currentRevision,
    skillId: installed.id,
    updateAvailable: installed.skillHub.sha256 !== listing.sha256,
  };
}
