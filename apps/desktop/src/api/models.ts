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

import type { ApiClient } from "./client.js";
import type {
  CreateModelProviderRequest,
  GlobalSettings,
  ModelConnectivityTestResult,
  ModelProfile,
  ModelProvider,
  ProviderCatalog,
  ProviderModelList,
  ProviderModelPreview,
  RuntimeSettingsOverrides,
  TestModelConnectionRequest,
} from "./types.js";
import type { ModelThinkingEffort, ModelThinkingMode } from "@sciencediscovery/schema";

/** The packaged build's identity, as `resources/version.json` records it.
 *  Every field is optional because a payload assembled without git metadata
 *  (or an older payload) legitimately carries fewer of them; an absent field
 *  is "unknown", never a made-up value. */
export interface BuildIdentity {
  appVersion?: string;
  repoCommit?: string;
  builtAt?: string;
  platform?: string;
}

/** `GET /health` and `GET /api/health` share one handler ahead of the `/api/`
 *  token gate. An unauthenticated 200 is liveness only (`service`/`liveness`);
 *  deployment details (including `runner`, `status` and `build`) are present
 *  only when the request carries a valid bearer token. A 200 never means "you
 *  are authenticated". */
export interface HealthReport {
  /** The loop the stack runs, when this caller may read the detail. */
  agentExecutor?: string;
  /** Present only for an authenticated caller whose stack was started by the
   *  desktop shell with `SD_BUILD_*` set. A browser-only stack omits it. */
  build?: BuildIdentity;
  /** Whether the Hyperbot connection is usable. Present only on the Hyperbot
   *  backend; its absence means another backend is running. */
  hyperbotConfigured?: boolean;
  /** Stable identifiers of the connection fields still absent. */
  hyperbotMissing?: string[];
  /** A malformed connection file, so the guide can show what to fix. */
  hyperbotError?: string;
  liveness?: string;
  memoryGraph?: string;
  // Present only for authenticated callers. The runner's own health body
  // carries the execution capability the first-run self-check gates on.
  runner?: { execution?: { ready?: boolean }; status?: string };
  service?: string;
  status?: string;
}

export function getHealth(client: ApiClient, signal?: AbortSignal): Promise<HealthReport> {
  return client.request<HealthReport>("/api/health", signal ? { signal } : {});
}

/** `{presets, providers}`. The preset list comes from the server on purpose:
 *  importing `MODEL_PROVIDER_PRESETS` from the schema would pull the whole
 *  schema barrel into the bundle for a constant. */
export function listProviders(client: ApiClient): Promise<ProviderCatalog> {
  return client.request<ProviderCatalog>("/api/providers");
}

export function listModels(client: ApiClient): Promise<ModelProfile[]> {
  return client.request<ModelProfile[]>("/api/models");
}

/**
 * Point one profile at a model, and name it.
 *
 * `PUT /api/models/:id` is a whole-record write, not a patch: the body goes
 * through the same validation a new profile does, so an omitted field falls
 * back to its default rather than to its stored value — an absent `vision`
 * would turn vision off, and an absent protocol would be re-derived from the
 * URL. Everything whose default differs from what is stored is therefore sent
 * back as it was read. `facts`, the token and the proxy policy are left out on
 * purpose: absent keeps the stored value for each of them.
 *
 * The service locks `baseUrl` and the protocol to the provider, so a provider
 * model can change which model it calls but not where it calls it.
 */
export function updateModel(
  client: ApiClient,
  profile: ModelProfile,
  change: {
    connectivityTimeoutMs?: number;
    model: string;
    name: string;
    /** The model-level default (#2139). Omitted keeps what the profile stores;
     *  the service narrows a value the variant does not accept, so the settings
     *  row renders the answer, not what was posted. */
    thinkingEffort?: ModelThinkingEffort;
    thinkingMode?: ModelThinkingMode;
    /** Whether the model reads images. Omitted keeps what the profile stores. */
    vision?: boolean;
  },
): Promise<ModelProfile> {
  return client.request<ModelProfile>(`/api/models/${encodeURIComponent(profile.id)}`, {
    body: JSON.stringify({
      apiProtocol: profile.apiProtocol,
      apiVariant: profile.apiVariant,
      baseUrl: profile.baseUrl,
      ...(change.connectivityTimeoutMs !== undefined ? { connectivityTimeoutMs: change.connectivityTimeoutMs } : {}),
      model: change.model,
      name: change.name,
      thinkingEffort: change.thinkingEffort ?? profile.thinkingEffort,
      thinkingMode: change.thinkingMode ?? profile.thinkingMode,
      vision: change.vision ?? profile.vision,
    }),
    method: "PUT",
  });
}

export function createProvider(
  client: ApiClient,
  body: CreateModelProviderRequest,
): Promise<ModelProvider> {
  return client.request<ModelProvider>("/api/providers", {
    body: JSON.stringify(body),
    method: "POST",
  });
}

export function updateProvider(
  client: ApiClient,
  providerId: string,
  body: CreateModelProviderRequest,
): Promise<ModelProvider> {
  return client.request<ModelProvider>(`/api/providers/${encodeURIComponent(providerId)}`, {
    body: JSON.stringify(body),
    method: "PUT",
  });
}

/**
 * List the models of a provider that has not been saved yet.
 *
 * This is the listing the wizard uses: it sends the endpoint and the key from
 * the form, persists nothing, and caches nothing, so a half-filled
 * configuration cannot leave a stray provider behind.
 */
export function previewProviderModels(
  client: ApiClient,
  body: CreateModelProviderRequest,
): Promise<ProviderModelPreview> {
  return client.request<ProviderModelPreview>("/api/providers/preview-models", {
    body: JSON.stringify(body),
    method: "POST",
  });
}

/**
 * Probe the values typed into the add-model form without saving them.
 *
 * `POST /api/providers/test-connection` builds a profile from `body` plus the
 * candidate `model` and asks the endpoint the same question a saved profile's
 * test would, but writes neither the provider nor the profile. A dialog closed
 * after a test therefore leaves the catalog exactly as it was, and the probe
 * can never rotate the key of a provider the reader has not saved. `consent`
 * is always true: every call site is a button the user pressed, which is the
 * consent the route requires.
 */
export function testDraftModelConnection(
  client: ApiClient,
  body: CreateModelProviderRequest & { connectivityTimeoutMs?: number },
  model: string,
): Promise<ModelConnectivityTestResult> {
  const request: TestModelConnectionRequest = { ...body, consent: true, model };
  return client.request<ModelConnectivityTestResult>("/api/providers/test-connection", {
    body: JSON.stringify(request),
    method: "POST",
  });
}

/** Add one model to a saved provider. Only `model` is required — connection
 *  fields belong to the provider, which is what keeps a hand-typed model on
 *  the same wire contract as a discovered one. */
export function addProviderModel(
  client: ApiClient,
  providerId: string,
  body: { connectivityTimeoutMs?: number; label?: string; model: string; vision?: boolean },
): Promise<ModelProfile> {
  return client.request<ModelProfile>(`/api/providers/${encodeURIComponent(providerId)}/models`, {
    body: JSON.stringify(body),
    method: "POST",
  });
}

/**
 * What a saved provider's own listing endpoint reports.
 *
 * The entries carry `profileId` for the models this installation has already
 * added, which is what lets a row say 已添加 rather than 添加模型. `refresh`
 * bypasses the server's short-lived cache; the cache exists so two reads in one
 * visit do not spend a request on the vendor.
 */
export function listProviderModels(
  client: ApiClient,
  providerId: string,
  refresh = false,
): Promise<ProviderModelList> {
  const query = refresh ? "?refresh=1" : "";
  return client.request<ProviderModelList>(
    `/api/providers/${encodeURIComponent(providerId)}/models${query}`,
  );
}

/** Remove a profile and optionally replace the global default in the same write. */
export function deleteModel(client: ApiClient, modelId: string, replacementModelId?: string): Promise<{ deleted: string }> {
  return client.request(`/api/models/${encodeURIComponent(modelId)}`, {
    method: "DELETE", body: JSON.stringify({ replacementModelId: replacementModelId ?? null }),
  });
}

/**
 * The server calls the check itself, so it asks the caller to state that the
 * synthetic requests may cost tokens. Every call site here is a button the
 * user pressed, which is the consent it is asking for.
 */
export function testModel(
  client: ApiClient,
  modelId: string,
  compatibility = false,
  connectivityTimeoutMs?: number,
): Promise<ModelConnectivityTestResult> {
  return client.request<ModelConnectivityTestResult>(
    `/api/models/${encodeURIComponent(modelId)}/test`,
    {
      body: JSON.stringify({
        compatibility,
        ...(connectivityTimeoutMs !== undefined ? { connectivityTimeoutMs } : {}),
        consent: true,
      }),
      method: "POST",
    },
  );
}

/** Forget the last probe result without running another one. */
export function clearModelTestResult(client: ApiClient, modelId: string): Promise<{ cleared: boolean }> {
  return client.request(`/api/models/${encodeURIComponent(modelId)}/test-result`, { method: "DELETE" });
}

export function getSettings(client: ApiClient): Promise<GlobalSettings> {
  return client.request<GlobalSettings>("/api/settings");
}

/**
 * Replace the global settings layer.
 *
 * This is a whole-object write, not a patch: anything absent from `overrides`
 * is erased, including connector, skill and plugin selections that this app
 * never shows. Callers must read the current value first and send it back with
 * only the field they meant to change — see `setGlobalModel`.
 */
export function putSettings(
  client: ApiClient,
  overrides: RuntimeSettingsOverrides,
): Promise<GlobalSettings> {
  return client.request<GlobalSettings>("/api/settings", {
    body: JSON.stringify(overrides),
    method: "PUT",
  });
}

/**
 * Point the global default at one profile, preserving every other override.
 *
 * The read is not an optimisation to skip: `PUT /api/settings` normalizes the
 * body through the live model catalog and drops an unknown `modelId`, so a
 * profile that does not exist yet cannot be selected — the order is always
 * create profile, then set default, then create sessions.
 */
export async function setGlobalModel(client: ApiClient, modelId: string): Promise<GlobalSettings> {
  const current = await getSettings(client);
  return putSettings(client, { ...current.overrides, modelId });
}
