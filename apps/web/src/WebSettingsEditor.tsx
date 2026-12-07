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

import type { FormEvent } from "react";

import {
  FREE_SEARCH_ORDER,
  JIUWENSWARM_FREE_ENGINES,
  PAID_SEARCH_ORDER,
  WEB_KEY_PROVIDERS,
  type FreeSearchEngine,
  type PaidSearchProvider,
  type UpdateWebSettingsRequest,
  type WebKeyProvider,
  type WebSettingsDetails,
} from "@sciencediscovery/schema";

import { useLocale } from "./i18n/index.js";

const ENGINE_LABELS: Record<FreeSearchEngine | PaidSearchProvider, string> = {
  bing: "Bing",
  brave: "Brave Search API",
  "brave-html": "Brave (free)",
  duckduckgo: "DuckDuckGo",
  exa: "Exa",
  deepseek: "DeepSeek",
  keenable: "Keenable",
  tavily: "Tavily",
};

const KEY_LABELS: Record<WebKeyProvider, string> = {
  deepseek: "DeepSeek", bocha: "Bocha", brave: "Brave", exa: "Exa", jina: "Jina", perplexity: "Perplexity", serper: "Serper", tavily: "Tavily",
};

/** Whose keys the page asks for: the built-in search's, or JiuwenSwarm's paid search in the order it tries them. */
const KEYS_BY_BACKEND: Record<"native" | "jiuwenswarm", readonly WebKeyProvider[]> = {
  native: ["jina", "tavily", "exa", "brave", "deepseek"],
  jiuwenswarm: ["bocha", "perplexity", "serper", "jina", "deepseek"],
};

export interface WebSettingsDraft {
  keys: Record<WebKeyProvider, string>;
  remove: ReadonlySet<string>;
  values: WebSettingsDetails;
}

export function createWebSettingsDraft(settings: WebSettingsDetails): WebSettingsDraft {
  return {
    keys: Object.fromEntries(WEB_KEY_PROVIDERS.map((provider) => [provider, ""])) as Record<WebKeyProvider, string>,
    remove: new Set(),
    values: settings,
  };
}

export function webSettingsRequest(draft: WebSettingsDraft): UpdateWebSettingsRequest {
  const providerApiKeys: UpdateWebSettingsRequest["providerApiKeys"] = {};
  for (const provider of WEB_KEY_PROVIDERS) {
    if (draft.remove.has(provider)) providerApiKeys[provider] = null;
    else if (draft.keys[provider].trim()) providerApiKeys[provider] = draft.keys[provider].trim();
  }
  return {
    deepseekEnabled: draft.values.deepseekEnabled,
    fetchCacheTtlSeconds: draft.values.fetchCacheTtlSeconds,
    fetchProvider: draft.values.fetchProvider,
    freeSearchEngines: draft.values.freeSearchEngines,
    paidSearchProviders: draft.values.paidSearchProviders,
    proxyPolicy: draft.values.proxyPolicy,
    searchCacheTtlSeconds: draft.values.searchCacheTtlSeconds,
    ...(Object.keys(providerApiKeys).length ? { providerApiKeys } : {}),
  };
}

export function WebSettingsEditor({
  draft,
  onChange,
  settings,
}: {
  draft: WebSettingsDraft;
  onChange: (draft: WebSettingsDraft) => void;
  settings: WebSettingsDetails;
}) {
  const { t } = useLocale();
  function submit(event: FormEvent): void {
    event.preventDefault();
  }

  const values = draft.values;
  // The Web matrix follows the implementation that answers Web calls; `backend` is the executor signal.
  const jiuwenswarm = (settings.webBackend ?? settings.backend) === "jiuwenswarm";
  const notUsed = jiuwenswarm ? t("webSettings.notOnJiuwenswarm") : "";
  function togglePaid(provider: PaidSearchProvider, enabled: boolean): void {
    const selected = new Set(values.paidSearchProviders);
    if (enabled) selected.add(provider);
    else selected.delete(provider);
    onChange({ ...draft, values: {
      ...values,
      paidSearchProviders: PAID_SEARCH_ORDER.filter((entry) => selected.has(entry)),
    } });
  }

  return <form className="model-editor" onSubmit={submit}>
    <div className="settings-detail-header">
      <span className="eyebrow">{t("settings.groups.web.label")}</span>
      <h3>{t("settings.groups.web.label")}</h3>
      <p>{t("webSettings.help")}</p>
    </div>
    {jiuwenswarm ? <div className="config-note">{t("webSettings.jiuwenswarmNote")}</div> : null}
    <fieldset className="settings-array">
      <legend>{t(jiuwenswarm ? "webSettings.deepseekSearch" : "webSettings.paidLegend")}</legend>
      <div className="settings-choices">
        {(jiuwenswarm ? ["deepseek"] as const : PAID_SEARCH_ORDER).map((provider) => {
          const saved = settings.providers.some((item) => item.provider === provider && item.hasApiKey);
          return <label key={provider}>
            <input
              checked={values.paidSearchProviders.includes(provider)}
              onChange={(event) => togglePaid(provider, event.target.checked)}
              type="checkbox"
            />
            <span>{ENGINE_LABELS[provider]} · {saved ? t("webSettings.keySaved") : t("webSettings.noKey")}</span>
          </label>;
        })}
      </div>
      <span className="settings-hint">{t(jiuwenswarm ? "webSettings.deepseekSwarmHint" : "webSettings.paidHint")}</span>
    </fieldset>
    <fieldset className="settings-array">
      <legend>{t("webSettings.freeLegend")}</legend>
      <div className="settings-choices">
        {FREE_SEARCH_ORDER.map((engine) => <label key={engine}>
          <input
            disabled={jiuwenswarm && !JIUWENSWARM_FREE_ENGINES.includes(engine)}
            checked={values.freeSearchEngines[engine]}
            onChange={(event) => onChange({ ...draft, values: {
              ...values,
              freeSearchEngines: { ...values.freeSearchEngines, [engine]: event.target.checked },
            } })}
            type="checkbox"
          />
          <span>{ENGINE_LABELS[engine]}{jiuwenswarm && !JIUWENSWARM_FREE_ENGINES.includes(engine) ? ` · ${notUsed}` : ""}</span>
        </label>)}
      </div>
      <span className="settings-hint">{t("webSettings.freeHint")}</span>
    </fieldset>
    <label><span>{t("webSettings.fetchProvider")}</span><select value={values.fetchProvider} onChange={(event) => onChange({ ...draft, values: { ...values, fetchProvider: event.target.value as typeof values.fetchProvider } })}>
      <option value="jina">{jiuwenswarm ? t("webSettings.swarmDefaultFetch") : t("webSettings.providerDefault", { provider: "Jina" })}</option>
      <option disabled={jiuwenswarm} value="tavily">Tavily</option>
      <option disabled={jiuwenswarm} value="exa">Exa</option>
      <option value="deepseek">DeepSeek</option>
    </select></label>
    <div className="config-note">{t("web.proxyMovedNote")}</div>
    <label><span>{t("webSettings.searchCache")}{jiuwenswarm ? ` · ${notUsed}` : ""}</span><input disabled={jiuwenswarm} min={0} max={2592000} type="number" value={values.searchCacheTtlSeconds} onChange={(event) => onChange({ ...draft, values: { ...values, searchCacheTtlSeconds: Number(event.target.value) } })} /></label>
    <label><span>{t("webSettings.fetchCache")}{jiuwenswarm ? ` · ${notUsed}` : ""}</span><input disabled={jiuwenswarm} min={0} max={2592000} type="number" value={values.fetchCacheTtlSeconds} onChange={(event) => onChange({ ...draft, values: { ...values, fetchCacheTtlSeconds: Number(event.target.value) } })} /></label>
    {jiuwenswarm ? <span className="settings-hint">{t("webSettings.jiuwenswarmPaidHint")}</span> : null}
    {KEYS_BY_BACKEND[jiuwenswarm ? "jiuwenswarm" : "native"].map((provider) => {
      const saved = settings.providers.some((item) => item.provider === provider && item.hasApiKey);
      return <div key={provider}>
        {provider === "deepseek" ? <label className="provider-token-optional"><input type="checkbox" checked={values.deepseekEnabled === true} onChange={(event) => onChange({ ...draft, values: { ...values, deepseekEnabled: event.target.checked } })} /><span>{t("webSettings.deepseekEnabled")}</span></label> : null}
        <label><span>{t("webSettings.providerApiKey", { provider: KEY_LABELS[provider] })}</span><input
          type="password"
          value={draft.keys[provider]}
          onChange={(event) => {
            onChange({
              ...draft,
              keys: { ...draft.keys, [provider]: event.target.value },
              remove: new Set([...draft.remove].filter((item) => item !== provider)),
            });
          }}
          placeholder={saved ? t("webSettings.keyPlaceholderSaved") : provider === "jina" || (jiuwenswarm && provider !== "deepseek") ? t("webSettings.keyPlaceholderOptional") : t("webSettings.keyPlaceholderRequired")}
        /></label>
        {saved ? <button className={draft.remove.has(provider) ? "credential-remove pending" : "credential-remove"} type="button" onClick={() => {
          const next = new Set(draft.remove);
          if (next.has(provider)) next.delete(provider);
          else next.add(provider);
          onChange({ ...draft, remove: next });
        }}>{draft.remove.has(provider) ? t("webSettings.removeKeyPending") : t("webSettings.removeKey")}</button> : null}
      </div>;
    })}
    <div className="config-note">{t("webSettings.keysNoteBefore")}<code>/web-refresh request</code>{t("webSettings.keysNoteMiddle")}<code>/web-usage</code>{t("webSettings.keysNoteEnd")}</div>
  </form>;
}
