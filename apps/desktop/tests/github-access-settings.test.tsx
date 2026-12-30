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
 * 设置 › 连接 › GitHub 访问 (Issue #2460).
 *
 * The page registers, replaces and removes the repository-scoped read-only
 * GitHub token that local Runner shell commands see as GH_TOKEN. It reads the
 * sandbox network policy too, because a token is useless while the sandbox
 * cannot reach api.github.com; the page has to say so before the person tries.
 */

import React from "react";
import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { renderToStaticMarkup } from "react-dom/server";
import type { ApiClient } from "../src/api/client.js";
import type { GithubAccessSettings as GithubAccessState, SandboxNetworkSettings } from "../src/api/types.js";
import type { ConfirmRequest, WorkspaceActions, WorkspaceState } from "../src/app/use-workspace.js";
import { setLanguage, TEXT } from "../src/text.js";
import { SystemSettingsDialog } from "../src/views/SystemSettingsDialog.js";
import { GithubAccessSettings } from "../src/views/settings/GithubAccessSettings.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

const { afterEach, test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });
// The settings modal registers its Escape listener on `document`; Node has no
// such thing, so the smallest stand-in that lets the dialog mount is defined.
Object.defineProperty(globalThis, "document", {
  configurable: true,
  writable: true,
  value: { addEventListener() {}, documentElement: { lang: "" }, removeEventListener() {} },
});

afterEach(() => {
  setLanguage("zh-CN");
});

const t = () => TEXT.settings.githubAccess;
const TOKEN = "github_pat_11ABCDEFG_0123456789abcdefghijklmnopqrstuvwxyz";

const OPEN_NETWORK: SandboxNetworkSettings = {
  allowPrivateNetwork: false,
  allowedDomains: [],
  egressProxyPolicy: "inherit",
  mode: "open",
};

type Call = { body?: unknown; method: string; path: string };

interface Api extends ApiClient {
  calls: Call[];
  releases: Array<() => void>;
  release: () => void;
}

/**
 * The page reads two routes (the GitHub access settings and the sandbox
 * network policy) and writes the GitHub access settings with a PUT, then reads
 * them again. The mock is stateful so a reload shows what the server now holds;
 * a held PUT lets a test look at the page while a save is still in flight.
 */
function client(
  initial: GithubAccessState,
  options: { holdWrite?: boolean; network?: SandboxNetworkSettings; tokenError?: string } = {},
): Api {
  let value = { ...initial };
  const calls: Call[] = [];
  const releases: Array<() => void> = [];
  const network = { ...(options.network ?? OPEN_NETWORK), allowedDomains: [...(options.network ?? OPEN_NETWORK).allowedDomains] };
  const api = {
    calls,
    releases,
    release: () => releases.shift()?.(),
    request: async (path: string, init?: { body?: string; method?: string }) => {
      const method = init?.method ?? "GET";
      const body = init?.body === undefined ? undefined : JSON.parse(init.body);
      calls.push({ body, method, path });
      if (path === "/api/sandbox-network-settings" && method === "GET") return { ...network, allowedDomains: [...network.allowedDomains] };
      if (path !== "/api/github-access-settings") throw new Error(`unmocked ${method} ${path}`);
      if (method === "GET") return { ...value };
      if (method === "PUT") {
        if (options.holdWrite) await new Promise<void>((resolve) => releases.push(resolve));
        if (options.tokenError) throw new Error(options.tokenError);
        const next = body as { token: string | null };
        if (next.token === null) value = { tokenConfigured: false };
        else value = { tokenConfigured: true, updatedAt: "2026-12-14T10:00:00.000Z" };
        return { ...value, changed: true };
      }
      throw new Error(`unmocked ${method} ${path}`);
    },
  };
  return api as unknown as Api;
}

async function flush(times = 14): Promise<void> {
  for (let tick = 0; tick < times; tick += 1) await Promise.resolve();
}

interface Mounted {
  confirms: ConfirmRequest[];
  toasts: string[];
  view: ReactTestRenderer;
}

async function mount(api: ApiClient): Promise<Mounted> {
  const confirms: ConfirmRequest[] = [];
  const toasts: string[] = [];
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(React.createElement(GithubAccessSettings, {
      client: api,
      onConfirm: (request: ConfirmRequest) => confirms.push(request),
      toast: (message: string) => toasts.push(message),
    }));
  });
  await act(async () => { await flush(); });
  return { confirms, toasts, view };
}

async function close(view: ReactTestRenderer): Promise<void> {
  await act(async () => { view.unmount(); });
}

async function press(node: ReactTestInstance, event = "onClick"): Promise<void> {
  await act(async () => {
    node.props[event]();
    await flush();
  });
}

function label(node: ReactTestInstance): string {
  return node.children.map((child) => typeof child === "string" ? child : label(child)).join("");
}

function button(root: ReactTestInstance, text: string): ReactTestInstance {
  const found = root.findAll((node) => node.type === "button" && label(node).trim() === text);
  assert.equal(found.length, 1, `expected one button labelled ${text}, found ${found.length}`);
  return found[0]!;
}

function markup(view: ReactTestRenderer): string {
  return JSON.stringify(view.toJSON());
}

function puts(api: Api): Call[] {
  return api.calls.filter((call) => call.method === "PUT");
}

async function fillInput(view: ReactTestRenderer, value: string): Promise<void> {
  const input = view.root.findByType("input");
  await act(async () => {
    input.props.onChange({ target: { value } });
    await flush(2);
  });
}

async function submit(view: ReactTestRenderer): Promise<void> {
  const form = view.root.findByType("form");
  await act(async () => {
    form.props.onSubmit({ preventDefault() {} });
    await flush();
  });
}

test("no token configured: the page says so and offers 配置", async () => {
  const api = client({ tokenConfigured: false });
  const { view, toasts } = await mount(api);
  try {
    const text = markup(view);
    assert.ok(text.includes(t().statusUnconfigured), "the page does not say no token is configured");
    assert.equal(toasts.length, 0);
    // The state is stated once, in the row; the explanatory sentence sits above it.
    assert.ok(text.includes(t().description), "the page does not explain what the token is for");
    const trigger = button(view.root, t().configure);
    assert.equal(trigger.props.disabled, false);
    // The 移除 action only exists while a token is stored.
    assert.equal(view.root.findAll((node) => node.type === "button" && label(node).trim() === t().remove).length, 0,
      "a remove button is shown with nothing configured");
    // With an open network there is no prerequisite warning.
    assert.ok(!text.includes(t().networkHint), "the network hint is shown when the sandbox can reach GitHub");
    // Nothing was written by merely opening the page.
    assert.equal(puts(api).length, 0);
  } finally { await close(view); }
});

test("configured: the page says 已配置, offers 更换 and 移除, and shows when it changed", async () => {
  const api = client({ tokenConfigured: true, updatedAt: "2026-12-14T10:00:00.000Z" });
  const { view } = await mount(api);
  try {
    const text = markup(view);
    assert.ok(text.includes(t().statusConfigured), "the page does not say a token is configured");
    assert.ok(text.includes(t().updatedPrefix), "the page does not show when the token last changed");
    // The token itself never reaches the page.
    assert.ok(!text.includes(TOKEN), "the stored token value is on the page");
    button(view.root, t().replace);
    button(view.root, t().remove);
    assert.equal(view.root.findAll((node) => node.type === "button" && label(node).trim() === t().configure).length, 0,
      "the 配置 button is still shown beside 更换");
  } finally { await close(view); }
});

test("配置 opens a password dialog and saves the trimmed token", async () => {
  const api = client({ tokenConfigured: false });
  const { view, toasts } = await mount(api);
  try {
    await press(button(view.root, t().configure));
    // The modal is labelled with the dialog title and the field is a password
    // field, so the token is masked while it is typed and never autocompleted.
    const dialog = view.root.findByProps({ role: "dialog", "aria-label": t().dialogTitle });
    const input = view.root.findByType("input");
    assert.equal(input.props.type, "password");
    const html = markup(view);
    assert.ok(html.includes(t().dialogHint), "the dialog does not explain which token to create");
    assert.ok(dialog);

    await fillInput(view, `  ${TOKEN}  `);
    await submit(view);

    const writes = puts(api);
    assert.equal(writes.length, 1, "saving writes the token once");
    assert.equal(writes[0]!.path, "/api/github-access-settings");
    assert.deepEqual(writes[0]!.body, { token: TOKEN }, "the token is trimmed before it is sent");
    // The dialog closes and the page re-reads the state the server now holds.
    assert.equal(view.root.findAll((node) => node.type === "form").length, 0, "the dialog stayed open after saving");
    assert.ok(markup(view).includes(t().statusConfigured), "the page still shows the old state");
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0], t().saved);
  } finally { await close(view); }
});

test("the dialog refuses an empty value without calling the server", async () => {
  const api = client({ tokenConfigured: false });
  const { view } = await mount(api);
  try {
    await press(button(view.root, t().configure));
    await fillInput(view, "   ");
    await submit(view);
    assert.equal(puts(api).length, 0, "an empty token was sent to the server");
    assert.ok(markup(view).includes(t().emptyToken), "the dialog does not say the token cannot be empty");
    // The dialog stays open for the correction.
    assert.equal(view.root.findAll((node) => node.type === "form").length, 1);
  } finally { await close(view); }
});

test("a failed save keeps the dialog open and shows the server's refusal", async () => {
  const api = client({ tokenConfigured: false }, { tokenError: "Not a GitHub token" });
  const { view } = await mount(api);
  try {
    await press(button(view.root, t().configure));
    await fillInput(view, "not-a-token");
    await submit(view);
    assert.equal(puts(api).length, 1);
    // The refusal is in the dialog, not a toast that vanishes, so the person can fix the value.
    assert.ok(markup(view).includes("Not a GitHub token"), "the server's refusal is not shown");
    assert.equal(view.root.findAll((node) => node.type === "form").length, 1, "the dialog closed on a failed save");
  } finally { await close(view); }
});

test("the dialog cannot be dismissed while the save is in flight", async () => {
  const api = client({ tokenConfigured: false }, { holdWrite: true });
  const { view } = await mount(api);
  try {
    await press(button(view.root, t().configure));
    await fillInput(view, TOKEN);
    await act(async () => {
      view.root.findByType("form").props.onSubmit({ preventDefault() {} });
      await flush(4);
    });
    const cancel = button(view.root, t().cancel);
    assert.equal(cancel.props.disabled, true, "cancel is pressable while the save is in flight");
    const close = view.root.findByProps({ className: "settings-modal-close" });
    assert.equal(close.props.disabled, true, "the × is pressable while the save is in flight");
    await act(async () => {
      api.release();
      await flush(16);
    });
    assert.ok(markup(view).includes(t().statusConfigured), "the state did not refresh after the held save");
  } finally { await close(view); }
});

test("移除 asks for confirmation, explains the restart, and writes null only on accept", async () => {
  const api = client({ tokenConfigured: true, updatedAt: "2026-12-14T10:00:00.000Z" });
  const { view, confirms, toasts } = await mount(api);
  try {
    await press(button(view.root, t().remove));
    assert.equal(confirms.length, 1, "the removal did not ask for confirmation");
    assert.equal(confirms[0]!.title, t().removeTitle);
    assert.equal(confirms[0]!.body, t().removeBody);
    assert.equal(confirms[0]!.eyebrow, t().eyebrow);
    assert.equal(confirms[0]!.accept, t().remove);
    assert.equal(puts(api).length, 0, "the remove confirmation wrote before it was accepted");

    await act(async () => {
      await confirms[0]!.onAccept();
      await flush();
    });
    const writes = puts(api);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0]!.body, { token: null }, "removal must send an explicit null");
    assert.ok(markup(view).includes(t().statusUnconfigured), "the page still shows the token as configured");
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0], t().removed);
  } finally { await close(view); }
});

test("GitHub access shows live host login and honors the independent network preference", async () => {
  for (const hostNetwork of [true, false]) {
    const api = client({ tokenConfigured: true, execution: { sandbox: "none", shellHome: "host", hostNetwork } },
      { network: { ...OPEN_NETWORK, mode: "none" } });
    const { view } = await mount(api);
    try {
      const text = markup(view);
      assert.ok(text.includes(t().hostLogin));
      assert.equal(text.includes(t().networkHint), !hostNetwork);
      assert.equal(text.includes(t().hostNetwork), hostNetwork);
    } finally { await close(view); }
  }
});

test("a network policy that blocks api.github.com shows the prerequisite hint", async () => {
  // `none` never reaches GitHub.
  const none = client({ tokenConfigured: false }, { network: { ...OPEN_NETWORK, mode: "none" } });
  const noneView = await mount(none);
  try {
    assert.ok(markup(noneView.view).includes(t().networkHint), "no network: the hint is missing");
    assert.equal(noneView.view.root.findAll((node) => node.type === "button" && label(node).trim() === t().openNetwork).length, 1,
      "the hint offers no way to open the sandbox network page");
  } finally { await close(noneView.view); }

  // An allowlist that names other hosts does not help; the exact check is on api.github.com.
  const other = client({ tokenConfigured: false }, {
    network: { ...OPEN_NETWORK, mode: "domain-allowlist", allowedDomains: ["example.org"] },
  });
  const otherView = await mount(other);
  try {
    assert.ok(markup(otherView.view).includes(t().networkHint), "allowlist without api.github.com: the hint is missing");
  } finally { await close(otherView.view); }

  // `open` reaches everything.
  const open = client({ tokenConfigured: true, updatedAt: "2026-12-14T10:00:00.000Z" }, { network: OPEN_NETWORK });
  const openView = await mount(open);
  try {
    assert.ok(!markup(openView.view).includes(t().networkHint), "open network: the hint must not be shown");
  } finally { await close(openView.view); }
});

test("a wildcard allowlist entry that covers api.github.com clears the hint", async () => {
  const api = client({ tokenConfigured: false }, {
    network: { ...OPEN_NETWORK, mode: "domain-allowlist", allowedDomains: ["*.github.com"] },
  });
  const { view } = await mount(api);
  try {
    assert.ok(!markup(view).includes(t().networkHint), "*.github.com covers api.github.com");
  } finally { await close(view); }

  // A :443 suffix matches only that port, and api.github.com over HTTPS is 443.
  const ported = client({ tokenConfigured: false }, {
    network: { ...OPEN_NETWORK, mode: "domain-allowlist", allowedDomains: ["api.github.com:443"] },
  });
  const portedView = await mount(ported);
  try {
    assert.ok(!markup(portedView.view).includes(t().networkHint), "api.github.com:443 covers HTTPS");
  } finally { await close(portedView.view); }

  // A different port does not.
  const wrongPort = client({ tokenConfigured: false }, {
    network: { ...OPEN_NETWORK, mode: "domain-allowlist", allowedDomains: ["api.github.com:8443"] },
  });
  const wrongView = await mount(wrongPort);
  try {
    assert.ok(markup(wrongView.view).includes(t().networkHint), "api.github.com:8443 does not cover HTTPS");
  } finally { await close(wrongView.view); }
});

test("打开沙箱网络 navigates to the sandbox network page", async () => {
  const api = client({ tokenConfigured: false }, { network: { ...OPEN_NETWORK, mode: "none" } });
  const opened: string[] = [];
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(React.createElement(GithubAccessSettings, {
      client: api,
      onConfirm: () => undefined,
      onOpenSandboxNetwork: () => opened.push("sandbox-network"),
      toast: () => undefined,
    }));
  });
  await act(async () => { await flush(); });
  try {
    await press(button(view.root, t().openNetwork));
    assert.deepEqual(opened, ["sandbox-network"]);
  } finally { await close(view); }
});

test("in the settings directory, GitHub 访问 sits under 连接 right after 沙箱网络", () => {
  const markup = renderToStaticMarkup(
    <SystemSettingsDialog
      actions={{ confirmAction: () => undefined, toast: () => undefined } as unknown as WorkspaceActions}
      client={new StubClientNever().asClient()}
      group="github-access"
      onClose={() => undefined}
      onGroupChange={() => undefined}
      onShowGuide={() => undefined}
      signedIn
      state={{} as unknown as WorkspaceState}
    />,
  );
  const menu = markup.slice(0, markup.indexOf("settings-main"));
  const ids = [...menu.matchAll(/id="settings-nav-option-([a-z-]+)"/gu)].map((match) => match[1]);
  const index = ids.indexOf("github-access");
  assert.ok(index >= 0, "the GitHub 访问 entry is missing from the menu");
  assert.equal(ids[index - 1], "sandbox-network", "GitHub 访问 must follow 沙箱网络 in 连接");
  assert.ok(menu.includes(TEXT.settings.system.groups["github-access"].label), "the entry label is missing");
  // The page switch ran: the header carries the page's title, and the pane
  // reads its data on mount, so the loading placeholder is what static markup shows.
  assert.ok(markup.includes(`<h3>${TEXT.settings.system.groups["github-access"].label}</h3>`), "the pane header is missing");
});

test("the English page carries the same key set and wording", async () => {
  setLanguage("en");
  const api = client({ tokenConfigured: false });
  const { view } = await mount(api);
  try {
    const text = markup(view);
    assert.ok(text.includes(TEXT.settings.githubAccess.statusUnconfigured));
    assert.equal(TEXT.settings.system.groups["github-access"].label, "GitHub access");
    assert.ok(text.includes(TEXT.settings.githubAccess.description));
  } finally { await close(view); }
  // Both dictionaries carry the same keys, so a missing English sentence is a
  // compile error rather than a blank label — pinned here at runtime too.
  const enKeys = Object.keys(TEXT.settings.githubAccess).sort();
  setLanguage("zh-CN");
  assert.deepEqual(enKeys, Object.keys(TEXT.settings.githubAccess).sort());
});

class StubClientNever {
  request = () => new Promise<never>(() => undefined);
  asClient(): ApiClient {
    return this as unknown as ApiClient;
  }
}

test("an unreadable GitHub token can be replaced or removed", async () => {
  const { view } = await mount(client({ tokenConfigured: true, tokenUnreadable: true }));
  try {
    assert.ok(markup(view).includes(t().statusUnreadable));
    button(view.root, t().replace);
    button(view.root, t().remove);
  } finally { await close(view); }
});
