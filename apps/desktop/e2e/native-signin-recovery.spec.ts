// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify signin recovery through the Electron shell.
 * Steps:
 *   1. Verify that the real browser bridge consumes the fragment and signs the native renderer in with one exchange.
 *   2. Also verify that an expired ticket returned by the browser shows native retry after exchange and writes no account session.
 * Environment: Native Windows Electron and an isolated local product stack. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import type { Page } from "@playwright/test";
import { test, expect } from "./native-signin-fixture.js";

type Renderer = <T>(action: () => T | Promise<T>) => Promise<T>;
type CallbackResult = { flowId: string; error?: string; ticket?: string };
type SignInWindow = Window & {
  sdShell: {
    accountSessionStorage: { getItem(key: string): string | null };
    accountSignIn: { onResult(listener: (result: CallbackResult) => void): () => void };
  };
  recordedSignInResults: CallbackResult[];
};

async function showAccount(render: Renderer) {
  await render(() => document.querySelector<HTMLButtonElement>(".rail-user")!.click());
  await expect.poll(() => render(() => Boolean(document.querySelector(".account-signin")))).toBe(true);
}

function flowIdOf(callback: string): string {
  return new URL(callback).pathname.replace(/^\/callback\//, "");
}

async function startSignIn(render: Renderer, starts: string[]) {
  const previous = starts.length;
  await render(() => document.querySelector<HTMLButtonElement>(".account-signin")!.click());
  await expect.poll(() => starts.length).toBe(previous + 1);
  return starts[previous]!;
}

async function recordResults(render: Renderer) {
  await render(() => {
    const shell = window as SignInWindow;
    shell.recordedSignInResults = [];
    shell.sdShell.accountSignIn.onResult(result => shell.recordedSignInResults.push(result));
  });
}

function receivedResults(render: Renderer) {
  return render(() => (window as SignInWindow).recordedSignInResults);
}

function accountStorage(render: Renderer) {
  return render(() => (window as SignInWindow).sdShell.accountSessionStorage.getItem("sciencediscovery-session"));
}

async function deliver(page: Page, callback: string, query: string, fragment: string) {
  const url = new URL(callback);
  url.search = query;
  url.hash = fragment;
  const result = page.waitForResponse(response =>
    response.request().method() === "POST" && new URL(response.url()).pathname === url.pathname.replace("/callback/", "/result/"));
  const landing = await page.goto(url.href);
  expect(landing?.status()).toBe(200);
  expect((await result).status()).toBe(200);
}

test.describe("Native account recovery through the loopback browser page", {
  tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"],
}, () => {
  test.beforeEach(({ accounts }) => {
    accounts.starts.length = 0;
    accounts.exchanged.length = 0;
  });

  test("the real browser bridge consumes the fragment and signs the native renderer in with one exchange", async ({ native, accounts, page }) => {
    await showAccount(native.renderer);
    await recordResults(native.renderer);
    const callback = await startSignIn(native.renderer, accounts.starts);
    await deliver(page, callback, "?previous=transient", "auth-ticket=" + encodeURIComponent(accounts.ticket));
    await expect(page.locator("#title")).toContainText("Signed in");
    await expect(page).toHaveURL(callback);
    await expect.poll(() => accounts.exchanged).toEqual([accounts.ticket]);
    await expect.poll(() => native.renderer(() => document.querySelector(".account-hero h1")?.textContent)).toBe("Owned native account");
    expect(await receivedResults(native.renderer)).toEqual([{ flowId: flowIdOf(callback), ticket: accounts.ticket }]);
    expect(JSON.parse((await accountStorage(native.renderer))!)).toMatchObject({ refreshToken: accounts.refreshToken });
  });

  test("a provider-declined browser callback unlocks retry and only the fresh flow exchanges a ticket", async ({ native, accounts, page }) => {
    await showAccount(native.renderer);
    await recordResults(native.renderer);
    const initial = await startSignIn(native.renderer, accounts.starts);
    await deliver(page, initial, "?error=user%20declined", "error=stale_fragment_error");
    await expect(page.locator("#title")).toContainText("Sign-in did not complete");
    await expect.poll(() => native.renderer(() => Boolean(document.querySelector(".account-signin-failed")))).toBe(true);
    expect(await receivedResults(native.renderer)).toEqual([{ flowId: flowIdOf(initial), error: "user declined" }]);
    expect(accounts.exchanged).toEqual([]);
    expect(await accountStorage(native.renderer)).toBeNull();
    const fresh = await startSignIn(native.renderer, accounts.starts);
    expect(fresh).not.toBe(initial);
    await deliver(page, fresh, "", "auth-ticket=" + encodeURIComponent(accounts.ticket));
    await expect.poll(() => native.renderer(() => document.querySelector(".account-hero h1")?.textContent)).toBe("Owned native account");
    expect(accounts.exchanged).toEqual([accounts.ticket]);
  });

  test("a browser return without a result leaves the product signed out and releases the spent callback", async ({ native, accounts, page }) => {
    await showAccount(native.renderer);
    await recordResults(native.renderer);
    const callback = await startSignIn(native.renderer, accounts.starts);
    await deliver(page, callback, "", "");
    await expect(page.locator("#status")).toContainText("Return to the app and try again");
    await expect.poll(() => receivedResults(native.renderer)).toEqual([{ flowId: flowIdOf(callback), error: "sign-in failed" }]);
    await expect.poll(() => fetch(callback, { signal: AbortSignal.timeout(500) }).then(() => false, () => true)).toBe(true);
    expect(accounts.exchanged).toEqual([]);
    expect(await accountStorage(native.renderer)).toBeNull();
  });

  test("leaving the account panel after the browser opens releases that callback and permits a fresh sign-in", async ({ native, accounts, page }) => {
    await showAccount(native.renderer);
    const initial = await startSignIn(native.renderer, accounts.starts);
    expect((await fetch(initial, { signal: AbortSignal.timeout(3000) })).status).toBe(200);
    await native.renderer(() => document.querySelector<HTMLButtonElement>(".account-back")!.click());
    await expect.poll(() => fetch(initial, { signal: AbortSignal.timeout(500) }).then(() => false, () => true)).toBe(true);
    expect(accounts.exchanged).toEqual([]);
    await showAccount(native.renderer);
    const fresh = await startSignIn(native.renderer, accounts.starts);
    await deliver(page, fresh, "", "auth-ticket=" + encodeURIComponent(accounts.ticket));
    await expect.poll(() => native.renderer(() => document.querySelector(".account-hero h1")?.textContent)).toBe("Owned native account");
    expect(accounts.exchanged).toEqual([accounts.ticket]);
  });

  test("quitting the app while the browser waits discards the pending flow and no login is persisted", async ({ native, accounts }) => {
    await showAccount(native.renderer);
    const initial = await startSignIn(native.renderer, accounts.starts);
    const before = await fetch(initial, { signal: AbortSignal.timeout(3000) });
    expect(before.status).toBe(200);
    await before.arrayBuffer();
    await native.restartFromTray();
    await expect.poll(() => fetch(initial, { signal: AbortSignal.timeout(500) }).then(() => false, () => true)).toBe(true);
    expect(await accountStorage(native.renderer)).toBeNull();
    expect(accounts.exchanged).toEqual([]);
    await showAccount(native.renderer);
    expect(await native.renderer(() => Boolean(document.querySelector(".account-signin-pending")))).toBe(false);
  });

  test("an expired ticket returned by the browser shows native retry after exchange and writes no account session", async ({ native, accounts, page }) => {
    await showAccount(native.renderer);
    await recordResults(native.renderer);
    const callback = await startSignIn(native.renderer, accounts.starts);
    await deliver(page, callback, "", "auth-ticket=owned-expired-ticket");
    await expect.poll(() => accounts.exchanged).toEqual(["owned-expired-ticket"]);
    await expect.poll(() => native.renderer(() => Boolean(document.querySelector(".account-signin-failed")))).toBe(true);
    expect(await receivedResults(native.renderer)).toEqual([{ flowId: flowIdOf(callback), ticket: "owned-expired-ticket" }]);
    expect(await accountStorage(native.renderer)).toBeNull();
    expect(await native.renderer(() => Boolean(document.querySelector(".account-signin-pending")))).toBe(false);
  });
});
