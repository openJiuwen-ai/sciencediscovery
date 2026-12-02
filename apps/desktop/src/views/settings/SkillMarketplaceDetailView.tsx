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

import { ApiClient } from "../../api/client.js";
import { getSkillMarketplaceEntry } from "../../api/settings.js";
import type {
  SkillMarketplaceEntry,
  SkillMarketplaceEntryDetail,
  SkillMarketplaceInstallation,
} from "../../api/types.js";
import { formatBytes } from "../../app/format-bytes.js";
import { skillMark } from "../../app/slash.js";
import { useLoaded } from "../../app/use-loaded.js";
import { MarkdownProse } from "../../MarkdownProse.js";
import { getLanguage, TEXT } from "../../text.js";
import { LoadGate, Switch } from "./rows.js";
import { markTone } from "./skill-tone.js";
import { hubLabel, type MarketplaceInstallFailure } from "./skill-marketplace.js";

/** The public hub. The client is not told the configured hub's URL, so the
 *  link a reader can copy is the product's public one. */
const SKILL_HUB_PUBLIC_URL = "https://agentichub.sciencediscoveryai.com";

function hubHref(assetId: string): string {
  return `${SKILL_HUB_PUBLIC_URL}/skills/${assetId.split("/").map(encodeURIComponent).join("/")}`;
}

interface Props {
  assetId: string;
  client: ApiClient;
  enabled: boolean;
  installFailure?: MarketplaceInstallFailure;
  /** The live install state from the catalog; the detail's own answer is from
   *  the read that opened this page and does not move after an install. */
  installation?: SkillMarketplaceInstallation;
  installing: boolean;
  name: string;
  onInstall: (entry: SkillMarketplaceEntry) => void;
  onOpenInstalled: (skillId: string, name: string) => void;
  onRefreshCatalog: () => void;
  onToggle: (skillId: string, next: boolean) => void;
  onUninstall: (entry: SkillMarketplaceEntry, skillId: string) => void;
  pending: boolean;
  snapshotId?: string;
  switchesAvailable: boolean;
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="skill-detail-row">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

/**
 * 技能 › 技能广场 › one listing.
 *
 * The page asks two questions the card cannot: what the package actually does
 * (its SKILL.md) and whether the bytes about to be installed are the ones the
 * hub published (its digest). Installing stays a confirmed action here, as it
 * does on the card.
 */
export function SkillMarketplaceDetailView({
  assetId,
  client,
  enabled,
  installFailure,
  installation,
  installing,
  name,
  onInstall,
  onOpenInstalled,
  onRefreshCatalog,
  onToggle,
  onUninstall,
  pending,
  snapshotId,
  switchesAvailable,
}: Props) {
  const loaded = useLoaded(
    () => getSkillMarketplaceEntry(client, assetId, snapshotId),
    { client, key: `skill-marketplace:${assetId}` },
  );

  return (
    <LoadGate loaded={loaded}>
      {(detail) => {
        const entry: SkillMarketplaceEntryDetail = detail;
        const liveInstallation = installation ?? entry.installation;
        const language = getLanguage();
        const copy = TEXT.settings.skills.marketplace.detail;
        const packageFacts: Array<{ label: string; value: string }> = [];
        const addFact = (label: string, value: string | null | undefined) => {
          if (value !== null && value !== undefined && value !== "") packageFacts.push({ label, value });
        };
        addFact(
          copy.discipline,
          [hubLabel(entry.labels.domain, entry.category.domain, language), hubLabel(entry.labels.subdomain, entry.category.subdomain, language)]
            .filter((part) => part !== undefined)
            .join(" · "),
        );
        addFact(copy.type, hubLabel(entry.labels.type, entry.type, language));
        addFact(copy.hardware, hubLabel(entry.labels.hardware, entry.hardware, language));
        addFact(copy.author, entry.author);
        addFact(copy.source, entry.source);
        addFact(copy.version, entry.version);
        addFact(copy.packageSize, formatBytes(entry.download.size));

        const remedy = installFailure === undefined || installFailure.remedy === "none"
          ? null
          : (
            <button
              className="secondary-button skill-marketplace-remedy"
              onClick={() => {
                if (installFailure.remedy === "retry") onInstall(entry);
                else if (installFailure.remedy === "refresh") onRefreshCatalog();
                else if (installFailure.remedy === "installed") onOpenInstalled(
                  installFailure.skillId ?? entry.name,
                  installFailure.skillName ?? entry.name,
                );
              }}
              type="button"
            >
              {TEXT.settings.skills.marketplace.remedy[installFailure.remedy]}
            </button>
          );

        return (
          <div className="skill-detail-page skill-marketplace-detail">
            <header className="skill-detail-page-head">
              <span aria-hidden="true" className={`skill-detail-page-mark is-${markTone(entry.name)}`}>
                {skillMark(entry)}
              </span>
              <div className="skill-detail-identity">
                <h3>{name}</h3>
                <p className="skill-marketplace-detail-description">{entry.description}</p>
              </div>
              <div className="skill-detail-page-actions">
                {installing ? (
                  <button className="primary-button skill-marketplace-action" disabled type="button">
                    {TEXT.settings.skills.marketplace.installing}
                  </button>
                ) : liveInstallation.kind === "not-installed" ? (
                  <button className="primary-button skill-marketplace-action" onClick={() => onInstall(entry)} type="button">
                    {TEXT.settings.skills.marketplace.install}
                  </button>
                ) : liveInstallation.kind === "installed" ? (
                  <>
                    {liveInstallation.updateAvailable ? (
                      <button className="primary-button skill-marketplace-action" onClick={() => onInstall(entry)} type="button">
                        {TEXT.settings.skills.marketplace.update}
                      </button>
                    ) : null}
                    {switchesAvailable ? (
                      <span className="skill-detail-toggle">
                        <Switch
                          disabled={pending}
                          label={TEXT.settings.skills.marketplace.detail.toggle(entry.name)}
                          onChange={(next) => onToggle(liveInstallation.skillId, next)}
                          small
                          value={enabled}
                        />
                        <span>{enabled ? TEXT.settings.skills.on : TEXT.settings.skills.off}</span>
                      </span>
                    ) : null}
                    <button
                      className="secondary-button skill-marketplace-action"
                      disabled={pending}
                      onClick={() => onUninstall(entry, liveInstallation.skillId)}
                      type="button"
                    >
                      {copy.uninstall}
                    </button>
                  </>
                ) : liveInstallation.kind === "name-taken" ? (
                  <button
                    className="secondary-button skill-marketplace-action"
                    onClick={() => onOpenInstalled(liveInstallation.skillId, entry.name)}
                    type="button"
                  >
                    {TEXT.settings.skills.marketplace.remedy.installed}
                  </button>
                ) : (
                  <button className="secondary-button skill-marketplace-action" disabled title={copy.incompatibleHint} type="button">
                    {TEXT.settings.skills.marketplace.incompatible}
                  </button>
                )}
              </div>
            </header>

            {liveInstallation.kind === "name-taken" ? (
              <p className="row-note is-warn">{copy.nameTakenNote}</p>
            ) : null}
            {liveInstallation.kind === "incompatible" ? (
              <p className="row-note is-warn">{copy.incompatibleHint}</p>
            ) : null}
            {installFailure === undefined ? null : (
              <div className="skill-marketplace-failure" role="alert">
                <small className="row-note is-error">{installFailure.message}</small>
                {remedy}
              </div>
            )}

            <section className="skill-marketplace-meta">
              <div className="skill-detail-meta-card">
                {packageFacts.map((fact) => <Fact key={fact.label} label={fact.label} value={fact.value} />)}
              </div>
            </section>

            <article className="skill-detail-doc text skill-marketplace-doc">
              {entry.instructions.trim() === "" ? (
                <p className="skill-detail-description">{copy.noInstructions}</p>
              ) : (
                <MarkdownProse>{entry.instructions}</MarkdownProse>
              )}
            </article>

            <section className="skill-detail-facts skill-marketplace-provenance">
              <h4>{copy.sourceSection}</h4>
              <div className="skill-detail-meta-card">
                <Fact label={copy.hub} value={hubHref(entry.assetId)} />
                <Fact label={copy.version} value={entry.version} />
                <Fact label={copy.sha256} value={entry.download.sha256} />
              </div>
              <a
                className="secondary-button skill-marketplace-hub-link"
                href={hubHref(entry.assetId)}
                rel="noopener noreferrer"
                target="_blank"
              >
                {copy.viewInHub}
              </a>
            </section>
          </div>
        );
      }}
    </LoadGate>
  );
}
