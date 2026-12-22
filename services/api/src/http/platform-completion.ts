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

import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { resolveModelClientPolicy, type streamModelTurn } from "@sciencediscovery/model";
import { resolveProxyForUrl } from "@sciencediscovery/data-source";
import { startModelGateway } from "../agent-run/jiuwenswarm-model-gateway.js";
import { modelEndpointFor } from "../agent-run/agent-runtime.js";
import type { SessionStore } from "../store.js";
import { readBytes } from "./body.js";
import { sendError } from "./response.js";

/** Serve Swarm-owned work independently of a Session run. The /api auth gate
 * protects this endpoint; model credentials remain inside the API process.
 * Resolve settings on every call so model edits, removal and restarts cannot
 * leave a saved per-run endpoint or credential behind. */
export async function handlePlatformCompletion(
  request: IncomingMessage,
  response: ServerResponse,
  store: SessionStore,
  streamer?: typeof streamModelTurn,
): Promise<void> {
  // [F5] getModelApiToken below reads synchronously and throws "Model
  // credential storage is not initialized" when the DPAPI key has not
  // resolved yet (fresh store after a restart, before any secret-surface
  // route touched it). The scheduled-work path has no other entry point
  // that would resolve the key, so resolve it here — memoized, zero cost
  // after the first call, and a genuine unwrap failure still surfaces.
  await store.ensureSecretKey();
  const model = store.getModel(store.getGlobalSettings().effective.modelId);
  const apiToken = model && store.getModelApiToken(model.id);
  if (!model || (!apiToken && !store.modelAllowsMissingToken(model))) {
    sendError(response, 503, "Configure an available global default model for scheduled tasks.");
    return;
  }
  const body = await readBytes(request, 1_500_000, "Model request");
  const controller = new AbortController();
  const abort = () => controller.abort();
  response.once("close", abort);
  try {
    let currentToken = apiToken ?? "";
    for (let attempt = 0; ; attempt += 1) {
      const endpoint = modelEndpointFor({ config: {
        apiProtocol: model.apiProtocol, apiVariant: model.apiVariant,
        baseUrl: model.baseUrl, model: model.model, apiToken: currentToken, dataDir: store.dataDir,
        thinkingEffort: model.thinkingEffort, thinkingMode: model.thinkingMode,
        proxy: resolveProxyForUrl(store.resolveProxy(model.proxyPolicy), model.baseUrl),
      } });
      // Reuse the protocol translator without attaching a run's prompt, tools,
      // recorder or cancellation signal. This temporary listener owns one call
      // and is always closed, including when the caller disconnects.
      const gateway = await startModelGateway(endpoint, resolveModelClientPolicy(), controller.signal,
        streamer, undefined, { progress: () => {}, recoversWithheldCalls: false });
      let upstream: Response;
      try {
        upstream = await fetch(`${gateway.url}/chat/completions`, {
          method: "POST", body, signal: controller.signal,
          headers: { "content-type": "application/json", authorization: `Bearer ${gateway.token}`,
            "x-sciencediscovery-model-purpose": "housekeeping" },
        });
      } catch (error) {
        await gateway.close();
        throw error;
      }
      // A scheduled call can start on the token that was current when it was
      // queued and reach the gateway after the client rotated it. Retry once
      // with the token the client has since written instead of failing cron.
      if (upstream.status === 401 && attempt === 0) {
        let rejection: Buffer;
        try {
          rejection = Buffer.from(await upstream.arrayBuffer());
        } finally {
          // A client that disconnects mid-read must not leave this round's
          // loopback gateway (and its socket) open.
          await gateway.close();
        }
        const renewed = store.getModelApiToken(model.id);
        if (renewed && renewed !== currentToken) {
          currentToken = renewed;
          continue;
        }
        response.writeHead(401, {
          "content-type": upstream.headers.get("content-type") ?? "application/json",
          "cache-control": "no-store",
        });
        response.end(rejection);
        return;
      }
      try {
        response.writeHead(upstream.status, {
          "content-type": upstream.headers.get("content-type") ?? "application/json",
          "cache-control": "no-store",
        });
        if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), response);
        else response.end();
      } finally {
        await gateway.close();
      }
      return;
    }
  } finally {
    response.off("close", abort);
    controller.abort();
  }
}
