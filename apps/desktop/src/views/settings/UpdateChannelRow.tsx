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
 * 设置 › 关于 › 更新渠道 — which release channel the shell's updater follows.
 *
 * The row is offered only by a shell that implements both halves of the bridge
 * (`channel()` and `setChannel()`). A plain browser, or an older shell built
 * before the release.yaml updater, has neither; the row is then not drawn at
 * all — a control for a choice that cannot be saved is worse than no control.
 *
 * The default is 正式版 (release). The stored choice is read when the page
 * mounts. A switch is a write to the shell: the selected pill only moves once
 * the shell answers `{ ok: true }`, so a refused switch keeps the previous
 * channel selected. A busy updater (a download or an install in flight) gets
 * its own sentence; every other refusal or transport failure gets the generic
 * retry sentence.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import { TEXT } from "../../text.js";
import { Group, Pills, Row } from "./rows.js";

/** The two channels the shell's updater can follow. Mirrors the shell's
 *  `UpdateChannel` (application/src/release-manifest.ts) and the preload's
 *  `window.sdShell.update` bridge. Duplicated rather than imported: apps/desktop
 *  must not depend on the shell's source tree. */
export type UpdateChannel = "release" | "daily";

/** What the shell answers to `setChannel`. `busy` means a download or an
 *  install is in progress and the write was refused; any other `ok: false` is
 *  a plain failure. */
export interface ChannelSwitchResult {
  ok: boolean;
  channel: UpdateChannel;
  reason?: "busy";
}

/** The part of `window.sdShell.update` this row uses. Both methods are
 *  optional because a shell from before this feature has neither. */
export interface UpdateChannelBridge {
  channel?: () => Promise<UpdateChannel>;
  setChannel?: (channel: UpdateChannel) => Promise<ChannelSwitchResult>;
}

const DEFAULT_CHANNEL: UpdateChannel = "release";

type Notice = "switching" | "busy" | "failed";

function bridge(): UpdateChannelBridge | undefined {
  // Read the global through `globalThis`: the row is also rendered with
  // `renderToStaticMarkup` in Node, where there is no `window` at all. No
  // `window` simply means "no shell", which the wrapper answers with null.
  const w = (globalThis as { window?: { sdShell?: { update?: UpdateChannelBridge } } }).window;
  return w?.sdShell?.update;
}

/** The shell's channel, guarded at the boundary: anything this build does not
 *  know falls back to the default release channel. */
function asChannel(value: unknown, fallback: UpdateChannel = DEFAULT_CHANNEL): UpdateChannel {
  return value === "release" || value === "daily" ? value : fallback;
}

/** Draws nothing when the shell has no channel bridge (a plain browser, or an
 *  older shell). Whether the bridge exists is a fact about the document, read
 *  once at mount so a control that cannot work is never painted first. */
export function UpdateChannelRow() {
  const [supported] = useState(() => {
    const shell = bridge();
    return typeof shell?.channel === "function" && typeof shell.setChannel === "function";
  });
  if (!supported) return null;
  return <ChannelChooser />;
}

function ChannelChooser() {
  const text = TEXT.settings.about.channel;
  // Release is the default the page stands behind before the stored choice is
  // read, and the one it keeps if the read fails.
  const [channel, setChannel] = useState<UpdateChannel>(DEFAULT_CHANNEL);
  const [switching, setSwitching] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const writing = useRef(false);
  const touched = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    const shell = bridge();
    if (shell === undefined || shell.channel === undefined) return;
    // Keep the checked method in a local: the narrowing of `shell.channel`
    // does not survive into the async closure below.
    const readStored = shell.channel;
    void (async () => {
      try {
        const stored = await readStored();
        // A switch started while the read was in flight is newer than this
        // answer, so the read must not drag the selection back.
        if (cancelled || !mounted.current || touched.current) return;
        setChannel(asChannel(stored));
      } catch {
        // The read itself failed. Keep the default on screen and say so: the
        // next click is the retry.
        if (cancelled || !mounted.current || touched.current) return;
        setNotice("failed");
      }
    })();
    return () => {
      cancelled = true;
      mounted.current = false;
    };
  }, []);

  const choose = useCallback(async (next: UpdateChannel) => {
    // One write at a time: the disabled pills are the visible guard, and this
    // ref closes the window before React paints them.
    if (writing.current || next === channel) return;
    const shell = bridge();
    if (shell === undefined || shell.setChannel === undefined) return;
    writing.current = true;
    touched.current = true;
    setSwitching(true);
    setNotice("switching");
    try {
      const result = await shell.setChannel(next);
      if (!mounted.current) return;
      if (result.ok) {
        // The shell's answer is authoritative: it names the channel now in
        // effect. Fall back to the requested one if it omitted the field.
        setChannel(asChannel(result.channel, next));
        setNotice(null);
      } else if (result.reason === "busy") {
        // A download or an install owns the updater, so the previous channel
        // stays selected and gets its own sentence.
        setNotice("busy");
      } else {
        setNotice("failed");
      }
    } catch {
      if (!mounted.current) return;
      setNotice("failed");
    } finally {
      writing.current = false;
      if (mounted.current) setSwitching(false);
    }
  }, [channel]);

  const options = [
    { value: "release", label: text.options.release.label, title: text.options.release.description },
    { value: "daily", label: text.options.daily.label, title: text.options.daily.description },
  ];
  const message = notice === "busy"
    ? text.busy
    : notice === "failed"
      ? text.failed
      : notice === "switching"
        ? text.switching
        : null;
  const tone = notice === "failed" ? "bad" : notice === "busy" ? "busy" : "neutral";
  const note = (
    <div className="about-channel-notes">
      {/* Both descriptions stay visible so the two channels can be compared
          before one is picked; the pills alone name them without explaining
          the trade-off. */}
      <div className="about-channel-description">
        <span>{text.optionLine(text.options.release.label, text.options.release.description)}</span>
        <span>{text.optionLine(text.options.daily.label, text.options.daily.description)}</span>
      </div>
      {message === null ? null : (
        <small className={`about-channel-message is-${tone}`} role="status">{message}</small>
      )}
    </div>
  );

  // The row goes in a `Group` (a `.settings-section`) because `Pills` takes its
  // look from `.settings-section .seg-pills`: outside one the segmented
  // control would fall back to bare buttons. The wrapper's margin is set in
  // about-settings.css so it sits 8px under the version row like any other
  // adjacent card.
  return (
    <Group className="about-channel">
      <Row note={note} title={text.title}>
        <Pills
          disabled={switching}
          label={text.title}
          onChange={(value) => {
            if (value === "release" || value === "daily") void choose(value);
          }}
          options={options}
          value={channel}
        />
      </Row>
    </Group>
  );
}
