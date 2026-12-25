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
 * P03: sequence and structure history lookup, separate from text recall.
 *
 * `CaseRecallAugmenter` stays a text channel: it needs `scopeId`, `text` and
 * `limit`, and an empty query skips it. This entry accepts an authorised object
 * version and no text. The query object is the search input; a hit may name a
 * different historical object in the same scope. Hits travel adapter external
 * id → scope mapping → generation filter → object and sub-object agreement →
 * `verifyResearchCase` → citation pairing. The response is committed only after
 * a final re-check: asynchronous verification may run more than once, then a
 * synchronous catalog check with no further wait drops a case or evidence
 * version deleted while the query was in flight. A query object deleted in
 * flight ends the request.
 * A similarity hit never changes whether a compute item is complete.
 *
 * Mock adapters prove this contract only. Native MMseqs2 and Foldseek
 * integration is P04 and P05, after P01 and P02.
 */

import type { CasStore } from "@sciencediscovery/cas";
import { Type } from "typebox";
import { Check } from "typebox/value";

import { researchScopeId, verifyResearchCase, type CaseCitation, type CaseVerification } from "./research-cases.js";
import { SessionStore, SessionStoreHttpError } from "./store.js";

export const HISTORY_QUERY_TIMEOUT_MS = 1_500;

export type HistoryChannel = "sequence" | "structure";

export type HistoryChannelStatus = "closed" | "unavailable" | "empty" | "hits";

export type HistoryObjectRef = {
  versionId: string;
  locator?: string;
};

export type HistoryQueryRequest = {
  object: HistoryObjectRef;
  channels: HistoryChannel[];
  limit?: number;
};

export type HistoryAdapterHit = {
  channel: HistoryChannel;
  externalId: string;
  objectId: string;
  subObjectId?: string;
  generation: number;
  basis: { metric: string; value: number; unit: string };
};

export type HistoryChannelAdapter = {
  /** Native channels may need longer than the synthetic 1.5 s budget. */
  timeoutMs?: number;
  native?: boolean;
  /** True only after a successful native probe or native search. */
  nativeReady?: boolean;
  /** True only after a successful native easy-search on this channel. */
  nativeSearched?: boolean;
  search(query: {
    scopeId: string;
    channel: HistoryChannel;
    versionId: string;
    locator?: string;
    limit: number;
    generation: number;
    sessionId?: string;
  }): Promise<HistoryAdapterHit[]>;
};

export type HistoryMapping = {
  scopeId: string;
  channel: HistoryChannel;
  generation: number;
  externalId: string;
  versionId: string;
  locator?: string;
  sourceId: string;
  sourceEpoch?: number;
  caseId: string;
  evidenceVersionId: string;
  sha256: string;
};

export type HistoryChannelResult = {
  channel: HistoryChannel;
  called: boolean;
  callCount?: number;
  status: HistoryChannelStatus;
  reason?: string;
  hits: HistoryVerifiedHit[];
  rejected: number;
};

export type HistoryVerifiedHit = {
  caseId: string;
  citations: CaseCitation[];
  channels: Array<{
    channel: HistoryChannel;
    externalId: string;
    objectId: string;
    subObjectId?: string;
    generation: number;
    basis: { metric: string; value: number; unit: string };
    sourceId: string;
  }>;
};

const objectRef = Type.Object({
  versionId: Type.String({ minLength: 1, maxLength: 128 }),
  locator: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
}, { additionalProperties: false });

const queryParams = Type.Object({
  object: objectRef,
  channels: Type.Array(Type.Union([Type.Literal("sequence"), Type.Literal("structure")]), {
    minItems: 1, maxItems: 2, uniqueItems: true,
  }),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
}, { additionalProperties: false });

const PATH_MARK = /(?:^|[\\/])\.\.(?:[\\/]|$)|^[\\/]|^[A-Za-z]:[\\/]|file:|\\\\/u;

/** True when a caller tried to name a filesystem path instead of a version. */
export function looksLikeFilesystemPath(value: string): boolean {
  return PATH_MARK.test(value) || value.includes("/") || value.includes("\\");
}

/**
 * Parse a history query.
 *
 * The session comes from the caller, not the body. Scope is derived later.
 * Arbitrary paths, a client-supplied scope, and a text-only body are refused.
 */
export function parseHistoryQuery(input: unknown): HistoryQueryRequest {
  if (!input || typeof input !== "object") {
    throw new SessionStoreHttpError("History query requires an object version reference", 400);
  }
  const body = input as Record<string, unknown>;
  if ("path" in body || "file" in body || "scopeId" in body || "researchScopeId" in body) {
    throw new SessionStoreHttpError("History query rejects paths and client-supplied scope", 400);
  }
  if (!("object" in body) && "query" in body) {
    throw new SessionStoreHttpError("History query requires an object version, not text", 400);
  }
  if (!Check(queryParams, input)) {
    throw new SessionStoreHttpError("Invalid history query, channels or limit (1–10)", 400);
  }
  if (looksLikeFilesystemPath(input.object.versionId)
    || (input.object.locator !== undefined && looksLikeFilesystemPath(input.object.locator))) {
    throw new SessionStoreHttpError("History query rejects arbitrary paths", 400);
  }
  return input;
}

/** In-memory mapping table used by the P03 contract. P06 persists the same rows by research scope. */
export class HistoryMappingStore {
  private readonly rows: HistoryMapping[] = [];

  put(mapping: HistoryMapping): void {
    this.rows.push(mapping);
  }

  find(scopeId: string, channel: HistoryChannel, externalId: string): HistoryMapping[] {
    return this.rows.filter((row) => row.scopeId === scopeId && row.channel === channel && row.externalId === externalId);
  }

  list(scopeId: string, channel: HistoryChannel, generation?: number): HistoryMapping[] {
    return this.rows.filter((row) => row.scopeId === scopeId && row.channel === channel
      && (generation === undefined || row.generation === generation));
  }
}

function readableVersion(store: SessionStore, sessionId: string, versionId: string) {
  const version = store.getArtifactVersion(sessionId, versionId);
  if (!version) return undefined;
  const artifact = store.getArtifact(sessionId, version.artifactId);
  if (!artifact || artifact.deletedAt) return undefined;
  if (!store.artifactSharesResearchScope(sessionId, version.sessionId)
    || !store.artifactSharesResearchScope(sessionId, artifact.createdInSessionId)) {
    return undefined;
  }
  return { version, artifact };
}

function isAdapterHit(value: unknown): value is HistoryAdapterHit {
  if (!value || typeof value !== "object") return false;
  const hit = value as Record<string, unknown>;
  if (hit.channel !== "sequence" && hit.channel !== "structure") return false;
  if (typeof hit.externalId !== "string" || !hit.externalId) return false;
  if (typeof hit.objectId !== "string" || !hit.objectId) return false;
  if (typeof hit.generation !== "number" || !Number.isInteger(hit.generation)) return false;
  if (hit.subObjectId !== undefined && (typeof hit.subObjectId !== "string" || !hit.subObjectId)) return false;
  if (!hit.basis || typeof hit.basis !== "object") return false;
  const basis = hit.basis as Record<string, unknown>;
  return typeof basis.metric === "string" && typeof basis.value === "number" && typeof basis.unit === "string";
}

function locatorsAgree(mapped: string | undefined, returned: string | undefined): boolean {
  if (!mapped && !returned) return true;
  return Boolean(mapped && returned && mapped === returned);
}

function citesVersion(citations: CaseCitation[], versionId: string, sha256?: string): boolean {
  return citations.some((citation) => citation.versionId === versionId
    && (sha256 === undefined || citation.sha256 === sha256));
}

function cloneHit(hit: HistoryVerifiedHit, channel?: HistoryChannel): HistoryVerifiedHit {
  return {
    caseId: hit.caseId,
    citations: hit.citations,
    channels: channel ? hit.channels.filter((item) => item.channel === channel) : [...hit.channels],
  };
}

async function searchChannel(
  adapter: HistoryChannelAdapter | undefined,
  query: {
    scopeId: string;
    channel: HistoryChannel;
    versionId: string;
    locator?: string;
    limit: number;
    generation: number;
    sessionId?: string;
  },
): Promise<{ called: boolean; callCount: number; hits?: HistoryAdapterHit[]; reason?: string }> {
  if (!adapter) return { called: false, callCount: 0, reason: "channel closed" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const callCount = 1;
  const timeoutMs = adapter.timeoutMs ?? HISTORY_QUERY_TIMEOUT_MS;
  try {
    const hits = await Promise.race([
      adapter.search(query),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("history channel timed out")), timeoutMs);
      }),
    ]);
    if (!Array.isArray(hits) || hits.some((item) => !isAdapterHit(item))) {
      return { called: true, callCount, reason: "history channel returned an unreadable result" };
    }
    return { called: true, callCount, hits };
  } catch (error) {
    return {
      called: true,
      callCount,
      reason: error instanceof Error ? error.message : "history channel unavailable",
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Query sequence and/or structure history for one authorised object version.
 *
 * Text recall is not consulted. Each channel reports its own status. A hit
 * that cannot be mapped, is from another generation, or fails
 * `verifyResearchCase` is counted as rejected and is not citable.
 */
export async function queryResearchHistory(
  store: SessionStore,
  cas: CasStore,
  sessionId: string,
  input: unknown,
  options: {
    adapters?: Partial<Record<HistoryChannel, HistoryChannelAdapter>>;
    mappings?: HistoryMappingStore;
    generation?: number;
  } = {},
): Promise<{
  scopeId: string;
  object: HistoryObjectRef;
  elapsedMs: number;
  channels: HistoryChannelResult[];
  hits: HistoryVerifiedHit[];
}> {
  const started = Date.now();
  const session = store.getSession(sessionId);
  if (!session) throw new SessionStoreHttpError("Session not found", 404);
  const request = parseHistoryQuery(input);
  const scopeId = researchScopeId(store, sessionId);
  if (!scopeId) throw new SessionStoreHttpError("Session has no research scope", 404);

  const resolved = readableVersion(store, sessionId, request.object.versionId);
  if (!resolved) {
    throw new SessionStoreHttpError("History query object is not readable in this scope", 404);
  }

  const generation = options.generation ?? 1;
  const limit = request.limit ?? 5;
  const mappings = options.mappings ?? new HistoryMappingStore();
  const searched = await Promise.all(request.channels.map(async (channel) => ({
    channel,
    result: await searchChannel(options.adapters?.[channel], {
      scopeId,
      channel,
      versionId: request.object.versionId,
      ...(request.object.locator ? { locator: request.object.locator } : {}),
      limit,
      generation,
      sessionId,
    }),
  })));

  const channels: HistoryChannelResult[] = [];

  for (const { channel, result } of searched) {
    if (!result.hits) {
      channels.push({
        channel,
        called: result.called,
        callCount: result.callCount,
        status: result.called ? "unavailable" : "closed",
        reason: result.reason,
        hits: [],
        rejected: 0,
      });
      continue;
    }

    const verified = new Map<string, HistoryVerifiedHit>();
    let rejected = 0;
    try {
      for (const hit of result.hits) {
        if (hit.channel !== channel || hit.generation !== generation) {
          rejected += 1;
          continue;
        }
        if (!readableVersion(store, sessionId, hit.objectId)) {
          rejected += 1;
          continue;
        }
        const mapped = mappings.find(scopeId, channel, hit.externalId)
          .filter((row) => row.generation === generation);
        if (!mapped.length) {
          rejected += 1;
          continue;
        }
        for (const row of mapped) {
          if (row.versionId !== hit.objectId || !locatorsAgree(row.locator, hit.subObjectId)) {
            rejected += 1;
            continue;
          }
          const evidence = readableVersion(store, sessionId, row.evidenceVersionId);
          if (!evidence || evidence.version.content.hash !== row.sha256) {
            rejected += 1;
            continue;
          }
          const check: CaseVerification = await verifyResearchCase(store, cas, sessionId, row.caseId);
          if (check.status !== "usable"
            || check.caseId !== row.caseId
            || !citesVersion(check.citations, row.evidenceVersionId, row.sha256)
            || !citesVersion(check.citations, row.versionId)) {
            rejected += 1;
            continue;
          }
          const basis = {
            channel,
            externalId: hit.externalId,
            objectId: hit.objectId,
            ...(hit.subObjectId ? { subObjectId: hit.subObjectId } : {}),
            generation: hit.generation,
            basis: hit.basis,
            sourceId: row.sourceId,
          };
          const channelExisting = verified.get(check.caseId);
          if (channelExisting) {
            if (!channelExisting.channels.some((item) => item.externalId === hit.externalId
              && item.sourceId === row.sourceId && item.subObjectId === hit.subObjectId)) {
              channelExisting.channels.push(basis);
            }
          } else {
            verified.set(check.caseId, { caseId: check.caseId, citations: check.citations, channels: [basis] });
          }
        }
      }
    } catch (error) {
      channels.push({
        channel,
        called: true,
        callCount: result.callCount,
        status: "unavailable",
        reason: error instanceof Error ? error.message : "history channel unavailable",
        hits: [],
        rejected,
      });
      continue;
    }
    channels.push({
      channel,
      called: true,
      callCount: result.callCount,
      status: "empty",
      hits: [...verified.values()].map((item) => cloneHit(item, channel)),
      rejected,
    });
  }

  for (const channel of channels) {
    if (channel.status === "closed" || channel.status === "unavailable") continue;
    const kept: HistoryVerifiedHit[] = [];
    for (const hit of channel.hits) {
      const fresh = await revalidateHit(store, cas, sessionId, hit);
      if (!fresh) {
        channel.rejected += 1;
        continue;
      }
      kept.push(fresh);
    }
    channel.hits = kept;
    channel.status = channel.hits.length ? "hits" : "empty";
  }

  // Commit point: after the last asynchronous verification, inspect the catalog
  // without another wait. A deletion that landed during that verification is
  // visible here, and no later await can reopen the same window.
  if (!store.getSession(sessionId) || researchScopeId(store, sessionId) !== scopeId
    || !readableVersion(store, sessionId, request.object.versionId)) {
    throw new SessionStoreHttpError("History query object is not readable in this scope", 404);
  }

  for (const channel of channels) {
    if (channel.status === "closed" || channel.status === "unavailable") continue;
    const kept: HistoryVerifiedHit[] = [];
    for (const hit of channel.hits) {
      if (!commitHit(store, sessionId, hit)) {
        channel.rejected += 1;
        continue;
      }
      kept.push(hit);
    }
    channel.hits = kept.slice(0, limit);
    channel.status = channel.hits.length ? "hits" : "empty";
  }

  const merged = new Map<string, HistoryVerifiedHit>();
  for (const channel of channels) {
    if (channel.status !== "hits") continue;
    for (const hit of channel.hits) {
      const existing = merged.get(hit.caseId);
      if (existing) {
        for (const basis of hit.channels) {
          if (!existing.channels.some((item) => item.channel === basis.channel && item.externalId === basis.externalId
            && item.sourceId === basis.sourceId && item.subObjectId === basis.subObjectId)) {
            existing.channels.push(basis);
          }
        }
      } else if (merged.size < limit) {
        merged.set(hit.caseId, cloneHit(hit));
      }
    }
  }

  return {
    scopeId,
    object: request.object,
    elapsedMs: Date.now() - started,
    channels,
    hits: [...merged.values()].slice(0, limit).map((item) => cloneHit(item)),
  };
}

async function revalidateHit(
  store: SessionStore,
  cas: CasStore,
  sessionId: string,
  hit: HistoryVerifiedHit,
): Promise<HistoryVerifiedHit | undefined> {
  const check = await verifyResearchCase(store, cas, sessionId, hit.caseId);
  if (check.status !== "usable" || check.caseId !== hit.caseId) return undefined;
  for (const citation of hit.citations) {
    const evidence = readableVersion(store, sessionId, citation.versionId);
    if (!evidence || evidence.version.content.hash !== citation.sha256) return undefined;
    if (!citesVersion(check.citations, citation.versionId, citation.sha256)) return undefined;
  }
  for (const basis of hit.channels) {
    if (!readableVersion(store, sessionId, basis.objectId)) return undefined;
    if (!citesVersion(check.citations, basis.objectId)) return undefined;
  }
  return { caseId: check.caseId, citations: check.citations, channels: hit.channels };
}

function commitHit(store: SessionStore, sessionId: string, hit: HistoryVerifiedHit): boolean {
  const artifact = store.getArtifactByName(sessionId, `research-cases/${hit.caseId}.json`);
  if (!artifact || artifact.deletedAt) return false;
  const version = store.listArtifactVersions(sessionId, artifact.id).at(-1);
  if (!version || version.content.hash !== hit.caseId) return false;
  if (!store.artifactSharesResearchScope(sessionId, artifact.createdInSessionId)
    || !store.artifactSharesResearchScope(sessionId, version.sessionId)) {
    return false;
  }
  for (const citation of hit.citations) {
    const evidence = readableVersion(store, sessionId, citation.versionId);
    if (!evidence || evidence.version.content.hash !== citation.sha256) return false;
  }
  for (const basis of hit.channels) {
    if (!readableVersion(store, sessionId, basis.objectId)) return false;
  }
  return true;
}
