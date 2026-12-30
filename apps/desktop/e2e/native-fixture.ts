// Native Windows Electron with the actual built main/preload and real API.
import { _electron, type ElectronApplication } from "@playwright/test";
import { test as productTest, expect, evidenceDir } from "./system-fixture.js";
import { mkdtemp, mkdir, readFile, writeFile, rm, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
type Native = { app: ElectronApplication; renderer: <T>(callback: () => T | Promise<T>) => Promise<T>; directory: string; userData: string; stop: () => Promise<void>; restart: (beforeLaunch?: () => Promise<void>) => Promise<void>; restartFromTray: () => Promise<void>; launchIndependent: () => Promise<ElectronApplication>; launchSecond: () => Promise<{ code: number | null; output: string }> };
type InitialWizardState = "done" | "fresh" | "model";
export const test = productTest.extend<{ native: Native; nativeEnvironment: Record<string, string>; initialWizardState: InitialWizardState }>({
  nativeEnvironment: [{}, { option: true }],
  initialWizardState: ["done", { option: true }],
  native: async ({ product, nativeEnvironment, initialWizardState }, use, info) => {
    if (!["win32", "darwin"].includes(process.platform)) throw new Error("This native fixture requires actual Windows or macOS Electron; platform substitution is forbidden");
    const directory = await mkdtemp(resolve(tmpdir(), "sd-round2-native-"));
    const userData = resolve(directory, "userData"), wrapper = resolve(directory, "main.cjs");
    await mkdir(userData, { recursive: true });
    if (process.platform === "darwin") { await mkdir(resolve(directory, "home")); await mkdir(resolve(directory, "shell-logs")); }
    await mkdir(resolve(product.data, "secrets"), { recursive: true });
    await writeFile(resolve(product.data, "secrets", "auth-token"), product.token);
    if (initialWizardState !== "fresh") {
      await writeFile(resolve(userData, "wizard-state.json"), JSON.stringify({ step: initialWizardState, dataDir: product.data }));
    }
    await writeFile(wrapper, `const { app, session, Tray, ipcMain } = require('electron');\napp.setPath('userData', ${JSON.stringify(userData)});\napp.setAppPath(${JSON.stringify(resolve(root, "application"))});\nif(process.platform === "darwin") { app.setPath("home", ${JSON.stringify(resolve(directory, "home"))}); app.setPath("logs", ${JSON.stringify(resolve(directory, "shell-logs"))}); }\nglobalThis.round2Requests = [];\nglobalThis.round2Fetches = []; const originalFetch = globalThis.fetch; globalThis.fetch = (...args) => { globalThis.round2Fetches.push({ url: String(args[0]), at: Date.now() }); return originalFetch(...args); };\nconst originalSetTrayMenu = Tray.prototype.setContextMenu;\nTray.prototype.setContextMenu = function(menu) { globalThis.round2Tray = this; globalThis.round2TrayMenu = menu; return originalSetTrayMenu.call(this, menu); };\nconst originalHandle = ipcMain.handle;\nglobalThis.round2SignInBegins = []; globalThis.round2SignInCancels = 0;\nipcMain.handle = function(channel, handler) { if (channel === 'sd-shell:account-signin-begin') return originalHandle.call(this, channel, async (...args) => { const result = await handler(...args); globalThis.round2SignInBegins.push(result); if (globalThis.round2HoldSignInBegin) await new Promise(done => { globalThis.round2ReleaseSignInBegin = done; }); return result; }); if (channel === 'sd-shell:account-signin-cancel') return originalHandle.call(this, channel, (...args) => { globalThis.round2SignInCancels++; return handler(...args); }); return originalHandle.call(this, channel, handler); };\nconst originalOn = ipcMain.on; globalThis.round2WroteAccountSession = false;\nipcMain.on = function(channel, listener) { if (channel === 'sd-shell:account-session-write') return originalOn.call(this, channel, (...args) => { globalThis.round2WroteAccountSession = true; return listener(...args); }); return originalOn.call(this, channel, listener); };\napp.whenReady().then(() => session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => { if (details.url.startsWith(${JSON.stringify(product.desktop + "/api/")})) globalThis.round2Requests.push({ path: new URL(details.url).pathname, authorization: details.requestHeaders.Authorization || details.requestHeaders.authorization }); callback({ requestHeaders: details.requestHeaders }); }));\nrequire(${JSON.stringify(resolve(root, "application/dist/main.cjs"))});\n`);
    const launches: ElectronApplication[] = [], messages: string[] = [];
    const executablePath = process.platform === "darwin"
      ? process.env.ROUND2_MAC_ELECTRON_EXECUTABLE || resolve(root, "application/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")
      : resolve(root, "application/node_modules/electron/dist/electron.exe");
    const nativeEnv = { ...process.env, SCIENCE_DISCOVERY_DATA_DIR: product.data, SD_SHELL_REPO: root, SD_SHELL_UI_URL: product.desktop, SD_SHELL_HEALTH_URL: `${product.origin}/api/health`, SCIENCE_AGENT_ACCOUNTS_URL: "", HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "", ...nativeEnvironment };
    const waitForOsCryptKey = async (app: ElectronApplication) => {
      if (process.platform !== "win32") return;
      // Chromium persists safeStorage's DPAPI-wrapped AES key asynchronously in
      // <userData>/Local State. Only wait when this process actually encrypted
      // an account session value, so corrupt-container tests are unaffected.
      const wrote = await app.evaluate(() => Boolean((globalThis as { round2WroteAccountSession?: boolean }).round2WroteAccountSession)).catch(() => false);
      if (!wrote) return;
      await expect.poll(async () => {
        try {
          const parsed = JSON.parse(await readFile(resolve(userData, "Local State"), "utf8")) as { os_crypt?: { encrypted_key?: unknown } };
          return typeof parsed.os_crypt?.encrypted_key === "string" && parsed.os_crypt.encrypted_key.length > 0;
        } catch {
          return false;
        }
      }, { timeout: 15_000 }).toBe(true);
    };
    const stop = async (app: ElectronApplication) => {
      // app.close() closes the window, which the production Windows tray
      // handler cancels. Destroy test windows before requesting the real quit
      // lifecycle so will-quit still releases export/sign-in resources.
      let child; try { child = app.process(); } catch { return; }
      if (child.exitCode !== null) return;
      await waitForOsCryptKey(app);
      const electronPid = await app.evaluate(() => process.pid);
      await app.evaluate(({ BrowserWindow }) => { for (const window of BrowserWindow.getAllWindows()) window.destroy(); }).catch(() => {});
      await app.close();
      // On Windows Playwright owns a cmd wrapper. Wait for the actual
      // Electron pid, and therefore its single-instance lock, to disappear.
      await expect.poll(() => { try { process.kill(electronPid, 0); return true; } catch { return false; } }, { timeout: 10_000 }).toBe(false);
    };
    const launch = async () => {
      const app = await _electron.launch({ executablePath, args: ["-r", resolve(root, ".e2e/node_modules/playwright-core/lib/server/electron/loader.js"), wrapper], timeout: 45_000,
        env: nativeEnv });
      launches.push(app); app.process().stderr?.on("data", data => messages.push(String(data).replaceAll(product.token, "[owned-token]")));
      app.process().stdout?.on("data", data => messages.push(String(data).replaceAll(product.token, "[owned-token]")));
      // Every normal start passes through loading.html, whose root also carries
      // .wizard-page, for a moment before the shell loads the UI. Returning in
      // that gap hands the journey a page the shell is about to replace. The
      // shell moves on once the health URL answers 200 and the UI origin answers
      // at all, so until then the loading page does not count as ready.
      const serves = async (url: string | undefined, healthyOnly: boolean) => {
        if (!url) return false;
        try { return (await fetch(url, { signal: AbortSignal.timeout(1_500) })).ok || !healthyOnly; } catch { return false; }
      };
      const isTransientContextError = (error: unknown) =>
        /Execution context was destroyed|Cannot find context|Render frame was disposed|Object has been destroyed/i.test(error instanceof Error ? error.message : String(error));
      await expect.poll(async () => {
        let shown: string;
        try {
          shown = await app.evaluate(async ({ BrowserWindow }) => {
            const window = BrowserWindow.getAllWindows()[0];
            if (!window || window.isDestroyed() || window.webContents.isDestroyed() || window.webContents.isLoading()) return "";
            return window.webContents.executeJavaScript('document.querySelector(".app-shell, .wizard-page") ? (location.pathname.endsWith("loading.html") ? "loading" : "page") : ""');
          });
        } catch (error) {
          if (isTransientContextError(error)) return false;
          throw error;
        }
        return shown === "page" || (shown === "loading" && !(await serves(nativeEnv.SD_SHELL_HEALTH_URL, true) && await serves(`${nativeEnv.SD_SHELL_UI_URL}/`, false)));
      }, { timeout: 30_000 }).toBe(true);
      const renderer: Native["renderer"] = callback => app.evaluate(async ({ BrowserWindow }, source) => BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript(`(${source})()`), callback.toString());
      return { app, renderer };
    };
    try {
      let current = await launch();
      const native: Native = { ...current, directory, userData, launchIndependent: async () => (await launch()).app, launchSecond: async () => {
        const child = spawn(executablePath, [wrapper], { env: nativeEnv, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        let output = ""; for (const stream of [child.stdout, child.stderr]) stream?.on("data", data => { output += String(data); });
        const code = await new Promise<number | null>((done, reject) => { const timer = setTimeout(() => { child.kill(); reject(new Error("Second native launch did not exit")); }, 15_000); child.once("exit", code => { clearTimeout(timer); done(code); }); });
        return { code, output };
      }, restartFromTray: async () => {
        await waitForOsCryptKey(current.app);
        const electronPid = await current.app.evaluate(() => process.pid);
        await current.app.evaluate(({ BrowserWindow }) => {
          const tray = (globalThis as any).round2Tray, menu = (globalThis as any).round2TrayMenu;
          if (!tray || tray.isDestroyed()) throw new Error("Actual production Tray is unavailable");
          const quit = menu.items.find((item: any) => item.label === "退出（并停止后端）");
          if (!quit) throw new Error("Actual production Tray quit action is unavailable");
          setImmediate(() => quit.click(quit, BrowserWindow.getAllWindows()[0]));
        });
        await expect.poll(() => { try { process.kill(electronPid, 0); return true; } catch { return false; } }, { timeout: 15_000 }).toBe(false);
        current = await launch(); native.app = current.app; native.renderer = current.renderer;
      }, stop: async () => {
        await stop(current.app);
      }, restart: async (beforeLaunch?: () => Promise<void>) => {
        await stop(current.app);
        await beforeLaunch?.();
        current = await launch(); native.app = current.app; native.renderer = current.renderer;
      } };
      await use(native);
    } finally {
      await mkdir(evidenceDir, { recursive: true });
      const last = launches.at(-1);
      const screenshot = last ? await last.evaluate(async ({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0];
        return window ? (await window.webContents.capturePage()).toPNG().toString("base64") : null;
      }).catch(() => null) : null;
      if (screenshot) await writeFile(resolve(evidenceDir, `${info.title.match(/^R2-[A-Z]+-\d+/)?.[0] ?? "native"}.png`), Buffer.from(screenshot, "base64"));
      const log = await readFile(process.platform === "darwin" ? resolve(directory, "shell-logs", "shell.log") : resolve(userData, "logs", "shell.log"), "utf8").catch(() => null);
      if (log) await writeFile(resolve(evidenceDir, `${info.title.match(/^R2-[A-Z]+-\d+/)?.[0] ?? "native"}.shell.log`), log.replaceAll(product.token, "[owned-token]"));
      for (const app of launches) await stop(app);
      await appendFile(resolve(evidenceDir, "native.log"), messages.join(""));
      await rm(directory, { recursive: true, force: true });
    }
  },
});
export { expect };
