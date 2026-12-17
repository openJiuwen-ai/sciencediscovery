// Where a navigation or a new-window request may go. Kept free of Electron so
// the decision table can be tested with node:test; the wiring lives in
// navigation-guard.ts.
//
// The shell is single-window: anything that is not the UI itself must leave for
// the system browser, and anything that is not http(s) must not leave at all.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type NavigationDecision = "allow" | "external" | "deny";

export interface NavigationPolicy {
  /** Live UI URL. Null until the stack reports its endpoints. */
  uiUrl: string | null;
  /** Absolute paths of the pages the shell loads from disk itself. */
  shellPages: readonly string[];
}

/**
 * The one http(s) gate shared by the navigation policy and the renderer
 * bridge. Returns null for every other scheme and for anything `new URL()`
 * refuses; callers must pass the returned URL's `toString()`, never the
 * original string, to the OS.
 */
export function parseHttpUrl(value: unknown): URL | null {
  if (typeof value !== "string") return null;
  let target: URL;
  try {
    target = new URL(value);
  } catch {
    return null;
  }
  return target.protocol === "http:" || target.protocol === "https:" ? target : null;
}

/**
 * Decide by parsed protocol and origin — never by string prefix, so
 * `127.0.0.1:43100`, `127.0.0.1.evil.example` and `127.0.0.1@evil.example`
 * stay external.
 *
 * - `allow`: the running UI's origin (with the equivalent loopback spelling),
 *   or one of the shell's own local pages;
 * - `external`: any other http(s);
 * - `deny`: every other scheme, a remote `file:` host, and unparseable input.
 */
export function classifyNavigation(raw: string, policy: NavigationPolicy): NavigationDecision {
  let target: URL;
  try {
    target = new URL(raw);
  } catch {
    return "deny";
  }

  if (target.protocol === "http:" || target.protocol === "https:") {
    return isAppOrigin(target, policy.uiUrl) ? "allow" : "external";
  }

  if (target.protocol === "file:") {
    // A UNC share or any other remote host is not one of the shell's pages.
    if (target.host !== "" && target.host !== "localhost") return "deny";
    let path: string;
    try {
      path = fileURLToPath(target);
    } catch {
      return "deny";
    }
    return policy.shellPages.some((page) => samePath(path, page)) ? "allow" : "deny";
  }

  return "deny";
}

/**
 * Exact origin. The only widening is the two spellings of loopback: when the
 * UI is served from `127.0.0.1` or `localhost` itself, the other spelling on
 * the same port is the same service, so a redirect written one way is not
 * mistaken for an external site. A remote `SD_SHELL_UI_URL` gets no alias.
 */
function isAppOrigin(target: URL, uiUrl: string | null): boolean {
  if (!uiUrl) return false;
  let ui: URL;
  try {
    ui = new URL(uiUrl);
  } catch {
    return false;
  }
  if (target.origin === ui.origin) return true;

  const loopback = new Set(["127.0.0.1", "localhost"]);
  return ui.protocol === "http:"
    && target.protocol === "http:"
    && loopback.has(ui.hostname)
    && loopback.has(target.hostname)
    && target.port === ui.port;
}

/** Windows filesystems are case-insensitive. Both paths compared here come
 *  from the same `distDir` string, so the other platforms need no folding. */
export function samePath(a: string, b: string, caseInsensitive = process.platform === "win32"): boolean {
  const left = resolve(a);
  const right = resolve(b);
  return caseInsensitive ? left.toLowerCase() === right.toLowerCase() : left === right;
}
