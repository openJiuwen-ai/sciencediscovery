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

import { useState } from "react";

import type { ApiClient } from "../api/client.js";
import { updateHyperbotConnection, type HyperbotConnectionPatch, type HyperbotConnectionStatus } from "../api/hyperbot.js";
import { TEXT } from "../text.js";
import { hyperbotMissingLabels } from "./settings/hyperbot-copy.js";

interface Props {
  client: ApiClient;
  /** Re-read health and settings after a save or a dismissal. */
  onConfigured: () => void;
  /** Open 设置 › Hyperbot 连接 instead of filling the form here. */
  onOpenSettings: () => void;
  /** "Configure later": keep the workspace reachable. */
  onSkip: () => void;
  status: { error?: string; missing: string[] };
}

/**
 * The first-run guide for a Hyperbot build without a connection.
 *
 * The packaged Windows/Linux Hyperbot build used to stop at "the backend exited
 * (code 1)" with only a retry button. The stack now stays up, and this screen
 * says what the product needs: the same connection fields as the settings page,
 * which one is still missing, and a way forward that does not trap the reader
 * (#2173). Saving here writes the data-directory file the stack reads.
 */
export function HyperbotSetupScreen({ client, onConfigured, onOpenSettings, onSkip, status }: Props) {
  const text = TEXT.boot;
  const [values, setValues] = useState({ url: "", token: "", modelRoute: "", model: "", gatewayToken: "" });
  const [missing, setMissing] = useState(status.missing);
  const [error, setError] = useState(status.error);
  const [busy, setBusy] = useState(false);
  const disabled = busy;
  const update = (patch: Partial<typeof values>) => setValues(current => ({ ...current, ...patch }));
  const save = async () => {
    const patch: HyperbotConnectionPatch = {
      url: values.url.trim() || undefined,
      modelRoute: values.modelRoute.trim() || undefined,
      model: values.model.trim() || undefined,
      token: values.token.trim() || undefined,
      gatewayToken: values.gatewayToken.trim() || undefined,
    };
    setBusy(true);
    setError(undefined);
    try {
      const saved: HyperbotConnectionStatus = await updateHyperbotConnection(client, patch);
      setMissing(saved.missing);
      if (saved.configured) onConfigured();
      else setError(undefined);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : text.hyperbotSaveFailed);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="boot-page">
      <div className="boot-card is-wide">
        <div className="boot-mark" aria-hidden="true">⬡</div>
        <h1 className="boot-title">{text.hyperbotTitle}</h1>
        <p className="boot-body">{text.hyperbotBody}</p>
        {missing.length ? <p className="boot-hint" role="status">{text.hyperbotMissing(hyperbotMissingLabels(missing).join(", "))}</p> : null}
        {error ? <p className="boot-hint is-error" role="alert">{error}</p> : null}
        <form className="boot-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <label className="field">
            <span className="field-label">{TEXT.settings.system.hyperbot.url}</span>
            <input aria-label={TEXT.settings.system.hyperbot.url} className="field-input" disabled={disabled}
              onChange={event => update({ url: event.target.value })} spellCheck={false} value={values.url} />
          </label>
          <label className="field">
            <span className="field-label">{TEXT.settings.system.hyperbot.token}</span>
            <input aria-label={TEXT.settings.system.hyperbot.token} autoComplete="new-password" className="field-input"
              disabled={disabled} onChange={event => update({ token: event.target.value })} type="password" value={values.token} />
          </label>
          <label className="field">
            <span className="field-label">{TEXT.settings.system.hyperbot.modelRoute}</span>
            <input aria-label={TEXT.settings.system.hyperbot.modelRoute} className="field-input" disabled={disabled}
              onChange={event => update({ modelRoute: event.target.value })} spellCheck={false} value={values.modelRoute} />
          </label>
          <label className="field">
            <span className="field-label">{TEXT.settings.system.hyperbot.model}</span>
            <input aria-label={TEXT.settings.system.hyperbot.model} className="field-input" disabled={disabled}
              onChange={event => update({ model: event.target.value })} spellCheck={false} value={values.model} />
          </label>
          <label className="field">
            <span className="field-label">{TEXT.settings.system.hyperbot.gatewayToken}</span>
            <input aria-label={TEXT.settings.system.hyperbot.gatewayToken} autoComplete="new-password" className="field-input"
              disabled={disabled} onChange={event => update({ gatewayToken: event.target.value })} type="password"
              value={values.gatewayToken} />
          </label>
          <div className="boot-actions">
            <button className="primary-button" disabled={disabled} type="submit">{text.hyperbotSave}</button>
            <button className="secondary-button" disabled={disabled} onClick={onSkip} type="button">{text.hyperbotLater}</button>
            <button className="link-button" disabled={disabled} onClick={onOpenSettings} type="button">{text.hyperbotOpenSettings}</button>
          </div>
        </form>
      </div>
    </div>
  );
}
