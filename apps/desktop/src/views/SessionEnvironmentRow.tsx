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
import { getSessionSettings, listExternalEnvironments, updateSessionEnvironment } from "../api/sessions.js";
import type { SessionEnvironmentSelection } from "../api/types.js";
import { useLoaded } from "../app/use-loaded.js";
import { useFlyoutPlacement } from "./use-flyout-placement.js";
import { TEXT } from "../text.js";

type Selection = { mode: "inherit" } | { mode: "managed" } | { mode: "external"; environmentId: string };

export function selectionFrom(value: string | null | undefined): Selection {
  if (value === undefined) return { mode: "inherit" };
  if (value === null) return { mode: "managed" };
  return { mode: "external", environmentId: value };
}

/**
 * 会话设置 › 科学环境: the Session's own environment choice. `跟随全局` is
 * the absence of an override, `托管环境` is an explicit one, and an external
 * record pins the Session to it. The server ends the persistent kernel when
 * the choice changes, so the row states that before the click.
 */
export function SessionEnvironmentRow({ client, sessionId, disabled = false }: {
  client: ApiClient;
  sessionId: string;
  /** A run in flight owns the persistent kernel the switch would end. */
  disabled?: boolean;
}) {
  const loaded = useLoaded(async () => {
    const [settings, environments] = await Promise.allSettled([
      getSessionSettings(client, sessionId),
      listExternalEnvironments(client),
    ]);
    // The stored choice and the list are independent: a Runner that cannot
    // list environments must not remove 跟随全局 / 托管环境, which are always
    // available and are the way out of a pin naming a dead environment.
    if (settings.status === "rejected") throw settings.reason;
    return {
      environments: environments.status === "fulfilled"
        ? environments.value.filter((environment) => environment.kind === "external")
        : [],
      listError: environments.status === "rejected"
        ? (environments.reason instanceof Error ? environments.reason.message : String(environments.reason))
        : undefined,
      value: selectionFrom(settings.value.effective.externalEnvironmentId),
    };
  });
  const flyout = useFlyoutPlacement();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const select = async (selection: SessionEnvironmentSelection) => {
    if (busy) return;
    const current = loaded.value?.value;
    const unchanged = current !== undefined && (
      (current.mode === "inherit" && selection.mode === "inherit")
      || (current.mode === "managed" && selection.mode === "managed")
      || (current.mode === "external" && selection.mode === "external"
        && current.environmentId === selection.environmentId)
    );
    if (unchanged) {
      // Re-selecting the checked row changes nothing; the kernel keeps its memory.
      setOpen(false);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await updateSessionEnvironment(client, sessionId, selection);
      setOpen(false);
      loaded.reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  const value = loaded.value?.value;
  const externalName = value?.mode === "external"
    ? loaded.value?.environments.find((environment) => environment.id === value.environmentId)?.name
    : undefined;
  // A stored pin can outlive the environment when a venv is moved or
  // re-registered. Do not render its raw id as if it were a name, and do not
  // silently fall back to the managed environment either.
  const listLoaded = loaded.value?.listError === undefined;
  const missing = value?.mode === "external" && externalName === undefined && listLoaded;
  const label = value === undefined && loaded.error !== undefined
    ? TEXT.composer.environmentSettingsFailed
    : value?.mode === "managed"
    ? TEXT.composer.environmentManaged
    : value?.mode === "external"
      ? (externalName ?? (listLoaded ? TEXT.composer.environmentMissing : value.environmentId))
      : TEXT.composer.environmentFollowGlobal;
  return <>
    <button
      aria-expanded={open}
      aria-haspopup="true"
      className={`session-menu-row${open ? " is-open" : ""}`}
      disabled={disabled || busy || loaded.loading}
      onClick={() => setOpen((current) => !current)}
      title={TEXT.composer.environmentHint}
      type="button"
    >
      <span className="session-menu-icon" aria-hidden="true">Py</span>
      <span className="session-menu-label">{TEXT.composer.environment}</span>
      <span className="session-menu-value"><span className="session-menu-value-text">{label}</span><span aria-hidden="true">›</span></span>
    </button>
    {open ? <div className="session-menu-flyout" ref={flyout.ref} style={flyout.style}>
      {loaded.error ? <p className="session-menu-note" role="alert">{TEXT.composer.environmentSettingsFailed}</p> : null}
      {!loaded.error ? <>
        {missing ? <p className="session-menu-note" role="status">
          {TEXT.composer.environmentMissingHint} <code>{value?.mode === "external" ? value.environmentId : ""}</code>
        </p> : null}
        <SelectionRow label={TEXT.composer.environmentFollowGlobal} selected={value?.mode === "inherit"}
          disabled={disabled} onSelect={() => void select({ mode: "inherit" })} />
        <SelectionRow label={TEXT.composer.environmentManaged} selected={value?.mode === "managed"}
          disabled={disabled} onSelect={() => void select({ mode: "managed" })} />
        {(loaded.value?.environments ?? []).map((environment) => <SelectionRow key={environment.id} label={environment.name}
          selected={value?.mode === "external" && value.environmentId === environment.id}
          disabled={disabled}
          onSelect={() => void select({ mode: "external", environmentId: environment.id })} />)}
        {loaded.value?.listError ? <p className="session-menu-note" role="status">{TEXT.composer.environmentLoadFailed}</p> : null}
        {(loaded.value?.environments.length ?? 0) === 0 && !loaded.value?.listError
          ? <p className="session-menu-note">{TEXT.composer.environmentNone}</p> : null}
        <p className="session-menu-note">{TEXT.composer.environmentHint}</p>
      </> : null}
    </div> : null}
    {error ? <p className="session-menu-note" role="alert">{error}</p> : null}
  </>;
}

function SelectionRow({ label, selected, disabled = false, onSelect }: {
  label: string;
  selected: boolean;
  disabled?: boolean;
  onSelect: () => void;
}) {
  return <button className={`session-flyout-row${selected ? " is-selected" : ""}`} disabled={disabled}
    onClick={onSelect} type="button">
    <span className="session-flyout-text"><span className="session-flyout-label">{label}</span></span>
    {selected ? <span className="session-flyout-check" aria-hidden="true">✓</span> : null}
  </button>;
}
