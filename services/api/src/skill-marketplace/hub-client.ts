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

import type { Dispatcher } from "undici";

import type { ResolvedProxy } from "@sciencediscovery/schema";

import { SKILL_LIMITS } from "@sciencediscovery/specialist";
import { proxyDispatcher, proxyFetch } from "@sciencediscovery/data-source";

/** Why a request did not produce what was asked for. `unavailable` is worth
 *  asking again; `invalid-response` means the hub answered something this
 *  reader does not understand and asking again will not change that. */
export type SkillHubFailure = "invalid-response" | "unavailable";

export class SkillHubRequestError extends Error {
  constructor(readonly failure: SkillHubFailure, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SkillHubRequestError";
  }
}

/** The catalog was 454 KB uncompressed and 105 KB gzip'd when this was written.
 *  A multiple of that leaves room for growth and still bounds a wrong answer. */
export const SKILL_HUB_CATALOG_MAX_BYTES = 8 * 1024 * 1024;
/** The SKILL.md body of one Skill. The catalog's own package limit for that
 *  file is 512 KB, so this is already several times what a hub Skill can hold. */
export const SKILL_HUB_README_MAX_BYTES = 2 * 1024 * 1024;
/** One Skill's package. The catalog refuses a larger one anyway, so reading
 *  more than that would only be spending bandwidth on a certain refusal. */
export const SKILL_HUB_PACKAGE_MAX_BYTES = SKILL_LIMITS.archiveBytes;

const DEFAULT_TIMEOUT_MS = 15_000;
/** A package is the one answer that can be megabytes, and a reader is waiting on it. */
const PACKAGE_TIMEOUT_MS = 30_000;

/** The hub tells its readers apart by this. There is no product version in the
 *  API's runtime to put here, so the name alone is what it gets. */
const USER_AGENT = "ScienceDiscovery-API";

export interface SkillHubClientOptions {
  /** The hub's origin, without a trailing slash. Empty when none is configured. */
  baseUrl: string;
  /** Read before each request, so a proxy setting changed in between applies
   *  to the next one rather than to the next process. */
  resolveProxy?: () => ResolvedProxy;
  /** How long one request may take, headers and body together. */
  timeoutMs?: number;
  /** Test seam. Production fetches through the workspace's undici, because a
   *  dispatcher built here does not work with the runtime's own copy of it. */
  fetch?: typeof fetch;
}

/** Reads the Skill hub's public API. Anonymous, like the hub's own site: every
 *  asset the hub lists is public, and the private ones are not listed. */
export class SkillHubClient {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly resolveProxy: (() => ResolvedProxy) | undefined;
  private readonly timeoutMs: number;

  constructor(options: SkillHubClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/u, "");
    this.resolveProxy = options.resolveProxy;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetch ?? proxyFetch;
  }

  /** The hub's catalog: the bytes it answered, and what they parse to. */
  async catalog(): Promise<{ bytes: Buffer; data: unknown }> {
    const bytes = await this.read("/api/v1/catalog", SKILL_HUB_CATALOG_MAX_BYTES, "application/json");
    return { bytes, data: this.json(bytes) };
  }

  /** One release's package, exactly the bytes the hub serves for it. The
   *  version is named so that the hub cannot hand back a later one: an install
   *  measures what it gets against the listing the reader saw. */
  async package(assetId: string, version: string): Promise<Buffer> {
    return this.read(
      `/api/v1/artifacts/${encodeURIComponent(assetId)}/content?version=${encodeURIComponent(version)}`,
      SKILL_HUB_PACKAGE_MAX_BYTES,
      "application/octet-stream",
      PACKAGE_TIMEOUT_MS,
    );
  }

  /** One Skill's SKILL.md body, as the hub keeps it and without its frontmatter. */
  async readme(assetId: string): Promise<string> {
    const bytes = await this.read(`/api/v1/assets/${encodeURIComponent(assetId)}/readme?format=text`, SKILL_HUB_README_MAX_BYTES, "text/plain");
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch (error) {
      throw new SkillHubRequestError("invalid-response", "Skill hub readme is not valid UTF-8", { cause: error });
    }
  }

  private json(bytes: Buffer): unknown {
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch (error) {
      throw new SkillHubRequestError("invalid-response", "Skill hub catalog is not valid UTF-8", { cause: error });
    }
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      throw new SkillHubRequestError("invalid-response", "Skill hub catalog is not JSON", { cause: error });
    }
  }

  private async read(path: string, maxBytes: number, accept: string, timeoutMs = this.timeoutMs): Promise<Buffer> {
    if (!this.baseUrl) throw new SkillHubRequestError("unavailable", "No Skill hub is configured");
    const url = `${this.baseUrl}${path}`;
    let dispatcher: Dispatcher | undefined;
    try {
      dispatcher = this.resolveProxy ? proxyDispatcher(this.resolveProxy(), url) : undefined;
    } catch (error) {
      throw new SkillHubRequestError("unavailable", `Could not resolve the proxy for the Skill hub: ${describe(error)}`, { cause: error });
    }
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        headers: { accept, "user-agent": USER_AGENT },
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.timeout(timeoutMs),
        ...(dispatcher ? { dispatcher } : {}),
      } as RequestInit & { dispatcher?: Dispatcher });
    } catch (error) {
      throw new SkillHubRequestError("unavailable", `Skill hub is unreachable: ${describe(error)}`, { cause: error });
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new SkillHubRequestError("unavailable", `Skill hub answered ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`);
    }
    return await readBounded(response, maxBytes);
  }
}

/** The body of a successful response, refused once it passes `maxBytes`. The
 *  declared length is checked first and the streamed one is counted anyway,
 *  because a wrong `content-length` must not be what lets a large body through. */
async function readBounded(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new SkillHubRequestError("invalid-response", `Skill hub answer is larger than ${maxBytes} bytes`);
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new SkillHubRequestError("invalid-response", `Skill hub answer is larger than ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof SkillHubRequestError) throw error;
    throw new SkillHubRequestError("unavailable", `Skill hub answer was cut short: ${describe(error)}`, { cause: error });
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)), size);
}

function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // A network error's message carries the cause in parentheses; that is the part a reader can act on.
  return message.slice(0, 300);
}
