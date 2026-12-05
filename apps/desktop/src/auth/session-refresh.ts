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
