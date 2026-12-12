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

import { useEffect, useRef, useState } from "react";

import type { ApiClient } from "../../api/client.js";
import { getSandboxNetwork, updateSandboxNetwork } from "../../api/settings.js";
import type { SandboxNetworkMode, SandboxNetworkSettings } from "../../api/types.js";
import { domainEntries } from "../../app/settings-format.js";
import type { ConfirmRequest, Toast } from "../../app/use-workspace.js";
import { useLoaded } from "../../app/use-loaded.js";
import { TEXT } from "../../text.js";
import { SandboxDirectSettings } from "./SandboxDirectSettings.js";
import { Group, LoadGate, Pills, Row } from "./rows.js";

interface Props {
  client: ApiClient;
  onConfirm: (request: ConfirmRequest) => void;
  /** Saving has nothing else to show for itself: the controls fall back to
   *  their saved values and the button goes quiet again, which is exactly the
   *  same picture as before the press. The toast is what says it landed. */
  toast: (message: string, tone?: Toast["tone"]) => void;
}

/** Ordered from the safest to the widest, which is also the order the warning
 *  escalates in; the current value is never the first thing you see chosen by
 *  accident. */
const MODES: SandboxNetworkMode[] = ["none", "domain-allowlist", "open"];

/** Read when the select renders, not when this module loads: `TEXT` follows
 *  the interface language, and a captured label would not. */
function modeLabel(mode: SandboxNetworkMode): string {
  const sandbox = TEXT.settings.network.sandbox;
  if (mode === "open") return sandbox.modeOpen;
  if (mode === "domain-allowlist") return sandbox.modeAllowlist;
  return sandbox.modeNone;
}

/**
 * 设置 › 网络.
 *
 * One subject: whether code inside the sandbox may leave the machine, and — in
 * the allowlist mode — which domains it may reach. The private-address switch
 * and the egress route are still absent; the allowlist is the part of the
 * policy this page offers.
 *
 * [mac-direct] The page opens with SandboxDirectSettings — the
 * installation-level switch that decides whether the sandbox runs at all
 * (user call 2026-11-25: everything that governs the sandbox belongs behind
 * one 「沙箱」 entrance). It renders before the network rows: 「是否启用
 * 沙箱」 precedes 「沙箱里的网络规则」, and its own Group heading is the
 * same 沙箱网络 so the two blocks read as one section. It mounts outside
 * the LoadGate: it reads the shell bridge, not the service, so it needs no
 * server round-trip to say its first word.
 *
 * 无网络 and 开放网络 are written on the press that picks them: there is
 * nothing to stage, so a save button would only be a step between the choice
 * and its effect. Switching to 开放网络 still asks first — that confirmation is
 * the press's own consequence, not a second save — and every write rotates the
 * permission epoch and drops every persistent kernel, so the toast says it
 * landed.
 *
 * A press that cannot change anything never asks and never goes quiet: the
 * pills are disabled with the reason under them while the page is saving or
 * has lost the current value, and a press on the mode that is already active
 * is already the requested state.
 *
 * 域名白名单 is the exception, and the reason the box carries a 保存 of its
 * own. The service refuses an allowlist with no domains, and the box that takes
 * them is disabled until that mode is picked — so picking the mode only stages
 * it, and 保存 writes the mode and the domains in one request.
 *
 * 无网络 keeps whatever list is already saved: the service only forbids domains
 * in 开放网络 mode, and an allowlist stored next to `none` is inert until the
 * sandbox gets a network again. Keeping it is what makes 无网络 a round trip
 * rather than an erasure — the draft, including text typed but not yet saved,
 * comes back unchanged when 域名白名单 is picked again, so a mode toggle can
 * never be the reason the box reads empty or the reason an entry disappears.
 */
export function NetworkSettings({ client, onConfirm, toast }: Props) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  /** The allowlist is the one part of the page with a draft: its mode and its
   *  domains are written together, so neither can be read straight off the
   *  server value while they are being edited. Both are reset whenever a
   *  confirmed value arrives — except for the text a 无网络 press carries
   *  through its own refetch, which `parked` names. */
  const [drafts, setDrafts] = useState<{ domains: string; mode: SandboxNetworkMode }>();
  /** The box's text as it stood before a 无网络 press, and the mode that press
   *  switched to.
   *
   *  The press writes the saved list, and a successful write refetches; the
   *  arriving value would otherwise replace whatever the user had typed. So the
   *  press parks its text here, and the effect applies it only to the answer it
   *  was parked for — the one whose mode is the parked mode.
   *
   *  That pairing is what keeps it from outliving its press. A refetch can fail
   *  (the page keeps the value it had, so no effect runs), and the ref would
   *  still be armed for the next successful read — a later 保存, whose list must
   *  win. Anything that writes therefore clears it first, and the effect always
   *  clears it whatever it decides.
   *
   *  Nothing is ever written from it: 保存 stays the only domain write. */
  const parked = useRef<{ domains: string; mode: SandboxNetworkMode } | undefined>(undefined);

  const loaded = useLoaded<SandboxNetworkSettings>(async () => getSandboxNetwork(client));

  /** The value the controls show: the server's. `undefined` only while the
   *  read is in flight. */
  const current = loaded.value;

  useEffect(() => {
    if (current === undefined) return;
    // The answer to a 无网络 press's own refetch is the one this text belongs
    // to; any other answer is a newer policy and replaces it.
    const draft = parked.current;
    parked.current = undefined;
    const carries = draft !== undefined && draft.mode === current.mode;
    setDrafts({ domains: carries ? draft.domains : current.allowedDomains.join("\n"), mode: current.mode });
  }, [current]);

  const mode = drafts?.mode ?? current?.mode;
  const allowlist = mode === "domain-allowlist";

  /** Why the mode cannot change right now. `undefined` means it can: the pills
   *  are only disabled for a reason the page can name and show. */
  const blockedReason = busy
    ? TEXT.settings.network.sandbox.switching
    : loaded.error
      ? TEXT.settings.network.sandbox.staleMode
      : undefined;

  const write = async (body: SandboxNetworkSettings): Promise<boolean> => {
    setBusy(true);
    setFailure(undefined);
    try {
      await updateSandboxNetwork(client, body);
      toast(TEXT.settings.network.sandbox.saved, "info");
      loaded.reload();
      return true;
    } catch (reason) {
      setFailure(reason instanceof Error ? reason.message : TEXT.settings.saveFailed);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const choose = async (next: SandboxNetworkMode) => {
    // The same mode is already what the press asked for; the handlers below
    // keep the confirmation from being raised for it at all.
    if (current === undefined || mode === next) return;
    // A press that gets this far anyway (a confirmation accepted while a
    // write started, or a stale page) must not end in silence.
    if (busy) {
      setFailure(TEXT.settings.network.sandbox.switching);
      return;
    }
    if (loaded.error) {
      setFailure(TEXT.settings.network.sandbox.staleMode);
      return;
    }
    if (next === "domain-allowlist") {
      // Nothing to write yet: the service refuses an allowlist with no
      // domains, and the box that takes them is disabled until this mode is
      // chosen. The 保存 under the box writes both together.
      setDrafts({ domains: drafts?.domains ?? current.allowedDomains.join("\n"), mode: next });
      setFailure(undefined);
      return;
    }
    // The pill and the box follow the press at once; a refused write puts the
    // pill back on the policy the server still holds — but not the box back on
    // the server's list, because it is the press that was refused, not the
    // text. Only 开放网络 must not carry a list — the service rejects that mode
    // with domains attached — so it alone clears them. 无网络 keeps the saved
    // list on the wire and the box's text on screen, which is what lets the
    // same hosts — and anything typed but not yet saved — come back when
    // 域名白名单 is picked again.
    const draft = drafts?.domains ?? current.allowedDomains.join("\n");
    if (next === "open") {
      parked.current = undefined;
      setDrafts({ domains: "", mode: next });
      if (await write({ ...current, allowedDomains: [], mode: next })) return;
    } else {
      parked.current = { domains: draft, mode: next };
      setDrafts({ domains: draft, mode: next });
      if (await write({ ...current, mode: next })) return;
      parked.current = undefined;
    }
    setDrafts({ domains: draft, mode: current.mode });
  };

  const saveDomains = async () => {
    if (current === undefined || busy || !allowlist) return;
    const allowedDomains = domainEntries(drafts?.domains ?? "");
    if (allowedDomains.length === 0) {
      setFailure(TEXT.settings.network.sandbox.emptyDomains);
      return;
    }
    // A refused write keeps the draft: the entry is what has to be corrected,
    // and reloading would take it away. The write also ends any claim the last
    // 无网络 press had on the box: what is saved now is the list to show.
    parked.current = undefined;
    await write({ ...current, allowedDomains, mode: "domain-allowlist" });
  };

  return (
    <>
      {/* [mac-direct] The opt-in block above the network rows — see the
          component's own notes for the ordering rationale. Outside the
          LoadGate: it polls the shell bridge, not the service. */}
      <SandboxDirectSettings />
      <LoadGate loaded={loaded}>
        {() => (
          <>
            {current ? (
              <Group heading={TEXT.settings.network.sandbox.heading}>
                <Row hint={TEXT.settings.network.sandbox.scope} title={TEXT.settings.network.sandbox.mode}>
                <Pills
                  disabled={Boolean(blockedReason)}
                  disabledReason={blockedReason}
                  label={TEXT.settings.network.sandbox.mode}
                  onChange={(value) => {
                    const next = value as SandboxNetworkMode;
                    // Already the requested mode: there is nothing to confirm
                    // and nothing to write, so no dialog and no silent no-op.
                    if (next === mode || blockedReason) return;
                    if (next === "open") {
                      // #2427: this question is drawn as the design's one
                      // decision — no context chip (the title already names
                      // 开放网络), no × or rules, 确定 instead of repeating the
                      // choice. The variant is opt-in; the other confirmations
                      // keep the shared shell.
                      onConfirm({
                        accept: TEXT.settings.network.sandbox.modeOpenAccept,
                        body: TEXT.settings.network.sandbox.modeOpenWarning,
                        eyebrow: "",
                        onAccept: () => choose(next),
                        title: TEXT.settings.network.sandbox.modeOpen,
                        variant: "plain",
                      });
                      return;
                    }
                    void choose(next);
                  }}
                  options={MODES.map((option) => ({ label: modeLabel(option), value: option }))}
                  value={mode ?? current.mode}
                />
              </Row>

              <Row title={TEXT.settings.network.sandbox.domains} tone="stack">
                <div className="allowlist-editor">
                  <textarea
                    aria-label={TEXT.settings.network.sandbox.domains}
                    className="field-textarea is-code"
                    disabled={!allowlist || busy}
                    onChange={(event) => {
                      setDrafts({ domains: event.target.value, mode: "domain-allowlist" });
                      setFailure(undefined);
                    }}
                    placeholder={TEXT.settings.network.sandbox.domainsPlaceholder}
                    rows={5}
                    spellCheck={false}
                    value={allowlist ? (drafts?.domains ?? "") : ""}
                  />
                  <div className="allowlist-actions">
                    <button
                      className="secondary-button"
                      disabled={!allowlist || busy}
                      onClick={() => void saveDomains()}
                      type="button"
                    >
                      {TEXT.settings.network.sandbox.saveDomains}
                    </button>
                  </div>
                </div>
              </Row>

              {/* The list above is the starting policy, not a boundary (#1383):
                  an approval widens one execution, a denial and 完全访问 change
                  nothing here, and host execution ignores this policy. */}
              <p className="settings-note">{TEXT.settings.network.sandbox.approvalNote}</p>
            </Group>
          ) : null}

          {failure ? <small className="row-note is-error">{failure}</small> : null}
          </>
        )}
      </LoadGate>
    </>
  );
}
