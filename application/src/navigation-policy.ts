// Where a link in the desktop shell's main window belongs (#1827).
//
// The SPA (apps/desktop) renders every external link as target="_blank": the
// click reaches Electron's default new-window behaviour unless the main
// process intercepts it, and an <a> without a target replaces the whole
// window — whose URL may carry the UI's #token= fragment, so a navigation away
// cannot simply be undone by going back. The shell owns the decision instead:
//
//   allow    the shell's own UI origin, or one of its local pages
//            (loading.html / fallback.html / wizard.html loaded over file:)
//   external an http(s) target that belongs in the system default browser
//   deny     everything else (file:, javascript:, data:, ms-msdt:, smb:, …)
//            and anything new URL() cannot parse
//
// Decisions are made on a parsed URL: `protocol`/`origin` and, for the shell's
// own pages, the parsed pathname. No string prefix comparison — that is what
// makes http://127.0.0.1:43100/ or http://127.0.0.1:4310.example.com look
// like the UI origin.
//
// Pure functions only (no Electron import) so application/test can pin every
// branch without starting the shell.

import { pathToFileURL } from "node:url";

export type NavigationVerdict =
  | { action: "allow"; url: string }
  | { action: "external"; url: string }
  | { action: "deny"; reason: "malformed" | "scheme" };

export interface NavigationPolicy {
  /** Origins that serve the shell's own UI, e.g. http://127.0.0.1:4310. */
  appOrigins: readonly string[];
  /** Absolute paths of the shell's own pages (loading/fallback/wizard). */
  localPages?: readonly string[];
}

/** The two loopback spellings the shell loads, and the login callback, use. */
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost"] as const;

function parseUrl(raw: unknown): URL | null {
  if (typeof raw !== "string") return null;
  try {
    // new URL() rejects relative strings, control-character smuggling inside
    // the scheme and truncated hosts; what it accepts is the canonical form a
    // browser would act on.
    return new URL(raw);
  } catch {
    return null;
  }
}

function parseOrigin(value: unknown): string | null {
  const parsed = parseUrl(value);
  // file: and data: have the opaque origin "null", which must never become an
  // app origin: a set containing "null" would allow every opaque origin.
  if (!parsed || parsed.origin === "null") return null;
  return parsed.origin;
}

/**
 * The origins the UI may navigate within, including the loopback aliases of
 * the configured one: the shell loads 127.0.0.1, while a redirect or a
 * hand-written link can say localhost for the same listener. Unparseable and
 * opaque entries are ignored.
 */
export function appOriginSet(appOrigins: readonly string[] | undefined): Set<string> {
  const origins = new Set<string>();
  for (const value of appOrigins ?? []) {
    const origin = parseOrigin(value);
    if (origin === null) continue;
    origins.add(origin);
    const configured = new URL(origin);
    if (!(LOOPBACK_HOSTS as readonly string[]).includes(configured.hostname)) continue;
    for (const host of LOOPBACK_HOSTS) {
      const alias = new URL(configured.href);
      alias.hostname = host;
      origins.add(alias.origin);
    }
  }
  return origins;
}

/**
 * Paths compare case-insensitively: the packaged install directory comes from
 * process.resourcesPath, whose drive letter and casing vary by machine, while
 * the URL is built from the same files. Still an equality test on the parsed
 * pathname, never a URL prefix.
 */
function normalizeFilePath(pathname: string): string {
  return pathname.toLowerCase();
}

function localPagePaths(localPages: readonly string[] | undefined): Set<string> {
  const paths = new Set<string>();
  for (const page of localPages ?? []) {
    try {
      paths.add(normalizeFilePath(pathToFileURL(page).pathname));
    } catch {
      // A page path the target platform cannot express is simply not allowed.
    }
  }
  return paths;
}

/**
 * A file: URL only names a local file when it has no host. `file://host/share`
 * is a UNC share on Windows (and a remote file reference elsewhere), which must
 * never be treated as one of the shell's own pages even when its pathname
 * happens to end in loading.html. `file://localhost/...` is the same local file
 * and Node's pathToFileURL never produces it, but hand-written URLs may.
 */
function isLocalFileUrl(parsed: URL): boolean {
  const host = parsed.hostname.toLowerCase();
  return host === "" || host === "localhost";
}

/**
 * The http(s) URL a caller may hand to the system browser, or null. Shared by
 * navigation routing and the renderer's explicit open request, so both apply
 * exactly the same scheme rule and open the canonical parsed URL instead of the
 * string the page supplied.
 */
export function externalHttpUrl(raw: unknown): string | null {
  const parsed = parseUrl(raw);
  if (!parsed) return null;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return parsed.toString();
}

/** Decide what a main-window navigation or new-window request must become. */
export function classifyNavigation(raw: unknown, policy: NavigationPolicy): NavigationVerdict {
  const parsed = parseUrl(raw);
  if (!parsed) return { action: "deny", reason: "malformed" };

  const url = parsed.toString();
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    return appOriginSet(policy.appOrigins).has(parsed.origin)
      ? { action: "allow", url }
      : { action: "external", url };
  }
  if (
    parsed.protocol === "file:"
    && isLocalFileUrl(parsed)
    && localPagePaths(policy.localPages).has(normalizeFilePath(parsed.pathname))
  ) {
    return { action: "allow", url };
  }
  return { action: "deny", reason: "scheme" };
}
