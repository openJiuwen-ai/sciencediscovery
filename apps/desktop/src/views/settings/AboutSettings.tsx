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
 * 设置 › 关于 — which build am I running, and is there a newer one?
 *
 * The data comes from `window.sdShell.build()` when the page is hosted by the
 * Electron shell, from the authenticated `/health` `build` otherwise, and from
 * nowhere at all in a plain browser. The last state is stated as unknown on
 * purpose: this app's bundle carries `__SCIENCE_DISCOVERY_BUILD__` with the
 * desktop package's own `0.0.0`, which is not this installation's version.
 *
 * Two surfaces live here: the running version with its update check (the
 * installer work added it), and the build-identity rows whose copy actions are
 * one glyph each (#2401). Every row copies its own value and the header copies
 * the one-line summary users paste into an Issue.
 */

import { useEffect, useRef, useState } from "react";

import type { ApiClient } from "../../api/client.js";
import {
  buildSummaryLine,
  commitUrl,
  formatBuildTime,
  shortCommit,
  validCommit,
  type BuildIdentity,
  type BuildIdentitySource,
} from "../../app/build-identity.js";
import { useBuildIdentity } from "../../app/use-build-identity.js";
import { TEXT } from "../../text.js";
import { Group, Row } from "./rows.js";
import { UpdateCheckRow } from "./UpdateCheckRow.js";
import "../../styles/about-settings.css";

export function AboutSettings({ autoCheck, onAutoCheck, client }: { autoCheck?: boolean; onAutoCheck?: () => void; client: ApiClient }) {
  const state = useBuildIdentity(client);
  return <AboutSettingsView autoCheck={autoCheck} identity={state.identity} loading={state.loading} onAutoCheck={onAutoCheck} source={state.source} />;
}

type CopyKey = "appVersion" | "repoCommit" | "builtAt" | "platform" | "summary";

interface CopyState {
  key: CopyKey;
  ok: boolean;
}

async function copyText(text: string): Promise<boolean> {
  try {
    const clipboard = navigator.clipboard;
    if (clipboard === undefined || typeof clipboard.writeText !== "function") return false;
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** The copy action is the same glyph in every place it appears; the row keeps
 *  its word in the accessible name and title, so the icon never removes it. */
function CopyIcon({ state }: { state?: "ok" | "failed" }) {
  return (
    <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round"
      strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="14">
      {state === "ok" ? <path d="m5 12.5 4.5 4.5L19 7" />
        : state === "failed" ? <><path d="M6 6l12 12" /><path d="M18 6 6 18" /></>
          : <><rect height="12" rx="2" width="11" x="8" y="9" /><path d="M16 5H6a2 2 0 0 0-2 2v9" /></>}
    </svg>
  );
}

/** Split from `AboutSettings` so the data states can be rendered without a
 *  live bridge or API: the page itself is only the loading shell. */
export function AboutSettingsView({
  autoCheck,
  identity,
  loading,
  onAutoCheck,
  source = "none",
}: {
  autoCheck?: boolean;
  identity: BuildIdentity | null;
  loading: boolean;
  onAutoCheck?: () => void;
  source?: BuildIdentitySource;
}) {  const t = TEXT.settings.about;
  const [copied, setCopied] = useState<CopyState | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);

  const copy = async (key: CopyKey, value: string): Promise<void> => {
    const ok = await copyText(value);
    if (timer.current !== null) clearTimeout(timer.current);
    setCopied({ key, ok });
    timer.current = setTimeout(() => setCopied(null), 2_000);
  };

  const label = (key: CopyKey) => {
    if (copied?.key !== key) return t.copy;
    return copied.ok ? t.copied : t.copyFailed;
  };

  const summaryLabel = copied?.key === "summary"
    ? (copied.ok ? t.copied : t.copyFailed)
    : t.copySummary;
  const commit = validCommit(identity?.repoCommit);
  const short = shortCommit(identity?.repoCommit);
  const url = commitUrl(identity?.repoCommit);
  const built = formatBuildTime(identity?.builtAt, TEXT.languageTag);
  const summary = buildSummaryLine(identity, t.unknown);
  const builtLabel = built === null
    ? t.unknown
    : built.local === null
      ? built.utc
      : t.builtAtValue(built.local, built.utc);
  const empty = identity === null;

  const row = (key: CopyKey, title: string, hint: string, value: string) => (
    <Row hint={hint} title={title}>
      <div className="about-value">
        <span>{value}</span>
        <button
          aria-label={copied?.key === key ? `${t.copyRow(title)} ${label(key)}` : t.copyRow(title)}
          className="about-copy"
          disabled={empty}
          onClick={() => void copy(key, value)}
          title={label(key)}
          type="button"
        >
          <CopyIcon state={copied?.key === key ? (copied.ok ? "ok" : "failed") : undefined} />
        </button>
      </div>
    </Row>
  );

  if (loading) {
    return (
      <Group className="is-row-panel" heading={t.heading}>
        <p className="settings-hint">{t.loading}</p>
      </Group>
    );
  }

  return (
    <>
      <div className="about-update">
        <UpdateCheckRow autoCheck={autoCheck} onAutoCheck={onAutoCheck} version={identity?.appVersion ?? t.unknown} />
      </div>
      {source === undefined ? null : source === "none"
        ? <p className="settings-hint is-warn">{t.noShell}</p>
        : <p className="settings-hint">{source === "health" ? t.healthSource : t.shellSource}</p>}
      <Group
        className="is-row-panel"
        actions={(
          <button
            aria-label={t.copySummary}
            className="about-copy"
            disabled={empty}
            onClick={() => void copy("summary", summary)}
            title={summaryLabel}
            type="button"
          >
            <CopyIcon state={copied?.key === "summary" ? (copied.ok ? "ok" : "failed") : undefined} />
          </button>
        )}
        heading={t.heading}
      >
        {row("appVersion", t.appVersion, t.appVersionHint, identity?.appVersion ?? t.unknown)}
        <Row hint={t.repoCommitHint} title={t.repoCommit}>
          <div className="about-value">
            {url === null ? <span>{short ?? t.unknown}</span> : (
              <a href={url} rel="noreferrer" target="_blank">{short}</a>
            )}
            <button
              aria-label={copied?.key === "repoCommit"
                ? `${t.copyRow(t.repoCommit)} ${label("repoCommit")}`
                : t.copyRow(t.repoCommit)}
              className="about-copy"
              disabled={empty || commit === null}
              onClick={() => void copy("repoCommit", short ?? t.unknown)}
              title={label("repoCommit")}
              type="button"
            >
              <CopyIcon state={copied?.key === "repoCommit" ? (copied.ok ? "ok" : "failed") : undefined} />
            </button>
          </div>
        </Row>
        {row("builtAt", t.builtAt, t.builtAtHint, builtLabel)}
        {row("platform", t.platform, t.platformHint, identity?.platform ?? t.unknown)}
      </Group>
    </>
  );
}
