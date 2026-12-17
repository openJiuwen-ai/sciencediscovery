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

import { FREE_SEARCH_ORDER, PAID_SEARCH_ORDER } from "@sciencediscovery/schema";
import { useState } from "react";
import type { ApiClient } from "../../api/client.js";
import { getWebSettings, updateWebSettings } from "../../api/settings.js";
import type {
  FreeSearchEngine,
  PaidSearchProvider,
  UpdateWebSettingsRequest,
  WebFetchProvider,
  WebKeyProvider,
} from "../../api/types.js";
import { useLoaded } from "../../app/use-loaded.js";
import type { ConfirmRequest } from "../../app/use-workspace.js";
import { TEXT } from "../../text.js";
import { SettingsModal } from "./SettingsModal.js";
import { Group, LoadGate, Row, Select, Switch, Tag } from "./rows.js";
import { SettingsNumber, useSettingsWrite, WriteStatus } from "./setting-controls.js";

/** The providers whose keys the JiuwenSwarm backend reads, in the order its paid search tries them. */
const SWARM_PROVIDERS: { id: WebKeyProvider; name: string }[] = [
  { id: "bocha", name: "Bocha" }, { id: "perplexity", name: "Perplexity" },
  { id: "serper", name: "Serper" }, { id: "jina", name: "Jina" },
  { id: "deepseek", name: "DeepSeek" },
];

const KEY_LABELS: Record<WebKeyProvider, string> = {
  bocha: "Bocha", brave: "Brave", deepseek: "DeepSeek", exa: "Exa", jina: "Jina",
  perplexity: "Perplexity", serper: "Serper", tavily: "Tavily",
};

const ENGINE_LABELS: Record<FreeSearchEngine | PaidSearchProvider, string> = {
  bing: "Bing", brave: "Brave", "brave-html": "Brave HTML", deepseek: "DeepSeek",
  duckduckgo: "DuckDuckGo", exa: "Exa", keenable: "Keenable", tavily: "Tavily",
};

/** Fetch is a single provider, not an aggregation. */
const NATIVE_FETCH_PROVIDERS: readonly WebFetchProvider[] = ["jina", "tavily", "exa", "deepseek"];
/** Readers that only work once a credential (and, for DeepSeek, the switch) is there. */
const keyedFetchProvider = (provider: WebFetchProvider): provider is Extract<WebFetchProvider, WebKeyProvider> => provider !== "jina";

export function WebSearchSettings({ client, onConfirm }: {
  client: ApiClient; onConfirm: (request: ConfirmRequest) => void;
}) {
  const loaded = useLoaded(() => getWebSettings(client));
  const write = useSettingsWrite();
  const [editing, setEditing] = useState<{ id: WebKeyProvider; name: string }>();
  const [key, setKey] = useState("");
  const text = TEXT.settings.system.migrated.web;
  const common = TEXT.settings.system.migrated.common;
  const save = (patch: UpdateWebSettingsRequest) => write.run(async () => {
    await updateWebSettings(client, patch);
    loaded.reload();
  });
  return <LoadGate loaded={loaded}>{settings => {
    // Which implementation answers Web calls decides the matrix; `backend` is the executor, and the two differ
    // when a JiuwenSwarm run keeps the product Web tools.
    const webBackend = settings.webBackend ?? settings.backend;
    const swarm = webBackend === "jiuwenswarm";
    const hyperbot = webBackend === "hyperbot";
    const disabled = write.busy || loaded.loading;
    const hasKey = (provider: WebKeyProvider) =>
      settings.providers.some(item => item.provider === provider && item.hasApiKey);
    /** A removed key cannot stay the reader: the fetch falls back to the keyless default. */
    const releasesReader = (provider: WebKeyProvider) =>
      (provider === "tavily" || provider === "exa" || provider === "deepseek") && settings.fetchProvider === provider;
    /** Removing DeepSeek's key also releases the switch and the reader that depended on it. */
    const removalPatch = (provider: WebKeyProvider): UpdateWebSettingsRequest => {
      if (hyperbot) return { providerApiKeys: { [provider]: null } };
      const reader = releasesReader(provider) ? { fetchProvider: "jina" as const } : {};
      if (provider !== "deepseek") return { providerApiKeys: { [provider]: null }, ...reader };
      return {
        providerApiKeys: { deepseek: null },
        deepseekEnabled: false,
        paidSearchProviders: settings.paidSearchProviders.filter(id => id !== "deepseek"),
        ...reader,
      };
    };
    /** Saving a DeepSeek key enables search on the JiuwenSwarm backend; the native matrix keeps its own switch. */
    const swarmCredentialPatch = (provider: WebKeyProvider, value: string | null | undefined): UpdateWebSettingsRequest => {
      const keys = value === undefined ? {} : { providerApiKeys: { [provider]: value } };
      if (provider !== "deepseek") return keys;
      const enabled = value !== null;
      return {
        ...keys,
        deepseekEnabled: enabled,
        paidSearchProviders: enabled
          ? [...settings.paidSearchProviders.filter(id => id !== "deepseek"), "deepseek"]
          : settings.paidSearchProviders.filter(id => id !== "deepseek"),
        // Saving a search credential must not activate a reader hidden behind the old master switch.
        ...(settings.fetchProvider === "deepseek" && (!enabled || !settings.deepseekEnabled) ? { fetchProvider: "jina" } : {}),
      };
    };
    const credentialButton = (provider: WebKeyProvider) => <>
      <Tag>{hasKey(provider) ? text.configured : text.missing}</Tag>
      <button className="secondary-button" type="button" disabled={disabled}
        aria-label={`${KEY_LABELS[provider]} · ${text.configure}`}
        onClick={() => { setKey(""); setEditing({ id: provider, name: KEY_LABELS[provider] }); }}>{text.configure}</button>
      {hasKey(provider) ? <button className="danger-button" type="button" disabled={disabled}
        aria-label={`${KEY_LABELS[provider]} · ${common.remove}`} onClick={() => onConfirm({
          title: text.removeTitle, body: hyperbot ? text.hyperbotRemoveBody : text.removeBody, eyebrow: KEY_LABELS[provider], accept: common.remove,
          onAccept: async () => { await save(removalPatch(provider)); },
        })}>{common.remove}</button> : null}
    </>;
    const swarmProviderRow = (provider: { id: WebKeyProvider; name: string }) => {
      const saved = hasKey(provider.id);
      const inactive = provider.id === "deepseek" && saved
        && (!settings.deepseekEnabled || !settings.paidSearchProviders.includes("deepseek"));
      return <Row key={provider.id} title={provider.name} hint={inactive ? text.reconfigureToEnable : undefined}>
        <div className="row-inline-control"><Tag>{inactive ? text.searchInactive : saved ? text.configured : text.missing}</Tag>
          <button className="secondary-button" type="button" disabled={disabled}
            onClick={() => { setKey(""); setEditing(provider); }}>{text.configure}</button>
          {saved ? <button className="danger-button" type="button" disabled={disabled}
            aria-label={`${provider.name} · ${common.remove}`} onClick={() => onConfirm({
              title: text.removeTitle,
              body: provider.id === "deepseek" && settings.fetchProvider === "deepseek" ? text.deepseekRemoveBody : text.removeBody,
              eyebrow: provider.name, accept: common.remove,
              onAccept: async () => { await save(removalPatch(provider.id)); },
            })}>{common.remove}</button> : null}
        </div>
      </Row>;
    };
    const nativePaidRow = (provider: PaidSearchProvider) => {
      const active = settings.paidSearchProviders.includes(provider);
      return <Row key={provider} title={KEY_LABELS[provider]}
        hint={provider === "deepseek" && hasKey("deepseek") && !settings.deepseekEnabled ? text.deepseekDisabled : undefined}>
        <div className="row-inline-control">
          <Switch label={KEY_LABELS[provider]} value={active} disabled={disabled} onChange={enabled => void save({
            paidSearchProviders: PAID_SEARCH_ORDER.filter(id => id === provider ? enabled : settings.paidSearchProviders.includes(id)),
          })} />
          {credentialButton(provider)}
        </div>
      </Row>;
    };
    const keyModal = editing ? <SettingsModal label={`${editing.name} · ${text.key}`}
      onClose={() => { setEditing(undefined); setKey(""); }}>
      <form className="settings-card-form" onSubmit={async event => {
        event.preventDefault();
        const value = key.trim();
        if (swarm) {
          if (!value && !(editing.id === "deepseek" && hasKey("deepseek"))) { setEditing(undefined); return; }
          if (await save(swarmCredentialPatch(editing.id, value || undefined))) { setKey(""); setEditing(undefined); }
          return;
        }
        // Native and Hyperbot save credentials independently of provider switches.
        if (!value) { setEditing(undefined); return; }
        if (await save({ providerApiKeys: { [editing.id]: value } })) { setKey(""); setEditing(undefined); }
      }}>
        <p className="settings-note">{hyperbot ? text.hyperbotKeyHint : swarm && editing.id === "deepseek" ? text.deepseekKeyHint : text.keyHint}</p>
        <Row title={text.key} tone="stack"><input aria-label={text.key} className="field-input" type="password"
          autoComplete="new-password" value={key} disabled={write.busy} onChange={event => setKey(event.target.value)} /></Row>
        <WriteStatus state={write} />
        <div className="settings-form-actions"><button className="secondary-button" type="button" disabled={write.busy}
          onClick={() => { setEditing(undefined); setKey(""); }}>{common.cancel}</button>
          <button className="primary-button" type="submit" disabled={disabled}>{common.save}</button></div>
      </form>
    </SettingsModal> : null;

    const freeSearchGroup = (engines: readonly FreeSearchEngine[], hint: string) => <Group className="is-row-panel" heading={text.free}>
      <p className="settings-note">{hint}</p>
      {engines.map(engine => <Row key={engine} title={ENGINE_LABELS[engine]}>
        <Switch label={ENGINE_LABELS[engine]} disabled={disabled} value={settings.freeSearchEngines[engine]}
          onChange={enabled => void save({ freeSearchEngines: { ...settings.freeSearchEngines, [engine]: enabled } })} />
      </Row>)}
    </Group>;

    if (hyperbot) return <>
      <Group className="is-row-panel" heading={text.hyperbotHeading}>
        <p className="settings-note">{settings.hyperbotSearchGateway ? text.hyperbotHelp : text.hyperbotGatewayRequired}</p>
        <Row title={KEY_LABELS.deepseek}><div className="row-inline-control">{credentialButton("deepseek")}</div></Row>
        <Row title={KEY_LABELS.jina}><div className="row-inline-control">{credentialButton("jina")}</div></Row>
      </Group>
      {freeSearchGroup(["duckduckgo", "bing"], text.hyperbotFreeHint)}
      <WriteStatus state={write} />
      <p className="settings-note">{text.activation}</p>
      {keyModal}
    </>;

    if (swarm) {
      const hasDeepseekKey = hasKey("deepseek");
      const fetchProvider = settings.deepseekEnabled && settings.fetchProvider === "deepseek" ? "deepseek" : "jina";
      return <>
        {freeSearchGroup(["duckduckgo", "bing"], text.freeHint)}
        <Group className="is-row-panel" heading={text.paid}><p className="settings-note">{text.paidHint}</p>{SWARM_PROVIDERS.map(provider => swarmProviderRow(provider))}</Group>
        <Group className="is-row-panel" heading={text.fetchHeading}>
          <Row hintVisible={!hasDeepseekKey} title={text.fetchProvider} hint={!hasDeepseekKey ? text.keyRequired : undefined}>
            <select className="field-select scale-select" aria-label={text.fetchProvider} value={fetchProvider} disabled={disabled}
              onChange={event => {
                const value = event.target.value;
                if (value === "jina") void save({ fetchProvider: "jina" });
                else if (value === "deepseek" && hasDeepseekKey) void save({
                  fetchProvider: "deepseek", deepseekEnabled: true,
                  paidSearchProviders: [...settings.paidSearchProviders.filter(id => id !== "deepseek"), "deepseek"],
                });
              }}>
              <option value="jina">{text.fetchDefault}</option>
              <option value="deepseek" disabled={!hasDeepseekKey}>DeepSeek</option>
            </select>
          </Row>
          {fetchProvider === "deepseek" ? <p className="settings-note">{text.fetchCost}</p> : null}
        </Group>
        <WriteStatus state={write} />
        <p className="settings-note">{text.activation}</p>
        {keyModal}
      </>;
    }

    /** A paid reader needs its key; DeepSeek also needs the master switch above. */
    const fetchAvailable = (provider: WebFetchProvider) => !keyedFetchProvider(provider)
      || (hasKey(provider) && (provider !== "deepseek" || settings.deepseekEnabled));
    const storedFetchAvailable = fetchAvailable(settings.fetchProvider);
    return <>
      {freeSearchGroup(FREE_SEARCH_ORDER, text.freeHint)}
      <Group className="is-row-panel" heading={text.paid}>
        <p className="settings-note">{text.paidNativeHint}</p>
        {PAID_SEARCH_ORDER.map(provider => nativePaidRow(provider))}
        <Row title={text.deepseekEnable} hint={text.deepseekEnableHint}>
          <Switch label={text.deepseekEnable} value={settings.deepseekEnabled} disabled={disabled}
            onChange={enabled => void save({
              deepseekEnabled: enabled,
              // The reader cannot outlive the switch it reads through.
              ...(!enabled && settings.fetchProvider === "deepseek" ? { fetchProvider: "jina" as const } : {}),
            })} />
        </Row>
      </Group>
      <Group className="is-row-panel" heading={text.fetchHeading}>
        <Row hintVisible={!storedFetchAvailable} title={text.fetchProvider}
          hint={storedFetchAvailable
            ? settings.fetchProvider === "deepseek" ? text.fetchCost : undefined
            : text.fetchUnavailable}>
          <Select label={text.fetchProvider} value={settings.fetchProvider} disabled={disabled}
            options={NATIVE_FETCH_PROVIDERS.map(id => ({
              value: id, label: id === "jina" ? text.fetchNativeDefault : KEY_LABELS[id], disabled: !fetchAvailable(id),
            }))}
            onChange={value => void save({ fetchProvider: value as WebFetchProvider })} />
        </Row>
        <Row title={KEY_LABELS.jina}><div className="row-inline-control">{credentialButton("jina")}</div></Row>
        <p className="settings-note">{text.fetchNativeHint}</p>
      </Group>
      <Group className="is-row-panel" heading={text.cacheHeading}>
        <p className="settings-note">{text.cacheHint}</p>
        <Row title={text.searchCache}><SettingsNumber label={text.searchCache} value={settings.searchCacheTtlSeconds}
          min={0} max={2_592_000} disabled={disabled} onCommit={value => void save({ searchCacheTtlSeconds: value })} /></Row>
        <Row title={text.fetchCache}><SettingsNumber label={text.fetchCache} value={settings.fetchCacheTtlSeconds}
          min={0} max={2_592_000} disabled={disabled} onCommit={value => void save({ fetchCacheTtlSeconds: value })} /></Row>
      </Group>
      <Group heading={text.proxyHeading}><p className="settings-note">{text.proxyMoved}</p></Group>
      <WriteStatus state={write} />
      <p className="settings-note">{text.nativeActivation}</p>
      {keyModal}
    </>;
  }}</LoadGate>;
}
