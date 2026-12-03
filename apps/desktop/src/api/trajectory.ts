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

/**
 * Open the Session's trajectory export as a live response.
 *
 * The API owns the content — a `trajectory` line, one `entry` per recorded
 * event, a `complete` line — and streams it, so the caller must consume the
 * body rather than expecting JSON. Reading it is authorized exactly like the
 * rest of `/api/*`: the client adds the bearer token.
 */
export function openTrajectoryExport(client: ApiClient, sessionId: string, signal?: AbortSignal): Promise<Response> {
  return client.fetchStream(`/api/sessions/${encodeURIComponent(sessionId)}/trajectory/export`, { signal });
}