// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

/**
 * E2E-META
 * Purpose: Verify M02 account, credits and sign-in client error handling when the owned account service is unreachable, resets connections, hangs, fails transiently or responds slowly.
 * Steps:
 *   1. Sign in through the real Linux Electron shell and controlled browser using the stateful mock Huawei account protocol.
 *   2. Inject real loopback HTTP faults at the external dependency boundary and inspect the production renderer alerts, pending state, unavailable metrics and recovery.
 * Environment: Native Linux Electron under WSLg, real main/preload/renderer, local API and safeStorage account-session store; only the external Huawei account dependency is owned by the fixture.
 * Type: mocked
 * LLM: None; no model turn is sent.
 * WebSearch: None. PaperSources: None. MCP: None.
 * OtherExternal: Stateful mock Huawei authorization/account/credits HTTP service on loopback; fault injection affects only this owned dependency, not the real local API or Electron process.
 * Credentials: Random test-owned tokens only. CostSideEffects: isolated temporary application data and userData.
 */

import { test, expect, installControlledBrowser, openedBrowserUrls, showSignedOutAccount, clickSignIn, waitForOpenedUrl, rendererCall, waitForAccountName, storedAccount, waitForRefresh, waitForStoredAccount, apiCatalog, type MockLoginAccounts } from './native-linux-login-fixture.js';

const tags = ['@category:st', '@status:reviewed', '@isolation:global', '@os:linux', '@arch:amd64', '@model:mock', '@mocked', '@suite:m02-account-outage-e2e'];
const USER_A = 'M02 用户甲';
const UNAVAILABLE = '暂不可用';
const GOOD_BALANCE = '125.000';
type Native = any;
type AccountView = { open: boolean; error: string; alerts: Array<{ role: string | null; text: string }>; metrics: string[]; ledgerRows: number; text: string };

async function openBrowserAt(page: any, native: Native, count: number): Promise<string> {
  const opened = await waitForOpenedUrl(native, count);
  await page.goto(opened);
  await expect(page.locator('h1')).toHaveText('模拟华为账号授权');
  return opened;
}
async function loginWithBrowser(native: Native, accounts: MockLoginAccounts, page: any): Promise<any> {
  await clickSignIn(native);
  await openBrowserAt(page, native, accounts.starts.length + 1);
  await page.locator('#approve').click();
  await waitForAccountName(native, USER_A);
  const stored = await storedAccount(native);
  const session = accounts.activeSessions().find((item) => item.refresh === stored?.refreshToken);
  expect(session, 'the signed-in renderer must hold the service-issued active session').toBeTruthy();
  return session;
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
async function closeAccount(native: Native): Promise<void> {
  const open = await rendererCall(native, () => Boolean(document.querySelector('.account-page')));
  if (!open) return;
  await rendererCall(native, () => { const button = document.querySelector<HTMLButtonElement>('.rail-nav button.rail-item'); if (!button) throw new Error('missing task rail item'); button.click(); });
  await expect.poll(() => rendererCall(native, () => Boolean(document.querySelector('.account-page'))), { timeout: 10_000 }).toBe(false);
}
async function accountView(native: Native): Promise<AccountView> {
  return rendererCall(native, () => {
    const page = document.querySelector('.account-page');
    if (!page) return { open: false, error: '', alerts: [], metrics: [], ledgerRows: 0, text: '' };
    const alerts = [...page.querySelectorAll('[role="alert"]')].map((node) => ({ role: node.getAttribute('role'), text: (node.textContent ?? '').trim() }));
    return {
      open: true,
      error: document.querySelector('.account-error')?.textContent?.trim() ?? '',
      alerts,
      metrics: [...page.querySelectorAll('.account-metric strong')].map((node) => (node.textContent ?? '').trim()),
      ledgerRows: page.querySelectorAll('.account-ledger-row').length,
      text: document.querySelector('.account-scroll')?.textContent ?? '',
    };
  });
}
async function waitForAccountError(native: Native, timeout = 10_000): Promise<AccountView> {
  await expect.poll(async () => (await accountView(native)).error, { timeout }).not.toBe('');
  return accountView(native);
}
async function expectUnavailable(view: AccountView): Promise<void> {
  expect(view.open).toBe(true);
  expect(view.alerts).toContainEqual({ role: 'alert', text: view.error });
  expect(view.metrics).toHaveLength(4);
  for (const metric of view.metrics) expect(metric).toContain(UNAVAILABLE);
  expect(view.text).not.toContain(GOOD_BALANCE);
  expect(view.text).not.toContain('200.000');
  expect(view.text).not.toContain('75.000');
}
async function expectRecovered(native: Native): Promise<AccountView> {
  await expect.poll(async () => (await accountView(native)).metrics[0] ?? '', { timeout: 20_000 }).toContain(GOOD_BALANCE);
  const view = await accountView(native);
  expect(view.error).toBe('');
  expect(view.alerts).toEqual([]);
  expect(view.ledgerRows).toBeGreaterThanOrEqual(1);
  expect(view.text).toContain(USER_A);
  return view;
}
async function loginAccount(native: Native, accounts: MockLoginAccounts, page: any): Promise<any> {
  accounts.configure({ user: 'A' }); await installControlledBrowser(native); await showSignedOutAccount(native);
  const session = await loginWithBrowser(native, accounts, page);
  await expectRecovered(native);
  return session;
}
async function signInFailureView(native: Native): Promise<{ failed: boolean; notice: string; retry: string; pending: string; exchangingCancelVisible: boolean }> {
  return rendererCall(native, () => ({
    failed: Boolean(document.querySelector('.account-signin-failed')),
    notice: document.querySelector('.account-signin-notice')?.textContent?.trim() ?? '',
    retry: document.querySelector('.account-signin-failed .account-signin')?.textContent?.trim() ?? '',
    pending: document.querySelector('.account-signin-pending')?.textContent?.trim() ?? '',
    exchangingCancelVisible: Boolean(document.querySelector('.account-secondary')),
  }));
}

test.describe('M02 account and sign-in - real native outage E2E', { tag: tags }, () => {
  test.beforeEach(async ({ loginAccounts }) => { await loginAccounts.resume(); loginAccounts.reset(); });
  test.afterEach(async ({ loginAccounts }) => { loginAccounts.clearFaults(); await loginAccounts.resume(); });

  test('OUTAGE-01 unreachable: stopped account service gives a visible alert with four unavailable metrics and no stale figures; recovery restores the snapshot', async ({ native, loginAccounts, page }) => {
    const session = await loginAccount(native, loginAccounts, page);
    await closeAccount(native);
    await loginAccounts.suspend();
    try {
      await openAccount(native);
      const failed = await waitForAccountError(native);
      expect(failed.error).toMatch(/account service is unreachable: \/v1\/me|Failed to fetch/i);
      await expectUnavailable(failed);
      expect((await storedAccount(native))?.refreshToken).toBe(session.refresh);
      expect(loginAccounts.activeSessions()).toHaveLength(1);
    } finally { await loginAccounts.resume(); }
    await closeAccount(native);
    await openAccount(native);
    await expectRecovered(native);
    expect((await storedAccount(native))?.refreshToken).toBe(session.refresh);
    expect(loginAccounts.exchanges).toHaveLength(1);
  });

  test('OUTAGE-02 reset: an abrupt drop on one credits read surfaces a client error and removes all metrics; a later open restores them', async ({ native, loginAccounts, page }) => {
    await loginAccount(native, loginAccounts, page);
    await closeAccount(native);
    loginAccounts.injectFault({ method: 'GET', path: '/v1/credits/ledger', kind: 'drop', times: Infinity }); await openAccount(native);
    const failed = await waitForAccountError(native);
    expect(failed.error).toMatch(/Failed to fetch|NetworkError|ERR_EMPTY_RESPONSE|account service is unreachable/i);
    await expectUnavailable(failed);
    expect(failed.ledgerRows).toBe(0);
    expect(loginAccounts.calls.filter((call) => call.method === 'GET' && call.path.startsWith('/v1/credits/ledger')).length).toBeGreaterThanOrEqual(1);
    loginAccounts.clearFaults();
    await closeAccount(native); await openAccount(native);
    await expectRecovered(native);
  });

  test('OUTAGE-03 hang: a never-responding account service reaches the bounded timeout with visible error and no figures; restart under recovered service restores cached identity', async ({ native, loginAccounts, page }) => {
    const session = await loginAccount(native, loginAccounts, page);
    await closeAccount(native);
    loginAccounts.injectFault({ pathPrefix: '/v1/', kind: 'hang', times: Infinity });
    await openAccount(native);
    await page.waitForTimeout(500);
    expect(loginAccounts.hungRequests.map((item) => item.path).sort()).toEqual(['/v1/credits/ledger?all=1', '/v1/me', '/v1/me/sessions', '/v1/me/usage']);
    const started = Date.now();
    const failed = await waitForAccountError(native, 30_000);
    expect(failed.error).toContain('account service is unreachable: /v1/me');
    expect(Date.now() - started).toBeGreaterThanOrEqual(18_000);
    await expectUnavailable(failed);
    expect((await storedAccount(native))?.refreshToken).toBe(session.refresh);
    loginAccounts.clearFaults();
    await native.restart(); await openAccount(native);
    await expectRecovered(native);
    expect((await storedAccount(native))?.refreshToken).toBe(session.refresh);
    expect(loginAccounts.exchanges).toHaveLength(1);
    expect(loginAccounts.activeSessions()).toHaveLength(1);
  });

  test('OUTAGE-04 slow: delayed but successful reads stay pending without an error, then render authoritative data', async ({ native, loginAccounts, page }) => {
    await loginAccount(native, loginAccounts, page);
    await closeAccount(native);
    loginAccounts.injectFault({ method: 'GET', pathPrefix: '/v1/', kind: 'delay', delayMs: 1200, times: 4 });
    await openAccount(native); await page.waitForTimeout(250);
    const pending = await accountView(native);
    expect(pending.error).toBe(''); expect(pending.alerts).toEqual([]); expect(pending.metrics).toEqual([UNAVAILABLE, UNAVAILABLE, UNAVAILABLE, UNAVAILABLE]); expect(pending.ledgerRows).toBe(0);
    await expectRecovered(native);
    expect(loginAccounts.faults).toEqual([]);
  });

  test('OUTAGE-05 maintenance: HTTP 503 from account reads is visible with its status and metrics unavailable; recovery clears the alert', async ({ native, loginAccounts, page }) => {
    await loginAccount(native, loginAccounts, page);
    await closeAccount(native);
    loginAccounts.injectFault({ method: 'GET', pathPrefix: '/v1/', kind: 'http503', times: Infinity, message: 'owned account maintenance (503)' });
    await openAccount(native);
    const failed = await waitForAccountError(native);
    expect(failed.error).toContain('503');
    await expectUnavailable(failed);
    loginAccounts.clearFaults(); await closeAccount(native); await openAccount(native);
    await expectRecovered(native);
  });

  test('OUTAGE-06 sign-in exchange reset: a dropped ticket exchange shows the explicit retry notice, writes nothing, and a fresh sign-in succeeds', async ({ native, loginAccounts, product, page }) => {
    await installControlledBrowser(native); await showSignedOutAccount(native);
    const providersBefore = (await apiCatalog(product)).providers.filter((item) => item.name === '华为账号积分').length; const modelsBefore = (await apiCatalog(product)).models.length;
    loginAccounts.injectFault({ method: 'POST', path: '/v1/auth/ticket', kind: 'drop', times: Infinity });
    await clickSignIn(native); await openBrowserAt(page, native, 1); await page.locator('#approve').click();
    await expect.poll(async () => (await signInFailureView(native)).failed, { timeout: 15_000 }).toBe(true);
    const failed = await signInFailureView(native);
    expect(failed.notice).toBe('浏览器中未能完成登录，请重试。'); expect(failed.retry).toContain('重试');
    expect(loginAccounts.sessions).toHaveLength(0); expect(await storedAccount(native)).toBeNull();
    const during = await apiCatalog(product); expect(during.providers.filter((item) => item.name === '华为账号积分')).toHaveLength(providersBefore); expect(during.models).toHaveLength(modelsBefore);
    loginAccounts.clearFaults();
    await clickSignIn(native); await openBrowserAt(page, native, 2); await page.locator('#approve').click(); await waitForAccountName(native, USER_A); await expectRecovered(native);
    const secondTicket = loginAccounts.tickets[1]!.value;
    expect(loginAccounts.exchanges.length).toBeGreaterThanOrEqual(2);
    expect(loginAccounts.exchanges.filter((value) => value === secondTicket)).toHaveLength(1);
    expect(loginAccounts.exchanges.at(-1)).toBe(secondTicket); expect(loginAccounts.activeSessions()).toHaveLength(1);
  });

  test('OUTAGE-07 sign-in exchange hang: pending verification is bounded by timeout and becomes a retryable error without partial identity; recovery succeeds', async ({ native, loginAccounts, product, page }) => {
    await installControlledBrowser(native); await showSignedOutAccount(native);
    const providersBefore = (await apiCatalog(product)).providers.filter((item) => item.name === '华为账号积分').length; const modelsBefore = (await apiCatalog(product)).models.length;
    loginAccounts.injectFault({ method: 'POST', path: '/v1/auth/ticket', kind: 'hang', times: 1 });
    await clickSignIn(native); await openBrowserAt(page, native, 1); await page.locator('#approve').click();
    await expect.poll(() => loginAccounts.hungRequests.length, { timeout: 15_000 }).toBe(1);
    await page.waitForTimeout(500);
    const pending = await signInFailureView(native);
    expect(pending.failed).toBe(false); expect(pending.exchangingCancelVisible).toBe(false);
    expect(pending.pending).toBe('正在确认登录状态…'); expect(pending.notice).not.toContain('未能完成登录');
    await expect.poll(async () => (await signInFailureView(native)).failed, { timeout: 30_000 }).toBe(true);
    const failed = await signInFailureView(native);
    expect(failed.notice).toBe('浏览器中未能完成登录，请重试。'); expect(failed.retry).toContain('重试');
    expect(loginAccounts.sessions).toHaveLength(0); expect(await storedAccount(native)).toBeNull();
    const during = await apiCatalog(product); expect(during.providers.filter((item) => item.name === '华为账号积分')).toHaveLength(providersBefore); expect(during.models).toHaveLength(modelsBefore);
    await clickSignIn(native); await openBrowserAt(page, native, 2); await page.locator('#approve').click(); await waitForAccountName(native, USER_A); await expectRecovered(native);
    expect(loginAccounts.activeSessions()).toHaveLength(1); expect(loginAccounts.exchanges).toHaveLength(2);
  });

  test('OUTAGE-08 renewal reset: dropped background renewals leave the cached signed-in identity and credential intact; service recovery rotates on wake', async ({ native, loginAccounts, page }) => {
    loginAccounts.configure({ user: 'A', accessExpiresIn: 62 });
    loginAccounts.injectFault({ method: 'POST', path: '/v1/auth/refresh', kind: 'drop', times: Infinity });
    await installControlledBrowser(native); await showSignedOutAccount(native);
    const original = await loginWithBrowser(native, loginAccounts, page);
    await waitForRefresh(loginAccounts, 1); await page.waitForTimeout(700);
    expect(original.revoked).toBe(false); expect(original.rotated).toBe(false);
    expect((await storedAccount(native))?.refreshToken).toBe(original.refresh);
    await waitForAccountName(native, USER_A);
    const failedAttempts = loginAccounts.callsTo('/v1/auth/refresh').length; expect(failedAttempts).toBeGreaterThanOrEqual(1);
    loginAccounts.clearFaults();
    await rendererCall(native, () => { window.dispatchEvent(new Event('focus')); });
    await expect.poll(() => loginAccounts.callsTo('/v1/auth/refresh').length, { timeout: 20_000 }).toBeGreaterThan(failedAttempts);
    await expect.poll(() => { const active = loginAccounts.activeSessions(); return active.length === 1 && active[0]!.refresh !== original.refresh; }, { timeout: 20_000 }).toBe(true);
    const active = loginAccounts.activeSessions()[0]!;
    expect(active.revoked).toBe(false); expect(original.rotated).toBe(true);
    await waitForStoredAccount(native, active.refresh);
    await expectRecovered(native);
  });

  test('OUTAGE-09 renewal hang: a never-answering renewal is bounded, keeps cached identity usable, and a later wake rotates after the service recovers', async ({ native, loginAccounts, page }) => {
    loginAccounts.configure({ user: 'A', accessExpiresIn: 62 });
    loginAccounts.injectFault({ method: 'POST', path: '/v1/auth/refresh', kind: 'hang', times: 1 });
    await installControlledBrowser(native); await showSignedOutAccount(native);
    const original = await loginWithBrowser(native, loginAccounts, page);
    await waitForRefresh(loginAccounts, 1);
    await expect.poll(() => loginAccounts.hungRequests.filter((item) => item.method === 'POST' && item.path === '/v1/auth/refresh').length, { timeout: 15_000 }).toBe(1);
    const failedAt = Date.now();
    await page.waitForTimeout(500);
    expect(original.revoked).toBe(false); expect(original.rotated).toBe(false);
    expect((await storedAccount(native))?.refreshToken).toBe(original.refresh);
    await waitForAccountName(native, USER_A);
    let active = loginAccounts.activeSessions();
    for (let attempt = 0; attempt < 45 && !(active.length === 1 && active[0]!.refresh !== original.refresh); attempt += 1) {
      await rendererCall(native, () => { window.dispatchEvent(new Event('focus')); });
      await page.waitForTimeout(1000);
      active = loginAccounts.activeSessions();
      if (active.length === 1 && active[0]!.refresh !== original.refresh) break;
      expect(original.revoked, 'a hanging renewal must never revoke or discard the cached login').toBe(false);
      expect((await storedAccount(native))?.refreshToken).toBe(original.refresh);
    }
    const elapsed = Date.now() - failedAt;
    expect(elapsed).toBeGreaterThanOrEqual(5_000);
    expect(original.revoked).toBe(false); expect(original.rotated).toBe(true);
    expect(active).toHaveLength(1); expect(active[0]!.refresh).not.toBe(original.refresh);
    await waitForStoredAccount(native, active[0]!.refresh); await waitForAccountName(native, USER_A); await expectRecovered(native);
  });

  test('OUTAGE-10 profile save reset: a dropped profile write keeps the draft editable and reports the failure; the same save succeeds after recovery', async ({ native, loginAccounts, page }) => {
    await loginAccount(native, loginAccounts, page);
    await rendererCall(native, () => { const button = document.querySelector<HTMLButtonElement>('.account-name-edit'); if (!button) throw new Error('missing account name edit'); button.click(); });
    await expect.poll(() => rendererCall(native, () => document.querySelector<HTMLInputElement>('.account-name-input')?.value ?? ''), { timeout: 5000 }).toBe(USER_A);
    const draft = 'M02 故障后重试';
    await rendererCall(native, () => { const input = document.querySelector<HTMLInputElement>('.account-name-input'); if (!input) throw new Error('missing name input'); const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!; setter.call(input, 'M02 故障后重试'); input.dispatchEvent(new Event('input', { bubbles: true })); });
    await expect.poll(() => rendererCall(native, () => document.querySelector<HTMLInputElement>('.account-name-input')?.value ?? ''), { timeout: 5000 }).toBe(draft);
    loginAccounts.injectFault({ method: 'PATCH', path: '/v1/me', kind: 'drop', times: Infinity });
    await rendererCall(native, () => { const button = document.querySelector<HTMLButtonElement>('.account-save'); if (!button || button.disabled) throw new Error('missing enabled account save'); button.click(); });
    await expect.poll(() => rendererCall(native, () => document.querySelector('.account-field-error')?.textContent?.trim() ?? ''), { timeout: 10_000 }).not.toBe('');
    const failed = await rendererCall(native, () => ({ error: document.querySelector('.account-field-error')?.textContent?.trim() ?? '', editing: Boolean(document.querySelector('.account-name-input')), draft: document.querySelector<HTMLInputElement>('.account-name-input')?.value ?? '', saveDisabled: Boolean(document.querySelector<HTMLButtonElement>('.account-save')?.disabled), heroName: document.querySelector('.account-hero h1')?.textContent ?? '' }));
    expect(failed.error).toMatch(/Failed to fetch|NetworkError|ERR_EMPTY_RESPONSE/i);
    expect(failed.editing).toBe(true); expect(failed.draft).toBe(draft); expect(failed.saveDisabled).toBe(false); expect(failed.heroName).toBe('');
    expect((await accountView(native)).metrics[0]).toContain(GOOD_BALANCE);
    expect((await storedAccount(native))?.displayName).toBe(USER_A);
    loginAccounts.clearFaults();
    await rendererCall(native, () => { const button = document.querySelector<HTMLButtonElement>('.account-save'); if (!button || button.disabled) throw new Error('missing enabled retry save'); button.click(); });
    await expect.poll(() => rendererCall(native, () => document.querySelector('.account-hero h1')?.textContent ?? ''), { timeout: 10_000 }).toBe(draft);
    const saved = await rendererCall(native, () => ({ editing: Boolean(document.querySelector('.account-name-edit')), notice: document.querySelector('.account-notice')?.textContent?.trim() ?? '', fieldError: document.querySelector('.account-field-error')?.textContent?.trim() ?? '' }));
    expect(saved.editing).toBe(true); expect(saved.notice).not.toBe(''); expect(saved.fieldError).toBe('');
    expect((await storedAccount(native))?.displayName).toBe(draft);
    expect(loginAccounts.calls.filter((call) => call.method === 'PATCH' && call.path === '/v1/me').length).toBeGreaterThanOrEqual(2);
  });
});
