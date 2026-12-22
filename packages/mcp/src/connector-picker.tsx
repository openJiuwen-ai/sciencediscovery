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

import React, { useEffect, useRef, useState } from "react";
import type { ConnectorId, ConnectorManifest, McpSourceStatus } from "@sciencediscovery/schema";
import type { ReactNode } from "react";
type Translate=(key:"connectors.title"|"connectors.summary"|"connectors.providerPolicy"|"connectors.enabled"|"connectors.note"|"connectors.specialistReplaces"|"connectors.specialistReplacement"|"connectors.groupBuiltin"|"connectors.groupWeb"|"connectors.groupCustom"|"connectors.catalogUnavailable"|"connectors.catalogDegraded"|"connectors.catalogEmpty"|"connectors.catalogUnknown"|"connectors.omittedTools"|"connectors.unknownTools"|"connectors.specialist"|"connectors.reload"|"connectors.refreshing"|"connectors.refreshFailed"|"connectors.lastOutage"|"connectors.status.misconfigured"|"connectors.status.waiting",variables?:Record<string,string|number>)=>string;

export function connectorName(id: ConnectorId): string {
  return ({
    arxiv: "arXiv",
    biorxiv: "bioRxiv",
    chembl: "ChEMBL",
    clinvar: "ClinVar",
    ensembl: "Ensembl",
    "europe-pmc": "Europe PMC",
    geo: "GEO",
    medrxiv: "medRxiv",
    pdb: "PDB",
    pubmed: "PubMed",
    reactome: "Reactome",
    uniprot: "UniProt",
    web: "Web",
  })[id] ?? id;
}

export type ConnectorGroupLabel = "connectors.groupBuiltin" | "connectors.groupWeb" | "connectors.groupCustom";
/** How the bound Specialist relates to the Session's own connector selection. */
export type ConnectorAccessMode = "all" | "specific";

/** Data sources, Web access and custom MCP servers: one list, shown in the same groups wherever it is checked. */
export function groupConnectors(connectors: readonly ConnectorManifest[]): Array<{ label: ConnectorGroupLabel; items: ConnectorManifest[] }> {
  const groups: Array<{ label: ConnectorGroupLabel; items: ConnectorManifest[] }> = [
    { label: "connectors.groupBuiltin", items: connectors.filter((connector) => !connector.id.startsWith("custom-") && connector.id !== "web") },
    { label: "connectors.groupWeb", items: connectors.filter((connector) => connector.id === "web") },
    { label: "connectors.groupCustom", items: connectors.filter((connector) => connector.id.startsWith("custom-")) },
  ];
  return groups.filter((group) => group.items.length);
}

export function ConnectorPicker({
  t, icons,
  connectors,
  defaultOpen = false,
  disabled = false,
  enabledIds,
  onToggle,
  sourceStatuses = {},
  specialistIds = [],
  specialistAccess = "all",
  onOpen, onReload, refreshing = false, refreshError,
}: {
  t: Translate; icons:{database:ReactNode;external:ReactNode};
  connectors: ConnectorManifest[];
  defaultOpen?: boolean;
  disabled?: boolean;
  enabledIds: readonly string[];
  onToggle: (connectorId: ConnectorId) => void;
  /** Catalog readiness is separate from session selection.  Keep an enabled
   * source selectable, but make a connector with no injectable tools visible. */
  sourceStatuses?: Readonly<Record<string, McpSourceStatus>>;
  specialistIds?: readonly string[];
  /** `specific` replaces the Session's selection with `specialistIds`, so the
   * Session's own rows are shown but neither applied nor togglable here; the
   * count then matches what the next run actually uses. `all` keeps the
   * additive union of both selections. */
  specialistAccess?: ConnectorAccessMode;
  onOpen?: () => void;
  onReload?: () => void;
  refreshing?: boolean;
  refreshError?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  useEffect(() => { if (open) onOpen?.(); }, [open, onOpen]);
  const replacesSession = specialistAccess === "specific";
  const effectiveIds = new Set(replacesSession ? [...specialistIds] : [...enabledIds, ...specialistIds]);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const documentRef = (globalThis as unknown as { document: {
      addEventListener(type: string, listener: (event: unknown) => void): void;
      removeEventListener(type: string, listener: (event: unknown) => void): void;
    } }).document;
    const onPointerDown = (event: unknown) => {
      const target = (event as { target?: unknown }).target;
      if (rootRef.current && target && !((rootRef.current as unknown as { contains(value: unknown): boolean }).contains(target))) setOpen(false);
    };
    const onKeyDown = (event: unknown) => {
      if ((event as { key?: string }).key === "Escape") setOpen(false);
    };
    documentRef.addEventListener("pointerdown", onPointerDown);
    documentRef.addEventListener("keydown", onKeyDown);
    return () => {
      documentRef.removeEventListener("pointerdown", onPointerDown);
      documentRef.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const enabledCount = connectors.filter((connector) => effectiveIds.has(connector.id)).length;
  const summary = `${t("connectors.title")}: ${t("connectors.summary", { enabled: enabledCount, total: connectors.length })}`;
  const groups = groupConnectors(connectors);
  return <div className="connector-picker" ref={rootRef}>
    <button
      aria-expanded={open}
      aria-haspopup="dialog"
      aria-label={summary}
      className={enabledCount ? "connector-picker-trigger has-enabled" : "connector-picker-trigger"}
      onClick={() => setOpen((current) => !current)}
      title={summary}
      type="button"
    >
      {icons.database}
      <span className="connector-picker-count">{enabledCount}</span>
    </button>
    {open ? <div aria-label={t("connectors.title")} className="connector-picker-popover" role="dialog">
      <div className="connector-picker-heading"><strong>{t("connectors.title")}</strong><span>{t("connectors.enabled", { enabled: enabledCount, total: connectors.length })}</span></div>
      {replacesSession ? <p className="connector-picker-replaces" role="note">{t("connectors.specialistReplacement")}</p> : null}
      {groups.map((group) => <div key={group.label} className="connector-picker-group">
        <small className="connector-picker-group-label">{t(group.label)}</small>
        <ul>
          {group.items.map((connector) => {
            const name = connector.displayName ?? connectorName(connector.id);
            const policyLabel = t("connectors.providerPolicy", { name });
            const status = sourceStatuses[connector.id];
            const inherited = specialistIds.includes(connector.id);
            // Under `specific` access the Session's own selection is saved but
            // not applied, so it is shown as such instead of as checked.
            const notApplied = replacesSession && !inherited && enabledIds.includes(connector.id);
            const selected = effectiveIds.has(connector.id);
            const unavailable = connector.id !== "web" && (status?.status === "misconfigured" || status?.status === "waiting"
              || (selected && (!status || status.status !== "ready" || !status.availableTools.length)));
            // A source that cannot be used is disabled until it is usable; an
            // unknown status is "not known yet", not a refusal. This is a rule
            // over statuses, so another source can rely on it too (review F6).
            const blocked = !!status && (status.status === "misconfigured" || status.status === "unavailable" || status.status === "waiting"
              || status.status === "disabled" || (status.status === "ready" && !status.availableTools.length));
            return <li key={connector.id}>
              <label>
                <input
                  checked={selected}
                  disabled={disabled || inherited || replacesSession || (!selected && blocked)}
                  onChange={() => onToggle(connector.id)}
                  type="checkbox"
                />
                <span><strong>{name}</strong><small>{connector.publisher}</small>
                  {inherited ? <small>{t("connectors.specialist")}</small> : null}
                  {notApplied ? <small className="connector-picker-not-applied">{t("connectors.specialistReplaces")}</small> : null}
                  {unavailable ? <small className="connector-picker-status" role="status">
                    {!status ? t("connectors.catalogUnknown") : status.status === "ready" ? t("connectors.catalogEmpty") : status.status === "misconfigured" ? `${t("connectors.status.misconfigured")}: ${status.error ?? ""}` : status.status === "waiting" ? t("connectors.status.waiting") : t(status.status === "degraded" ? "connectors.catalogDegraded" : "connectors.catalogUnavailable", { error: status.error ?? "" })}
                    {status && status.status !== "ready" && status.status !== "waiting" ? <> {status.missingTools.length ? t("connectors.omittedTools", { tools: status.missingTools.join(", ") }) : t("connectors.unknownTools")}</> : null}
                  </small> : null}
                  {/* Readiness kept reporting `ready` after every call to a dead
                      provider had failed, because the catalog only compares
                      schemas (#1081). The label is advisory: it never changes
                      the selection or the readiness gate above. */}
                  {status?.lastOutage ? <small className="connector-picker-outage" role="status"
                    title={status.lastOutage.detail ?? undefined}>
                    {t("connectors.lastOutage", { at: new Date(status.lastOutage.at).toLocaleString(), code: status.lastOutage.code })}
                  </small> : null}
                </span>
              </label>
              {connector.termsUrl && (connector.id !== "llm-wiki" || status?.status === "ready") ? <a
                aria-label={policyLabel}
                href={connector.termsUrl}
                rel="noreferrer"
                target="_blank"
                title={policyLabel}
              >{icons.external}</a> : null}
            </li>;
          })}
        </ul>
      </div>)}
      {refreshError ? <p role="alert">{t("connectors.refreshFailed", { error: refreshError })}</p> : null}
      {onReload ? <button type="button" disabled={refreshing} onClick={onReload}>{t(refreshing ? "connectors.refreshing" : "connectors.reload")}</button> : null}
      <p className="connector-picker-note">{t("connectors.note")}</p>
    </div> : null}
  </div>;
}
