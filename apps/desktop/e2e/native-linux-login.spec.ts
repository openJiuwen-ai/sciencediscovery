// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

/**
 * E2E-META
 * Purpose: Verify the M02 user sign-in journey through native Electron with an owned Huawei account protocol.
 * Steps:
 *   1. Sign in through a real loopback callback and controlled external browser, then use and renew the account session.
 *   2. Exercise cancellation, duplicate/races, faults, permissions and persistence across real process restart and sign-out.
 * Environment: Native Linux Electron under WSLg, real main/preload, local API and Electron safeStorage session store; JiuwenSwarm is not used by sign-in journeys.
 * Type: mocked
 * LLM: None; no model turn is sent.
 * WebSearch: None. PaperSources: None. MCP: None.
 * OtherExternal: Mock Huawei authorization/account/credits HTTP service on loopback only; this is high-fidelity system E2E for the owned external protocol, not real-Huawei-account evidence.
 * Credentials: Random test-owned tokens only. CostSideEffects: isolated temporary application data and userData.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, expect, installControlledBrowser, openedBrowserUrls, showSignedOutAccount, clickSignIn, waitForOpenedUrl, rendererCall, waitForAccountName, storedAccount, waitForRefresh, waitForStoredAccount, apiCatalog, type MockLoginAccounts } from './native-linux-login-fixture.js';

const tags = ['@category:st', '@status:reviewed', '@isolation:global', '@os:linux', '@arch:amd64', '@model:mock', '@mocked', '@suite:m02-login-e2e'];
const USER_A = 'M02 用户甲';
const USER_B = 'M02 用户乙';
type Native = any;

async function openBrowserAt(page: any, native: Native, count: number): Promise<string> {
  const opened = await waitForOpenedUrl(native, count);
  await page.goto(opened);
  await expect(page.locator('h1')).toHaveText('模拟华为账号授权');
  return opened;
}
async function loginWithBrowser(native: Native, accounts: MockLoginAccounts, page: any, expected = USER_A): Promise<{ opened: string; session: any }> {
  await clickSignIn(native);
  const opened = await openBrowserAt(page, native, accounts.starts.length + 1);
  await page.locator('#approve').click();
  await waitForAccountName(native, expected);
  const stored = await storedAccount(native);
  const session = accounts.activeSessions().find((item) => item.refresh === stored?.refreshToken);
  expect(session, 'the signed-in renderer must hold the service-issued active session').toBeTruthy();
  return { opened, session };
}
async function beginFromAccount(native: Native, page: any, accounts: MockLoginAccounts, expected = USER_A): Promise<{ opened: string; refresh: string }> {
  await clickSignIn(native);
  const opened = await openBrowserAt(page, native, accounts.starts.length + 1);
  await page.locator('#approve').click();
  await waitForAccountName(native, expected);
  const stored = await storedAccount(native);
  return { opened, refresh: String(stored?.refreshToken ?? '') };
}
async function signOut(native: Native, confirm = true): Promise<void> {
  await rendererCall(native, () => { const button = document.querySelector<HTMLButtonElement>('.account-signout'); if (!button) throw new Error('missing .account-signout'); button.click(); });
  await expect.poll(() => rendererCall(native, () => Boolean(document.querySelector('.modal-panel'))), { timeout: 5000 }).toBe(true);
  if (!confirm) {
    await rendererCall(native, () => { const button = [...document.querySelectorAll<HTMLButtonElement>('.modal-panel button')].find((item) => item.textContent?.includes('取消')); if (!button) throw new Error('missing cancel'); button.click(); });
    await expect.poll(() => rendererCall(native, () => Boolean(document.querySelector('.modal-panel'))), { timeout: 5000 }).toBe(false);
    return;
  }
  await rendererCall(native, () => { const button = [...document.querySelectorAll<HTMLButtonElement>('.modal-panel button')].find((item) => item.textContent?.includes('退出登录')); if (!button) throw new Error('missing confirm sign-out'); button.click(); });
  await expect.poll(() => rendererCall(native, () => Boolean(document.querySelector('.account-signin'))), { timeout: 10_000 }).toBe(true);
}
async function waitForWorkspace(native: Native): Promise<void> {
  await expect.poll(() => rendererCall(native, () => Boolean(document.querySelector('.rail-user'))), { timeout: 60_000 }).toBe(true);
}
async function openAccount(native: Native): Promise<void> {
  await waitForWorkspace(native);
  const already = await rendererCall(native, () => Boolean(document.querySelector('.account-page')));
  if (!already) await rendererCall(native, () => { const button = document.querySelector<HTMLButtonElement>('.rail-user'); if (!button) throw new Error('missing rail user'); button.click(); });
  await expect.poll(() => rendererCall(native, () => Boolean(document.querySelector('.account-page'))), { timeout: 20_000 }).toBe(true);
}

test.describe('M02 user login - mock-account native system E2E', { tag: tags }, () => {
  test.beforeEach(async ({ loginAccounts }) => { loginAccounts.reset(); });

  test('LOGIN-01 normal: first sign-in through controlled Huawei browser enters the workspace with one usable credits model', async ({ native, loginAccounts, product, page }) => {
    loginAccounts.configure({ user: 'A', newUser: true }); await installControlledBrowser(native); await showSignedOutAccount(native);
    const { opened, session } = await loginWithBrowser(native, loginAccounts, page);
    expect(opened).toContain('/v1/auth/huawei/start?returnUrl='); expect(loginAccounts.exchanges).toHaveLength(1); expect(loginAccounts.callsTo('/v1/auth/ticket')).toHaveLength(1);
    expect(session.user).toBe('A'); await expect.poll(() => rendererCall(native, () => [...document.querySelectorAll('.account-metric')].map((node) => node.textContent ?? '').join(' | ')), { timeout: 15_000 }).toContain('125.000');
    const metrics = await rendererCall(native, () => [...document.querySelectorAll('.account-metric')].map((node) => node.textContent ?? '').join(' | ')); expect(metrics).toContain('200.000');
    const catalog = await apiCatalog(product); expect(catalog.providers.filter((item) => item.name === '华为账号积分')).toHaveLength(1); expect(catalog.models.map((item) => item.model)).toContain('m02-credit-current');
    expect(loginAccounts.callsTo('/v1/models').some((call) => call.authorization === 'Bearer ' + session.access)).toBe(true);
  });

  test('LOGIN-02 normal: returning sign-in restores credits without duplicating provider or model', async ({ native, loginAccounts, product, page }) => {
    loginAccounts.configure({ user: 'A', newUser: false }); await installControlledBrowser(native); await showSignedOutAccount(native);
    const first = await loginWithBrowser(native, loginAccounts, page); const before = await apiCatalog(product);
    await signOut(native, true);
    loginAccounts.configure({ user: 'A', newUser: false });
    const second = await beginFromAccount(native, page, loginAccounts); expect(second.refresh).not.toBe(first.session.refresh);
    await waitForAccountName(native, USER_A); const after = await apiCatalog(product);
    expect(after.providers.filter((item) => item.name === '华为账号积分')).toHaveLength(1); expect(after.models.map((item) => item.model).sort()).toEqual(before.models.map((item) => item.model).sort());
    expect(loginAccounts.exchanges).toHaveLength(2); expect(loginAccounts.activeSessions()).toHaveLength(1); expect(loginAccounts.activeSessions()[0]!.refresh).toBe(second.refresh);
  });

  test('LOGIN-03 state: a short-lived access credential renews in the background and new calls use the rotated token', async ({ native, loginAccounts, page }) => {
    loginAccounts.configure({ user: 'A', accessExpiresIn: 62 }); await installControlledBrowser(native); await showSignedOutAccount(native);
    const { session: first } = await loginWithBrowser(native, loginAccounts, page);
    await waitForRefresh(loginAccounts, 1); await expect.poll(() => loginAccounts.activeSessions().length, { timeout: 10_000 }).toBe(1);
    const active = loginAccounts.activeSessions(); expect(active[0]!.refresh).not.toBe(first.refresh); expect(first.rotated).toBe(true);
    await waitForStoredAccount(native, active[0]!.refresh); const stored = await storedAccount(native); expect(stored?.refreshToken).toBe(active[0]!.refresh); expect(stored?.accessToken).toBe(active[0]!.access);
    await expect.poll(() => loginAccounts.callsTo('/v1/models').some((call) => call.authorization === 'Bearer ' + active[0]!.access), { timeout: 10_000 }).toBe(true);
    await waitForAccountName(native, USER_A); expect(loginAccounts.exchanges).toHaveLength(1);
  });

  test('LOGIN-04 state: a revoked session is discarded locally when renewal is refused', async ({ native, loginAccounts, page }) => {
    loginAccounts.configure({ user: 'A', accessExpiresIn: 62 }); await installControlledBrowser(native); await showSignedOutAccount(native);
    const { session } = await loginWithBrowser(native, loginAccounts, page); loginAccounts.revokeAllSessions(); expect(session.revoked).toBe(true);
    await waitForRefresh(loginAccounts, 1); await expect.poll(async () => await storedAccount(native), { timeout: 15_000 }).toBeNull();
    expect(loginAccounts.activeSessions()).toHaveLength(0);
    await expect.poll(() => rendererCall(native, () => Boolean(document.querySelector('.account-hero h1'))), { timeout: 15_000 }).toBe(false);
    expect(loginAccounts.callsTo('/v1/models').filter((call) => call.authorization === 'Bearer ' + session.access).length).toBeGreaterThanOrEqual(1);
  });

  test('LOGIN-05 state: sign-out asks first; cancel keeps login and confirm revokes the session', async ({ native, loginAccounts, page }) => {
    loginAccounts.configure({ user: 'A' }); await installControlledBrowser(native); await showSignedOutAccount(native);
    const { session } = await loginWithBrowser(native, loginAccounts, page);
    await signOut(native, false); await waitForAccountName(native, USER_A); expect(session.revoked).toBe(false); expect((await storedAccount(native))?.refreshToken).toBe(session.refresh);
    await signOut(native, true); await expect.poll(() => session.revoked, { timeout: 10_000 }).toBe(true); await expect.poll(() => loginAccounts.activeSessions().length, { timeout: 10_000 }).toBe(0); expect(await storedAccount(native)).toBeNull();
    expect(await rendererCall(native, () => Boolean(document.querySelector('.account-signout')))).toBe(false);
  });

  test('LOGIN-06 boundary: opaque ticket containing URL-reserved characters survives the real browser round trip', async ({ native, loginAccounts, page }) => {
    const opaque = 'm02+opaque/ticket=7'; loginAccounts.configure({ user: 'A', ticketValue: opaque }); await installControlledBrowser(native); await showSignedOutAccount(native);
    const { opened } = await loginWithBrowser(native, loginAccounts, page); expect(decodeURIComponent(opened)).toContain('returnUrl='); expect(loginAccounts.exchanges).toEqual([opaque]);
    expect(page.url()).not.toContain('auth-ticket'); expect(await loginAccounts.callsTo('/v1/auth/ticket')[0]?.body?.ticket).toBe(opaque);
    expect((await storedAccount(native))?.refreshToken).toBe(loginAccounts.activeSessions()[0]!.refresh);
  });

  test('LOGIN-07 boundary: malformed successful exchange leaves no partial identity and a fresh login succeeds', async ({ native, loginAccounts, product, page }) => {
    const providersBefore = (await apiCatalog(product)).providers.filter((item) => item.name === '华为账号积分').length; const modelsBefore = (await apiCatalog(product)).models.length;
    loginAccounts.configure({ user: 'A', malformedExchange: true }); await installControlledBrowser(native); await showSignedOutAccount(native);
    await clickSignIn(native); await openBrowserAt(page, native, 1); await page.locator('#approve').click();
    await expect.poll(() => rendererCall(native, () => Boolean(document.querySelector('.account-signin-failed'))), { timeout: 20_000 }).toBe(true);
    expect(loginAccounts.sessions).toHaveLength(0); expect(await storedAccount(native)).toBeNull(); const during = await apiCatalog(product); expect(during.providers.filter((item) => item.name === '华为账号积分')).toHaveLength(providersBefore); expect(during.models).toHaveLength(modelsBefore);
    await clickSignIn(native); await openBrowserAt(page, native, 2); await page.locator('#approve').click(); await waitForAccountName(native, USER_A);
    expect(loginAccounts.exchanges).toHaveLength(2); expect(loginAccounts.activeSessions()).toHaveLength(1); const after = await apiCatalog(product); expect(after.providers.filter((item) => item.name === '华为账号积分')).toHaveLength(Math.max(1, providersBefore)); expect(after.models.map((item) => item.model)).toContain('m02-credit-current');
  });

  test('LOGIN-08 race: rapid duplicate sign-in activation produces one effective session and one exchange', async ({ native, loginAccounts, product, page }) => {
    loginAccounts.configure({ user: 'A' }); await installControlledBrowser(native); await showSignedOutAccount(native);
    await rendererCall(native, () => { const button = document.querySelector<HTMLButtonElement>('.account-signin'); if (!button) throw new Error('missing sign-in'); button.click(); button.click(); });
    await expect.poll(async () => (await openedBrowserUrls(native)).length, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
    const opened = (await openedBrowserUrls(native)).at(-1)!; await page.goto(opened); await page.locator('#approve').click(); await waitForAccountName(native, USER_A);
    expect(loginAccounts.activeSessions()).toHaveLength(1); expect(loginAccounts.exchanges).toHaveLength(1); expect((await apiCatalog(product)).providers.filter((item) => item.name === '华为账号积分')).toHaveLength(1);
  });

  test('LOGIN-09 race: after cancelling A and signing in as B, A late browser completion cannot replace B', async ({ native, loginAccounts, page }) => {
    loginAccounts.configure({ user: 'A' }); await installControlledBrowser(native); await showSignedOutAccount(native);
    await clickSignIn(native); const openedA = await openBrowserAt(page, native, 1);
    await expect.poll(() => rendererCall(native, () => Boolean(document.querySelector('.account-secondary'))), { timeout: 10_000 }).toBe(true);
    await rendererCall(native, () => { const button = document.querySelector<HTMLButtonElement>('.account-secondary'); if (!button) throw new Error('missing cancel'); button.click(); });
    await expect.poll(() => rendererCall(native, () => Boolean(document.querySelector('.account-signin'))), { timeout: 10_000 }).toBe(true);
    loginAccounts.configure({ user: 'B' }); await clickSignIn(native); const pageB = await page.context().newPage(); const openedB = await openBrowserAt(pageB, native, 2);
    await pageB.locator('#approve').click(); await waitForAccountName(native, USER_B); const bStored = await storedAccount(native);
    await page.locator('#approve').evaluate((anchor: any) => anchor.click()); await page.waitForTimeout(800);
    await waitForAccountName(native, USER_B); expect(await storedAccount(native)).toEqual(bStored);
    const active = loginAccounts.activeSessions(); expect(active).toHaveLength(1); expect(active[0]!.user).toBe('B'); expect(loginAccounts.exchanges).toHaveLength(1); expect(openedA).not.toBe(openedB); await pageB.close();
  });

  test('LOGIN-10 race: repeating a spent callback ticket cannot exchange again or create another session', async ({ native, loginAccounts, product, page }) => {
    loginAccounts.configure({ user: 'A', ticketValue: 'm02-one-shot-replay' }); await installControlledBrowser(native); await showSignedOutAccount(native);
    const { opened } = await loginWithBrowser(native, loginAccounts, page); const ticket = loginAccounts.exchanges[0]!; const callback = new URL(opened).searchParams.get('returnUrl')!;
    const replayResponse = await page.goto(callback + '#auth-ticket=' + encodeURIComponent(ticket)).catch(() => null); expect(replayResponse?.status() ?? 0).not.toBe(200); await page.waitForTimeout(400);
    expect(loginAccounts.exchanges).toHaveLength(1); const storedBefore = await storedAccount(native);
    const replay = await fetch(loginAccounts.origin + '/v1/auth/ticket', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket }) });
    expect(replay.status).toBe(401); expect(loginAccounts.sessions).toHaveLength(1); expect(loginAccounts.activeSessions()).toHaveLength(1); expect(loginAccounts.tickets[0]!.used).toBe(true); expect((await storedAccount(native))?.refreshToken).toBe(storedBefore?.refreshToken); expect((await apiCatalog(product)).providers.filter((item) => item.name === '华为账号积分')).toHaveLength(1);
  });

  test('LOGIN-11 fault: exchange outage after browser approval writes nothing; retry with a fresh flow signs in', async ({ native, loginAccounts, product, page }) => {
    const providersBefore = (await apiCatalog(product)).providers.filter((item) => item.name === '华为账号积分').length; const modelsBefore = (await apiCatalog(product)).models.length;
    loginAccounts.configure({ user: 'A', exchangeFailures: 1 }); await installControlledBrowser(native); await showSignedOutAccount(native);
    await clickSignIn(native); await openBrowserAt(page, native, 1); await page.locator('#approve').click();
    await expect.poll(() => rendererCall(native, () => Boolean(document.querySelector('.account-signin-failed'))), { timeout: 20_000 }).toBe(true);
    expect(loginAccounts.sessions).toHaveLength(0); expect(await storedAccount(native)).toBeNull(); const during = await apiCatalog(product); expect(during.providers.filter((item) => item.name === '华为账号积分')).toHaveLength(providersBefore); expect(during.models).toHaveLength(modelsBefore);
    await clickSignIn(native); await openBrowserAt(page, native, 2); await page.locator('#approve').click(); await waitForAccountName(native, USER_A);
    expect(loginAccounts.exchanges).toHaveLength(2); expect(loginAccounts.activeSessions()).toHaveLength(1); const after = await apiCatalog(product); expect(after.providers.filter((item) => item.name === '华为账号积分')).toHaveLength(Math.max(1, providersBefore)); expect(after.models.map((item) => item.model)).toContain('m02-credit-current');
  });

  test('LOGIN-12 fault: a transient renewal outage keeps the cached login usable and recovery rotates on wake', async ({ native, loginAccounts, page }) => {
    loginAccounts.configure({ user: 'A', accessExpiresIn: 62, refreshFailures: 1 }); await installControlledBrowser(native); await showSignedOutAccount(native);
    const { session } = await loginWithBrowser(native, loginAccounts, page); await waitForRefresh(loginAccounts, 1);
    await waitForAccountName(native, USER_A); expect(session.revoked).toBe(false); expect(session.rotated).toBe(false); await waitForStoredAccount(native, session.refresh);
    await rendererCall(native, () => { window.dispatchEvent(new Event('focus')); });
    await waitForRefresh(loginAccounts, 2); await expect.poll(() => { const active = loginAccounts.activeSessions(); return active.length === 1 && active[0]!.refresh !== session.refresh; }, { timeout: 10_000 }).toBe(true);
    const active = loginAccounts.activeSessions(); expect(active[0]!.revoked).toBe(false); await waitForStoredAccount(native, active[0]!.refresh); await waitForAccountName(native, USER_A);
  });

  test('LOGIN-13 security: ticket and refresh credential never appear in URL, renderer storage, plaintext disk or logs', async ({ native, loginAccounts, page }) => {
    loginAccounts.configure({ user: 'A' }); await installControlledBrowser(native); await showSignedOutAccount(native);
    const { session } = await loginWithBrowser(native, loginAccounts, page); const ticket = loginAccounts.exchanges[0]!;
    expect(page.url()).not.toContain(ticket); expect(page.url()).not.toContain('auth-ticket');
    const lsDump = await rendererCall(native, () => { const out: Record<string, string> = {}; for (let index = 0; index < localStorage.length; index += 1) { const key = localStorage.key(index)!; out[key] = localStorage.getItem(key) ?? ''; } return JSON.stringify(out); });
    expect(lsDump).not.toContain(session.refresh); expect(lsDump).not.toContain(session.access); expect(lsDump).not.toContain(ticket); expect(lsDump).not.toContain('sciencediscovery-session');
    const sealed = await readFile(join(native.userData, 'account-session.bin'), 'utf8'); expect(sealed.length).toBeGreaterThan(20); expect(sealed).not.toContain(session.refresh); expect(sealed).not.toContain(session.access); expect(sealed).not.toContain(ticket); expect(sealed).not.toContain(USER_A);
    const logs = await readFile(join(native.userData, 'logs', 'shell.log'), 'utf8'); expect(logs).not.toContain(session.refresh); expect(logs).not.toContain(session.access); expect(logs).not.toContain(ticket);
    expect(loginAccounts.callsTo('/v1/models').every((call) => call.authorization === 'Bearer ' + session.access)).toBe(true); expect((await storedAccount(native))?.refreshToken).toBe(session.refresh);
  });

  test('LOGIN-14 security: signing out A then signing in B isolates profile, balance, ledger and credentials', async ({ native, loginAccounts, product, page }) => {
    loginAccounts.configure({ user: 'A' }); await installControlledBrowser(native); await showSignedOutAccount(native);
    const { session: a } = await loginWithBrowser(native, loginAccounts, page); await signOut(native, true); await expect.poll(() => a.revoked, { timeout: 10_000 }).toBe(true);
    loginAccounts.configure({ user: 'B' }); const { session: b } = await loginWithBrowser(native, loginAccounts, page, USER_B);
    expect(b.user).toBe('B'); expect(b.refresh).not.toBe(a.refresh); expect(loginAccounts.activeSessions().map((item) => item.user)).toEqual(['B']);
    await expect.poll(() => rendererCall(native, () => document.querySelector('.account-scroll')?.textContent ?? ''), { timeout: 15_000 }).toContain('88.000');
    const text = await rendererCall(native, () => document.querySelector('.account-scroll')?.textContent ?? ''); expect(text).toContain(USER_B); expect(text).not.toContain(USER_A); expect(text).not.toContain('125.000'); expect(text).not.toContain('ledger-a-only');
    const old = await fetch(loginAccounts.origin + '/v1/me', { headers: { authorization: 'Bearer ' + a.access } }); expect(old.status).toBe(401);
    expect((await apiCatalog(product)).providers.filter((item) => item.name === '华为账号积分')).toHaveLength(1); expect((await storedAccount(native))?.refreshToken).toBe(b.refresh);
  });

  test('LOGIN-15 persistence: hiding session data survives a real Electron exit and relaunch without another browser exchange', async ({ native, loginAccounts, page }) => {
    loginAccounts.configure({ user: 'A' }); await installControlledBrowser(native); await showSignedOutAccount(native);
    const { session } = await loginWithBrowser(native, loginAccounts, page);
    await native.restart(); await openAccount(native); await waitForAccountName(native, USER_A);
    expect((await storedAccount(native))?.refreshToken).toBe(session.refresh); expect(loginAccounts.activeSessions()).toHaveLength(1); expect(loginAccounts.exchanges).toHaveLength(1); expect(loginAccounts.callsTo('/v1/auth/ticket')).toHaveLength(1);
    await expect.poll(() => rendererCall(native, () => [...document.querySelectorAll('.account-metric')].map((node) => node.textContent ?? '').join(' | ')), { timeout: 15_000 }).toContain('125.000');
  });

  test('LOGIN-16 persistence: a rotated refresh credential survives restart and the retired credential is never replayed', async ({ native, loginAccounts, page }) => {
    loginAccounts.configure({ user: 'A', accessExpiresIn: 61 }); await installControlledBrowser(native); await showSignedOutAccount(native);
    await loginWithBrowser(native, loginAccounts, page); await waitForRefresh(loginAccounts, 1);
    await expect.poll(() => loginAccounts.sessions.filter((item) => item.rotated).length, { timeout: 10_000 }).toBe(1);
    const first = loginAccounts.sessions[0]!; const rotated = loginAccounts.sessions[1]!; expect(rotated.rotated).toBe(false); await waitForStoredAccount(native, rotated.refresh);
    loginAccounts.configure({ accessExpiresIn: 3600 }); await native.restart(); await waitForWorkspace(native);
    await rendererCall(native, () => { window.dispatchEvent(new Event('focus')); }); await waitForRefresh(loginAccounts, 2, 20_000);
    await expect.poll(() => loginAccounts.sessions.filter((item) => item.rotated).length, { timeout: 10_000 }).toBe(2);
    await openAccount(native); await waitForAccountName(native, USER_A);
    const refreshBodies = loginAccounts.callsTo('/v1/auth/refresh').map((call) => String(call.body?.refreshToken ?? ''));
    expect(refreshBodies[0]).toBe(first.refresh); expect(refreshBodies[1]).toBe(rotated.refresh); expect(refreshBodies.filter((value) => value === first.refresh)).toHaveLength(1);
    const active = loginAccounts.activeSessions(); expect(active).toHaveLength(1); expect(active[0]!.revoked).toBe(false); expect(loginAccounts.sessions.some((item) => item.revoked)).toBe(false); await waitForStoredAccount(native, active[0]!.refresh);
  });

  test('LOGIN-17 persistence: confirmed sign-out clears local and remote identity across real process restart', async ({ native, loginAccounts, page }) => {
    loginAccounts.configure({ user: 'A' }); await installControlledBrowser(native); await showSignedOutAccount(native);
    const { session } = await loginWithBrowser(native, loginAccounts, page); await signOut(native, true); await expect.poll(() => session.revoked, { timeout: 10_000 }).toBe(true); await expect.poll(() => loginAccounts.activeSessions().length, { timeout: 10_000 }).toBe(0); expect(await storedAccount(native)).toBeNull();
    const meCalls = loginAccounts.callsTo('/v1/me').length; const gatewayCalls = loginAccounts.callsTo('/v1/models').length;
    await native.restart(); await waitForWorkspace(native); await rendererCall(native, () => { const button = document.querySelector<HTMLButtonElement>('.rail-user'); if (!button) throw new Error('missing rail user'); button.click(); });
    await expect.poll(() => rendererCall(native, () => Boolean(document.querySelector('.account-signin'))), { timeout: 20_000 }).toBe(true);
    expect(await storedAccount(native)).toBeNull(); expect(await rendererCall(native, () => Boolean(document.querySelector('.account-hero h1')))).toBe(false);
    expect(loginAccounts.callsTo('/v1/me').length).toBe(meCalls); expect(loginAccounts.callsTo('/v1/models').length).toBe(gatewayCalls);
  });
});
