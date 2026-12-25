// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import { useLayoutEffect, useRef, useState } from "react";
import type { ApiClient } from "../api/client.js";
import {
  findCaseNotes, saveCaseNote, verifyCaseNote,
  type CaseNoteSearch, type CaseNoteVerification,
} from "../api/case-notes.js";
import { listArtifacts, listArtifactVersions } from "../api/sessions.js";
import type { ScientificArtifact, ScientificArtifactVersion } from "../api/types.js";
import { TEXT } from "../text.js";

interface Props {
  client: ApiClient;
  sessionId: string;
  readOnly: boolean;
  onSaved: () => void;
}

const fields = ["goal", "action", "outcome", "conditions", "limitations"] as const;
const blank = { goal: "", action: "", outcome: "", conditions: "", limitations: "" };

// Results, verification badges and unsaved text belong to one connection only.
// A reconnect can retain both a session id and its read-only flag.
export function CaseNotes(props: Props) {
  const [owner, setOwner] = useState({ client: props.client, epoch: 0 });
  if (owner.client !== props.client) {
    setOwner({ client: props.client, epoch: owner.epoch + 1 });
    return null;
  }
  return <NotesPanel key={JSON.stringify([owner.epoch, props.sessionId, props.readOnly])} {...props} />;
}

function useRequest() {
  const current = useRef<AbortController | null>(null);
  const live = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  function end() {
    current.current = null;
    setBusy(false);
  }
  useLayoutEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      current.current?.abort();
      current.current = null;
    };
  }, []);
  async function run<T>(load: (signal: AbortSignal) => Promise<T>, accept: (value: T) => void) {
    if (!live.current || current.current) return;
    const request = new AbortController();
    current.current = request;
    setBusy(true);
    setError(false);
    // A timeout is an unknown write outcome. Never repeat the POST automatically.
    const timer = setTimeout(() => {
      if (current.current !== request) return;
      request.abort();
      setError(true);
      end();
    }, 30_000);
    request.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    try {
      const value = await load(request.signal);
      if (current.current === request) accept(value);
    } catch {
      if (current.current === request) setError(true);
    } finally {
      clearTimeout(timer);
      if (current.current === request) end();
    }
  }
  return { busy, error, run };
}

function NotesPanel({ client, sessionId, readOnly, onSaved }: Props) {
  const t = TEXT.caseNotes;
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(false);
  const [term, setTerm] = useState("");
  const [results, setResults] = useState<CaseNoteSearch>();
  const [verified, setVerified] = useState<CaseNoteVerification>();
  const { busy, error, run } = useRequest();
  function clear() {
    setVerified(undefined);
    setResults(undefined);
    setSaved(false);
  }
  return <section className="case-notes" aria-label={t.title}>
    <div className="case-notes-row">
      <strong>{t.title}</strong>
      {!readOnly && !editing && <button type="button" disabled={busy}
        onClick={() => { clear(); setEditing(true); }}>{t.add}</button>}
    </div>
    {readOnly && <small>{t.locked}</small>}
    {editing && !readOnly
      ? <NoteEditor client={client} sessionId={sessionId} cancel={() => setEditing(false)}
          finish={() => { setEditing(false); setTerm(""); setSaved(true); onSaved(); }} />
      : <>
        <form onSubmit={event => {
          event.preventDefault();
          if (busy) return;
          clear();
          void run(signal => findCaseNotes(client, sessionId, term.trim(), signal), setResults);
        }}>
          <div className="case-notes-row">
            <input type="search" aria-label={t.hint} placeholder={t.hint} maxLength={256}
              disabled={busy} value={term} onChange={event => { clear(); setTerm(event.target.value); }} />
            <button type="submit" disabled={busy}>{t.search}</button>
          </div>
        </form>
        {saved && <small role="status">{t.saved}</small>}
        {busy && <small role="status">{t.pending}</small>}
        {error && <small role="alert">{t.failed}</small>}
        {results && <>
          <small role="status">{results.hits.length ? t.count(results.hits.length, results.total) : t.empty}</small>
          {results.degraded && <small>{t.degraded}</small>}
          {results.unavailable > 0 && <small>{t.unavailable(results.unavailable)}</small>}
          {results.hits.map(hit => <article key={hit.caseId}>
            <strong>{hit.goal}</strong>
            <p>{hit.outcome}</p>
            <details>
              <summary>{t.action} · {t.conditions} · {t.limitations}</summary>
              <p>{t.action} · {hit.action}</p>
              <p>{t.conditions} · {hit.conditions}</p>
              <p>{t.limitations} · {hit.limitations}</p>
            </details>
            <button type="button" disabled={busy} onClick={() => {
              setVerified(undefined);
              void run(signal => verifyCaseNote(client, sessionId, hit.caseId, signal), setVerified);
            }}>{t.check}</button>
            {verified?.caseId === hit.caseId && (verified.status === "usable"
              ? <div role="status">{t.checked}{verified.citations.map(source =>
                  <details key={source.versionId}>
                    <summary>{source.name} · v{source.version}</summary>
                    <small>SHA-256 · {source.sha256}</small>
                  </details>)}</div>
              : <small role="alert">{t.missing}</small>)}
          </article>)}
        </>}
      </>}
  </section>;
}

interface EditorProps extends Pick<Props, "client" | "sessionId"> {
  cancel: () => void;
  finish: () => void;
}

function NoteEditor({ client, sessionId, cancel, finish }: EditorProps) {
  const t = TEXT.caseNotes;
  const [files, setFiles] = useState<ScientificArtifact[]>([]);
  const [file, setFile] = useState("");
  const [versions, setVersions] = useState<ScientificArtifactVersion[]>([]);
  const [version, setVersion] = useState("");
  const [draft, setDraft] = useState(blank);
  const read = useRequest();
  const save = useRequest();
  function load(id: string) {
    setFile(id);
    setVersion("");
    setVersions([]);
    if (id) {
      void read.run(signal => listArtifactVersions(client, sessionId, id, signal),
        items => setVersions(items.filter(item => item.artifactId === id)));
    } else {
      void read.run(signal => listArtifacts(client, sessionId, signal), items =>
        setFiles(items.filter(item => !String(item.logicalName ?? item.name).startsWith("research-cases/"))));
    }
  }
  // The editor mounts only on an explicit click. Never fetch every version of every file.
  useLayoutEffect(() => { load(""); }, []);
  const ready = !read.busy && !save.busy && !read.error && versions.some(item => item.id === version)
    && fields.every(field => draft[field].trim().length > 0);
  return <form onSubmit={event => {
    event.preventDefault();
    if (!ready) return;
    void save.run(signal => saveCaseNote(client, sessionId, { ...draft, evidenceVersionIds: [version] }, signal), finish);
  }}>
    <label>{t.source}
      <select value={file} disabled={read.busy || save.busy} required onChange={event => load(event.target.value)}>
        <option value="">{t.choose}</option>
        {files.map(item => <option key={item.id} value={item.id}>{item.logicalName || item.name}</option>)}
      </select>
    </label>
    {file && <label>{t.version}
      <select value={version} required disabled={read.busy || save.busy} onChange={event => setVersion(event.target.value)}>
        <option value="">{t.choose}</option>
        {versions.map(item => <option key={item.id} value={item.id}>v{item.version}</option>)}
      </select>
    </label>}
    {read.busy && <small role="status">{t.pending}</small>}
    {read.error || (!read.busy && (!files.length || (file && !versions.length))) ? <div className="case-notes-row">
      <small role="alert">{read.error ? t.failed : t.noFiles}</small>
      <button type="button" onClick={() => load(file)}>{t.retry}</button>
    </div> : null}
    {fields.map(field => <label key={field}>{t[field]}
      <textarea rows={field === "outcome" ? 2 : 1} name={field} maxLength={500} value={draft[field]}
        disabled={save.busy} required onChange={event => setDraft({ ...draft, [field]: event.target.value })} />
    </label>)}
    {save.error && <small role="alert">{t.saveFailed}</small>}
    <div className="case-notes-row">
      <button type="submit" disabled={!ready} className="case-notes-primary">{save.busy ? t.pending : t.save}</button>
      <button type="button" disabled={save.busy} onClick={cancel}>{t.cancel}</button>
    </div>
  </form>;
}
