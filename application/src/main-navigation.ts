// Window wiring for the navigation guard (#1827), kept out of main.ts so it can
// be driven by an executable test: main.ts owns the app lifecycle and
// `currentEndpoints`, this owns "the only BrowserWindow has the guard, with a
// policy read on every decision".
//
// A snapshot taken at window creation would freeze an empty allow list — the UI
// origin only exists once the stack is up — so `currentUi` is a getter.

import { join } from "node:path";

import { installNavigationGuard, type NavigationGuardWebContents } from "./navigation-guard.ts";

/** The shell's own pages (loaded over file: by loadFile). These and only these
 *  local files keep the window; any other file: target is denied. */
export const LOCAL_SHELL_PAGES = ["loading.html", "fallback.html", "wizard.html"] as const;

export interface ShellNavigationWiring {
  /** Directory holding loading/fallback/wizard.html. */
  distDir: string;
  /** The UI origin of the current run, or null before the stack is up. */
  currentUi: () => string | null;
  /** The system browser. */
  openExternal: (url: string) => void | Promise<void>;
  /** Optional sink for a refused system-browser launch. */
  log?: (line: string) => void;
}

export function installShellNavigation(
  webContents: NavigationGuardWebContents,
  wiring: ShellNavigationWiring,
): void {
  installNavigationGuard(webContents, {
    policy: () => {
      const ui = wiring.currentUi();
      return {
        appOrigins: ui ? [ui] : [],
        localPages: LOCAL_SHELL_PAGES.map((page) => join(wiring.distDir, page)),
      };
    },
    openExternal: wiring.openExternal,
    log: wiring.log,
  });
}
