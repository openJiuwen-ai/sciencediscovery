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
 * 设置 › 关于 — the answer to "which build am I running, and is there a
 * newer one?".
 *
 * The first line of the page is the running version with the button that
 * checks for an update beside it. The check used to live under 通用; it moved
 * here because this is the page that says which version is running, so that
 * is where "is there a newer one" is asked.
 *
 * The data comes from `window.sdShell.build()` when the page is hosted by the
 * Electron shell, from the authenticated `/health` `build` otherwise, and from
 * nowhere at all in a plain browser. The last state is stated as unknown on
 * purpose: this app's bundle carries `__SCIENCE_DISCOVERY_BUILD__` with the
 * desktop package's own `0.0.0`, which is not this installation's version.
 *
 * Every row copies its own value and the header copies the one-line summary
 * users paste into an Issue — `ScienceDiscovery 0.4.0 (win32) · commit
 * 44d09cd6 · built 2026-11-30T18:26:01Z`.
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

export function AboutSettings({ client }: { client: ApiClient }) {
  const state = useBuildIdentity(client);
  return (
    <AboutSettingsView
      identity={state.identity}
      loading={state.loading}
      source={state.source}
    />
  );
}

/** Split from `AboutSettings` so the three data states can be rendered without
 *  a live bridge or API: the page itself is only the loading shell. */
export function AboutSettingsView({
  identity,
  loading,
  source,
}: {
  identity: BuildIdentity | null;
  loading: boolean;
  source: BuildIdentitySource;
}) {
  const t = TEXT.settings.about;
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
          aria-label={t.copyRow(title)}
          className="about-copy"
          disabled={empty}
          onClick={() => void copy(key, value)}
          type="button"
        >
          {label(key)}
        </button>
      </div>
    </Row>
  );

  if (loading) {
    return (
      <Group heading={t.heading}>
        <p className="settings-hint">{t.loading}</p>
      </Group>
    );
  }

  return (
    <>
      {source === "none"
        ? <p className="settings-hint is-warn">{t.noShell}</p>
        : <p className="settings-hint">{source === "health" ? t.healthSource : t.shellSource}</p>}
      {/* The version line is the page's own first row, above the build-identity
          group. When the version is unknown the row still says so, rather than
          leaving a blank where the reader expects to find it. */}
      <div className="about-update">
        <UpdateCheckRow version={identity?.appVersion ?? t.unknown} />
      </div>
      <Group
        actions={(
          <button
            className="secondary-button"
            disabled={empty}
            onClick={() => void copy("summary", summary)}
            type="button"
          >
            {summaryLabel}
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
              aria-label={t.copyRow(t.repoCommit)}
              className="about-copy"
              disabled={empty || commit === null}
              onClick={() => void copy("repoCommit", short ?? t.unknown)}
              type="button"
            >
              {label("repoCommit")}
            </button>
          </div>
        </Row>
        {row("builtAt", t.builtAt, t.builtAtHint, builtLabel)}
        {row("platform", t.platform, t.platformHint, identity?.platform ?? t.unknown)}
      </Group>
    </>
  );
}
