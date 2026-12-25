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
import { getQuotaSettings, listRunners, updateQuotaSettings } from "../../api/settings.js";
import type { RunnerResources, RunnerTarget, SystemQuotaSettings } from "../../api/types.js";
import { commitsOnEnter } from "../../app/ime-enter.js";
import { formatCpuCoreIds, parseCpuCoreIds } from "../../app/cpu-cores.js";
import { useLoaded } from "../../app/use-loaded.js";
import { TEXT } from "../../text.js";
import { Group, LoadGate, Row, Select, Switch } from "./rows.js";
import { SettingsNumber, useSettingsWrite, WriteStatus } from "./setting-controls.js";

const GB = 1_000_000_000;
type ByteField = Exclude<keyof SystemQuotaSettings, "maxConcurrentSubagents" | "runnerMaxCpuCores" | "runnerCpuCoreIds">;
type CpuMode = "unlimited" | "count" | "list";

function cpuModeOf(settings: SystemQuotaSettings): CpuMode {
  if ((settings.runnerMaxCpuCores ?? 0) > 0) return "count";
  if ((settings.runnerCpuCoreIds?.length ?? 0) > 0) return "list";
  return "unlimited";
}

function RunnerCpuControl({
  disabled,
  resources,
  save,
  settings,
}: {
  disabled: boolean;
  resources?: RunnerResources;
  save: (patch: Partial<SystemQuotaSettings>) => void;
  settings: SystemQuotaSettings;
}) {
  const text = TEXT.settings.system.quotas;
  const [mode, setMode] = useState<CpuMode>(() => cpuModeOf(settings));
  const [draft, setDraft] = useState(() => formatCpuCoreIds(settings.runnerCpuCoreIds ?? []));
  const [invalid, setInvalid] = useState(false);
  const storedCount = settings.runnerMaxCpuCores ?? 0;
  const storedKey = `${storedCount}:${formatCpuCoreIds(settings.runnerCpuCoreIds ?? [])}`;
  useEffect(() => {
    setMode(cpuModeOf(settings));
    setDraft(formatCpuCoreIds(settings.runnerCpuCoreIds ?? []));
    setInvalid(false);
    // Reset only when the stored CPU quota changes; mode edits are local until saved.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storedKey]);

  const available = resources?.availableCpuCores;
  const allowed = resources?.allowedCpuIds;
  const capacity = resources?.cpuCores !== undefined && available !== undefined
    ? text.cpuCapacity(resources.cpuCores, available, formatCpuCoreIds(allowed ?? []))
    : text.cpuUnknown;

  const changeMode = (next: CpuMode) => {
    setMode(next);
    setInvalid(false);
    if (next === "unlimited") save({ runnerMaxCpuCores: 0, runnerCpuCoreIds: [] });
    if (next === "count" && storedCount <= 0) save({ runnerMaxCpuCores: 1, runnerCpuCoreIds: [] });
  };

  const commitList = () => {
    if (mode !== "list" || disabled) return;
    const ids = parseCpuCoreIds(draft);
    if (!ids) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    save({ runnerMaxCpuCores: 0, runnerCpuCoreIds: ids });
  };

  return <Row title={text.cpuTitle} hint={text.cpuHint} hintVisible note={capacity}>
    <div className="row-inline-control">
      <Select
        disabled={disabled}
        label={text.cpuMode}
        onChange={(value) => changeMode(value as CpuMode)}
        options={[
          { label: text.cpuModes.unlimited, value: "unlimited" },
          { label: text.cpuModes.count, value: "count" },
          { label: text.cpuModes.list, value: "list" },
        ]}
        value={mode}
      />
      {mode === "count" ? (
        <SettingsNumber
          disabled={disabled}
          label={text.cpuTitle}
          max={available}
          min={1}
          onCommit={(value) => save({ runnerMaxCpuCores: value, runnerCpuCoreIds: [] })}
          value={storedCount > 0 ? storedCount : 1}
        />
      ) : null}
      {mode === "list" ? (
        <div className="settings-number">
          <input
            aria-invalid={invalid}
            aria-label={text.cpuListLabel}
            className="field-input"
            disabled={disabled}
            onChange={(event) => { setDraft(event.target.value); setInvalid(false); }}
            onBlur={commitList}
            onKeyDown={(event) => { if (commitsOnEnter(event)) { event.preventDefault(); event.currentTarget.blur(); } }}
            placeholder={text.cpuListPlaceholder}
            type="text"
            value={draft}
          />
          {invalid ? <small className="row-note is-error" role="alert">{text.cpuInvalidList}</small> : null}
        </div>
      ) : null}
    </div>
  </Row>;
}

export function QuotaSettings({ client, onSaved }: {
  client: ApiClient; onSaved: (settings: SystemQuotaSettings) => void;
}) {
  const loaded = useLoaded(async () => {
    const settings = await getQuotaSettings(client);
    const runners = await listRunners(client).catch(() => [] as RunnerTarget[]);
    const local = Array.isArray(runners) ? runners.find((runner) => runner.id === "local") : undefined;
    return { settings, resources: local?.runnerStatus?.resources };
  });
  const write = useSettingsWrite();
  return <LoadGate loaded={loaded}>{({ settings, resources }) => {
    const text = TEXT.settings.system.quotas;
    const disabled = write.busy || loaded.loading;
    const save = (patch: Partial<SystemQuotaSettings>) => void write.run(async () => {
      const saved = await updateQuotaSettings(client, { ...settings, ...patch });
      onSaved(saved);
      loaded.reload();
    });
    const fields: { field: ByteField; title: string; hint: string; fallback: number }[] = [
      { field: "runnerMaxWorkspaceBytes", title: text.workspace, hint: text.workspaceHint, fallback: 10 * GB },
      { field: "runnerMaxOutputBytes", title: text.output, hint: text.outputHint, fallback: GB },
      { field: "uploadMaxFileBytes", title: text.uploadFile, hint: text.uploadFileHint, fallback: GB },
      { field: "uploadMaxRequestBytes", title: text.uploadRequest, hint: text.uploadRequestHint, fallback: 10 * GB },
    ];
    return <>
      <Group className="is-row-panel"><p className="settings-note">{text.help}</p>
        <Row title={text.subagents} hint={text.subagentsHint} hintVisible>
          <SettingsNumber label={text.subagents} value={settings.maxConcurrentSubagents ?? 10} min={1} max={10}
            disabled={disabled} onCommit={value => save({ maxConcurrentSubagents: value })} />
        </Row>
        <RunnerCpuControl disabled={disabled} resources={resources} save={save} settings={settings} />
      </Group>
      {[fields.slice(0, 2), fields.slice(2)].map((group, index) => <Group className="is-row-panel" key={index}>
        {group.map(({ field, title, hint, fallback }) => <Row key={field} title={title} hint={hint} hintVisible>
          <div className="row-inline-control">
            <SettingsNumber label={title} value={settings[field]} scale={GB} precision={2} min={0.01}
              disabled={disabled || settings[field] === 0} onCommit={value => save({ [field]: value })} />
            <small>{text.gb}</small>
            {/* #2401: one quota is one visual unit, and its unlimited toggle is an
                attribute of that quota, not a second setting — so it stays in
                the same control slot instead of becoming a row of its own. The
                wrapper stays a `<label>`: `<button>` is labelable, so clicking
                the word toggles the switch, and the switch's own accessible name
                comes from `aria-label`, not from the label element. */}
            <label className="settings-toggle-line"><span>{TEXT.settings.system.timeouts.unlimited}</span>
              <Switch label={`${title} · ${TEXT.settings.system.timeouts.unlimited}`} disabled={disabled}
                value={settings[field] === 0} onChange={unlimited => save({ [field]: unlimited ? 0 : fallback })} />
            </label>
          </div>
        </Row>)}
      </Group>)}
      <WriteStatus state={write} />
    </>;
  }}</LoadGate>;
}
