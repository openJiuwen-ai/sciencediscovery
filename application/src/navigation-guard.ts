// Wire the navigation policy to the one window the shell owns.
//
// Both of Electron's entry points are covered:
//   setWindowOpenHandler — target="_blank", window.open(), middle-click;
//   will-navigate        — a link without a target, a form, location.assign;
//   will-redirect        — a server-side 302 that would otherwise replace the
//                          window after an allowed navigation.
//
// The guard never creates a window. An http(s) target outside the app leaves
// for the system browser; a new-window request for the app's own origin loads
// in the existing window, so a relative markdown link keeps its session; every
// other scheme is dropped silently.
import { join } from "node:path";

import type { Event, WebContents } from "electron";

import { classifyNavigation, parseHttpUrl, type NavigationDecision } from "./navigation-policy.ts";

export interface NavigationGuardOptions {
  /** Read on every event: the UI port moves with the port epoch and may be
   *  unset while the stack is still starting. */
  uiUrl: () => string | null;
  shellPages: () => readonly string[];
  openExternal: (url: string) => Promise<unknown> | void;
  /** One line per decision. Must not include query strings or fragments —
   *  the UI URL carries the access token there. */
  log?: (line: string) => void;
}

export interface ShellNavigationOptions {
  distDir: string;
  uiUrl: () => string | null;
  openExternal: (url: string) => Promise<unknown> | void;
  log?: (line: string) => void;
}

/** The shell's own pages, loaded by the main process from `distDir`. */
const SHELL_PAGES = ["loading.html", "fallback.html", "wizard.html"] as const;

/**
 * Install the guard on the shell window. `createWindow()` calls this right
 * after `new BrowserWindow(...)`, before any page is loaded.
 */
export function installShellNavigation(contents: WebContents, options: ShellNavigationOptions): void {
  installNavigationGuard(contents, {
    uiUrl: options.uiUrl,
    shellPages: () => SHELL_PAGES.map((name) => join(options.distDir, name)),
    openExternal: options.openExternal,
    log: options.log,
  });
}

export function installNavigationGuard(contents: WebContents, options: NavigationGuardOptions): void {
  const decide = (url: string): NavigationDecision => classifyNavigation(url, {
    uiUrl: options.uiUrl(),
    shellPages: options.shellPages(),
  });

  const route = (url: string, decision: NavigationDecision): void => {
    if (decision !== "external") return;
    // The opener must never reject into the event loop.
    void Promise.resolve(options.openExternal(url)).catch(() => undefined);
  };

  const handle = (event: Event<{ url?: string }>, url: string, decision: NavigationDecision): void => {
    options.log?.(`[navigation] ${decision} ${describe(event.url ?? url)}`);
    if (decision === "allow") return;
    event.preventDefault();
    route(event.url ?? url, decision);
  };

  contents.setWindowOpenHandler(({ url }) => {
    const decision = decide(url);
    options.log?.(`[navigation] window-open ${decision} ${describe(url)}`);
    if (decision === "allow") {
      // Single-window app: keep the session by loading here instead of
      // opening an unguarded child window or handing it to a browser that
      // has no access token.
      void contents.loadURL(url).catch(() => undefined);
    } else {
      route(url, decision);
    }
    return { action: "deny" };
  });

  contents.on("will-navigate", (details, url) => {
    if (details.isMainFrame === false) return;
    handle(details, url, decide(details.url ?? url));
  });

  contents.on("will-redirect", (details, url) => {
    // Sub-frames (artifact previews) keep the default behaviour.
    if (details.isMainFrame === false) return;
    handle(details, url, decide(details.url ?? url));
  });
}

/**
 * The renderer bridge's opener. The URL is parsed and re-stringified before
 * it reaches the OS, so a `javascript:`/`file:` target or a control-character
 * trick never gets through. Answers false on a rejected URL or a refused
 * open; the renderer keeps its copyable fallback.
 */
export async function openExternalUrl(
  value: unknown,
  open: (url: string) => Promise<unknown> | void,
  log?: (line: string) => void,
): Promise<boolean> {
  const target = parseHttpUrl(value);
  if (!target) return false;
  try {
    await open(target.toString());
    return true;
  } catch (err) {
    // A platform error can quote the URL; the log must not gain a token.
    const message = String((err as Error)?.message ?? err).replace(/https?:\/\/\S+/gu, "<url>");
    log?.(`openExternal failed: ${message}`);
    return false;
  }
}

/** Scheme and host only: never the path, query or fragment. */
function describe(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}`;
  } catch {
    return "(invalid)";
  }
}
