/** The new workbench's background account refresh. */

import {
  ensureFreshAccountSession as ensureSharedFreshAccountSession,
  type EnsureFreshAccountSessionOptions,
} from "@sciencediscovery/account-session";

import { accountsBaseUrl } from "./account.js";
import type { UserSession } from "./session.js";

export type SessionRefreshOptions = Omit<EnsureFreshAccountSessionOptions, "baseUrl">;

export function ensureFreshAccountSession(
  current?: UserSession,
  options: SessionRefreshOptions = {},
): Promise<UserSession | undefined> {
  return ensureSharedFreshAccountSession(current, { ...options, baseUrl: accountsBaseUrl() });
}

/** Subscribe to the shell's system resume / unlock signal; a plain browser has
 *  no bridge and gets a no-op unsubscribe. */
export function subscribeSessionWake(callback: () => void): () => void {
  const shell = typeof window === "undefined"
    ? undefined
    : (window as typeof window & {
      sdShell?: { sessionWake?: { onWake?: (callback: () => void) => () => void } };
    }).sdShell;
  return shell?.sessionWake?.onWake?.(callback) ?? (() => undefined);
}
