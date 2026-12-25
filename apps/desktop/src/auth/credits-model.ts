/**
 * Keeps a signed-in HUAWEI account able to chat without manual model setup.
 *
 * The account service is an OpenAI-compatible gateway that bills the caller's
 * credits, so it is registered as an ordinary provider whose token is the
 * user's session token. Runs then take the normal model path; there is no
 * dedicated credit handling in the API.
 */

import {
  addProviderModel,
  createProvider,
  listModels,
  listProviders,
  updateProvider,
} from "../api/models.js";
import type { ModelProvider, ModelProfile } from "../api/types.js";
import type { ApiClient } from "../api/client.js";

import { accountsBaseUrl } from "./account.js";
import type { UserSession } from "./session.js";

/** Fixed name so the provider can be recognized across launches. */
export const CREDITS_PROVIDER_NAME = "华为账号积分";

interface ModelsResponse {
  data?: Array<{ id?: unknown }>;
}

async function listGatewayModels(session: UserSession): Promise<string[]> {
  const response = await fetch(`${accountsBaseUrl()}/v1/models`, {
    headers: { authorization: `Bearer ${session.accessToken}` },
  });
  if (!response.ok) throw new Error(`account gateway returned ${response.status}`);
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
export function isCreditsProvider(
  provider: { name?: string; baseUrl?: string } | undefined,
  accountsBase = accountsBaseUrl(),
): boolean {
  if (!provider) return false;
  if (provider.name === CREDITS_PROVIDER_NAME) return true;
  return isManagedCreditsBase(provider.baseUrl, accountsBase);
}

/**
 * True for a model profile the signed-in account's credits pay for.
 *
 * The provider record answers it when the row still points at one, but a
 * profile does not have to carry a `providerId`: a standalone profile — one the
 * service wrote without a provider half, or one whose provider record is gone —
 * mirrors the gateway URL in its own `baseUrl` (`ModelProfile.baseUrl`), and
 * that URL is then the only evidence left (#2474). Either half is enough.
 *
 * Neither half matches a model name or version, so a provider the user renamed
 * and a gateway that lists whatever it likes both stay recognised.
 *
 * `accountsBase` is the account service this build talks to; the default is the
 * build's own, and passing it lets a test state which gateway it means.
 */
export function isCreditsModel(
  model: { baseUrl?: string },
  provider: { name?: string; baseUrl?: string } | undefined,
  accountsBase = accountsBaseUrl(),
): boolean {
  return isManagedCreditsBase(model.baseUrl, accountsBase) || isCreditsProvider(provider, accountsBase);
}

/**
 * True for a credits model the gateway no longer offers.
 *
 * The gateway's list is the only authority on which model the account's
 * credits buy: when a deployment is retired, the profile written for it stays
 * on the user's machine and every run through it fails. Such a profile is the
 * one credits model a user may delete.
 */
export function isStaleCreditsModel(
  model: { model: string; baseUrl?: string },
  provider: { name?: string; baseUrl?: string } | undefined,
  gatewayModelIds: readonly string[],
  accountsBase = accountsBaseUrl(),
): boolean {
  return isCreditsModel(model, provider, accountsBase) && !gatewayModelIds.includes(model.model);
}

/** What one credits sync learned; `models` is set only when the list changed. */
export interface CreditsSync {
  models?: ModelProfile[];
  /** The model ids the gateway listed, in the gateway's order. */
  gatewayModelIds: string[];
}

/**
 * Creates the credits-backed provider when it is missing, or rotates the
 * stored token when it already exists. Other providers do not keep it out of
 * the catalog: a signed-in user can always pick the credits model.
 *
 * The model to offer is whichever the gateway lists first: no deployment name
 * is held here, so a retired model needs no client release.
 */
export async function ensureCreditsModel(
  client: ApiClient,
  session: UserSession,
): Promise<CreditsSync> {
  const [models, registry] = await Promise.all([listModels(client), listProviders(client)]);
  const managed = registry.providers.filter((provider: ModelProvider) => isCreditsProvider(provider));
  const existing = managed[0];
  const modelsOfProvider = existing ? models.filter((model) => model.providerId === existing.id) : [];

  const gatewayModelIds = await listGatewayModels(session);
  const model = gatewayModelIds[0];
  if (!model) throw new Error("the account gateway listed no model");

  if (existing) {
    // The token rotates on every sign-in, so the stored copy is refreshed
    // instead of asking the user to edit the provider by hand. Write every
    // copy: a duplicated provider must not keep the previous account token.
    for (const provider of managed) {
      await updateProvider(client, provider.id, {
        apiProtocol: "openai-chat-completions",
        apiToken: session.accessToken,
        baseUrl: provider.baseUrl,
        name: provider.name,
      });
    }
    if (modelsOfProvider.some((entry) => entry.model === model)) return { gatewayModelIds };
    await addProviderModel(client, existing.id, { label: model, model });
    return { models: await listModels(client), gatewayModelIds };
  }

  const provider = await createProvider(client, {
    apiProtocol: "openai-chat-completions",
    apiToken: session.accessToken,
    baseUrl: `${gatewayBaseUrl()}/v1`,
    name: CREDITS_PROVIDER_NAME,
  });
  await addProviderModel(client, provider.id, { label: model, model });
  return { models: await listModels(client), gatewayModelIds };
}
