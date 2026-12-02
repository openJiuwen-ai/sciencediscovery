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

import type { InkReadRequest, InkReading, InkStatus } from "@sciencediscovery/schema";

import type { ApiClient } from "./client.js";

/** Whether this installation can read handwriting, and with which profiles. */
export function inkStatus(client: ApiClient, signal?: AbortSignal): Promise<InkStatus> {
  return client.request<InkStatus>("/api/ink", signal ? { signal } : {});
}

/** Read strokes from the sketchpad, or an image in the session's files. A
 *  refusal (no model that reads images, not installed, busy) is an
 *  `ApiRequestError` whose message is the server's sentence. */
export function readInk(client: ApiClient, sessionId: string, body: InkReadRequest, signal?: AbortSignal): Promise<InkReading> {
  return client.request<InkReading>(`/api/sessions/${encodeURIComponent(sessionId)}/ink/read`, {
    body: JSON.stringify(body),
    method: "POST",
    ...(signal ? { signal } : {}),
  });
}

/** The models that can read an image: marked as reading images by the provider or the catalog. */
export function visionModels<T extends { vision?: boolean }>(models: readonly T[]): T[] {
  return models.filter((model) => model.vision === true);
}

/** The model a reading starts with: the conversation's own if it reads images, else the first that does. */
export function defaultVisionModelId(models: ReadonlyArray<{ id: string; vision?: boolean }>, selectedModelId?: string): string | undefined {
  const usable = visionModels(models);
  return usable.find((model) => model.id === selectedModelId)?.id ?? usable[0]?.id;
}
