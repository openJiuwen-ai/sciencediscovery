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

import { allowedDomainMatches } from "@sciencediscovery/schema";
import { useState } from "react";

import type { ApiClient } from "../../api/client.js";
import { getGithubAccessSettings, getSandboxNetwork, updateGithubAccessSettings } from "../../api/settings.js";
import type { GithubAccessSettings as GithubAccessState, SandboxNetworkSettings } from "../../api/types.js";
import { useLoaded } from "../../app/use-loaded.js";
import type { ConfirmRequest, Toast } from "../../app/use-workspace.js";
import { TEXT } from "../../text.js";
import { SettingsModal } from "./SettingsModal.js";
import { Group, LoadGate, Row, Tag } from "./rows.js";

const GITHUB_API_HOST = "api.github.com";
const GITHUB_API_PORT = 443;

/**
 * Whether the sandbox network policy lets `gh` reach GitHub. The policy is a
 * separate setting (设置 › 沙箱网络) with its own allowlist rules, so the
 * question is answered with the same matcher enforcement uses: `open` always
 * reaches it; `none` never does; `domain-allowlist` only when an entry covers
 * `api.github.com` on 443 (a wildcard covers it, a `:8443` suffix does not).
 */
export function sandboxReachesGithubApi(network: SandboxNetworkSettings): boolean {
  if (network.mode === "open") return true;
  if (network.mode === "none") return false;
  return allowedDomainMatches(network.allowedDomains, GITHUB_API_HOST, GITHUB_API_PORT);
}

interface Props {
  client: ApiClient;
  onConfirm: (request: ConfirmRequest) => void;
  /** The hint under the row links to 设置 › 沙箱网络: the policy is edited
   *  there, not duplicated here. */
  onOpenSandboxNetwork?: () => void;
  toast: (message: string, tone?: Toast["tone"]) => void;
}

/**
 * 设置 › 连接 › GitHub 访问 (Issue #2460).
 *
 * Registers, replaces and removes the repository-scoped read-only GitHub token
 * that local Runner shell commands receive as `GH_TOKEN`. The token is
 * write-only from this page's point of view: the server returns only whether
 * one is stored and when it last changed, so the field starts empty every time
 * and the value never appears on screen after saving.
 *
 * Removing or replacing the token tears down every session's persistent
 * kernels on the server (they received the old value at launch), which is why
 * removal goes through the shared confirmation and says so.
 */
export function GithubAccessSettings({ client, onConfirm, onOpenSandboxNetwork, toast }: Props) {
  const loaded = useLoaded<GithubAccessState>(() => getGithubAccessSettings(client));
  const network = useLoaded<SandboxNetworkSettings>(() => getSandboxNetwork(client));
  const [editing, setEditing] = useState(false);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const t = TEXT.settings.githubAccess;
  const current = loaded.value;
  // An unreadable policy is not evidence of a block: the hint only appears when
  // the policy was actually read and would stop `gh` from reaching GitHub.
  const mode = current?.execution;
  const hostLogin = mode?.sandbox === "none" && mode.shellHome === "host";
  const hostNetwork = mode?.sandbox === "none" && mode.hostNetwork;
  const blocked = !hostNetwork && network.value !== undefined && !sandboxReachesGithubApi(network.value);

  async function save(next: string | null): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    setFailure(undefined);
    try {
      await updateGithubAccessSettings(client, { token: next });
      toast(next === null ? t.removed : t.saved, "info");
      loaded.reload();
      return true;
    } catch (error) {
      setFailure(error instanceof Error ? error.message : TEXT.settings.saveFailed);
      return false;
    } finally { setBusy(false); }
  }

  function openDialog() {
    setToken("");
    setFailure(undefined);
    setEditing(true);
  }

  function closeDialog() {
    if (busy) return;
    setEditing(false);
    setToken("");
    setFailure(undefined);
  }

  async function submit() {
    const value = token.trim();
    if (!value) {
      setFailure(t.emptyToken);
      return;
    }
    if (await save(value)) {
      setEditing(false);
      setToken("");
      setFailure(undefined);
    }
  }

  function remove() {
    onConfirm({
      accept: t.remove,
      body: t.removeBody,
      eyebrow: t.eyebrow,
      title: t.removeTitle,
      onAccept: async () => { await save(null); },
    });
  }

  return <>
    <LoadGate loaded={loaded}>{settings => <Group className="is-row-panel" heading={t.heading}>
      <p className="settings-note">{hostLogin ? t.hostLogin : t.description}</p>
      {hostNetwork && <p className="settings-note">{t.hostNetwork}</p>}
      <Row title={t.rowTitle}>
        <div className="row-inline-control">
          <Tag tone={settings.tokenConfigured && !settings.tokenUnreadable ? "ok" : "warn"}>
            {settings.tokenUnreadable ? t.statusUnreadable : settings.tokenConfigured ? t.statusConfigured : t.statusUnconfigured}
          </Tag>
          <button className="secondary-button" type="button" disabled={busy}
            onClick={openDialog}>{settings.tokenConfigured ? t.replace : t.configure}</button>
          {settings.tokenConfigured ? <button className="danger-button" type="button" disabled={busy}
            onClick={remove}>{t.remove}</button> : null}
        </div>
      </Row>
      {settings.updatedAt ? <p className="settings-note">{`${t.updatedPrefix}${settings.updatedAt}`}</p> : null}
      {blocked ? <p className="row-note is-warn" role="status">{t.networkHint}
        {" "}<button className="link-button" type="button"
          onClick={() => onOpenSandboxNetwork?.()}>{t.openNetwork}</button></p> : null}
      {failure && !editing ? <p className="row-note is-error" role="alert">{failure}</p> : null}
    </Group>}</LoadGate>
    {editing ? <SettingsModal label={t.dialogTitle} closeDisabled={busy} onClose={closeDialog}>
      <form className="settings-card-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <p className="settings-note">{t.dialogHint}</p>
        <Row title={t.tokenLabel} tone="stack">
          <input aria-label={t.tokenLabel} autoComplete="new-password" className="field-input" disabled={busy}
            onChange={event => setToken(event.target.value)} placeholder={t.tokenPlaceholder} type="password" value={token} />
        </Row>
        {failure ? <p className="row-note is-error" role="alert">{failure}</p> : null}
        <div className="settings-form-actions">
          <button className="secondary-button" type="button" disabled={busy} onClick={closeDialog}>{t.cancel}</button>
          <button className="primary-button" type="submit" disabled={busy}>{t.save}</button>
        </div>
      </form>
    </SettingsModal> : null}
  </>;
}
