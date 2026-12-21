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
 * 设置 › 关于 — the answer to "which version am I running, and is there a
 * newer one?".
 *
 * The page is the version line: the running version with the button that
 * checks for an update beside it. The check used to live under 通用; it moved
 * here because this is the page that says which version is running, so that is
 * where "is there a newer one" is asked. When the shell implements the
 * release.yaml channel bridge, the 更新渠道 row (正式版 / 开发版) follows it.
 *
 * The version comes from `window.sdShell.build()` when the page is hosted by
 * the Electron shell, from the authenticated `/health` `build` otherwise, and
 * from nowhere at all in a plain browser. The last state is stated as unknown
 * on purpose: this app's bundle carries `__SCIENCE_DISCOVERY_BUILD__` with the
 * desktop package's own `0.0.0`, which is not this installation's version.
 */

import type { ApiClient } from "../../api/client.js";
import type { BuildIdentity } from "../../app/build-identity.js";
import { useBuildIdentity } from "../../app/use-build-identity.js";
import { TEXT } from "../../text.js";
import { Group } from "./rows.js";
import { UpdateChannelRow } from "./UpdateChannelRow.js";
import { UpdateCheckRow } from "./UpdateCheckRow.js";
import "../../styles/about-settings.css";

export function AboutSettings({ autoCheck, onAutoCheck, client }: { autoCheck?: boolean; onAutoCheck?: () => void; client: ApiClient }) {
  const state = useBuildIdentity(client);
  return <AboutSettingsView autoCheck={autoCheck} identity={state.identity} loading={state.loading} onAutoCheck={onAutoCheck} />;
}

/** Split from `AboutSettings` so the two data states can be rendered without a
 *  live bridge or API: the page itself is only the loading shell. Which source
 *  answered (the shell, `/health` or neither) is not a state of this page: the
 *  line reads the same whoever gave the version. */
export function AboutSettingsView({
  autoCheck,
  identity,
  loading,
  onAutoCheck,
}: {
  autoCheck?: boolean;
  identity: BuildIdentity | null;
  loading: boolean;
  onAutoCheck?: () => void;
}) {
  const t = TEXT.settings.about;
  if (loading) {
    return (
      <Group>
        <p className="settings-hint">{t.loading}</p>
      </Group>
    );
  }

  // When the version is unknown the row still says so, rather than leaving a
  // blank where the reader expects to find it. The channel row follows the
  // version line; it draws nothing itself when the shell has no channel bridge
  // (a plain browser or an older shell), so the page keeps its single row
  // there.
  return (
    <>
      <div className="about-update">
        <UpdateCheckRow autoCheck={autoCheck} onAutoCheck={onAutoCheck} version={identity?.appVersion ?? t.unknown} />
      </div>
      <UpdateChannelRow />
    </>
  );
}
