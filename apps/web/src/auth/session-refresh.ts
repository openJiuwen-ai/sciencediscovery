/** The old web client's re-export of the shared background refresh. */

import {
  buildEnv,
  ensureFreshAccountSession as ensureSharedFreshAccountSession,
  type EnsureFreshAccountSessionOptions,
} from "@sciencediscovery/account-session";

import type { UserSession } from "./session.js";

export type SessionRefreshOptions = Omit<EnsureFreshAccountSessionOptions, "baseUrl">;

export function ensureFreshAccountSession(
  current?: UserSession,
  options: SessionRefreshOptions = {},
): Promise<UserSession | undefined> {
  return ensureSharedFreshAccountSession(current, { ...options, baseUrl: buildEnv("VITE_ACCOUNTS_API") });
}
