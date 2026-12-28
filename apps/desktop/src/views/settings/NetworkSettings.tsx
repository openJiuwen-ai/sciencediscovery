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
import { normalizeAllowedDomains } from "@sciencediscovery/schema";
import type { ApiClient } from "../../api/client.js";
import { getSandboxNetwork, updateSandboxNetwork } from "../../api/settings.js";
import type { SandboxNetworkMode, SandboxNetworkSettings } from "../../api/types.js";
import type { ConfirmRequest, Toast } from "../../app/use-workspace.js";
import { useLoaded } from "../../app/use-loaded.js";
import { TEXT } from "../../text.js";
import { SandboxDirectSettings } from "./SandboxDirectSettings.js";
import { SettingsModal } from "./SettingsModal.js";
import { LoadGate } from "./rows.js";
import noNetworkArtwork from "../../assets/sandbox-network-none.png";
import allowlistArtwork from "../../assets/sandbox-network-allowlist.png";
import openNetworkArtwork from "../../assets/sandbox-network-open.png";
import "./sandbox-network.css";

interface Props {
  client: ApiClient;
  onConfirm: (request: ConfirmRequest) => void;
  toast: (message: string, tone?: Toast["tone"]) => void;
}
/** `normalizeAllowedDomains` throws on an entry it cannot read, and it reads
 *  only a bare host. The form strips the URL furniture first, so a failure here
 *  means the remainder is not a host at all — the caller turns that into its own
 *  localized sentence rather than passing the schema's English text through. */
function normalizeEntry(value: string): string | undefined {
  try {
    return normalizeAllowedDomains([value])[0];
  } catch {
    return undefined;
  }
}

const MODE_ARTWORK = { none: noNetworkArtwork, "domain-allowlist": allowlistArtwork, open: openNetworkArtwork };

const MODES: SandboxNetworkMode[] = ["none", "domain-allowlist", "open"];

export function NetworkSettings({ client, onConfirm, toast }: Props) {
  const loaded = useLoaded<SandboxNetworkSettings>(() => getSandboxNetwork(client));
  const current = loaded.value;
  const [mode, setMode] = useState<SandboxNetworkMode>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [editor, setEditor] = useState<{ original?: string; address: string; note: string }>();
  const t = TEXT.settings.network.sandbox;
  useEffect(() => { if (current) setMode(current.mode); }, [current]);
  const blockedReason = busy ? t.switching : loaded.error ? t.staleMode : undefined;
  const labels = { none: t.modeNone, "domain-allowlist": t.modeAllowlist, open: t.modeOpen };
  const descriptions = { none: t.noneDescription, "domain-allowlist": t.allowlistDescription, open: t.openDescription };

  async function write(body: SandboxNetworkSettings) {
    if (busy || loaded.error) return false;
    setBusy(true);
    setFailure(undefined);
    try {
      await updateSandboxNetwork(client, body);
      setMode(body.mode);
      toast(t.saved, "info");
      loaded.reload();
      return true;
    } catch (error) {
      setFailure(error instanceof Error ? error.message : TEXT.settings.saveFailed);
      return false;
    } finally { setBusy(false); }
  }

  function choose(next: SandboxNetworkMode) {
    if (!current || next === mode || blockedReason) return;
    if (next === "open") {
      // #2427 draws the open-network question as the design's one decision:
      // no chip above the title, 确定 instead of repeating it, and the plain
      // variant of the shared dialog. The other confirmations keep the shell.
      onConfirm({
        accept: t.modeOpenAccept,
        body: t.modeOpenWarning,
        eyebrow: "",
        onAccept: () => write({ ...current, mode: "open", allowedDomains: [], domainNotes: undefined }).then(() => undefined),
        title: t.modeOpen,
        variant: "plain",
      });
    } else if (next === "domain-allowlist" && current.allowedDomains.length === 0) {
      // An empty allowlist is staged, not written: the service refuses an active
      // empty list, so the mode only becomes real with the first saved entry.
      setMode(next);
      setFailure(undefined);
    } else { void write({ ...current, mode: next }); }
  }

  async function saveEntry() {
    if (!current || !editor || blockedReason) return;
    try {
      const input = editor.address.trim();
      if (!input) throw new Error(t.emptyDomains);
      // The field promises 域名或网址 / "domain or URL". A URL goes through the
      // URL parser, so an internationalised host becomes its punycode form and
      // a path/query/fragment is dropped; a scheme-less host is stripped the
      // same way, which leaves `*.example.org:443` untouched.
      let address = input;
      if (/^https?:\/\//i.test(input)) {
        try {
          // WHATWG URL drops a scheme-default port (`http://127.0.0.1:80`
          // keeps only the host). An explicitly typed port is the exact
          // authorization the user asked for — loopback entries are
          // port-scoped (issue #2817) — so it is read off the raw authority
          // and reattached to the parsed host. This only narrows entries:
          // `example.org:80` stays port-scoped instead of widening to the
          // portless any-port form.
          const parsed = new URL(input);
          const authority = input.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/?#]/)[0] ?? "";
          const typedPort = /:(\d{1,5})$/.exec(authority)?.[1];
          address = typedPort ? `${parsed.hostname}:${typedPort}` : parsed.host;
        } catch {
          throw new Error(t.invalidAddress);
        }
      } else {
        // No scheme: try the same parser first, so an internationalised name
        // becomes punycode with or without a port (`中文.中国:443`) or a
        // wildcard label (`*.中文.中国`); the wildcard prefix is set aside
        // because a URL host cannot carry it. Anything the parser will not
        // take falls back to the plain strip. The same WHATWG default-port
        // drop applies here (`127.0.0.1:80` would keep only the host), so an
        // explicitly typed port is read off the raw authority and reattached,
        // mirroring the scheme branch: schemeless and scheme-ful input store
        // the same port-scoped entry (review: schemeless widening).
        const wildcard = input.startsWith("*.");
        const bare = wildcard ? input.slice(2) : input;
        try {
          const parsed = new URL(`http://${bare}`);
          const typedPort = /:(\d{1,5})$/.exec(bare.split(/[/?#]/)[0] ?? "")?.[1];
          const host = typedPort ? `${parsed.hostname}:${typedPort}` : parsed.host;
          address = wildcard ? `*.${host}` : host;
        } catch {
          address = input.replace(/[/?#].*$/, "").trim();
        }
      }
      const domain = normalizeEntry(address);
      if (!domain) throw new Error(t.invalidAddress);
      const others = current.allowedDomains.filter(item => item !== editor.original);
      if (others.includes(domain)) throw new Error(t.duplicateEntry);
      const domainNotes = { ...current.domainNotes };
      // The list shows what was typed; enforcement keeps using the host rule.
      const domainAddresses = { ...current.domainAddresses };
      if (editor.original) {
        delete domainNotes[editor.original];
        delete domainAddresses[editor.original];
      }
      if (editor.note.trim()) domainNotes[domain] = editor.note.trim();
      domainAddresses[domain] = input;
      if (await write({ ...current, mode: "domain-allowlist", allowedDomains: [...others, domain], domainNotes, domainAddresses })) setEditor(undefined);
    } catch (error) { setFailure(error instanceof Error ? error.message : TEXT.settings.saveFailed); }
  }

  async function remove(domain: string) {
    if (!current || blockedReason) return;
    const allowedDomains = current.allowedDomains.filter(item => item !== domain);
    const domainNotes = { ...current.domainNotes };
    delete domainNotes[domain];
    const domainAddresses = { ...current.domainAddresses };
    delete domainAddresses[domain];
    // Removing the last rule disables access in the same write: an active empty
    // list is invalid, and leaving it behind would report a policy that cannot
    // exist. This is the documented fallback, not an error state.
    await write({ ...current, allowedDomains, domainNotes, domainAddresses, mode: allowedDomains.length ? "domain-allowlist" : "none" });
  }

  return <>
    {/* [W2/B5] The sandbox status row reads the router's live capability
        alongside the session verdict — the client is what lets it ask. */}
    <SandboxDirectSettings client={client} />
    <LoadGate loaded={loaded}>{() => current ? <section className="sandbox-network-settings">
      <h3>{t.heading}</h3>
      <div className="sandbox-network-modes" role="group" aria-label={t.mode}>
        {MODES.map(option => <button type="button" key={option} className="sandbox-network-card" aria-label={labels[option]}
          aria-pressed={mode === option} disabled={Boolean(blockedReason)} title={blockedReason} aria-describedby={blockedReason ? "sandbox-mode-reason" : undefined} onClick={() => choose(option)}>
          <img className="sandbox-network-art" src={MODE_ARTWORK[option]} alt="" width={731} height={280} />
          <span className="sandbox-network-card-title"><NetworkIcon kind={option} />{labels[option]}</span>
          <span className="sandbox-network-description">{descriptions[option]}</span>
        </button>)}
      </div>
      {blockedReason ? <small id="sandbox-mode-reason" role="status">{blockedReason}</small> : null}
      {mode === "domain-allowlist" ? <section className="sandbox-allowlist">
        <header><div><h3>{t.listTitle}</h3><p>{t.listHint}</p></div><button type="button" aria-label={t.addEntry} disabled={Boolean(blockedReason)} onClick={() => { setFailure(undefined); setEditor({ address: "", note: "" }); }}><span aria-hidden="true">＋</span> {t.addEntry}</button></header>
        {current.allowedDomains.length ? <ul>{current.allowedDomains.map(domain => <li key={domain}>
          <NetworkIcon kind="globe" />
          <div className="sandbox-domain-copy"><span>{current.domainAddresses?.[domain] ?? domain}</span>{current.domainNotes?.[domain] ? <p>{current.domainNotes[domain]}</p> : null}</div>
          <button type="button" aria-label={`${t.editEntry}: ${domain}`} disabled={Boolean(blockedReason)} onClick={() => { setFailure(undefined); setEditor({ original: domain, address: current.domainAddresses?.[domain] ?? domain, note: current.domainNotes?.[domain] ?? "" }); }}><NetworkIcon kind="edit" /></button>
          <button type="button" aria-label={`${t.deleteEntry}: ${domain}`} disabled={Boolean(blockedReason)} onClick={() => void remove(domain)}><NetworkIcon kind="delete" /></button>
        </li>)}</ul> : null}
      </section> : null}
      <p className="sandbox-network-note">{t.approvalNote}</p>
      {failure && !editor ? <p role="alert" className="row-note is-error">{failure}</p> : null}
    </section> : null}</LoadGate>
    {editor ? <SettingsModal label={editor.original ? t.editEntry : t.addEntry} closeDisabled={busy} onClose={() => { setEditor(undefined); setFailure(undefined); }}>
      <form className="sandbox-domain-form" onSubmit={event => { event.preventDefault(); void saveEntry(); }}>
        <label>{t.address}<input autoFocus required value={editor.address} placeholder={t.domainsPlaceholder} onChange={event => setEditor({ ...editor, address: event.target.value })} disabled={busy} /></label>
        <p>{t.addressHint}</p>
        <label>{t.note}<input value={editor.note} placeholder={t.notePlaceholder} onChange={event => setEditor({ ...editor, note: event.target.value })} disabled={busy} /></label>
        {failure ? <p role="alert" className="row-note is-error">{failure}</p> : null}
        <footer><button type="button" className="secondary-button" disabled={busy} onClick={() => { setEditor(undefined); setFailure(undefined); }}>{t.cancelEntry}</button><button className="primary-button" type="submit" disabled={Boolean(blockedReason)}>{t.confirmEntry}</button></footer>
      </form>
    </SettingsModal> : null}
  </>;
}

function NetworkIcon({ kind }: { kind: string }) {
  return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {kind === "edit" ? <path d="m4 16 12-12a2 2 0 0 1 4 4L8 20H4Zm10-10 4 4M13 21h8" />
      : kind === "delete" ? <path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7" />
      : kind === "globe" ? <><circle cx="12" cy="12" r="10" /><ellipse cx="12" cy="12" rx="4" ry="10" /><path d="M2 12h20" /></>
      : kind === "domain-allowlist" ? <><rect x="3" y="2" width="18" height="20" rx="3" /><path d="M8 16v-3a4 4 0 0 1 8 0v3M9 7h6M8 17h8" /></>
      : <><rect x="2" y="12" width="20" height="9" rx="1" /><path d="M8 8a5 5 0 0 1 8 0M5 5a9 9 0 0 1 14 0M16 16v2m3-2v2" />{kind === "none" ? <path d="m2 2 20 20" /> : null}</>}
  </svg>;
}
