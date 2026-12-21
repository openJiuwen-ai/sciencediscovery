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

import { useEffect, useMemo, useState } from "react";
import type { ApiClient } from "../../api/client.js";
import { ApiRequestError } from "../../api/client.js";
import {
  getDefaultExternalEnvironment,
  getEnvironmentSource,
  runnerEnvironmentApi,
  setDefaultExternalEnvironment,
  updateEnvironmentSource,
} from "../../api/settings.js";
import type {
  Environment,
  EnvironmentPackageManager,
  EnvironmentRevision,
  EnvironmentSourceSettings,
  ExternalEnvironmentValidationResult,
  ScientificLanguage,
} from "../../api/types.js";
import { useLoaded } from "../../app/use-loaded.js";
import type { ConfirmRequest } from "../../app/use-workspace.js";
import { TEXT } from "../../text.js";
import { SettingsModal } from "./SettingsModal.js";
import { ListSelect } from "./ListSelect.js";
import { Group, LoadGate, Row, Select, Switch, Tag } from "./rows.js";
import { useSettingsWrite, WriteStatus } from "./setting-controls.js";

export function EnvironmentSources({ client }: { client: ApiClient }) {
  const loaded = useLoaded(() => getEnvironmentSource(client));
  const write = useSettingsWrite();
  const text = TEXT.settings.system.migrated.environments;
  const options = (["upstream", "tsinghua", "ustc", "huawei"] as const)
    .map(value => ({ value, label: text.sourceLabels[value] }));
  return <LoadGate loaded={loaded}>{settings => <Group className="is-row-panel" heading={text.sources}>
    <p className="settings-note">{text.sourcesHint}</p>
    {(["condaSource", "pipSource"] as const).map(field => <Row key={field} title={field === "condaSource" ? text.conda : text.pip}>
      <ListSelect caption={false} choices={options.filter(item => field !== "condaSource" || item.value !== "huawei")}
        disabled={write.busy || loaded.loading} label={field === "condaSource" ? text.conda : text.pip} value={settings[field]}
        onChange={value => {
          const option = options.find(item => item.value === value);
          if (!option || option.value === settings[field] || (field === "condaSource" && option.value === "huawei")) return;
          const patch: Partial<EnvironmentSourceSettings> = {};
          if (field === "condaSource" && option.value !== "huawei") patch.condaSource = option.value;
          else if (field === "pipSource") patch.pipSource = option.value;
          void write.run(async () => { await updateEnvironmentSource(client, patch); loaded.reload(); });
        }} />
    </Row>)}
    <WriteStatus state={write} quiet />
  </Group>}</LoadGate>;
}

export function RunnerEnvironmentPane({ client, runnerId, onConfirm }: {
  client: ApiClient; runnerId: string; onConfirm: (request: ConfirmRequest) => void;
}) {
  const api = useMemo(() => runnerEnvironmentApi(client, runnerId), [client, runnerId]);
  const loaded = useLoaded(async () => {
    // External environments are usable before the managed starter is ready, so
    // do not gate the list on setup.state. A 503 here means neither route exists.
    const setup = await api.setup();
    const [environments, revisions, defaultExternal] = await Promise.all([
      api.list().catch(error => {
        if (error instanceof ApiRequestError && error.status === 503) return [] as Environment[];
        throw error;
      }),
      api.revisions().catch(error => {
        if (error instanceof ApiRequestError && error.status === 503) return [] as EnvironmentRevision[];
        throw error;
      }),
      getDefaultExternalEnvironment(client),
    ]);
    return { setup, environments, revisions, defaultEnvironmentId: defaultExternal.environmentId };
  });
  const write = useSettingsWrite();
  const text = TEXT.settings.system.migrated.environments;
  const common = TEXT.settings.system.migrated.common;
  const [creating, setCreating] = useState(false);
  const [addingExternal, setAddingExternal] = useState(false);
  const [creationWrite, setCreationWrite] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  // While a setup refresh is in flight it replaces the pane's data, and a
  // one-second poll keeps doing that under an open dialog: the form loses
  // focus and partially typed values. Pause the poll while the user is in a
  // dialog and resume when it closes (#2252).
  // Resolve the id against the loaded catalog: a reload can remove the selected
  // environment, which unmounts the details modal while selectedId stays set.
  // Pausing on the rendered dialog rather than the raw id lets the poll resume.
  const dialogOpen = addingExternal || creating
    || loaded.value?.environments.some(item => item.id === selectedId) === true;
  // The id is also the modal's identity: once the catalog no longer resolves
  // it, clear it so a later reload cannot re-open a dialog the user never
  // asked for.
  useEffect(() => {
    if (selectedId && loaded.value && !loaded.value.environments.some(item => item.id === selectedId)) {
      setSelectedId(undefined);
    }
  }, [loaded.value, selectedId]);
  useEffect(() => {
    if (loaded.value?.setup.state !== "installing" || dialogOpen) return;
    const timer = window.setInterval(loaded.reload, 1000);
    return () => window.clearInterval(timer);
  }, [loaded.value?.setup.state, loaded.reload, dialogOpen]);
  const run = (operation: () => Promise<unknown>, creation = false) => {
    setCreationWrite(creation);
    return write.run(async () => { try { await operation(); } finally { void loaded.reload(); } });
  };
  return <LoadGate loaded={loaded}>{({ setup, environments, revisions, defaultEnvironmentId }) => {
    const disabled = write.busy || loaded.loading;
    const selected = environments.find(item => item.id === selectedId);
    const external = selected?.kind === "external" ? selected : undefined;
    const canSetDefault = runnerId === "local";
    return <Group heading={text.heading} actions={<>
      <button className="secondary-button" type="button" disabled={disabled} onClick={loaded.reload}>{common.refresh}</button>
      {setup.external?.supported ? <button className="secondary-button" type="button" disabled={disabled}
        onClick={() => setAddingExternal(true)}>{text.externalAdd}</button> : null}
      {setup.state === "ready" ? <button className="secondary-button" type="button" disabled={disabled}
        onClick={() => setCreating(true)}>{text.create}</button> : null}
    </>}>
      {setup.external && !setup.external.supported && setup.external.reason
        ? <p className="settings-note">{text.externalUnavailable}：{setup.external.reason}</p>
        : null}
      {setup.external?.supported && setup.external.readOnlyEnforced === false
        ? <p className="settings-note">{text.externalUnenforcedNote}</p>
        : null}
      {setup.state !== "ready" ? <div className="environment-setup-progress" role="status">
        <Tag>{text.states[setup.state]}</Tag>
        <p>{setup.message}</p>
        {setup.state === "not-configured" ? <small>Python · {setup.starterPackages.python.join(" · ")}</small> : null}
        {Object.entries(setup.components).map(([name, component]) => <div key={name}>
          <strong>{name}</strong><small>{component.message}</small>
          {component.action ? <small>{component.action}</small> : null}
          {component.error ? <p className="row-note is-error">{component.error}</p> : null}
        </div>)}
        {setup.error || setup.lastError ? <p className="row-note is-error">{setup.error || setup.lastError}</p> : null}
        <button className="primary-button" type="button" disabled={disabled || setup.state === "disabled" || setup.state === "installing"}
          onClick={() => void run(api.initialize)}>{setup.state === "failed" ? text.retry : text.initialize}</button>
      </div> : null}
      <p className="settings-note">{text.catalogHint}</p>
      {!environments.length ? <p className="settings-empty">{text.empty}</p> : <div className="settings-list environment-list">
        {environments.map(environment => {
          const externalEnvironment = environment.kind === "external";
          return <div className="settings-card environment-card" key={environment.id}>
            <button className="settings-card-main" type="button" disabled={disabled} onClick={() => setSelectedId(environment.id)}>
              <strong>{environment.name}</strong>
              <small>{environment.language.toUpperCase()} · {environment.kind === "starter"
                ? text.base : externalEnvironment
                  ? (() => {
                      const standalone = environment.external?.flavor === "standalone";
                      if (environment.external?.installAuthorized) {
                        return standalone ? text.externalStandaloneAuthorized : text.externalAuthorized;
                      }
                      if (setup.external?.readOnlyEnforced === false) {
                        return standalone ? text.externalStandaloneUnenforced : text.externalUnenforced;
                      }
                      return standalone ? text.externalStandaloneReadOnly : text.externalReadOnly;
                    })()
                  : text.managed}</small>
              {externalEnvironment && environment.external
                ? <small><code>{environment.external.interpreterPath}</code></small> : null}
            </button>
            {canSetDefault && defaultEnvironmentId === environment.id ? <Tag>{text.externalDefault}</Tag> : null}
            <Tag>{text.environmentStates[environment.status ?? "ready"]}</Tag>
          </div>;
        })}
      </div>}
      <WriteStatus state={write} pendingLabel={creationWrite ? text.creating : undefined} successLabel={creationWrite ? text.created : undefined} />
      {creating ? <CreateEnvironment onClose={() => setCreating(false)} busy={disabled} write={write}
        onCreate={async body => { if (await run(() => api.create(body), true)) setCreating(false); }} /> : null}
      {addingExternal ? <AddExternalEnvironment api={api} busy={disabled} write={write}
        onClose={() => setAddingExternal(false)}
        onSave={async body => { if (await run(() => api.create({ kind: "external", language: "python", ...body }), true)) setAddingExternal(false); }} /> : null}
      {selected ? <SettingsModal wide label={selected.name} onClose={() => setSelectedId(undefined)}>
        <div className="environment-details">
          <div className="environment-details-header">
            <div className="environment-version">
              <strong>{external ? text.externalVersion : text.revision}</strong>
              <code>{external ? external.external?.pythonVersion : selected.currentRevisionId}</code>
            </div>
            <div>
              {canSetDefault && external ? <button className="secondary-button" type="button" disabled={disabled}
                onClick={() => void run(() => setDefaultExternalEnvironment(client, defaultEnvironmentId === selected.id ? null : selected.id))}>
                {defaultEnvironmentId === selected.id ? text.externalClearDefault : text.externalSetDefault}
              </button> : null}
              {selected.kind === "task" || external ? <button className="danger-button" type="button" disabled={disabled}
                onClick={() => onConfirm({ title: external ? text.externalRemoveTitle : text.deleteTitle,
                  body: external ? text.externalRemoveBody : text.deleteBody, eyebrow: selected.name, accept: common.remove,
                  onAccept: async () => { if (await run(() => api.remove(selected.id))) setSelectedId(undefined); } })}>{common.remove}</button> : null}
            </div>
          </div>
          {selected.error ? <p className="row-note is-error" role="alert">{selected.error}</p> : null}
          {selected.kind === "task" ?
            <InstallPackages key={selected.id} environment={selected} disabled={disabled}
              onInstall={async (manager, packages) => run(async () => {
                try { await api.install(selected.id, { manager, packages }); }
                catch (error) {
                  const reason = await installFailureReason(api, selected.id, undefined, packages);
                  const message = error instanceof Error ? error.message : String(error);
                  throw new Error(reason ? `${message} ${reason}` : message);
                }
              })} />
          : external ? <>
            <ExternalDetails environment={external} busy={disabled} onAuthorize={async authorized => {
              if (!authorized) return await run(() => api.setAuthorization(selected.id, false));
              return await new Promise<boolean>(resolve => onConfirm({
                title: text.externalAuthorizeTitle, body: selected.external?.flavor === "standalone" ? text.externalAuthorizeBodyStandalone : text.externalAuthorizeBody, eyebrow: selected.name, accept: text.externalAuthorize,
                onAccept: async () => { resolve(await run(() => api.setAuthorization(selected.id, true))); },
              }));
            }} />
            {external.external?.installAuthorized ? <InstallPackages key={selected.id} environment={external} disabled={disabled}
              managers={["pip"]} initialManager="pip"
              onInstall={async (_manager, packages) => run(async () => {
                const previous = external.external?.installAudit?.at(-1);
                try { await api.install(selected.id, { manager: "pip", packages }); }
                catch (error) {
                  const reason = await installFailureReason(api, selected.id, previous, packages);
                  const message = error instanceof Error ? error.message : String(error);
                  throw new Error(reason ? `${message} ${reason}` : message);
                }
              })} /> : null}
          </>
          : <p className="settings-note">{text.base}</p>}
          <WriteStatus state={write} />
          {external ? null : <Row title={text.installedPackages} hint={text.installedPackagesHint} tone="stack"><p className="environment-package-list">{revisions.find(item => item.id === selected.currentRevisionId)?.packages.join(" · ") || text.noSnapshot}</p></Row>}
        </div>
      </SettingsModal> : null}
    </Group>;
  }}</LoadGate>;
}

/**
 * The package manager's reason for a failed install, reduced to the ERROR lines
 * and stripped of URLs (an index URL can carry credentials). The audit keeps
 * the full text on disk; this is only what the details pane shows.
 */
export function installFailureDetail(error: string): string | undefined {
  const lines = error.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  const errors = lines.filter(line => /^ERROR:/iu.test(line));
  // pip repeats the failure twice (the unsatisfied requirement, then the
  // summary). Keep the last one: it is the actionable sentence.
  const chosen = errors.at(-1) ?? lines.at(-1) ?? "";
  const sanitized = chosen.replace(/https?:\/\/\S+/giu, "[url]").slice(0, 300);
  return sanitized || undefined;
}

type InstallAuditMarker = { at: string; packages: string[] } | undefined;

/** The failed install's audit reason, read after the API has re-synced the catalog. */
async function installFailureReason(
  api: ReturnType<typeof runnerEnvironmentApi>,
  environmentId: string,
  previous: InstallAuditMarker,
  packages: string[],
): Promise<string | undefined> {
  const environments = await api.list().catch(() => [] as Environment[]);
  const entry = environments.find(item => item.id === environmentId)?.external?.installAudit?.at(-1);
  if (!entry?.error) return undefined;
  // A failure before the package manager runs leaves the previous entry as the
  // latest one. Compare with the pre-install snapshot instead of host clocks:
  // a remote Runner's timestamp is written by another machine.
  if (previous && entry.at === previous.at && entry.packages.join("\u0000") === previous.packages.join("\u0000")) {
    return undefined;
  }
  const requested = packages.map(value => value.trim()).filter(Boolean);
  if (requested.length && !requested.every(value => entry.packages.includes(value))) return undefined;
  return installFailureDetail(entry.error);
}

function ExternalDetails({ environment, busy, onAuthorize }: { environment: Environment; busy: boolean; onAuthorize: (authorized: boolean) => Promise<boolean> }) {
  const text = TEXT.settings.system.migrated.environments;
  const details = environment.external;
  if (!details) return null;
  return <>
    <Row title={text.externalInterpreter} tone="stack"><code>{details.interpreterPath}</code></Row>
    <Row title={text.externalVersion}><span>{details.pythonVersion} · {details.architecture} · {details.platform}</span></Row>
    <Row title={text.externalAuthorize} hint={text.externalAuthorizeHint}>
      <Switch disabled={busy} label={text.externalAuthorize} value={details.installAuthorized}
        onChange={(next) => void onAuthorize(next)} />
    </Row>
    {details.validation.warning ? <p className="row-note">{details.validation.warning}</p> : null}
    <Row title={text.externalPackages} hint={text.installedPackagesHint} tone="stack">
      <p className="environment-package-list">
        {details.validation.packages.length
          ? details.validation.packages.slice(0, 40).map(item => `${item.name} ${item.version}`).join(" · ")
          : text.externalNoPackages}
      </p>
    </Row>
  </>;
}

function AddExternalEnvironment({ api, busy, write, onClose, onSave }: {
  api: ReturnType<typeof runnerEnvironmentApi>;
  busy: boolean;
  write: ReturnType<typeof useSettingsWrite>;
  onClose: () => void;
  onSave: (body: { interpreterPath: string; name: string }) => Promise<void>;
}) {
  const text = TEXT.settings.system.migrated.environments;
  const [name, setName] = useState("");
  const [interpreterPath, setInterpreterPath] = useState("");
  const [validation, setValidation] = useState<ExternalEnvironmentValidationResult>();
  const [validating, setValidating] = useState(false);
  const [validationError, setValidationError] = useState<string>();
  const validate = async () => {
    if (!interpreterPath.trim()) return;
    setValidating(true);
    setValidationError(undefined);
    try {
      setValidation(await api.validateExternal(interpreterPath.trim()));
    } catch (error) {
      setValidation(undefined);
      setValidationError(error instanceof Error ? error.message : String(error));
    } finally {
      setValidating(false);
    }
  };
  const canSave = Boolean(name.trim()) && validation !== undefined && validation.status !== "invalid" && !busy;
  return <SettingsModal label={text.externalTitle} onClose={onClose}>
    <form className="settings-card-form" onSubmit={event => {
      event.preventDefault();
      if (canSave) void onSave({ interpreterPath: interpreterPath.trim(), name: name.trim() });
    }}>
      <p className="settings-note">{text.externalHint}</p>
      <Row title={text.name} tone="stack"><input className="field-input" aria-label={text.name} value={name}
        maxLength={80} required disabled={busy || validating} onChange={event => setName(event.target.value)} /></Row>
      <Row title={text.externalPath} hint={text.externalPathHint} tone="stack"><div>
        <input className="field-input" aria-label={text.externalPath} value={interpreterPath}
          disabled={busy || validating} onChange={event => { setInterpreterPath(event.target.value); setValidation(undefined); }} />
        <div className="settings-form-actions">
          <button className="secondary-button" type="button" disabled={busy || validating || !interpreterPath.trim()}
            onClick={() => void validate()}>{validating ? text.externalValidating : text.externalValidate}</button>
        </div>
      </div></Row>
      {validationError ? <p className="row-note is-error" role="alert">{validationError}</p> : null}
      {validation ? <div className="environment-details" role="status">
        <Tag>{validation.status === "valid" ? text.externalValid
          : validation.status === "warning" ? text.externalWarning : text.externalInvalid}</Tag>
        {validation.error ? <p className="row-note is-error">{validation.error}</p> : null}
        {validation.warning ? <p className="row-note">{validation.warning}</p> : null}
        {validation.interpreterPath ? <Row title={text.externalInterpreter} tone="stack"><code>{validation.interpreterPath}</code></Row> : null}
        {validation.pythonVersion ? <Row title={text.externalVersion}><span>{validation.pythonVersion}</span></Row> : null}
        {validation.packages?.length ? <Row title={text.externalPackages} tone="stack"><p className="environment-package-list">
          {validation.packages.slice(0, 40).map(item => `${item.name} ${item.version}`).join(" · ")}
        </p></Row> : null}
      </div> : null}
      <WriteStatus state={write} pendingLabel={text.externalCreating} successLabel={null} />
      <div className="settings-form-actions">
        <button className="primary-button" type="submit" disabled={!canSave}>{text.externalCreate}</button>
      </div>
    </form>
  </SettingsModal>;
}

function CreateEnvironment({ onClose, onCreate, busy, write }: {
  onClose: () => void; onCreate: (body: { language: ScientificLanguage; name: string }) => Promise<void>;
  busy: boolean; write: ReturnType<typeof useSettingsWrite>;
}) {
  const text = TEXT.settings.system.migrated.environments;
  const [name, setName] = useState("");
  const [language, setLanguage] = useState<ScientificLanguage>("python");
  return <SettingsModal label={text.create} onClose={onClose}>
    <form className="settings-card-form" onSubmit={event => { event.preventDefault(); if (name.trim()) void onCreate({ name: name.trim(), language }); }}>
      <Row title={text.name} tone="stack"><input className="field-input" aria-label={text.name} value={name} maxLength={80} required disabled={busy} onChange={event => setName(event.target.value)} /></Row>
      <Row title={text.language}><Select label={text.language} value={language} disabled={busy}
        options={[{ value: "python", label: "Python" }, { value: "r", label: "R" }]}
        onChange={value => { if (value === "python" || value === "r") setLanguage(value); }} /></Row>
      <WriteStatus state={write} pendingLabel={text.creating} successLabel={null} /><div className="settings-form-actions"><button className="primary-button" type="submit" disabled={busy || !name.trim()}>{text.create}</button></div>
    </form>
  </SettingsModal>;
}

export function InstallPackages({ environment, disabled, onInstall, managers = ["conda", "pip", "cran", "bioconductor"], initialManager = "conda" }: {
  environment: Environment; disabled: boolean;
  onInstall: (manager: EnvironmentPackageManager, packages: string[]) => Promise<boolean>;
  managers?: EnvironmentPackageManager[]; initialManager?: EnvironmentPackageManager;
}) {
  const text = TEXT.settings.system.migrated.environments;
  const [packages, setPackages] = useState("");
  const [manager, setManager] = useState<EnvironmentPackageManager>(initialManager);
  return <form className="settings-card-form" onSubmit={async event => {
    event.preventDefault();
    const items = packages.split(/[\s,]+/).filter(Boolean);
    if (items.length && await onInstall(manager, items)) setPackages("");
  }}>
    <Row title={text.manager}><Select label={text.manager} disabled={disabled} value={manager}
      options={managers.map(value => ({ value, label: value }))} onChange={value => { const found = managers.find(item => item === value); if (found) setManager(found); }} /></Row>
    <Row title={text.packages} hint={text.packagesHint} tone="stack"><div>
      <textarea className="field-textarea is-code" rows={3} aria-label={`${environment.name} · ${text.packages}`}
        disabled={disabled} value={packages} onChange={event => setPackages(event.target.value)} />
      <div className="settings-form-actions"><button className="secondary-button" type="submit" disabled={disabled || !packages.trim()}>{text.install}</button></div>
    </div></Row>
  </form>;
}
