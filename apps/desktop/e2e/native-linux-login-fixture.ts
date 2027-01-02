// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

/**
 * M02 mock-account Linux native-login harness.
 *
 * Only the external Huawei authorization/account/credits HTTP dependency is
 * owned here. The real Linux Electron app, main/preload, loopback callback,
 * local API and Electron safeStorage account-session store all run unchanged.
 * JiuwenSwarm is not needed for a sign-in journey (no model turn is sent).
 */

import { _electron } from '@playwright/test';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test as productTest, expect, evidenceDir } from './system-fixture.js';

export type LoginUserKey = 'A' | 'B';
export interface LoginMockConfig {
  user: LoginUserKey;
  newUser: boolean;
  accessExpiresIn: number;
  ticketTtlMs: number;
  ticketValue?: string;
  exchangeFailures: number;
  refreshFailures: number;
  malformedExchange: boolean;
  models: string[];
}
export interface LoginCall { method: string; path: string; authorization: string | null; body: Record<string, unknown> | undefined }
export type LoginFaultKind = 'drop' | 'hang' | 'http503' | 'delay';
export interface LoginFaultRule { method?: string; path?: string; pathPrefix?: string; kind: LoginFaultKind; remaining: number; delayMs?: number; message?: string }
export type LoginFault = Omit<LoginFaultRule, 'remaining'> & { times?: number };
interface MockUser { user: Record<string, unknown>; credit: Record<string, unknown>; ledger: Record<string, unknown>[] }
interface LoginAttempt { state: string; returnUrl: string; flowId: string; user: LoginUserKey; createdAt: number }
interface IssuedTicket { value: string; user: LoginUserKey; flowId: string; expiresAt: number; used: boolean }
export interface LoginSession { id: string; family: string; user: LoginUserKey; access: string; refresh: string; accessExpiresAt: number; revoked: boolean; rotated: boolean; createdAt: number }

const STAMP = '2026-12-28T08:00:00.000Z';
function credit(balance: number, earned: number, spent: number): Record<string, unknown> {
  return { balance, balanceCredits: balance / 1000, frozen: 0, frozenCredits: 0, totalEarned: earned, totalEarnedCredits: earned / 1000, totalSpent: spent, totalSpentCredits: spent / 1000, updatedAt: STAMP };
}
const USERS: Record<LoginUserKey, MockUser> = {
  A: {
    user: { id: 601, openid: 'm02-owned-openid-a', openidTail: 'nid-a', displayName: 'M02 用户甲', avatarUrl: null, email: 'account-a@example.test', status: 0, createdAt: STAMP, lastLoginAt: STAMP },
    credit: credit(125000, 200000, 75000),
    ledger: [{ id: 6101, delta: -1500, deltaCredits: -1.5, balanceAfter: 125000, balanceAfterCredits: 125, bizType: 'LLM_USAGE', bizId: 'ledger-a-only', remark: null, createdAt: STAMP }],
  },
  B: {
    user: { id: 602, openid: 'm02-owned-openid-b', openidTail: 'nid-b', displayName: 'M02 用户乙', avatarUrl: null, email: 'account-b@example.test', status: 0, createdAt: STAMP, lastLoginAt: STAMP },
    credit: credit(88000, 100000, 12000),
    ledger: [{ id: 6202, delta: 5000, deltaCredits: 5, balanceAfter: 88000, balanceAfterCredits: 88, bizType: 'CHECKIN', bizId: 'ledger-b-only', remark: null, createdAt: STAMP }],
  },
};

function defaults(): LoginMockConfig {
  return { user: 'A', newUser: false, accessExpiresIn: 3600, ticketTtlMs: 60_000, exchangeFailures: 0, refreshFailures: 0, malformedExchange: false, models: ['m02-credit-current', 'm02-credit-later'] };
}

export class MockLoginAccounts {
  readonly origin: string;
  config: LoginMockConfig = defaults();
  calls: LoginCall[] = [];
  starts: string[] = [];
  exchanges: string[] = [];
  attempts: LoginAttempt[] = [];
  tickets: IssuedTicket[] = [];
  sessions: LoginSession[] = [];
  faults: LoginFaultRule[] = [];
  hungRequests: Array<{ method: string; path: string; at: number }> = [];
  private server: ReturnType<typeof createServer>;
  private sequence = 0;
  private port = 0;
  private listening = false;

  constructor() {
    this.server = createServer((request, response) => { void this.handle(request, response); });
    this.origin = '';
  }

  async listen(): Promise<void> {
    if (this.listening) return;
    await new Promise<void>((resolve, reject) => {
      const failed = (reason: unknown) => { this.server.off('listening', ready); reject(reason); };
      const ready = () => { this.server.off('error', failed); resolve(); };
      this.server.once('error', failed); this.server.once('listening', ready); this.server.listen(this.port, '127.0.0.1');
    });
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('mock account server has no port');
    this.port = address.port; this.listening = true;
    if (!this.origin) (this as { origin: string }).origin = 'http://127.0.0.1:' + String(this.port);
  }

  async close(): Promise<void> {
    if (!this.listening) return;
    this.listening = false;
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
  /** Real process-unavailable boundary: stop accepting connections at the owned origin. */
  async suspend(): Promise<void> { await this.close(); }
  /** Restore the same origin after a refused-connection outage. */
  async resume(): Promise<void> { await this.listen(); }
  injectFault(rule: LoginFault): void { this.faults.push({ ...rule, remaining: rule.times ?? 1 }); }
  clearFaults(): void { this.faults = []; }

  reset(): void {
    this.config = defaults();
    this.calls = [];
    this.starts = [];
    this.exchanges = [];
    this.attempts = [];
    this.tickets = [];
    this.sessions = [];
    this.faults = [];
    this.hungRequests = [];
    this.sequence = 0;
    USERS.A.user.displayName = 'M02 用户甲'; USERS.B.user.displayName = 'M02 用户乙';
  }

  configure(patch: Partial<LoginMockConfig>): void { this.config = { ...this.config, ...patch }; }
  callsTo(path: string): LoginCall[] { return this.calls.filter((call) => call.path === path); }
  activeSessions(): LoginSession[] { return this.sessions.filter((session) => !session.revoked && !session.rotated); }
  revokeAllSessions(): void { for (const session of this.sessions) session.revoked = true; }
  expireAccess(): void { for (const session of this.sessions) session.accessExpiresAt = Date.now() - 1; }

  private nextId(prefix: string): string { this.sequence += 1; return prefix + '-' + String(this.sequence); }

  private issueSession(user: LoginUserKey, family?: string, currentId?: string): LoginSession {
    const session: LoginSession = { id: currentId ?? this.nextId('m02-session'), family: family ?? this.nextId('m02-family'), user, access: 'm02-access-' + randomUUID(), refresh: 'm02-refresh-' + randomUUID(), accessExpiresAt: Date.now() + this.config.accessExpiresIn * 1000, revoked: false, rotated: false, createdAt: Date.now() };
    this.sessions.push(session);
    return session;
  }

  private accountBody(session: LoginSession, isNewUser: boolean): Record<string, unknown> {
    const owned = USERS[session.user];
    return { accessToken: session.access, refreshToken: session.refresh, accessExpiresIn: this.config.accessExpiresIn, refreshExpiresAt: new Date(Date.now() + 86_400_000).toISOString(), isNewUser, user: owned.user, credit: owned.credit };
  }

  private authenticated(request: IncomingMessage): LoginSession | undefined {
    const token = (request.headers.authorization ?? '').replace(/^Bearer\s+/u, '');
    return this.sessions.find((session) => session.access === token && !session.revoked && !session.rotated && session.accessExpiresAt > Date.now());
  }

  private send(response: ServerResponse, status: number, body: unknown): void {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
    response.end(JSON.stringify(body));
  }
  private takeFault(method: string, path: string): LoginFaultRule | undefined {
    for (let index = 0; index < this.faults.length; index += 1) {
      const rule = this.faults[index]!;
      if (rule.method && rule.method !== method) continue;
      if (rule.path && rule.path !== path) continue;
      if (rule.pathPrefix && !path.startsWith(rule.pathPrefix)) continue;
      rule.remaining -= 1; if (rule.remaining <= 0) this.faults.splice(index, 1);
      return rule;
    }
    return undefined;
  }

  private async readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
    let raw = '';
    for await (const chunk of request) raw += String(chunk);
    if (!raw) return {};
    try { return JSON.parse(raw) as Record<string, unknown>; } catch { return {}; }
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', this.origin || 'http://127.0.0.1');
    if (request.method === 'OPTIONS') { response.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS' }); response.end(); return; }
    const body = request.method === 'POST' || request.method === 'PATCH' ? await this.readJson(request) : undefined;
    const method = request.method ?? 'GET';
    this.calls.push({ method, path: url.pathname + url.search, authorization: typeof request.headers.authorization === 'string' ? request.headers.authorization : null, body });
    // Record every exchange attempt before transport faults, including a dropped or hung POST that never reaches the route body.
    if (method === 'POST' && url.pathname === '/v1/auth/ticket') this.exchanges.push(typeof body?.ticket === 'string' ? body.ticket : '');
    const fault = this.takeFault(method, url.pathname);
    if (fault?.kind === 'drop') { request.socket.destroy(); return; }
    if (fault?.kind === 'hang') { this.hungRequests.push({ method, path: url.pathname + url.search, at: Date.now() }); return; }
    if (fault?.kind === 'http503') { this.send(response, 503, { error: { code: 'service_unavailable', message: fault.message ?? 'owned account maintenance (503)' } }); return; }
    if (fault?.kind === 'delay') { await new Promise((done) => setTimeout(done, fault.delayMs ?? 500)); if (response.destroyed || response.writableEnded) return; }

    if (method === 'GET' && url.pathname === '/v1/auth/huawei/start') {
      const returnUrl = url.searchParams.get('returnUrl') ?? '';
      this.starts.push(returnUrl);
      const parsed = new URL(returnUrl);
      if (parsed.hostname !== '127.0.0.1' || !parsed.pathname.startsWith('/callback/')) { response.writeHead(400); response.end('returnUrl must be a loopback callback'); return; }
      const state = randomUUID(); const flowId = parsed.pathname.slice('/callback/'.length);
      const attempt: LoginAttempt = { state, returnUrl, flowId, user: this.config.user, createdAt: Date.now() };
      this.attempts.push(attempt);
      const base = '/mock-huawei/decision?state=' + encodeURIComponent(state) + '&decision=';
      const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Mock Huawei ID</title></head><body><main><h1>模拟华为账号授权</h1><p id="account">账号：' + String(USERS[attempt.user].user.displayName) + '</p><a id="approve" href="' + base + 'allow">同意授权并继续</a><a id="deny" href="' + base + 'deny">取消授权</a></main></body></html>';
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); response.end(html); return;
    }
    if (method === 'GET' && url.pathname === '/mock-huawei/decision') {
      const state = url.searchParams.get('state') ?? ''; const attempt = this.attempts.find((item) => item.state === state);
      if (!attempt) { response.writeHead(404); response.end('unknown authorization attempt'); return; }
      if (url.searchParams.get('decision') === 'deny') { response.writeHead(302, { location: attempt.returnUrl + '#error=access_denied' }); response.end(); return; }
      const value = this.config.ticketValue ?? 'm02-ticket-' + randomUUID();
      this.tickets.push({ value, user: attempt.user, flowId: attempt.flowId, expiresAt: Date.now() + this.config.ticketTtlMs, used: false });
      response.writeHead(302, { location: attempt.returnUrl + '#auth-ticket=' + encodeURIComponent(value) }); response.end(); return;
    }
    if (method === 'POST' && url.pathname === '/v1/auth/ticket') {
      const value = typeof body?.ticket === 'string' ? body.ticket : '';
      if (this.config.exchangeFailures > 0) { this.config.exchangeFailures -= 1; this.send(response, 503, { error: { code: 'temporary_unavailable', message: 'owned account exchange outage' } }); return; }
      const ticket = this.tickets.find((item) => item.value === value);
      if (!ticket || ticket.used || ticket.expiresAt <= Date.now()) { this.send(response, 401, { error: { code: 'invalid_ticket', message: 'owned ticket is invalid, spent or expired' } }); return; }
      ticket.used = true;
      if (this.config.malformedExchange) { this.config.malformedExchange = false; this.send(response, 200, { accessToken: 'm02-partial-access-without-account' }); return; }
      const session = this.issueSession(ticket.user); this.send(response, 200, this.accountBody(session, this.config.newUser)); return;
    }
    if (method === 'POST' && url.pathname === '/v1/auth/refresh') {
      const token = typeof body?.refreshToken === 'string' ? body.refreshToken : '';
      if (this.config.refreshFailures > 0) { this.config.refreshFailures -= 1; this.send(response, 503, { error: { code: 'maintenance', message: 'owned temporary refresh outage' } }); return; }
      const existing = this.sessions.find((session) => session.refresh === token);
      if (!existing || existing.revoked || existing.rotated) {
        if (existing?.rotated) for (const item of this.sessions) if (item.family === existing.family) item.revoked = true;
        this.send(response, 401, { error: { code: existing?.rotated ? 'refresh_retried' : 'session_revoked', message: 'owned refresh credential cannot be used' } }); return;
      }
      existing.rotated = true; const next = this.issueSession(existing.user, existing.family, existing.id); this.send(response, 200, this.accountBody(next, false)); return;
    }
    if (method === 'POST' && url.pathname === '/v1/auth/logout') {
      const session = this.authenticated(request); if (!session) { this.send(response, 401, { error: { code: 'session_revoked', message: 'owned bearer is invalid' } }); return; }
      for (const item of this.sessions) if (item.family === session.family) item.revoked = true;
      this.send(response, 200, { ok: true }); return;
    }
    const session = this.authenticated(request);
    if (!session) { this.send(response, 401, { error: { code: 'invalid_token', message: 'owned access token is missing, expired or revoked' } }); return; }
    const owned = USERS[session.user];
    if (method === 'GET' && url.pathname === '/v1/models') { this.send(response, 200, { data: this.config.models.map((id) => ({ id })) }); return; }
    if (method === 'PATCH' && url.pathname === '/v1/me') { const next = typeof body?.displayName === 'string' ? body.displayName.trim() : ''; if (!next || next.length > 24) { this.send(response, 400, { error: { code: 'invalid_display_name', message: 'owned invalid display name' } }); return; } owned.user = { ...owned.user, displayName: next }; this.send(response, 200, { user: owned.user }); return; }
    if (method === 'GET' && url.pathname === '/v1/me') { this.send(response, 200, { user: owned.user, credit: owned.credit, checkins: { total: 0, lastDate: null, streak: 0 }, onlineSessions: 1, activeSessions: this.activeSessions().filter((item) => item.user === session.user).length, currentSessionId: session.id }); return; }
    if (method === 'GET' && url.pathname === '/v1/me/sessions') { this.send(response, 200, { currentSessionId: session.id, items: [] }); return; }
    if (method === 'GET' && url.pathname === '/v1/credits/ledger') { this.send(response, 200, { items: owned.ledger, nextBeforeId: null }); return; }
    if (method === 'GET' && url.pathname === '/v1/me/usage') { this.send(response, 200, { days: [], records: [] }); return; }
    this.send(response, 404, { error: { message: 'mock account route not implemented: ' + method + ' ' + url.pathname } });
  }
}

type LinuxNative = { app: any; renderer: <T>(callback: () => T | Promise<T>) => Promise<T>; directory: string; userData: string; restart: () => Promise<void> };
type LoginFixtures = { loginAccounts: MockLoginAccounts };
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

export const test = productTest.extend<{ native: LinuxNative }, LoginFixtures>({
  loginAccounts: [async ({}, use) => {
    const accounts = new MockLoginAccounts();
    await accounts.listen();
    try { await use(accounts); } finally { await accounts.close(); }
  }, { scope: 'worker' }],
  productEnvironment: [async ({ loginAccounts }, use) => {
    // A sign-in journey never invokes a model turn. The non-empty adapter URL
    // intentionally skips JiuwenSwarm provisioning; the real local API, static
    // Desktop renderer, and Linux Electron shell still start normally.
    await use({ ROUND2_ACCOUNTS_URL: loginAccounts.origin, SCIENCE_AGENT_ADAPTER_URL: 'http://127.0.0.1:9', SCIENCE_AGENT_ADAPTER_TOKEN: 'm02-unused' });
  }, { scope: 'worker' }],
  native: async ({ product }, use) => {
    if (process.platform !== 'linux') throw new Error('The Linux login E2E fixture requires a real Linux Electron host');
    const directory = await mkdtemp(resolve(tmpdir(), 'sd-m02-login-linux-'));
    const userData = resolve(directory, 'userData');
    const wrapper = resolve(directory, 'main.cjs');
    await mkdir(userData, { recursive: true });
    await mkdir(resolve(product.data, 'secrets'), { recursive: true });
    await writeFile(resolve(product.data, 'secrets', 'auth-token'), product.token);
    await writeFile(resolve(userData, 'wizard-state.json'), JSON.stringify({ step: 'done', dataDir: product.data }));
    const wrapperSource = 'const { app, safeStorage } = require("electron");\n' +
      'app.setPath("userData", ' + JSON.stringify(userData) + ');\n' +
      'app.setAppPath(' + JSON.stringify(resolve(repoRoot, 'application')) + ');\n' +
      // WSLg has no Secret Service/keyring daemon. Opt into Electron's own
      // basic-text safeStorage backend for this isolated test host; production
      // continues to use its normal OS keyring with no test-only switches.
      'if (process.env.SD_M02_BASIC_TEXT_STORAGE === "1") app.whenReady().then(() => safeStorage.setUsePlainTextEncryption(true));\n' +
      'require(' + JSON.stringify(resolve(repoRoot, 'application/dist/main.cjs')) + ');\n';
    await writeFile(wrapper, wrapperSource);
    const executablePath = resolve(repoRoot, 'application/node_modules/electron/dist/electron');
    const nativeEnv = { ...process.env, SCIENCE_DISCOVERY_DATA_DIR: product.data, SD_SHELL_REPO: repoRoot, SD_SHELL_UI_URL: product.desktop, SD_SHELL_HEALTH_URL: product.origin + '/api/health', SCIENCE_AGENT_ACCOUNTS_URL: '', HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', SD_M02_BASIC_TEXT_STORAGE: process.env.SD_NATIVE_SOFTWARE_RENDERING === '1' ? '1' : '0' };
    const messages: string[] = [];
    let current: { app: any; renderer: LinuxNative['renderer'] };
    const stop = async (app: any): Promise<void> => {
      let child: any; try { child = app.process(); } catch { return; }
      if (child.exitCode !== null) return;
      const electronPid = await app.evaluate(() => process.pid);
      await app.evaluate(({ BrowserWindow }: any) => { for (const window of BrowserWindow.getAllWindows()) window.destroy(); }).catch(() => undefined);
      await app.close();
      await expect.poll(() => { try { process.kill(electronPid, 0); return true; } catch { return false; } }, { timeout: 10_000 }).toBe(false);
    };
    const launch = async () => {
      // WSLg has no hardware GPU or desktop-keyring daemon. The opt-in host
      // switches only Chromium's sandbox/rendering and Electron's password
      // store; product code, renderer and account-session logic stay real.
      const hostArgs = process.env.SD_NATIVE_SOFTWARE_RENDERING === '1' ? ['--no-sandbox', '--disable-gpu', '--password-store=basic'] : [];
      const app = await _electron.launch({ executablePath, args: [...hostArgs, '-r', resolve(repoRoot, '.e2e/node_modules/playwright-core/lib/server/electron/loader.js'), wrapper], timeout: 45_000, env: nativeEnv });
      app.process().stderr?.on('data', (data: Buffer) => messages.push(String(data).replaceAll(product.token, '[owned-token]')));
      app.process().stdout?.on('data', (data: Buffer) => messages.push(String(data).replaceAll(product.token, '[owned-token]')));
      await expect.poll(async () => app.evaluate(async ({ BrowserWindow }: any) => {
        const window = BrowserWindow.getAllWindows()[0];
        if (!window || window.webContents.isLoading()) return false;
        return window.webContents.executeJavaScript('Boolean(document.querySelector(".app-shell, .wizard-page"))');
      }).catch(() => false), { timeout: 45_000 }).toBe(true);
      const renderer: LinuxNative['renderer'] = callback => app.evaluate(async ({ BrowserWindow }: any, source: string) => BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript('(' + source + ')()'), callback.toString());
      return { app, renderer };
    };
    current = await launch();
    const native: LinuxNative = { app: current.app, renderer: current.renderer, directory, userData, restart: async () => {
      await stop(current.app); current = await launch(); native.app = current.app; native.renderer = current.renderer;
    } };
    try { await use(native); } finally {
      await mkdir(evidenceDir, { recursive: true });
      const screenshot = await current.app.evaluate(async ({ BrowserWindow }: any) => {
        const window = BrowserWindow.getAllWindows()[0]; return window ? (await window.webContents.capturePage()).toPNG().toString('base64') : null;
      }).catch(() => null);
      if (screenshot) await writeFile(resolve(evidenceDir, 'native-login-linux.png'), Buffer.from(screenshot, 'base64'));
      const storage = await current.app.evaluate(({ safeStorage, app }: any) => ({ available: safeStorage.isEncryptionAvailable(), backend: typeof safeStorage.getSelectedStorageBackend === 'function' ? safeStorage.getSelectedStorageBackend() : 'unknown', passwordStore: app.commandLine.getSwitchValue('password-store') })).catch((error: unknown) => ({ error: String(error) }));
      messages.push('[m02-storage] ' + JSON.stringify(storage) + '\n');
      const log = await readFile(resolve(userData, 'logs', 'shell.log'), 'utf8').catch(() => null);
      if (log) await writeFile(resolve(evidenceDir, 'native-login-linux.shell.log'), log.replaceAll(product.token, '[owned-token]'));
      await stop(current.app);
      await appendFile(resolve(evidenceDir, 'native-login-linux.log'), messages.join(''));
      await rm(directory, { recursive: true, force: true });
    }
  },
});
export async function rendererCall<T>(native: any, callback: () => T | Promise<T>): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { return await native.renderer(callback); } catch (error) {
      last = error; await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw last;
}
export async function installControlledBrowser(native: any): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await native.app.evaluate(({ shell }) => {
        const state = globalThis as any; state.__m02OpenedUrls = [];
        shell.openExternal = async (url: string) => { state.__m02OpenedUrls.push(String(url)); return true; };
      }); return;
    } catch (error) { lastError = error; await new Promise((resolve) => setTimeout(resolve, 100)); }
  }
  throw lastError;
}
export async function openedBrowserUrls(native: any): Promise<string[]> {
  let last: unknown;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { return await native.app.evaluate(() => [...((globalThis as any).__m02OpenedUrls ?? [])]); } catch (error) { last = error; await new Promise((resolve) => setTimeout(resolve, 80)); }
  }
  throw last;
}
export async function showSignedOutAccount(native: any): Promise<void> {
  await expect.poll(() => rendererCall(native, () => Boolean(document.querySelector('.rail-user'))), { timeout: 60_000 }).toBe(true);
  await rendererCall(native, () => { const button = document.querySelector<HTMLButtonElement>('.rail-user'); if (!button) throw new Error('expected .rail-user'); button.click(); });
  await expect.poll(() => rendererCall(native, () => Boolean(document.querySelector('.account-signin'))), { timeout: 30_000 }).toBe(true);
}
export async function clickSignIn(native: any): Promise<void> {
  await rendererCall(native, () => { const button = document.querySelector<HTMLButtonElement>('.account-signin'); if (!button) throw new Error('expected enabled .account-signin'); button.click(); });
}
export async function waitForOpenedUrl(native: any, count = 1): Promise<string> {
  await expect.poll(async () => (await openedBrowserUrls(native)).length, { timeout: 15_000 }).toBeGreaterThanOrEqual(count);
  return (await openedBrowserUrls(native))[count - 1]!;
}
export async function waitForAccountName(native: any, expected: string, timeout = 30_000): Promise<void> {
  await expect.poll(() => rendererCall(native, () => document.querySelector('.account-hero h1')?.textContent ?? ''), { timeout }).toBe(expected);
}
export async function storedAccount(native: any): Promise<Record<string, unknown> | null> {
  const raw = await rendererCall(native, () => (window as any).sdShell.accountSessionStorage.getItem('sciencediscovery-session'));
  return raw ? JSON.parse(raw) as Record<string, unknown> : null;
}
export async function waitForRefresh(accounts: MockLoginAccounts, count: number, timeout = 15_000): Promise<void> {
  await expect.poll(() => accounts.callsTo('/v1/auth/refresh').length, { timeout }).toBeGreaterThanOrEqual(count);
}
export async function waitForStoredAccount(native: any, expectedRefresh: string, timeout = 30_000): Promise<void> {
  await expect.poll(async () => (await storedAccount(native))?.refreshToken, { timeout }).toBe(expectedRefresh);
}
export async function apiCatalog(product: { origin: string; token: string }): Promise<{ providers: Array<{ id: string; name: string }>; models: Array<{ id: string; model: string; providerId?: string }> }> {
  const headers = { authorization: 'Bearer ' + product.token };
  const providers = await (await fetch(product.origin + '/api/providers', { headers })).json() as { providers: Array<{ id: string; name: string }> };
  const models = await (await fetch(product.origin + '/api/models', { headers })).json() as Array<{ id: string; model: string; providerId?: string }>;
  return { providers: providers.providers, models };
}
export { expect };
