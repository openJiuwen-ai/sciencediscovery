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

import type {
  SkillMarketplaceCatalog,
  SkillMarketplaceEntryDetail,
  SkillMarketplaceInstallRequest,
  SkillMarketplaceInstallResult,
} from "@sciencediscovery/schema";

import type { SkillMarketplace } from "../skill-marketplace/service.js";
import { ApiStatusError } from "./api-status-error.js";
import { readJson } from "./body.js";
import { decodePathParam } from "./path-params.js";
import { sendJson } from "./response.js";

/**
 * `GET /api/skill-marketplace/catalog` lists what the hub offers and how each
 * entry stands on this machine. `refresh=wait` holds the answer until the hub
 * has answered again, which is what an explicit refresh asks for; without it
 * the last answer is returned at once and renewed in the background.
 *
 * `GET /api/skill-marketplace/entries/{assetId}` is one entry's detail. A hub
 * id can be a path, so it travels percent-encoded as one segment.
 *
 * `POST /api/skill-marketplace/install` installs one entry from a listing the
 * client read, or brings an installed one up to it. It answers 201 when
 * something was written and 200 when that release was already installed.
 *
 * Failures throw; the request handler maps each to its status and repeats the
 * code in the body for the client to branch on.
 */
export async function handleSkillMarketplaceRequest(options: {
  marketplace: SkillMarketplace;
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  /** Runs when an install wrote a Skill, so the rest of the app learns the
   *  catalog changed, as it does after an upload. */
  onInstalled?: () => void;
}): Promise<boolean> {
  const { marketplace, request, response, url, onInstalled } = options;
  if (request.method === "POST" && url.pathname === "/api/skill-marketplace/install") {
    const result: SkillMarketplaceInstallResult = await marketplace.install(installRequest(await readJson<unknown>(request)));
    if (result.status !== "unchanged") onInstalled?.();
    sendJson(response, result.status === "unchanged" ? 200 : 201, result);
    return true;
  }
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

/** The body of an install, checked before anything is fetched or written. */
function installRequest(value: unknown): SkillMarketplaceInstallRequest {
  const body = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const { assetId, expectedRevision, snapshotId } = body;
  if (typeof assetId !== "string" || assetId.length === 0 || assetId.length > 191) {
    throw new ApiStatusError(400, "assetId must name an entry of the catalog", "INVALID_SKILL_MARKETPLACE_REQUEST");
  }
  if (typeof snapshotId !== "string" || !/^[a-f0-9]{64}$/u.test(snapshotId)) {
    throw new ApiStatusError(400, "snapshotId must be the id of a catalog the client read", "INVALID_SKILL_MARKETPLACE_REQUEST");
  }
  if (expectedRevision !== undefined && (typeof expectedRevision !== "number" || !Number.isInteger(expectedRevision) || expectedRevision < 1)) {
    throw new ApiStatusError(400, "expectedRevision must be a positive integer when present", "INVALID_SKILL_MARKETPLACE_REQUEST");
  }
  return { assetId, snapshotId, ...(expectedRevision === undefined ? {} : { expectedRevision }) };
}
