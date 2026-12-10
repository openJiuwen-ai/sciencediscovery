// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/**
 * Recovery for the account gateway rejecting the credits provider's token.
 *
 * The credits model authenticates with the signed-in account's access token,
 * which the API stores on the provider. A gateway can reject that token while
 * the local clock still says it is valid (a token rotated elsewhere, a clock
 * that runs slow, or a server-side lifetime shorter than the announced one).
 * Nothing in the ordinary refresh timer notices, so the caller that saw the
 * rejection has to force one refresh of the rejected token, write the new token
 * into the provider and retry exactly once.
 *
 * This mirrors `apps/desktop/src/auth/rejected-credential.ts`: both clients
 * share the forced-refresh entry in `@sciencediscovery/account-session` and the
 * API's `PROVIDER_CREDENTIAL_REJECTED` code instead of reimplementing either.
 * Only the credits provider recovers this way: a custom provider's bad API key
 * is its own configuration fault and must never rotate the account session.
 */

import { ApiRequestError } from "../api.js";

import { AccountApiError } from "./account.js";
import { CREDITS_PROVIDER_NAME, isCreditsProvider } from "./credits-model.js";
import type { UserSession } from "./session.js";

/** Stable API code for "the provider's own credential was refused". */
export const PROVIDER_CREDENTIAL_REJECTED = "PROVIDER_CREDENTIAL_REJECTED";

export type CredentialRecoveryOutcome = "refreshed" | "denied" | "unavailable";

export interface RejectedCredentialRecovery {
  outcome: CredentialRecoveryOutcome;
  /** The session a successful refresh stored, even when the provider write failed. */
  session?: UserSession;
}

export interface RejectedCredentialRecoveryDependencies {
  /** The session held when the rejection was seen. */
  current: UserSession | undefined;
  /** The access token the gateway refused. */
  rejectedAccessToken: string | undefined;
  /** Refresh the stored session, forcing the rejected token. */
  ensureFreshSession: (
    current: UserSession,
    options: { force: { rejectedAccessToken: string } },
  ) => Promise<UserSession | undefined>;
  /** Write the refreshed token into the credits provider. Resolves false when
   *  the write failed. */
  syncProvider: (session: UserSession) => Promise<boolean>;
}

/** True only for the account gateway itself refusing the credits token. */
export function isGatewayCredentialRejected(reason: unknown): boolean {
  return reason instanceof AccountApiError && reason.status === 401;
}

/** True only for the API's "the credits provider's credential was refused" answer. */
export function isRejectedCreditsProviderError(reason: unknown, providerName: string): boolean {
  return providerName === CREDITS_PROVIDER_NAME
    && reason instanceof ApiRequestError
    && reason.code === PROVIDER_CREDENTIAL_REJECTED;
}

/** True when a model profile belongs to the managed HUAWEI credits provider. */
export function isCreditsModel(
  model: { providerId?: string } | undefined,
  providers: ReadonlyArray<{ id: string; name: string; baseUrl?: string }>,
): boolean {
  if (!model?.providerId) return false;
  const provider = providers.find((candidate) => candidate.id === model.providerId);
  // Name matches on a first launch; the gateway URL keeps it recognized after
  // the user renames (or duplicates) the provider.
  return Boolean(provider && isCreditsProvider(provider));
}

/**
 * Refresh the rejected session and store its token on the provider.
 *
 * `denied` means the account service refused the refresh as well, so signing in
 * again is the only recovery; anything else leaves the original error in place.
 * The provider write is awaited because the retry goes through the API, which
 * reads the token that is stored there.
 */
export async function recoverRejectedCreditsCredential(
  deps: RejectedCredentialRecoveryDependencies,
): Promise<RejectedCredentialRecovery> {
  const { current, rejectedAccessToken } = deps;
  if (!current || !rejectedAccessToken) return { outcome: "unavailable" };

  let session: UserSession | undefined;
  try {
    session = await deps.ensureFreshSession(current, { force: { rejectedAccessToken } });
  } catch (reason) {
    return { outcome: reason instanceof AccountApiError && reason.denied ? "denied" : "unavailable" };
  }
  if (!session) return { outcome: "denied" };
  try {
    if (!(await deps.syncProvider(session))) return { outcome: "unavailable", session };
  } catch {
    return { outcome: "unavailable", session };
  }
  return { outcome: "refreshed", session };
}

/**
 * Read a provider's listing, recovering once if the gateway refused the credits
 * token. Every other failure is the caller's own error and is raised unchanged,
 * as is a recovery the account service denied.
 */
export async function loadProviderListRecoveringOnce<T>(options: {
  providerName: string;
  load: () => Promise<T>;
  recover: () => Promise<CredentialRecoveryOutcome>;
}): Promise<T> {
  try {
    return await options.load();
  } catch (reason) {
    if (!isRejectedCreditsProviderError(reason, options.providerName)) throw reason;
    const outcome = await options.recover();
    if (outcome !== "refreshed") throw reason;
    return options.load();
  }
}
