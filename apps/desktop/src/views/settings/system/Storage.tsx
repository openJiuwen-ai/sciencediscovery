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

/**
 * 设置 › 系统 › 存储 (#2134): where the app keeps its files, with one button per
 * directory that opens it in the OS file manager.
 *
 * The pane owns no filesystem knowledge. It shows the two directories the
 * shell reports (`window.sdShell.storage.info`) and asks the shell to open one
 * by kind; it never builds, guesses or forwards a path. That is why the
 * no-shell state is "unknown" rather than a default: a plain browser cannot
 * know this device's data directory, and a fabricated path would be worse than
 * none. The same state disables both buttons and calls no IPC.
 */

import { useEffect, useState } from "react";

import {
  storageShellBridge,
  type StorageInfo,
  type StorageTarget,
} from "../../../app/storage-bridge.js";
import { TEXT } from "../../../text.js";
import { Group, Row } from "../rows.js";
import "../../../styles/storage-settings.css";

export function StorageSettings() {
  const [bridge] = useState(storageShellBridge);
  const [info, setInfo] = useState<StorageInfo | null>(null);
  const [reading, setReading] = useState(bridge !== null);
  const [notice, setNotice] = useState<string | undefined>();
  const [busy, setBusy] = useState<StorageTarget | undefined>();

  useEffect(() => {
    if (!bridge) return;
    let cancelled = false;
    void bridge.info().then((next) => {
      if (!cancelled) setInfo(next);
    }).catch(() => {
      // A bridge hiccup leaves both locations unknown, not a made-up default.
      if (!cancelled) setInfo(null);
    }).finally(() => {
      if (!cancelled) setReading(false);
    });
    return () => { cancelled = true; };
  }, [bridge]);

  const t = TEXT.settings.storage;
  const open = async (target: StorageTarget): Promise<void> => {
    if (!bridge) return;
    setNotice(undefined);
    setBusy(target);
    try {
      const result = await bridge.open(target);
      if (!result.ok) {
        // `missing` means the directory is gone; any other refusal is a
        // filesystem problem and must not be reported as a missing folder.
        if (result.missing === true) setNotice(target === "data" ? t.dataMissing : t.logsMissing);
        else setNotice(t.openFailed);
      }
    } catch {
      setNotice(t.openFailed);
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <StorageSettingsView
      available={bridge !== null}
      busy={busy}
      dataDir={info?.dataDir ?? null}
      logsDir={info?.logsDir ?? null}
      notice={notice}
      onOpen={bridge === null ? undefined : (target) => void open(target)}
      reading={reading}
    />
  );
}

/**
 * The pane without its bridge, so the three data states (no shell, reading, a
 * reported pair) can be rendered without an Electron window — the same split
 * `AboutSettings` uses for its build identity.
 *
 * `available: false` is the plain-browser state: both rows say unknown, no
 * open control is drawn at all, and no IPC can be attempted because there is
 * no callback.
 */
export function StorageSettingsView({
  available,
  busy,
  dataDir,
  logsDir,
  notice,
  onOpen,
  reading,
}: {
  available: boolean;
  busy?: StorageTarget;
  dataDir: string | null;
  logsDir: string | null;
  notice?: string;
  onOpen?: (target: StorageTarget) => void;
  reading: boolean;
}) {
  const t = TEXT.settings.storage;

  if (!available) {
    return (
      <section className="storage-settings">
        <Group heading={t.heading}>
          <Row title={t.dataDir} tone="stack">
            <span className="storage-path is-unknown">{t.noShell}</span>
          </Row>
          <Row title={t.logsDir} tone="stack">
            <span className="storage-path is-unknown">{t.noShell}</span>
          </Row>
        </Group>
        <p className="settings-hint is-warn" role="status">{t.unavailable}</p>
      </section>
    );
  }

  const location = (target: StorageTarget, hint: string, path: string | null) => (
    <div className="storage-target">
      <span className={`storage-path${path === null ? " is-unknown" : ""}`} title={path ?? undefined}>
        {path ?? (reading ? t.loading : t.unknown)}
      </span>
      <span className="storage-hint">{hint}</span>
      <button
        aria-busy={busy === target ? true : undefined}
        className="pill-button"
        disabled={path === null || busy !== undefined}
        onClick={() => onOpen?.(target)}
        type="button"
      >
        {target === "data" ? t.openData : t.openLogs}
      </button>
    </div>
  );

  return (
    <section className="storage-settings">
      <Group heading={t.heading}>
        <Row title={t.dataDir} tone="stack">{location("data", t.dataDirHint, dataDir)}</Row>
        <Row title={t.logsDir} tone="stack">{location("logs", t.logsDirHint, logsDir)}</Row>
      </Group>
      <p className="storage-structure">{t.structure}</p>
      {notice === undefined ? null : <p className="settings-hint is-warn" role="status">{notice}</p>}
    </section>
  );
}
