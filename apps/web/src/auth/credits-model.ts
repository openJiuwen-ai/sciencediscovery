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
 * Keeps a signed-in HUAWEI account able to chat without any manual model setup.
 *
 * The account service is an OpenAI-compatible gateway that bills the caller's
 * credits, so it is registered as an ordinary provider whose token is the
 * user's session token. Runs then take the normal model path; no dedicated
 * credit handling exists in the API.
 *
 * Provisioning only happens when the user has no model at all: an existing
 * configuration is never replaced, and the token on the managed provider is
 * refreshed so a re-login does not require the user to paste it again.
 */

import type { ModelProfile } from "@sciencediscovery/schema";

import type { ApiClient } from "../api.js";
import { AccountApiError, accountsBaseUrl } from "./account.js";
import { sessionNeedsRefresh, type UserSession } from "./session.js";

/** Fixed name so the provider can be recognized across launches. */
export const CREDITS_PROVIDER_NAME = "华为账号积分";

/** LiteLLM deployment this gateway fronts; used when the gateway lists it. */
const PREFERRED_MODEL = "deepseek-v4.1-flash-1017";

type ModelsResponse = { data?: Array<{ id?: unknown }> };

/** Asks the account gateway which models the signed-in user may call. */
async function listGatewayModels(session: UserSession): Promise<string[]> {
  const response = await fetch(`${accountsBaseUrl()}/v1/models`, {
    headers: { authorization: `Bearer ${session.accessToken}` },
  });
  // A 401 is the one answer a caller can heal: the account session still has a
  // refresh token, so the rejection is typed instead of flattened into prose.
  if (!response.ok) throw new AccountApiError(`account gateway returned ${response.status}`, response.status);
  const body = (await response.json()) as ModelsResponse;
  return (body.data ?? [])
    .map((entry) => (typeof entry.id === "string" ? entry.id.trim() : ""))
    .filter(Boolean);
}

/** Absolute gateway root; the API requires a full origin for provider URLs. */
function gatewayBaseUrl(): string {
  return accountsBaseUrl() || window.location.origin;
}

const normalizeBase = (value: string | undefined) => (value ?? "").trim().replace(/\/+$/, "");

/** True when a provider URL is the managed account gateway's `/v1` root. */
export function isManagedCreditsBase(providerBaseUrl: string | undefined, accountsBase = accountsBaseUrl()): boolean {
  const accounts = normalizeBase(accountsBase);
  return Boolean(accounts) && normalizeBase(providerBaseUrl) === `${accounts}/v1`;
}

/**
 * True for the provider that stands for the signed-in HUAWEI account.
 *
 * The display name is only a first-launch label the user may rename, so the
 * gateway URL identifies it too; otherwise a renamed (or duplicated) provider
 * would stop receiving the rotated account token and fail with 401 forever.
 */
export function isCreditsProvider(provider: { name?: string; baseUrl?: string } | undefined): boolean {
  if (!provider) return false;
  if (provider.name === CREDITS_PROVIDER_NAME) return true;
  return isManagedCreditsBase(provider.baseUrl);
}

function preferredModel(ids: string[]): string | undefined {
  return ids.includes(PREFERRED_MODEL) ? PREFERRED_MODEL : ids[0];
}

/**
 * Creates the credits-backed provider and model when the user has none, or
 * rotates the stored token when the provider already exists.
 *
 * Returns the reloaded model list when the UI state must change, and
 * `undefined` when nothing visible changed.
 */
export async function ensureCreditsModel(client: ApiClient, session: UserSession): Promise<ModelProfile[] | undefined> {
  const [models, registry] = await Promise.all([client.listModels(), client.listProviders()]);
  const managed = registry.providers.filter(isCreditsProvider);
  const existing = managed[0];
  const modelsOfProvider = existing ? models.filter((model) => model.providerId === existing.id) : [];
  if (!existing && models.length > 0) return undefined;

  // Write every copy of the managed provider. A duplicated (or renamed)
  // provider must not keep presenting the previous account token.
  for (const provider of managed) {
    // The token rotates on every sign-in, so the stored copy is refreshed
    // instead of asking the user to edit the provider by hand. Write it before
    // asking the gateway: after a rejected token this is what makes the retry
    // through the API carry the refreshed token.
    await client.updateProvider(provider.id, { apiToken: session.accessToken });
  }

  const gatewayModels = await listGatewayModels(session);
  const model = preferredModel(gatewayModels);
  if (!model) throw new Error("the account gateway listed no model");

  if (existing) {
    if (modelsOfProvider.some((entry) => entry.model === model)) return undefined;
    await client.addProviderModel(existing.id, { label: model, model, setGlobalDefault: models.length === 0 });
    return client.listModels();
  }

  const provider = await client.createProvider({
    apiProtocol: "openai-chat-completions",
    apiToken: session.accessToken,
    baseUrl: `${gatewayBaseUrl()}/v1`,
    name: CREDITS_PROVIDER_NAME,
  });
  await client.addProviderModel(provider.id, { label: model, model, setGlobalDefault: true });
  return client.listModels();
}

/**
 * Make the credits credential current before a message starts its run.
 *
 * The refresh timer has a one-minute margin and browsers throttle timers in a
 * background tab, so a send can leave with a token that is already past its
 * expiry. Refresh first (bounded), write the provider, and refuse the send only
 * when the stored token is already expired and the refresh could not finish —
 * a run would be guaranteed to die on 401 otherwise.
 */
export async function refreshCreditsSessionBeforeSend(deps: {
  /** The signed-in session, when there is one. */
  session: UserSession | undefined;
  /** Whether the Session's model is the managed credits provider. */
  isCredits: boolean;
  ensureFreshSession: (current: UserSession) => Promise<UserSession | undefined>;
  syncProvider: (session: UserSession) => Promise<boolean>;
  timeoutMs?: number;
  now?: () => number;
}): Promise<"ready" | "expired" | "not-credits"> {
  if (!deps.session || !deps.isCredits) return "not-credits";
  if (!sessionNeedsRefresh(deps.session)) return "ready";
  const expired = Date.parse(deps.session.accessExpiresAt) <= (deps.now ?? Date.now)();
  const refresh = (async () => {
    const fresh = await deps.ensureFreshSession(deps.session!);
    if (!fresh) return false;
    if (fresh.accessToken !== deps.session!.accessToken) {
      // The run reads the provider's token, not this in-memory session: a
      // refreshed token that cannot be written back has not made the send safe.
      return await deps.syncProvider(fresh);
    }
    return true;
  })().catch(() => false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bounded = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), deps.timeoutMs ?? 5_000);
  });
  const ready = await Promise.race([refresh, bounded]);
  if (timer) clearTimeout(timer);
  void refresh.catch(() => undefined);
  return ready ? "ready" : expired ? "expired" : "ready";
}
