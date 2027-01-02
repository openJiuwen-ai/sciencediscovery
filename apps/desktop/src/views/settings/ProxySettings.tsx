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

import React, { useState } from "react";
import type { ApiClient } from "../../api/client.js";
import {
  createProxyServer, deleteProxyServer, getMcpProxyPolicies, getProxySettings, getWebSettings,
  listMcpSources, testProxyConnectivity, updateMcpProxyPolicies, updateProxyServer, updateProxySettings, updateWebSettings,
} from "../../api/settings.js";
import type { CreateProxyServerRequest, ProxyPolicy, ProxyServer, ProxySettingsDetails, ResolvedProxy } from "../../api/types.js";
import { useLoaded } from "../../app/use-loaded.js";
import type { ConfirmRequest } from "../../app/use-workspace.js";
import { TEXT } from "../../text.js";
import { ListSelect } from "./ListSelect.js";
import { SettingsModal } from "./SettingsModal.js";
import { Group, LoadGate, Row, Select } from "./rows.js";
import { useSettingsWrite, WriteStatus } from "./setting-controls.js";

function kindLabel(kind: ProxyServer["kind"]) {
  const text = TEXT.settings.system.proxies;
  return kind === "custom_url" ? text.kindCustom : kind === "environment" ? text.kindEnvironment : text.kindSystem;
}

/** The seeded route that reads the desktop process's proxy environment
 *  variables. Its id and seeded name mirror `environmentProxyServer()` in
 *  services/api/src/store/catalog.ts; they stay local here because importing
 *  that value would pull the schema barrel into the desktop bundle. */
const ENVIRONMENT_PROXY_SERVER_ID = "environment";
const ENVIRONMENT_PROXY_SEED_NAME = "Environment variables";

/** The seeded record stays editable, so its localized name is only a display
 *  default: once the stored kind or name differs from what the API seeds, that
 *  value is the user's choice and is shown as stored. */
function isSeededEnvironmentProxy(server: ProxyServer): boolean {
  return server.id === ENVIRONMENT_PROXY_SERVER_ID
    && server.kind === "environment"
    && server.name === ENVIRONMENT_PROXY_SEED_NAME;
}

function serverName(server: ProxyServer, text: typeof TEXT.settings.system.proxies): string {
  return isSeededEnvironmentProxy(server) ? text.environmentName : server.name;
}

/** The address a row shows: the origin the route points at, never the stored
 *  userinfo. `ProxyServer.url` is the complete normalized URL and may carry
 *  `user:password@`; painting it verbatim would print credentials on screen
 *  (issue #2425 review F14). */
function displayProxyUrl(raw: string): { url: string; hasCredentials: boolean } {
  try {
    const parsed = new URL(raw);
    return {
      url: `${parsed.protocol}//${parsed.host}`,
      hasCredentials: parsed.username !== "" || parsed.password !== "",
    };
  } catch {
    const redacted = raw.replace(/\/\/[^/@]*@/u, "//");
    return { url: redacted, hasCredentials: redacted !== raw };
  }
}

/** `name · kind`. Only the seeded route's localized name is its own kind, so
 *  only there is the repeated caption dropped; a user-created route whose name
 *  happens to match its kind keeps it. */
function serverLabel(server: ProxyServer, text: typeof TEXT.settings.system.proxies): string {
  const name = serverName(server, text);
  const kind = kindLabel(server.kind);
  return isSeededEnvironmentProxy(server) && name === kind ? name : `${name} · ${kind}`;
}

function PolicySelect({ settings, value, disabled, label, inherit = true, onChange }: {
  settings: ProxySettingsDetails; value: ProxyPolicy; disabled: boolean; label: string; inherit?: boolean;
  onChange: (policy: ProxyPolicy) => void;
}) {
  const text = TEXT.settings.system.proxies;
  // The design's list puts the built-in routes (system, environment) before the
  // ones the reader created, and marks the built-ins (issue #2425, PD-T1/PX-V3).
  // The order inside each group stays the server list's own.
  const ordered = [...settings.servers].sort((left, right) =>
    Number(left.kind === "custom_url") - Number(right.kind === "custom_url"));
  const options: { value: ProxyPolicy; label: string; badge?: string }[] = [
    ...(inherit ? [{ value: "inherit" as const, label: text.inherit }] : []),
    { value: "none", label: text.none },
    ...ordered.map(server => ({
      value: `proxy:${server.id}` as const,
      label: serverLabel(server, text),
      ...(server.kind === "custom_url" ? {} : { badge: text.builtIn }),
    })),
  ];
  return <ListSelect caption={false} label={label} value={value} disabled={disabled} choices={options}
    onChange={next => { const option = options.find(item => item.value === next); if (option) onChange(option.value); }} />;
}

/** Where one route's own connection test stands. The four states the design
 *  names, and only those: untested is the absence of an entry (issue #2425). */
type RowTest = { state: "testing" } | { state: "ok"; elapsedMs: number } | { state: "failed"; detail?: string };

/** The proxy a route stands for, or `undefined` for a route with none of its own
 *  to test: the seeded system route reads the host's own configuration. */
function proxyFor(server: ProxyServer, noProxy: string): ResolvedProxy | undefined {
  if (server.kind === "environment") return { mode: "environment", noProxy };
  if (server.kind === "custom_url" && server.url) return { mode: "url", url: server.url, noProxy };
  return undefined;
}

/** One route's result, drawn where that route is (issue #2425, PT-V1/PT-T1):
 *  grey 未测试, a spinner with 连接测试中, red 连接失败, and the bare elapsed
 *  time in green once it answers. */
function ProxyStatus({ test }: { test?: RowTest }) {
  const text = TEXT.settings.system.proxies;
  if (test?.state === "testing") {
    return <span className="proxy-status is-testing" role="status">
      <span aria-hidden="true" className="proxy-status-spinner" />{text.statusTesting}
    </span>;
  }
  // One text node: `742ms`, the way the design writes it, not "742" beside "ms".
  if (test?.state === "ok") return <span className="proxy-status is-ok" role="status">{`${test.elapsedMs}ms`}</span>;
  if (test?.state === "failed") {
    return <span className="proxy-status is-failed" role="status">
      <span>{text.statusFailed}</span>
      {test.detail ? <span className="proxy-status-reason">{test.detail}</span> : null}
    </span>;
  }
  return <span className="proxy-status is-untested">{text.statusUntested}</span>;
}

export function ProxySettings({ client, onConfirm }: { client: ApiClient; onConfirm: (request: ConfirmRequest) => void }) {
  const loaded = useLoaded(() => getProxySettings(client));
  const write = useSettingsWrite();
  const [editing, setEditing] = useState<{ server?: ProxyServer }>();
  const [rowTests, setRowTests] = useState<Record<string, RowTest>>({});
  const text = TEXT.settings.system.proxies;
  const extra = TEXT.settings.system.migrated.proxy;
  const common = TEXT.settings.system.migrated.common;
  const run = (operation: () => Promise<unknown>) => write.run(async () => {
    await operation(); setRowTests({}); loaded.reload();
  });
  return <LoadGate loaded={loaded}>{settings => {
    const disabled = write.busy || loaded.loading;
    // Every route that has a proxy of its own is tested, one request each: the
    // API tests one configuration at a time, so the page asks it once per row
    // rather than inventing a batch route (issue #2425, PT-L1). Each answer
    // stays on its own row, so the sections below never move.
    const testAll = () => void write.run(async () => {
      const results: Record<string, RowTest> = {};
      for (const server of settings.servers) {
        const proxy = proxyFor(server, settings.noProxy ?? "");
        if (!proxy) continue;
        results[server.id] = { state: "testing" };
        setRowTests({ ...results });
        try {
          const result = await testProxyConnectivity(client, proxy);
          results[server.id] = result.ok
            ? { state: "ok", elapsedMs: result.elapsedMs }
            : { state: "failed", detail: result.message };
        } catch (error) {
          results[server.id] = { state: "failed", detail: error instanceof Error ? error.message : String(error) };
        }
        setRowTests({ ...results });
      }
    }, false);
    const testable = settings.servers.some(server => proxyFor(server, settings.noProxy ?? "") !== undefined);
    return <div className="proxy-settings">
      <Group heading={text.defaultHeading}>
        <div className="proxy-card">
          <Row title={text.default} hint={extra.scope} hintVisible>
            <PolicySelect label={text.default} settings={settings}
              value={settings.defaultPolicy} inherit={false} disabled={disabled} onChange={defaultPolicy => {
                if (defaultPolicy !== "inherit") void run(() => updateProxySettings(client, { defaultPolicy }));
              }} />
          </Row>
        </div>
      </Group>
      <Group heading={text.serversHeading} actions={<>
        <button className="proxy-text-button" type="button" disabled={disabled || !testable}
          onClick={() => { setRowTests({}); testAll(); }}><ProxyIcon kind="test" />{extra.test}</button>
        <button className="proxy-text-button" type="button" disabled={disabled} onClick={() => setEditing({})}><ProxyIcon kind="add" />{text.add}</button>
      </>}>
        <div className="proxy-card proxy-server-list">
          {!settings.servers.length ? <p className="settings-empty">{text.empty}</p> : settings.servers.map(server => {
            const name = serverName(server, text);
            const address = server.kind === "custom_url" && server.url ? displayProxyUrl(server.url) : undefined;
            return <div className="proxy-server-row" key={server.id}>
              <div className="proxy-server-text">
                <span className="proxy-server-name"><strong>{name}</strong></span>
                {/* The address a custom route points at was only in a tooltip
                    before; the design shows it as the row's second line
                    (issue #2425, PT-C1). */}
                {address === undefined ? null : <span className="proxy-server-url">
                  {address.url}{address.hasCredentials ? ` · ${text.credentialsSet}` : ""}
                </span>}
              </div>
              {server.kind === "system"
                ? <span className="proxy-status is-untested">{extra.systemTest}</span>
                : <ProxyStatus test={rowTests[server.id]} />}
              <div className="proxy-row-actions">
                <button className="proxy-icon-button" type="button" disabled={disabled} aria-label={`${name} · ${common.edit}`} title={common.edit} onClick={() => setEditing({ server })}><ProxyIcon kind="edit" /></button>
                <button className="proxy-icon-button" type="button" disabled={disabled} aria-label={`${name} · ${common.remove}`} title={common.remove}
                  onClick={() => onConfirm({ title: text.deleteTitle(name), body: extra.deleteBody, eyebrow: text.serversHeading, accept: common.remove,
                    onAccept: async () => { await run(() => deleteProxyServer(client, server.id)); } })}><ProxyIcon kind="delete" /></button>
              </div>
            </div>;
          })}
        </div>
      </Group>
      <ProxyBypass key={settings.noProxy ?? ""} value={settings.noProxy ?? ""} disabled={disabled} write={write}
        onSave={noProxy => run(() => updateProxySettings(client, { defaultPolicy: settings.defaultPolicy, noProxy }))} />
      <WriteStatus state={write} successLabel={null} />
      <ProxyModules key={settings.servers.map(server => server.id).join(":")} client={client} settings={settings} />
      {editing ? <ProxyForm key={editing.server?.id ?? "new"} server={editing.server} disabled={disabled} write={write}
        onClose={() => setEditing(undefined)} onSave={async body => {
          const server = editing.server;
          if (await run(() => server ? updateProxyServer(client, server.id, body) : createProxyServer(client, body))) setEditing(undefined);
        }} /> : null}
    </div>;
  }}</LoadGate>;
}

function ProxyIcon({ kind }: { kind: "add" | "edit" | "delete" | "test" | "globe" }) {
  const paths = {
    add: "M12 4v16M4 12h16",
    edit: "m15 4 5 5M4 20l5-1L21 7a2 2 0 0 0-4-4L5 15zM14 20h7",
    delete: "M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7",
    test: "M5 3h14l2 5v12H3V8zM3 8h18M7 12h1M16 12h1M8 16h8",
    globe: "M3 12h18M12 2c-6 5-6 15 0 20M12 2c6 5 6 15 0 20",
  };
  return <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    {kind === "globe" ? <circle cx="12" cy="12" r="10" /> : null}<path d={paths[kind]} />
  </svg>;
}

function ProxyBypass({ value, disabled, write, onSave }: { value: string; disabled: boolean; write: ReturnType<typeof useSettingsWrite>; onSave: (value: string) => Promise<boolean> }) {
  const [editing, setEditing] = useState<number>();
  const [draft, setDraft] = useState("");
  const text = TEXT.settings.system.migrated.proxy;
  const common = TEXT.settings.system.migrated.common;
  const entries = value.split(",").map(entry => entry.trim()).filter(Boolean);
  const nextEntries = [...entries];
  if (editing !== undefined) nextEntries[editing] = draft.trim();
  const nextValue = nextEntries.join(",");
  const invalid = !draft.trim() || nextValue.length > 4000;
  const edit = (index: number) => { setDraft(entries[index] ?? ""); setEditing(index); };
  return <Group heading={text.noProxy} actions={
    <button className="proxy-text-button" type="button" disabled={disabled} onClick={() => edit(entries.length)}><ProxyIcon kind="add" />{text.addBypass}</button>
  }>
    <p className="proxy-section-note">{text.noProxyHint}</p>
    {entries.length ? <div className="proxy-card">{entries.map((entry, index) => <div className="proxy-bypass-row" key={`${index}:${entry}`}>
      <ProxyIcon kind="globe" /><span>{entry}</span>
      <div className="proxy-row-actions">
        <button className="proxy-icon-button" type="button" disabled={disabled} aria-label={`${entry} · ${common.edit}`} title={common.edit} onClick={() => edit(index)}><ProxyIcon kind="edit" /></button>
        <button className="proxy-icon-button" type="button" disabled={disabled} aria-label={`${entry} · ${common.remove}`} title={common.remove} onClick={() => void onSave(entries.filter((_, item) => item !== index).join(","))}><ProxyIcon kind="delete" /></button>
      </div>
    </div>)}</div> : null}
    {editing !== undefined ? <SettingsModal label={text.noProxy} closeDisabled={disabled} onClose={() => setEditing(undefined)}>
      <form className="settings-card-form" onSubmit={event => {
        event.preventDefault();
        if (invalid) return;
        void onSave(nextValue).then(saved => { if (saved) setEditing(undefined); });
      }}>
        <Row title={text.noProxy} hint={text.noProxyHint} hintVisible tone="stack">
          <input className="field-input" aria-label={text.noProxy} value={draft} maxLength={4000} required disabled={disabled} onChange={event => setDraft(event.target.value)} />
        </Row>
        <WriteStatus state={write} />
        <div className="settings-form-actions">
          <button className="secondary-button" type="button" disabled={disabled} onClick={() => setEditing(undefined)}>{common.cancel}</button>
          <button className="primary-button" type="submit" disabled={disabled || invalid}>{common.save}</button>
        </div>
      </form>
    </SettingsModal> : null}
  </Group>;
}

function ProxyForm({ server, disabled, write, onSave, onClose }: {
  server?: ProxyServer; disabled: boolean; write: ReturnType<typeof useSettingsWrite>;
  onSave: (body: CreateProxyServerRequest) => Promise<void>; onClose: () => void;
}) {
  const text = TEXT.settings.system.proxies;
  const common = TEXT.settings.system.migrated.common;
  const [name, setName] = useState(server?.name ?? "");
  const [kind, setKind] = useState<ProxyServer["kind"]>(server?.kind ?? "custom_url");
  // Existing URLs may contain credentials. An empty edit preserves the saved
  // URL; only an explicitly entered replacement should appear in this field.
  const [url, setUrl] = useState("");
  const kinds: ProxyServer["kind"][] = ["custom_url", "environment", "system"];
  const requiresUrl = kind === "custom_url" && (!server || server.kind !== "custom_url");
  return <SettingsModal label={server ? `${common.edit} · ${server.name}` : text.add} onClose={onClose}>
    <form className="settings-card-form" onSubmit={event => {
      event.preventDefault(); if (!name.trim() || (requiresUrl && !url.trim())) return;
      void onSave({ name: name.trim(), kind, ...(kind === "custom_url" && url.trim() && url.trim() !== server?.url ? { url: url.trim() } : {}) });
    }}>
      <Row title={text.name} tone="stack"><input className="field-input" aria-label={text.name} value={name} required maxLength={200} disabled={disabled} onChange={event => setName(event.target.value)} /></Row>
      <Row title={text.kind}><Select label={text.kind} disabled={disabled} value={kind} options={kinds.map(value => ({ value, label: kindLabel(value) }))}
        onChange={value => { const found = kinds.find(item => item === value); if (found) setKind(found); }} /></Row>
      {kind === "custom_url" ? <Row title={text.url} hint={text.urlHint} tone="stack"><input className="field-input" type="text" autoComplete="off" spellCheck={false}
        aria-label={text.url} value={url} required={requiresUrl} placeholder={server?.hasUrl ? text.urlStored : text.urlHint}
        disabled={disabled} onChange={event => setUrl(event.target.value)} /></Row> : null}
      <WriteStatus state={write} /><div className="settings-form-actions">
        <button className="secondary-button" type="button" disabled={disabled} onClick={onClose}>{common.cancel}</button>
        <button className="primary-button" type="submit" disabled={disabled || !name.trim() || (requiresUrl && !url.trim())}>{common.save}</button>
      </div>
    </form>
  </SettingsModal>;
}

function ProxyModules({ client, settings }: { client: ApiClient; settings: ProxySettingsDetails }) {
  const loaded = useLoaded(async () => {
    const [sources, policies, web] = await Promise.all([listMcpSources(client), getMcpProxyPolicies(client), getWebSettings(client)]);
    const servers = new Map<string, string[]>();
    for (const source of sources) {
      const id = source.manifest.transport?.mcpServerId;
      if (!id) continue;
      servers.set(id, [...(servers.get(id) ?? []), source.manifest.displayName ?? source.manifest.id]);
    }
    return { servers: [...servers], policies: policies.policies, web };
  });
  const write = useSettingsWrite();
  const text = TEXT.settings.system.migrated.proxy;
  return <LoadGate loaded={loaded}>{page => <Group heading={text.modules}>
    {(page.web.webBackend ?? page.web.backend) === "jiuwenswarm" ? <p className="settings-note">{text.swarmNote}</p> : null}
    <div className="proxy-card">
    {(page.web.webBackend ?? page.web.backend) !== "jiuwenswarm" ? <Row title={text.web}>
      <PolicySelect label={text.web} settings={settings} disabled={write.busy || loaded.loading} value={page.web.proxyPolicy}
        onChange={proxyPolicy => void write.run(async () => { await updateWebSettings(client, { proxyPolicy }); loaded.reload(); })} />
    </Row> : null}
    {!page.servers.length ? <p className="settings-note">{TEXT.settings.system.proxies.mcpEmpty}</p> : page.servers.map(([id, names]) => <Row key={id} title={names.join(", ")} hint={id} hintVisible>
      <PolicySelect label={`${text.mcp} · ${names.join(", ")}`} settings={settings} value={page.policies[id] ?? "inherit"} disabled={write.busy || loaded.loading}
        onChange={policy => void write.run(async () => { await updateMcpProxyPolicies(client, { ...page.policies, [id]: policy }); loaded.reload(); })} />
    </Row>)}
    </div>
    <WriteStatus state={write} />
  </Group>}</LoadGate>;
}
