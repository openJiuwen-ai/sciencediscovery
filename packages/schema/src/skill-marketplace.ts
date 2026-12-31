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

import type { SkillDetail } from "./skills.js";

/** An interface-language name for one item of the hub's vocabulary. */
export interface SkillHubLabel {
  en: string;
  zh: string;
}

/** How a marketplace entry stands on this machine. Computed on every read from
 *  the installed catalog, so it is current the moment after an install. */
export type SkillMarketplaceInstallation =
  | { kind: "not-installed" }
  | {
      kind: "installed";
      /** The catalog's id for the installed Skill, which is the entry's `name`. */
      skillId: string;
      /** The installed Skill's current revision. */
      revision: number;
      /** The Skill has revisions that did not come from the hub since the last hub install. */
      locallyModified: boolean;
      /** The hub lists a package other than the one that was last installed from it. */
      updateAvailable: boolean;
    }
  | {
      /** An installed Skill owns this name and did not come from the hub. */
      kind: "name-taken";
      skillId: string;
    }
  | {
      /** The hub's name for the Skill cannot be a catalog id, so it could never be installed. */
      kind: "incompatible";
      reason: "name-rule";
    };

/** One Skill as the marketplace lists it, reduced from the hub's catalog to what a reader needs. */
export interface SkillMarketplaceEntry {
  /** The hub's id for the asset. External Skills use a `<domain>/<subdomain>/<name>` path. */
  assetId: string;
  author: string | null;
  category: { domain: string; subdomain: string };
  description: string;
  /** The package as the hub lists it. An install is measured against exactly this. */
  download: { sha256: string; size: number };
  hardware: string | null;
  /** Labels for the category, the type and the hardware in both interface languages.
   *  A vocabulary item the hub has no label for is left out rather than invented. */
  labels: {
    domain?: SkillHubLabel;
    hardware?: SkillHubLabel;
    subdomain?: SkillHubLabel;
    type?: SkillHubLabel;
  };
  /** The hub's original name for the Skill. It can be a display name that is
   *  not a usable catalog id; UI surfaces show it, while installs match `name`. */
  displayName: string;
  /** The SKILL.md `name`, or the last segment of `assetId` when the hub's name
   *  cannot be a Skill id. Once installed it is the Skill's id in the catalog. */
  name: string;
  source: string | null;
  type: string | null;
  version: string;
  installation: SkillMarketplaceInstallation;
}

export interface SkillMarketplaceEntryDetail extends SkillMarketplaceEntry {
  /** The SKILL.md body as the hub keeps it, without its frontmatter. */
  instructions: string;
  /** The package's files other than SKILL.md. */
  resources: Array<{ path: string; size: number }>;
}

export interface SkillMarketplaceCatalog {
  entries: SkillMarketplaceEntry[];
  /** When the hub last answered. */
  fetchedAt: string;
  /** A newer answer has been asked for and has not arrived yet. */
  refreshing: boolean;
  /** Names what a reader is looking at. An install repeats it to say which listing it acted on. */
  snapshotId: string;
  /** The hub could not be reached since `fetchedAt`, so this is the last good answer. */
  stale: boolean;
}

/** What an install asks for. */
export interface SkillMarketplaceInstallRequest {
  /** The entry, by the hub's id for it. */
  assetId: string;
  /** For a Skill with local changes only: its current revision as the reader
   *  saw it, to confirm that those changes are to be replaced. */
  expectedRevision?: number;
  /** Names the listing this install acts on: the one the reader was looking at. */
  snapshotId: string;
}

export interface SkillMarketplaceInstallResult {
  /** The installed Skill as the catalog holds it now. */
  skill: SkillDetail;
  /** `unchanged` when that release was already installed and nothing was written. */
  status: "imported" | "unchanged" | "updated";
}
