// Wiring for navigation-policy.ts (#1827). The pure decision lives in
// navigation-policy.ts; this file connects it to the two Electron entry points
// a click can reach:
//
//   webContents.setWindowOpenHandler  target="_blank" links and window.open()
//   webContents.on("will-navigate")   an anchor without a target, which would
//                                     replace the UI (and its #token= fragment)
//
// A new window is never created by the shell. An http(s) target — the UI's own
// origin included — goes to the system default browser; every other scheme,
// and anything unparseable, is denied silently. Only a same-window navigation
// to the UI's own origin or one of the shell's local pages is allowed through.
//
// The Electron surface is injected as a narrow interface so
// application/test/navigation-guard.test.ts can drive both handlers with a
// fake webContents and a fake shell.

import { classifyNavigation, externalHttpUrl, type NavigationPolicy } from "./navigation-policy.ts";

/** The slice of Electron's WebContents this guard needs. */
export interface NavigationTarget {
  url?: string;
}

export interface NavigationGuardWebContents {
  setWindowOpenHandler(handler: (details: NavigationTarget) => { action: "allow" | "deny" }): void;
  on(
    event: "will-navigate",
    listener: (event: NavigationGuardEvent, url?: string) => void,
  ): unknown;
}

/**
 * Electron 37 passes the target both as `event.url` and as the deprecated
 * second argument; older call sites only have the argument. Both are read.
 */
export interface NavigationGuardEvent {
  preventDefault(): void;
  url?: string;
}

export interface NavigationGuardOptions {
  /**
   * Read on every decision: the UI origin is only known once the stack is up,
   * and a snapshot taken at window creation would freeze an empty allow list.
   */
  policy: () => NavigationPolicy;
  /** The system browser (Electron's shell.openExternal in the app). */
  openExternal: (url: string) => void | Promise<void>;
  /** Optional sink for a failed launch; never rethrows into the event loop. */
  log?: (line: string) => void;
}

/**
 * Hand an http(s) URL to the system browser. Returns false without calling the
 * opener for any other scheme, a malformed string or a non-string; a failed or
 * rejected launch also reports false instead of throwing. This is the one
 * scheme gate (externalHttpUrl) behind the navigation guard and the renderer's
 * sd-shell:open-external channel.
 */
export async function openExternalUrl(
  openExternal: (url: string) => void | Promise<void>,
  raw: unknown,
): Promise<boolean> {
  const url = externalHttpUrl(raw);
  if (url === null) return false;
  try {
    await openExternal(url);
    return true;
  } catch {
    return false;
  }
}

/**
 * The renderer channel's handler body (`sd-shell:open-external`), built once at
 * registration. It is the tested helper above, so the preload-facing channel
 * cannot drift from the navigation guard's http(s) rule.
 */
export function externalOpenHandler(
  openExternal: (url: string) => void | Promise<void>,
): (raw: unknown) => Promise<boolean> {
  return (raw) => openExternalUrl(openExternal, raw);
}

/**
 * The canonical http(s) URL, or a thrown error. Account sign-in's channel has
 * always rejected a bad URL (the renderer handles the rejection), so it keeps
 * the throwing contract while sharing the same gate as everything else.
 */
export function externalUrlForOpen(raw: unknown): string {
  const url = externalHttpUrl(raw);
  if (url !== null) return url;
  if (typeof raw !== "string") throw new Error("external URL must be a string");
  try {
    new URL(raw);
  } catch {
    throw new Error("external URL is malformed");
  }
  throw new Error("external URL must be http or https");
}

export function installNavigationGuard(
  webContents: NavigationGuardWebContents,
  options: NavigationGuardOptions,
): void {
  const log = options.log ?? (() => {});

  /** Fire-and-forget: the event handler must return its verdict synchronously. */
  const open = (url: string): void => {
    void openExternalUrl(options.openExternal, url).then((opened) => {
      if (!opened) log(`could not hand ${url} to the system browser`);
    });
  };

  webContents.setWindowOpenHandler((details) => {
    // target="_blank" and window.open(): the shell is a single-window app, so
    // even a same-origin http(s) target is opened by the system browser rather
    // than by a second Electron window. Non-http(s) is not opened anywhere.
    const url = externalHttpUrl(details?.url);
    if (url !== null) open(url);
    return { action: "deny" };
  });

  webContents.on("will-navigate", (event, url) => {
    // Defense in depth: the reported defect is the target="_blank" path above,
    // so this handler only keeps an anchor without a target from replacing the
    // UI window (whose URL carries the #token= fragment, so there is no "back"
    // to the app). Electron fires it for the main frame only; subframes use
    // will-frame-navigate, which this guard deliberately does not touch.
    const target = typeof event?.url === "string" ? event.url : url;
    const verdict = classifyNavigation(target, options.policy());
    if (verdict.action === "allow") return;
    event.preventDefault();
    if (verdict.action === "external") open(verdict.url);
  });
}
