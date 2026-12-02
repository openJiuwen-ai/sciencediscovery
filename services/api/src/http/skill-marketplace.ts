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

import type { SkillMarketplaceCatalog, SkillMarketplaceEntryDetail } from "@sciencediscovery/schema";

import type { SkillMarketplace } from "../skill-marketplace/service.js";
import { decodePathParam } from "./path-params.js";
import { sendJson } from "./response.js";

/**
 * `GET /api/skill-marketplace/catalog` lists what the hub offers and how each
 * entry stands on this machine. `refresh=wait` holds the answer until the hub
 * has answered again, which is what an explicit refresh asks for; without it
 * the last answer is returned at once and renewed in the background.
 *
 * `GET /api/skill-marketplace/entries/{assetId}` is one entry's detail. A hub
 * id can be a path, so it travels percent-encoded as one segment. Failures
 * throw `SkillMarketplaceError`; the request handler maps it to its status and
 * repeats the code in the body for the client to branch on.
 */
export async function handleSkillMarketplaceRequest(options: {
  marketplace: SkillMarketplace;
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
}): Promise<boolean> {
  const { marketplace, request, response, url } = options;
  if (request.method === "GET" && url.pathname === "/api/skill-marketplace/catalog") {
    const catalog: SkillMarketplaceCatalog = await marketplace.list({
      forceRefresh: url.searchParams.get("refresh") === "wait",
    });
    sendJson(response, 200, catalog);
    return true;
  }
  const entry = url.pathname.match(/^\/api\/skill-marketplace\/entries\/([^/]+)$/u);
  if (entry && request.method === "GET") {
    const detail: SkillMarketplaceEntryDetail = await marketplace.entry(
      decodePathParam(entry[1]!, "assetId"),
      url.searchParams.get("snapshotId") ?? undefined,
    );
    sendJson(response, 200, detail);
    return true;
  }
  return false;
}
