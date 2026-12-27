// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd.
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

import { useSeatbeltStatus, useShellDirectExecution } from "../../app/shell-bridge.js";
import { useEffect, useState } from "react";
import { getExecutionProvider, type ExecutionProviderReport } from "../../api/settings.js";
import type { ApiClient } from "../../api/client.js";
import { TEXT } from "../../text.js";
import { Group, Row, Switch } from "./rows.js";

/**
 * 设置 › 连接 › 沙箱 (the sandbox block, [mac-direct] relocation).
 *
 * [mac-direct] The installation-level opt-in for direct candidate
 * execution lives here — but only where it exists. The block asks the
 * shell first (`useShellDirectExecution`): a darwin shell answers
 * `available: true` and the switch renders; a Windows shell hard-sets the
 * env flag this row would toggle, and a plain browser has no shell at all,
 * so both hide the section rather than show a switch that does nothing.
 * The hint carries the whole warning — what runs, with whose access, and
 * that each run still confirms — because the switch is the only place the
 * contract is spelled out before the first confirmation dialog.
 *
 * The block sits in the 沙箱网络 page (user call 2026-11-25: everything
 * that governs the sandbox belongs behind one 「沙箱」 entrance — the
 * network rows below it regulate what code inside the sandbox may reach,
 * this block decides whether the sandbox runs at all). The scope
 * difference stands: the network rows are a workspace-level policy (saved
 * through the API, per-workspace), while this switch is an
 * installation-level file. [heading-split] This Group carries its own
 * heading (directExecution.heading, 沙箱/Sandbox) rather than reusing the
 * page-level 沙箱网络 one: two Groups on one page need two names — 「沙箱」
 * for whether the sandbox runs at all, 「沙箱网络」 for what code inside it
 * may reach — or the page would draw the same section rule twice with the
 * same label (round 17 review).
 *
 * [U5c] The status row — the ONE place sandbox health is shown
 * (owner decision 2026-11-23: 初始化不拦截不提示，沙箱监测只在
 * 设置).
 *
 * [windows-desktop] Windows is sandboxed by default too (AppContainer,
 * issue #1690), so its status row renders here as well — but Windows has
 * no opt-in switch (its only reason to run direct is a failed probe), so
 * on win32 the block is the status row alone: no switch, no blast-radius
 * details. The group therefore renders for a darwin shell (switch +
 * status) OR for a win32 shell once the probe answered (status only). A
 * plain browser, Linux and a win32 shell whose probe has not answered yet
 * render nothing — a settings page cannot state a sandbox nobody probed.
 *
 * [W2/B5] The row reads the ROUTER's capability as a second input. The
 * shell verdict is this session's own probe (the fact the user needs),
 * but the router's aggregate is what the stack's executions actually
 * route through: a session whose probe passed while the router answers
 * `sandboxed: false` (a dead launcher the Runner fell back from, a probe
 * the API-side aggregate never confirmed) must not paint the green
 * sentence — the row says the router reports no sandbox instead. The
 * failed verdict and the attached/optedOut modes keep their existing
 * branch order; only the ok branch consults the router. `client` may be
 * absent in tests/embedded contexts; the row then stays on the shell
 * verdict alone (no call, no new failure mode).
 */
interface Props {
  /** The settings API client; when absent the router input is skipped. */
  client?: ApiClient;
}

export function SandboxDirectSettings({ client }: Props = {}) {
  const direct = useShellDirectExecution();
  const { status: sandbox } = useSeatbeltStatus();
  const windows = sandbox?.platform === "win32";
  // W2/B5: the router's live verdict, one read on mount (the probe caches
  // server-side; a re-read only happens when the page re-mounts). Not
  // `remember`-cached: a stale cached verdict must never decide this row.
  // The pull is gated on the block actually rendering: a hidden block
  // (plain browser, Linux, a shell that has not answered yet) must not
  // consume a request — a stubbed page hands out answers in queue order,
  // and a request from a block that paints nothing would starve the next
  // row of the answer it queued. `direct.available` and `windows` are
  // read inside the effect too: they are the render gate's own inputs,
  // so the request's lifecycle follows exactly what the user sees.
  const shouldRender = direct.available || windows;
  const [routerReport, setRouterReport] = useState<ExecutionProviderReport | undefined>(undefined);
  useEffect(() => {
    if (!client || !shouldRender) return;
    let cancelled = false;
    getExecutionProvider(client).then(
      (report) => { if (!cancelled) setRouterReport(report); },
      () => { /* an unreachable router leaves the row on the shell verdict */ },
    );
    return () => { cancelled = true; };
  }, [client, shouldRender]);
  // Only a settled answer counts; a loading/error state must not flip the
  // row off its verdict — the router input augments, it never gates. The
  // optional chain also absorbs a malformed report (no `capability`
  // object): an uninterpretable router answer is no answer, so the row
  // stays on the shell verdict instead of crashing on a field nobody
  // promised (old clients, stubbed tests, a future report shape).
  const routerSandboxed = routerReport?.capability?.sandboxed ?? null;
  const okSentence = windows
    ? TEXT.settings.network.sandbox.status.okWindows
    : TEXT.settings.network.sandbox.status.ok;
  const failedSentence = windows
    ? TEXT.settings.network.sandbox.status.failedWindows
    : TEXT.settings.network.sandbox.status.failed;
  // [F41] The cause and the attached copy fork by platform: the shared
  // failCause table carries macOS semantics (sandbox-exec/Seatbelt/MDM),
  // while Windows spawn-error/exit-code mean a missing launcher and an
  // inconclusive probe; the attached sentence's stop route must name the
  // tool the platform has (Task Manager, not Activity Monitor).
  const failCauseTable = windows
    ? TEXT.settings.network.sandbox.status.failCauseWindows
    : TEXT.settings.network.sandbox.status.failCause;
  const attachedSentence = windows
    ? TEXT.settings.network.sandbox.status.attachedWindows
    : TEXT.settings.network.sandbox.status.attached;

  return shouldRender ? (
    <Group heading={TEXT.settings.network.sandbox.directExecution.heading}>
      {/* [U5c] The status row. [F16] The row's state is derived from BOTH
          inputs — the probe verdict AND the session's effective mode —
          because a row that reads only the probe would claim "sandboxed"
          on an opted-in install whose probe passed, which is the opposite
          of the truth. [F18] The effective mode is the spawn-time
          `directActive` snapshot, not the persisted switch: right after
          a mid-session toggle the live stack is still in its old mode,
          and the row must keep stating the old mode while the switch's
          hint says a restart applies the change. [F21] The FAILED
          verdict wins the branch order: a session whose probe failed
          never renders the green "sandboxed" sentence, whatever
          directActive says — directActive is spawn-time bookkeeping, the
          verdict is the fact the user needs on the row (an
          attach-to-external-stack session may not have the flag set even
          though its env pair is direct). [F26] modeKnown:false means this
          session ADOPTED an already-running stack — its mode is inferred
          from this shell's inputs, not the survivor's env — so the
          ok/optedOut sentences must not assert; the row says "attached,
          not verified" instead. The failed verdict still asserts (the
          probe is this session's own fact, independent of whose process
          runs). */}
      {sandbox ? (
        sandbox.kind === "failed" ? (
          <Row
            hint={`${failedSentence} ${failCauseTable[sandbox.detail.failCode] ?? ""}`.trim()}
            tone="status"
            title={TEXT.settings.network.sandbox.status.field}
          >
            {/* [F12] The probe's own reason + the diagnostic commands ride
                the dot's tooltip — the cause sentence in the hint is
                localized; this is the raw detail. */}
            <span
              className="sandbox-status-dot"
              data-kind="failed"
              title={[sandbox.reason, ...sandbox.diagnostics].join("\n")}
              aria-hidden="true"
            />
          </Row>
        ) : sandbox.modeKnown === false ? (
          <Row
            hint={attachedSentence}
            tone="status"
            title={TEXT.settings.network.sandbox.status.field}
          >
            <span className="sandbox-status-dot" data-kind="attached" aria-hidden="true" />
          </Row>
        ) : sandbox.directActive ? (
          <Row
            hint={direct.enabled
              ? TEXT.settings.network.sandbox.status.optedOut
              : TEXT.settings.network.sandbox.status.optedOutSwitchOff}
            tone="status"
            title={TEXT.settings.network.sandbox.status.field}
          >
            <span className="sandbox-status-dot" data-kind="opted-out" aria-hidden="true" />
          </Row>
        ) : routerSandboxed === false ? (
          // [W2/B5] The session's own probe passed, but the router's live
          // aggregate says the stack's executions are NOT sandboxed (a
          // fallen-back Runner, a probe the API-side router never
          // confirmed). The green sentence would state what the routing
          // layer disproves; the row says what the router reported
          // instead, with the way back named by the same repair route as
          // the failed branch.
          <Row
            hint={windows
              ? TEXT.settings.network.sandbox.status.routerUnsandboxedWindows
              : TEXT.settings.network.sandbox.status.routerUnsandboxed}
            tone="status"
            title={TEXT.settings.network.sandbox.status.field}
          >
            <span className="sandbox-status-dot" data-kind="opted-out" aria-hidden="true" />
          </Row>
        ) : (
          <Row
            hint={okSentence}
            tone="status"
            title={TEXT.settings.network.sandbox.status.field}
          >
            <span className="sandbox-status-dot" data-kind="ok" aria-hidden="true" />
          </Row>
        )
      ) : null}
      {/* [windows-desktop] The opt-in switch and its blast-radius details
          exist only where the switch exists (darwin). A win32 block is the
          status row alone, so it never shows a toggle that does nothing. */}
      {direct.available ? (
        <>
          {/* [hint-split] The lead sentence stays in the Row's hint; the full
              blast radius moves into a native <details> block below it. Two
              readers, two layers: someone deciding reads the expanded list
              once, someone passing by pays only one sentence. <details> keeps
              this state-free (no React state, no focus management) and
              accessible by default; the copy red line (review 2026-11-23) is
              preserved verbatim — every point of the old single-paragraph hint
              is one bullet in hintDetails, and the [U5c] copy tests assert
              over hint + hintDetails combined.
              [F29] The restart clause is the one point that stays in the lead
              hint instead: flipping the switch gives no immediate feedback
              (the status row keeps stating the spawn-time mode until the
              next spawn), so that clause is the only thing that explains the
              window right after the flip — the one moment it matters, it
              must be always visible (review 2026-11-24). */}
          <Row
            hint={TEXT.settings.network.sandbox.directExecution.hint}
            hintVisible
            title={TEXT.settings.network.sandbox.directExecution.field}
          >
            <Switch
              label={TEXT.settings.network.sandbox.directExecution.field}
              onChange={direct.setEnabled}
              value={direct.enabled}
            />
          </Row>
          <details className="direct-execution-details">
            <summary>
              <span className="direct-execution-details-show">{TEXT.settings.network.sandbox.directExecution.showDetails}</span>
              <span className="direct-execution-details-hide">{TEXT.settings.network.sandbox.directExecution.hideDetails}</span>
            </summary>
            <ul>
              {TEXT.settings.network.sandbox.directExecution.hintDetails.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </details>
        </>
      ) : null}
    </Group>
  ) : null;
}
