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

// The runner compiles JSX with the classic runtime, so React has to be in scope.
import React from "react";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { ApiClient } from "../src/api/client.js";
import type { ChatMessage, SessionDetail } from "../src/api/types.js";
import { emptyRunStream, type RunStreamState } from "../src/run-stream/model.js";
import type { RunFailureSettings } from "../src/run-failure.js";
import { getLanguage, setLanguage, TEXT } from "../src/text.js";
import { AssistantTurns } from "../src/views/AssistantTurn.js";
import { Conversation } from "../src/views/Conversation.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});

const client = new Proxy({} as ApiClient, {
  get: () => () => Promise.reject(new Error("no request is expected from a static render")),
});

function render(
  run: Partial<RunStreamState>,
  options: { onOpenSettings?: (group: RunFailureSettings) => void; onRetry?: () => void } = {},
): string {
  return renderToStaticMarkup(
    <AssistantTurns
      client={client}
      onDecide={() => Promise.resolve()}
      onOpenSettings={options.onOpenSettings}
      onRetry={options.onRetry}
      run={{ ...emptyRunStream(), modelName: "m", runId: "r1", ...run }}
      sessionId="s1"
    />,
  );
}

function settingsButton(root: ReactTestInstance): ReactTestInstance | undefined {
  return root.findAll((node) => node.type === "button" && node.props.className === "run-failure-settings")[0];
}

describe("settings entry on a failed run", () => {
  it("takes an authentication failure to the model settings", async () => {
    const chosen: RunFailureSettings[] = [];
    let renderer: ReactTestRenderer | undefined;
    await act(async () => {
      renderer = create(
        <AssistantTurns
          client={client}
          onDecide={() => Promise.resolve()}
          onOpenSettings={(group) => { chosen.push(group); }}
          run={{ ...emptyRunStream(), error: { code: "unauthorized", message: "401" }, modelName: "m", runId: "r1", status: "failed", terminal: true }}
          sessionId="s1"
        />,
      );
    });
    assert.ok(renderer !== undefined);
    const control = settingsButton(renderer.root);
    assert.ok(control !== undefined, "the card draws no settings control");
    await act(async () => { control.props.onClick(); });
    assert.deepEqual(chosen, ["models"]);

    // The card's own sentence already named the registry; the control only makes
    // that destination reachable. No retry yet for a credential the service
    // refused — that entry arrives with the scoped-retry change.
    const html = render({ error: { code: "unauthorized", message: "401" }, status: "failed", terminal: true }, { onOpenSettings: () => {} });
    assert.match(html, /class="run-failure-settings"/u);
    assert.doesNotMatch(html, /class="run-failure-retry"/u);
    assert.ok(html.includes(TEXT.runFailure.openSettings(TEXT.settings.system.groups.models.label)));
  });

  it("sends each class to the pane its own sentence names", () => {
    const cases: Array<[string, RunFailureSettings]> = [
      ["model-credential-missing", "models"],
      ["server-error", "models"],
      ["stream-unreadable", "models"],
      ["invalid-tool-call", "models"],
      ["transport-error", "proxies"],
      ["timeout", "timeouts"],
      ["hyperbot-unconfigured", "hyperbot"],
    ];
    for (const [code, group] of cases) {
      const html = render({ error: { code, message: "failed" }, status: "failed", terminal: true }, { onOpenSettings: () => {} });
      assert.ok(html.includes(TEXT.runFailure.openSettings(TEXT.settings.system.groups[group].label)), `${code} -> ${group}`);
    }
  });

  it("draws no control for a class whose sentence names no in-app place", () => {
    for (const code of ["rate-limited", "semantic-error", "stream-dropped"]) {
      const html = render({ error: { code, message: "failed" }, status: "failed", terminal: true }, { onOpenSettings: () => {} });
      assert.doesNotMatch(html, /class="run-failure-settings"/u, code);
    }
  });

  it("keeps the sentence as information when the surface has no settings dialog", () => {
    const html = render({ error: { code: "unauthorized", message: "401" }, status: "failed", terminal: true });
    assert.match(html, /run-failure-row/u);
    assert.doesNotMatch(html, /class="run-failure-settings"/u);
  });

  it("puts the guide before the retry, and only offers the retry when one exists", () => {
    const html = render(
      { error: { code: "server-error", message: "upstream 502" }, status: "failed", terminal: true },
      { onOpenSettings: () => {}, onRetry: () => {} },
    );
    const guide = html.indexOf("run-failure-settings");
    const retry = html.indexOf("run-failure-retry");
    assert.ok(guide >= 0 && retry >= 0);
    assert.ok(guide < retry, "the settings control leads the action row");
  });

  it("names the destination in the active language", () => {
    const before = getLanguage();
    try {
      setLanguage("zh-CN");
      assert.ok(render({ error: { code: "timeout", message: "opaque" }, status: "failed", terminal: true }, { onOpenSettings: () => {} })
        .includes("去设置 › 超时"));
      setLanguage("en");
      assert.ok(render({ error: { code: "timeout", message: "opaque" }, status: "failed", terminal: true }, { onOpenSettings: () => {} })
        .includes("Open Settings › Timeouts"));
    } finally {
      setLanguage(before);
    }
  });

  it("offers the same route on the deleted-model notice", async () => {
    const chosen: RunFailureSettings[] = [];
    let renderer: ReactTestRenderer | undefined;
    await act(async () => {
      renderer = create(
        <AssistantTurns
          client={client}
          onDecide={() => Promise.resolve()}
          onOpenSettings={(group) => { chosen.push(group); }}
          run={{ ...emptyRunStream(), error: { code: "SESSION_MODEL_UNAVAILABLE", message: "gone" }, modelName: "m", runId: "r1", status: "failed", terminal: true }}
          sessionId="s1"
        />,
      );
    });
    assert.ok(renderer !== undefined);
    const control = settingsButton(renderer.root);
    assert.ok(control !== undefined, "the notice draws no settings control");
    await act(async () => { control.props.onClick(); });
    assert.deepEqual(chosen, ["models"]);
  });

  it("carries the transcript's settings opener all the way to the card", async () => {
    const chosen: string[] = [];
    let renderer: ReactTestRenderer | undefined;
    await act(async () => {
      renderer = create(
        <Conversation
          client={client}
          detail={{ id: "session-1", messages: [] } as unknown as SessionDetail}
          loading={false}
          onDecidePermission={() => Promise.resolve()}
          onOpenConfigurationSettings={(group) => { chosen.push(group); }}
          replays={[]}
          run={{ ...emptyRunStream(), error: { code: "transport-error", message: "ECONNREFUSED" }, modelName: "m", runId: "r1", status: "failed", terminal: true }}
          workspaceFiles={[]}
        />,
      );
    });
    assert.ok(renderer !== undefined);
    const control = settingsButton(renderer.root);
    assert.ok(control !== undefined, "the transcript draws no settings control");
    await act(async () => { control.props.onClick(); });
    assert.deepEqual(chosen, ["proxies"]);
  });

  it("gives a persisted timeout notice the same door", async () => {
    setLanguage("zh-CN");
    const chosen: string[] = [];
    const notice: ChatMessage = {
      content: "execution timed out after 1000 ms",
      createdAt: "2026-01-01T00:00:00.000Z",
      id: "notice-1",
      kind: "timeout_notice",
      role: "assistant",
      timeout: { kind: "runner_exec", reason: "execution timed out after 1000 ms", timeoutMs: 1000 },
    };
    let renderer: ReactTestRenderer | undefined;
    await act(async () => {
      renderer = create(
        <Conversation
          client={client}
          detail={{ id: "session-1", messages: [notice] } as unknown as SessionDetail}
          loading={false}
          onDecidePermission={() => Promise.resolve()}
          onOpenConfigurationSettings={(group) => { chosen.push(group); }}
          replays={[]}
          run={emptyRunStream()}
          workspaceFiles={[]}
        />,
      );
    });
    assert.ok(renderer !== undefined);
    const control = settingsButton(renderer.root);
    assert.ok(control !== undefined, "the persisted notice draws no settings control");
    await act(async () => { control.props.onClick(); });
    assert.deepEqual(chosen, ["timeouts"]);
  });
});
