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
 * The Hyperbot connection settings, as the product reads and writes them.
 *
 * The Windows and Linux Hyperbot packages connect to a headless Hyperbot
 * service the user points this at. The server never returns the token back, so
 * the form can only show "saved" and keep a blank field as "leave it alone".
 */

import type { ApiClient } from "./client.js";

export type HyperbotConnectionSource = "env" | "file" | "preset";

export interface HyperbotConnectionStatus {
  /** Whether this installation actually runs the Hyperbot executor. */
  enabled: boolean;
  configured: boolean;
  /** Whether the launcher manages the connection and settings are read-only. */
  managed?: boolean;
  /** Stable field identifiers still absent; `model` means "MODEL or GATEWAY_TOKEN". */
  missing: string[];
  source: HyperbotConnectionSource | null;
  hasToken: boolean;
  hasGatewayToken: boolean;
  url?: string;
  modelRoute?: string;
  model?: string;
  botId?: string;
  toolCatalog?: { id: string; version: string };
  unlimitedModelTurns?: boolean;
  /** A malformed file or value, when one stopped the settings from being used. */
  error?: string;
}

/** Fields left out are kept. `null` clears a field; an empty string is a no-op. */
export interface HyperbotConnectionPatch {
  url?: string | null;
  token?: string | null;
  modelRoute?: string | null;
  model?: string | null;
  gatewayToken?: string | null;
  botId?: string | null;
  toolCatalog?: { id: string; version: string } | null;
  unlimitedModelTurns?: boolean | null;
}

export function getHyperbotConnection(client: ApiClient): Promise<HyperbotConnectionStatus> {
  return client.request<HyperbotConnectionStatus>("/api/hyperbot/connection");
}

export function updateHyperbotConnection(
  client: ApiClient,
  patch: HyperbotConnectionPatch,
): Promise<HyperbotConnectionStatus> {
  return client.request<HyperbotConnectionStatus>("/api/hyperbot/connection", {
    method: "PUT",
    body: JSON.stringify(patch),
  });
}
