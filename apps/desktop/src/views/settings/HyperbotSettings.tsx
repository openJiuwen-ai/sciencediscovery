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

import type { ApiClient } from "../../api/client.js";
import { getHyperbotConnection, updateHyperbotConnection, type HyperbotConnectionPatch, type HyperbotConnectionStatus } from "../../api/hyperbot.js";
import { useLoaded } from "../../app/use-loaded.js";
import { TEXT } from "../../text.js";
import { Group, LoadGate, Row, Switch, Tag } from "./rows.js";
import { useSettingsWrite, WriteStatus } from "./setting-controls.js";
import { hyperbotMissingSummary, hyperbotSourceLabel } from "./hyperbot-copy.js";

interface Draft {
  botId: string;
  catalogId: string;
  catalogVersion: string;
  gatewayToken: string;
  clearToken: boolean;
  clearGatewayToken: boolean;
  model: string;
  modelRoute: string;
  token: string;
  unlimitedModelTurns: boolean;
  url: string;
}

function draftFrom(status: HyperbotConnectionStatus): Draft {
  return {
    url: status.url ?? "",
    token: "",
    modelRoute: status.modelRoute ?? "",
    model: status.model ?? "",
    gatewayToken: "",
    clearToken: false,
    clearGatewayToken: false,
    botId: status.botId ?? "",
    catalogId: status.toolCatalog?.id ?? "",
    catalogVersion: status.toolCatalog?.version ?? "",
    unlimitedModelTurns: status.unlimitedModelTurns === true,
  };
}

function patchFrom(draft: Draft, previous: HyperbotConnectionStatus, incompleteCatalog: string): HyperbotConnectionPatch {
  const value = (text: string) => text.trim() || null;
  const catalogId = draft.catalogId.trim();
  const catalogVersion = draft.catalogVersion.trim();
  // A partial pair cannot be sent as an object (the API rejects it) and must
  // not become null either, because that silently deletes the saved catalog.
  if (Boolean(catalogId) !== Boolean(catalogVersion)) throw new Error(incompleteCatalog);
  const patch: HyperbotConnectionPatch = {
    url: value(draft.url),
    modelRoute: value(draft.modelRoute),
    model: value(draft.model),
    botId: draft.botId.trim() || null,
    toolCatalog: catalogId && catalogVersion ? { id: catalogId, version: catalogVersion } : null,
    unlimitedModelTurns: draft.unlimitedModelTurns,
  };
  // Only an explicit removal may erase a stored secret.
  if (draft.token.trim()) patch.token = draft.token.trim();
  if (draft.gatewayToken.trim()) patch.gatewayToken = draft.gatewayToken.trim();
  if (draft.clearToken || (!previous.hasToken && !draft.token.trim())) patch.token = null;
  if (draft.clearGatewayToken || (!previous.hasGatewayToken && !draft.gatewayToken.trim())) patch.gatewayToken = null;
  return patch;
}

/**
 * 设置 › Hyperbot 连接.
 *
 * The Windows and Linux Hyperbot packages connect to a Hyperbot service the
 * user deploys. This page is where those settings are entered; the server
 * writes them to the data directory and the next message picks them up without
 * restarting the stack. It is shown for every backend but only writes when the
 * Hyperbot executor is selected, so a reader on another build sees why the page
 * is empty instead of a form whose save would be refused (#2173).
 */
export function HyperbotSettings({ client }: { client: ApiClient }) {
  const loaded = useLoaded(() => getHyperbotConnection(client));
  const write = useSettingsWrite();
  const [draft, setDraft] = useState<Draft>();
  const text = TEXT.settings.system.hyperbot;
  useEffect(() => {
    if (loaded.value && !loaded.value.managed) setDraft(draftFrom(loaded.value));
  }, [loaded.value]);
  return <LoadGate loaded={loaded}>{status => {
    if (!status.enabled) return <Group><p className="settings-note">{text.unsupported}</p></Group>;
    const source = hyperbotSourceLabel(status.source);
    const connectionStatus = (
        <Group heading={text.heading}>
          <p className="settings-note">{status.managed ? text.managed : text.intro}</p>
          <Row title={text.heading} tone="status">
            <Tag tone={status.error ? "warn" : status.configured ? "ok" : undefined}>
              {status.error ? text.statusError : status.configured ? text.statusConnected : text.statusMissing}
            </Tag>
          </Row>
          {source && !status.managed ? <p className="settings-note">{text.source(source)}</p> : null}
          {status.missing.length ? <p className="settings-note is-error">{hyperbotMissingSummary(status.missing)}</p> : null}
          {status.error ? <p className="settings-note is-error" role="alert">{status.error}</p> : null}
        </Group>
    );
    if (status.managed) return connectionStatus;
    if (!draft) return <Group><p className="settings-note">{TEXT.settings.system.migrated.common.working}</p></Group>;
    const disabled = write.busy || loaded.loading;
    const update = (patch: Partial<Draft>) => setDraft(current => current ? { ...current, ...patch } : current);
    const save = () => write.run(async () => {
      const saved = await updateHyperbotConnection(client, patchFrom(draft, status, text.toolCatalogIncomplete));
      setDraft(draftFrom(saved));
      loaded.reload();
    });
    return <>
      {connectionStatus}
      <Group heading={text.heading}>
        <Row title={text.url} hint={text.urlHint} tone="stack">
          <input aria-label={text.url} className="field-input" disabled={disabled} spellCheck={false}
            value={draft.url} onChange={event => update({ url: event.target.value })} />
        </Row>
        <Row title={text.token} hint={draft.token ? text.tokenHint : status.hasToken ? `${text.tokenHint} ${text.tokenStored}` : `${text.tokenHint} ${text.tokenAbsent}`} tone="stack">
          <input aria-label={text.token} autoComplete="new-password" className="field-input" disabled={disabled}
            placeholder={status.hasToken ? text.tokenStored : text.tokenAbsent} type="password"
            value={draft.token} onChange={event => update({ token: event.target.value, clearToken: false })} />
          {status.hasToken && <label><input type="checkbox" disabled={disabled} checked={draft.clearToken}
            onChange={event => update({ token: "", clearToken: event.target.checked })} /> {text.clearToken}</label>}
        </Row>
        <Row title={text.modelRoute} hint={text.modelRouteHint} tone="stack">
          <input aria-label={text.modelRoute} className="field-input" disabled={disabled} spellCheck={false}
            value={draft.modelRoute} onChange={event => update({ modelRoute: event.target.value })} />
        </Row>
        <Row title={text.model} hint={text.modelHint} tone="stack">
          <input aria-label={text.model} className="field-input" disabled={disabled} spellCheck={false}
            value={draft.model} onChange={event => update({ model: event.target.value })} />
        </Row>
      </Group>
      <Group heading={text.advanced}>
        <Row title={text.gatewayToken} hint={text.gatewayTokenHint} tone="stack">
          <input aria-label={text.gatewayToken} autoComplete="new-password" className="field-input" disabled={disabled}
            placeholder={status.hasGatewayToken ? text.gatewayTokenStored : text.tokenAbsent} type="password"
            value={draft.gatewayToken} onChange={event => update({ gatewayToken: event.target.value, clearGatewayToken: false })} />
          {status.hasGatewayToken && <label><input type="checkbox" disabled={disabled} checked={draft.clearGatewayToken}
            onChange={event => update({ gatewayToken: "", clearGatewayToken: event.target.checked })} /> {text.clearGatewayToken}</label>}
        </Row>
        <Row title={text.botId} hint={text.botIdHint} tone="stack">
          <input aria-label={text.botId} className="field-input" disabled={disabled} spellCheck={false}
            value={draft.botId} onChange={event => update({ botId: event.target.value })} />
        </Row>
        <Row title={text.toolCatalog} hint={text.toolCatalogHint} tone="stack">
          <div className="row-inline-control">
            <input aria-label={text.toolCatalogId} className="field-input" disabled={disabled} placeholder={text.toolCatalogId}
              value={draft.catalogId} onChange={event => update({ catalogId: event.target.value })} />
            <input aria-label={text.toolCatalogVersion} className="field-input" disabled={disabled} placeholder={text.toolCatalogVersion}
              value={draft.catalogVersion} onChange={event => update({ catalogVersion: event.target.value })} />
          </div>
        </Row>
        <Row title={text.unlimitedModelTurns}>
          <Switch disabled={disabled} label={text.unlimitedModelTurns} value={draft.unlimitedModelTurns}
            onChange={value => update({ unlimitedModelTurns: value })} />
        </Row>
      </Group>
      <div className="settings-form-actions">
        <button className="primary-button" disabled={disabled} onClick={() => void save()} type="button">{text.save}</button>
      </div>
      <WriteStatus state={write} pendingLabel={TEXT.settings.system.saving} successLabel={text.saved} />
    </>;
  }}</LoadGate>;
}
