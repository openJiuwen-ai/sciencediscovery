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

import { useEffect, useState } from "react";

import type { SkillMarketplaceCatalog, SkillMarketplaceEntry } from "../../api/types.js";
import { skillMark } from "../../app/slash.js";
import { getLanguage, TEXT } from "../../text.js";
import { CatalogSearch, Select } from "./rows.js";
import { SkillRowMenu } from "./SkillRowMenu.js";
import { markTone } from "./skill-tone.js";
import {
  disciplineOf,
  hubLabel,
  type MarketplaceInstallFailure,
} from "./skill-marketplace.js";

/** How many cards one page of the grid holds before 加载更多. */
const PAGE_SIZE = 36;

type SortOrder = "catalog" | "name";
type InstallationFilter = "all" | "incompatible" | "installed" | "name-taken" | "not-installed" | "update";

interface Props {
  catalog?: SkillMarketplaceCatalog;
  error?: string;
  /** Set while a read is in flight. With a catalog on screen this is a
   *  refresh, and the page stays where it is. */
  loading: boolean;
  /** Failures of an install, by asset id. */
  installFailures: Readonly<Record<string, MarketplaceInstallFailure>>;
  /** Entries whose install is in flight. Other cards stay interactive. */
  installing: ReadonlySet<string>;
  /** The second argument is the snapshot the card was rendered from: the
   *  confirmation installs exactly the listing the reader saw. */
  onInstall: (entry: SkillMarketplaceEntry, snapshotId: string) => void;
  onOpenDetail: (entry: SkillMarketplaceEntry) => void;
  onOpenInstalled: (skillId: string, name: string) => void;
  onRefresh: () => void;
  /** Remove an installed entry's files; the page asks for confirmation. */
  onUninstall: (entry: SkillMarketplaceEntry) => void;
  refreshing: boolean;
}

/** The value the 安装状态 filter matches, from the entry's installation. */
function installationFilter(entry: SkillMarketplaceEntry): Exclude<InstallationFilter, "all"> {
  if (entry.installation.kind === "installed") {
    return entry.installation.updateAvailable ? "update" : "installed";
  }
  return entry.installation.kind;
}

/** Display and filter labels for the five install states. */
function installationLabel(filter: Exclude<InstallationFilter, "all">): string {
  const copy = TEXT.settings.skills.marketplace.installationStates;
  switch (filter) {
    case "not-installed": return copy.notInstalled;
    case "installed": return copy.installed;
    case "update": return copy.updateAvailable;
    case "name-taken": return copy.nameTaken;
    case "incompatible": return copy.incompatible;
  }
}

function cardTags(entry: SkillMarketplaceEntry): string[] {
  const language = getLanguage();
  return [
    hubLabel(entry.labels.subdomain, entry.category.subdomain, language),
    hubLabel(entry.labels.type, entry.type, language),
    hubLabel(entry.labels.hardware, entry.hardware, language),
  ].flatMap((tag) => tag === undefined ? [] : [tag]);
}

/**
 * 技能 › 技能广场: the hub's catalog, filtered here rather than on the server.
 *
 * The grid is the installed list's card system, because the two pages ask the
 * same question about different sources — what is this, and may I have it? The
 * install control carries the one fact a card adds: how the entry stands on
 * this machine right now.
 */
export function SkillMarketplaceView({
  catalog,
  error,
  installFailures,
  installing,
  loading,
  onInstall,
  onOpenDetail,
  onOpenInstalled,
  onRefresh,
  onUninstall,
  refreshing,
}: Props) {
  const [discipline, setDiscipline] = useState("all");
  const [installation, setInstallation] = useState<InstallationFilter>("all");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortOrder>("name");
  const [type, setType] = useState("all");

  // A new question starts the grid over: the first 36 answers to the old one
  // are not the first 36 to this one.
  useEffect(() => {
    setLimit(PAGE_SIZE);
  }, [discipline, installation, query, sort, type]);

  if (catalog === undefined) {
    return (
      <div className="settings-section skill-marketplace">
        {error === undefined ? (
          <p className="settings-empty">{loading ? TEXT.settings.skills.marketplace.loading : TEXT.settings.skills.marketplace.empty}</p>
        ) : (
          <div className="settings-empty is-error">
            <p>{error}</p>
            <button className="secondary-button" onClick={onRefresh} type="button">
              {TEXT.settings.skills.marketplace.retry}
            </button>
          </div>
        )}
      </div>
    );
  }

  const language = getLanguage();
  const copy = TEXT.settings.skills.marketplace;
  const term = query.trim().toLowerCase();
  const entries = catalog.entries;

  const disciplines = [...new Set(entries.map(disciplineOf))];
  const types = [...new Set(entries.flatMap((entry) => entry.type === null ? [] : [entry.type]))];
  const installationOptions: Exclude<InstallationFilter, "all">[] = [
    "not-installed", "installed", "update", "name-taken", "incompatible",
  ];

  const countInstallation = (value: Exclude<InstallationFilter, "all">) =>
    entries.filter((entry) => installationFilter(entry) === value).length;

  const filtered = entries.filter((entry) => {
    if (discipline !== "all" && disciplineOf(entry) !== discipline) return false;
    if (type !== "all" && entry.type !== type) return false;
    if (installation !== "all" && installationFilter(entry) !== installation) return false;
    if (term === "") return true;
    return entry.name.toLowerCase().includes(term) || entry.description.toLowerCase().includes(term);
  });
  const ordered = sort === "name"
    ? [...filtered].toSorted((left, right) => left.name.localeCompare(right.name))
    : filtered;
  const shown = ordered.slice(0, limit);

  const disciplineOptions = [
    // Closed, each select names what it filters, as the reference page does;
    // choosing it again is how the filter is cleared.
    { label: copy.discipline, value: "all" },
    ...disciplines.map((value) => ({
      label: copy.option(
        hubLabel(
          entries.find((entry) => disciplineOf(entry) === value)?.labels.domain,
          value,
          language,
        ) ?? value,
        entries.filter((entry) => disciplineOf(entry) === value).length,
      ),
      value,
    })),
  ];
  const typeOptions = [
    { label: copy.type, value: "all" },
    ...types.map((value) => {
      const matching = entries.filter((entry) => entry.type === value);
      const label = matching
        .map((entry) => hubLabel(entry.labels.type, entry.type, language))
        .find((candidate) => candidate !== undefined);
      return { label: copy.option(label ?? value, matching.length), value };
    }),
  ];
  const installationSelectOptions = [
    { label: copy.installation, value: "all" },
    ...installationOptions.map((value) => ({
      label: copy.option(installationLabel(value), countInstallation(value)),
      value,
    })),
  ];

  const control = (entry: SkillMarketplaceEntry) => {
    const busy = installing.has(entry.assetId);
    const marketCopy = TEXT.settings.skills.marketplace;
    if (busy) {
      return <button className="primary-button skill-marketplace-action" disabled type="button">{marketCopy.installing}</button>;
    }
    const state = entry.installation;
    switch (state.kind) {
      case "installed": {
        const skillId = state.skillId;
        return state.updateAvailable
          ? (
            <button className="primary-button skill-marketplace-action" onClick={() => onInstall(entry, catalog.snapshotId)} type="button">
              {marketCopy.update}
            </button>
          )
          : (
            <button
              className="secondary-button skill-marketplace-action"
              onClick={() => onOpenInstalled(skillId, entry.name)}
              type="button"
            >
              {marketCopy.installed}
            </button>
          );
      }
      case "not-installed":
        return (
          <button className="primary-button skill-marketplace-action" onClick={() => onInstall(entry, catalog.snapshotId)} type="button">
            {marketCopy.install}
          </button>
        );
      case "name-taken":
        return (
          <button className="secondary-button skill-marketplace-action" onClick={() => onOpenDetail(entry)} type="button">
            {marketCopy.viewDetail}
          </button>
        );
      case "incompatible":
        return (
          <button
            className="secondary-button skill-marketplace-action"
            disabled
            title={marketCopy.incompatibleHint}
            type="button"
          >
            {marketCopy.incompatible}
          </button>
        );
    }
  };

  /** The button under a failed card, named by the remedy its code asks for. */
  const remedy = (entry: SkillMarketplaceEntry, failure: MarketplaceInstallFailure) => {
    if (failure.remedy === "none") return null;
    const label = TEXT.settings.skills.marketplace.remedy[failure.remedy];
    return (
      <button
        className="secondary-button skill-marketplace-remedy"
        onClick={() => chooseRemedy(entry, failure)}
        type="button"
      >
        {label}
      </button>
    );
  };

  const chooseRemedy = (entry: SkillMarketplaceEntry, failure: MarketplaceInstallFailure) => {
    switch (failure.remedy) {
      case "retry": onInstall(entry, catalog.snapshotId); break;
      case "refresh": onRefresh(); break;
      case "installed": onOpenInstalled(failure.skillId ?? entry.name, failure.skillName ?? entry.name); break;
      case "none": break;
    }
  };

  return (
    <div className="settings-section skill-marketplace">
      {catalog.stale ? <p className="row-note">{copy.stale}</p> : null}
      {error === undefined ? null : (
        <div className="row-note is-error" role="alert">
          {error}
          <button className="bulk-button" onClick={onRefresh} type="button">{copy.retry}</button>
        </div>
      )}

      <div className="skill-marketplace-toolbar">
        <div className="skill-marketplace-filters">
          <CatalogSearch
            label={copy.search}
            onChange={setQuery}
            placeholder={copy.searchPlaceholder}
            value={query}
          />
          <Select
            label={copy.discipline}
            onChange={setDiscipline}
            options={disciplineOptions}
            value={discipline}
          />
          <Select label={copy.type} onChange={setType} options={typeOptions} value={type} />
          <Select
            label={copy.installation}
            onChange={(next) => setInstallation(next as InstallationFilter)}
            options={installationSelectOptions}
            value={installation}
          />
          <Select
            label={copy.sort}
            onChange={(next) => setSort(next as SortOrder)}
            options={[
              { label: copy.sortName, value: "name" },
              { label: copy.sortCatalog, value: "catalog" },
            ]}
            value={sort}
          />
        </div>
        <div className="skill-marketplace-toolbar-end">
          <span className="skill-marketplace-count" role="status">
            {copy.results(filtered.length, entries.length)}
          </span>
          <button
            className="secondary-button skill-marketplace-refresh"
            disabled={refreshing}
            onClick={onRefresh}
            type="button"
          >
            {refreshing ? copy.refreshing : copy.refresh}
          </button>
        </div>
      </div>

      {shown.length === 0 ? (
        <p className="settings-empty">{copy.noMatches}</p>
      ) : (
        <div className="settings-list skill-grid skill-marketplace-grid">
          {shown.map((entry) => {
            const failure = installFailures[entry.assetId];
            return (
              <article className="settings-card skill-card skill-marketplace-card" key={entry.assetId}>
                <div className="skill-card-head">
                  <span
                    aria-hidden="true"
                    className={`settings-card-mark skill-card-mark is-${markTone(entry.name)}`}
                  >
                    {skillMark(entry)}
                  </span>
                  <button
                    className="settings-card-main"
                    onClick={() => onOpenDetail(entry)}
                    type="button"
                  >
                    <strong>{entry.name}</strong>
                    <span className="skill-marketplace-card-tags">
                      {cardTags(entry).map((tag, index) => <span className="skill-card-tag" key={`${tag}-${index}`}>{tag}</span>)}
                    </span>
                  </button>
                  <div className="settings-card-actions">
                    {control(entry)}
                    {/* An installed entry can leave from here as well as from
                        its page; older cards already put their one destructive
                        action behind this menu. */}
                    {entry.installation.kind === "installed" ? (
                      <SkillRowMenu
                        canDelete
                        canEdit={false}
                        canExport={false}
                        deleteLabel={copy.detail.uninstall}
                        disabled={installing.has(entry.assetId)}
                        name={entry.name}
                        onAction={() => onUninstall(entry)}
                      />
                    ) : null}
                  </div>
                </div>
                <p className="skill-card-desc">{entry.description}</p>
                {failure === undefined ? null : (
                  <div className="skill-marketplace-failure" role="alert">
                    <small className="row-note is-error">{failure.message}</small>
                    {remedy(entry, failure)}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      {ordered.length > limit ? (
        <div className="skill-marketplace-more">
          <button
            className="secondary-button"
            onClick={() => setLimit((current) => current + PAGE_SIZE)}
            type="button"
          >
            {copy.loadMore}
          </button>
        </div>
      ) : null}
    </div>
  );
}
