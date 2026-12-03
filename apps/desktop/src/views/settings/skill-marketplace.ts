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

import { ApiRequestError } from "../../api/client.js";
import type {
  SkillHubLabel,
  SkillMarketplaceCatalog,
  SkillMarketplaceEntry,
  SkillMarketplaceInstallation,
} from "../../api/types.js";

/** Why an install failed, which is also the remedy the card offers under it. */
export type MarketplaceRemedy = "installed" | "none" | "refresh" | "retry";

/** One failed install, kept under the entry's id so only its card shows it. */
export interface MarketplaceInstallFailure {
  message: string;
  remedy: MarketplaceRemedy;
  /** The installed Skill a conflict is about, when the reader can open it. */
  skillId?: string;
  skillName?: string;
}

/** `SKILL_HUB_DISABLED` is the one answer that means the feature does not
 *  exist on this deployment, so the entry point is not drawn at all. */
export function isSkillHubDisabled(reason: unknown): boolean {
  return reason instanceof ApiRequestError
    && (reason.code === "SKILL_HUB_DISABLED" || (reason.status === 404 && reason.code === undefined));
}

/**
 * The remedy an install failure names.
 *
 * A hub that could not be reached is asked again; a release that changed under
 * the reader is re-listed so the next install names the new one; a name another
 * package owns is explained on that package's page. Everything else is a
 * package the server refused, and no retry would change that.
 *
 * `SKILL_CONFLICT` covers two different refusals, so the entry's own state
 * chooses the remedy: a `name-taken` entry conflicts over who owns the name,
 * while an `installed` entry conflicts because its revision moved under the
 * reader — and that one is resolved by reading the listing again.
 */
export function marketplaceRemedy(
  reason: unknown,
  installation?: SkillMarketplaceInstallation,
): MarketplaceRemedy {
  if (!(reason instanceof ApiRequestError)) return "none";
  if (reason.code === "SKILL_HUB_UNAVAILABLE" || reason.status === 503) return "retry";
  // The listing moved on under the reader: the remedy is to read it again.
  if (reason.code === "SKILL_HUB_CONTENT_CHANGED"
    || reason.code === "SKILL_MARKETPLACE_SNAPSHOT"
    || reason.code === "SKILL_MARKETPLACE_NOT_FOUND") return "refresh";
  // `SKILL_CONFLICT` travels without its code (the HTTP layer answers 409 for
  // every catalog conflict), so a conflict is any 409 the codes above did not
  // claim.
  if (reason.code === "SKILL_CONFLICT" || reason.status === 409) {
    return installation?.kind === "installed" ? "refresh" : "installed";
  }
  return "none";
}

/** One entry replaced in a catalog, so a page can show the new install state
 *  without reading the whole catalog back. */
export function withInstallation(
  catalog: SkillMarketplaceCatalog,
  assetId: string,
  installation: SkillMarketplaceInstallation,
): SkillMarketplaceCatalog {
  return {
    ...catalog,
    entries: catalog.entries.map((entry) => (
      entry.assetId === assetId ? { ...entry, installation } : entry
    )),
  };
}

/** A label in the interface language, or the raw vocabulary value when the hub
 *  has no label for it. `null`/`undefined` stay undefined: there is nothing to
 *  print. */
export function hubLabel(
  label: SkillHubLabel | undefined,
  fallback: string | null | undefined,
  language: "en" | "zh-CN",
): string | undefined {
  if (label !== undefined) return language === "zh-CN" ? label.zh : label.en;
  return fallback === null || fallback === undefined || fallback === "" ? undefined : fallback;
}

/** The category filters are keyed by the raw hub value, because two entries
 *  with the same id may arrive without a label. */
export function disciplineOf(entry: SkillMarketplaceEntry): string {
  return entry.category.domain;
}
