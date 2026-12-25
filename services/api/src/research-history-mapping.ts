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
 * P06: shared mapping lifecycle for the sequence and structure channels.
 *
 * Mappings are partitioned by research scope. Import keeps only locally
 * verified evidence. Deleting one source leaves the other source in place.
 * A late commit from a retired generation or a removed source cannot revive
 * the previous index. A failed persist or reload keeps the last readable
 * table. Native MMseqs2 and Foldseek remain unverified; this module stores
 * SD mappings only.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { replaceFile } from "./atomic-file.js";
import {
  HistoryMappingStore,
  type HistoryChannel,
  type HistoryMapping,
} from "./research-history-query.js";

export const HISTORY_MAPPING_FORMAT = "sd-history-mapping-v1";

type ScopeState = {
  generation: number;
  retired: boolean;
  mappings: HistoryMapping[];
  sourceEpochs: Record<string, number>;
};

type MappingFile = {
  format: typeof HISTORY_MAPPING_FORMAT;
  scopes: Record<string, ScopeState>;
};

export type LocalEvidence = {
  versionIds: ReadonlySet<string>;
  hashes: ReadonlyMap<string, string>;
};

function mappingPath(dataDir: string): string {
  return resolve(dataDir, "research-history", "mappings.json");
}

async function writeAtomic(target: string, body: unknown): Promise<void> {
  const directory = resolve(target, "..");
  await mkdir(directory, { recursive: true });
  const temporary = resolve(directory, `.mapping-${process.pid}-${randomUUID()}.tmp`);
  await writeFile(temporary, `${JSON.stringify(body, null, 2)}\n`, "utf8");
  try {
    await replaceFile(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function emptyScope(): ScopeState {
  return { generation: 1, retired: false, mappings: [], sourceEpochs: {} };
}

function cloneMapping(row: HistoryMapping): HistoryMapping {
  return { ...row };
}

function cloneScope(state: ScopeState): ScopeState {
  return {
    generation: state.generation,
    retired: state.retired,
    mappings: state.mappings.map(cloneMapping),
    sourceEpochs: { ...state.sourceEpochs },
  };
}

function cloneScopes(scopes: Map<string, ScopeState>): Map<string, ScopeState> {
  return new Map([...scopes].map(([scopeId, state]) => [scopeId, cloneScope(state)]));
}

function currentMappings(scopeId: string, state: ScopeState): HistoryMapping[] {
  if (state.retired) return [];
  return state.mappings.filter((row) =>
    row.scopeId === scopeId && row.generation === state.generation).map(cloneMapping);
}

function parseScope(scopeId: string, state: ScopeState): ScopeState {
  const generation = Number.isInteger(state.generation) && state.generation >= 1 ? state.generation : 1;
  const loaded: ScopeState = {
    generation,
    retired: state.retired === true,
    mappings: Array.isArray(state.mappings) ? state.mappings.map(cloneMapping) : [],
    sourceEpochs: state.sourceEpochs && typeof state.sourceEpochs === "object" ? { ...state.sourceEpochs } : {},
  };
  loaded.mappings = currentMappings(scopeId, loaded);
  return loaded;
}

export class PersistentHistoryMappingStore extends HistoryMappingStore {
  private scopes = new Map<string, ScopeState>();
  private loaded = false;
  private broken = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly dataDir: string) {
    super();
  }

  async load(): Promise<void> {
    return this.withWrite(() => this.loadFromDisk());
  }

  private async loadFromDisk(): Promise<void> {
    const previous = cloneScopes(this.scopes);
    const wasLoaded = this.loaded;
    try {
      const next = new Map<string, ScopeState>();
      try {
        const parsed = JSON.parse(await readFile(mappingPath(this.dataDir), "utf8")) as MappingFile;
        if (parsed.format !== HISTORY_MAPPING_FORMAT || !parsed.scopes || typeof parsed.scopes !== "object") {
          throw new Error("history mapping store is damaged");
        }
        for (const [scopeId, state] of Object.entries(parsed.scopes)) {
          next.set(scopeId, parseScope(scopeId, state));
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      this.scopes = next;
      this.loaded = true;
      this.broken = false;
      this.rebuildMemory();
    } catch (error) {
      if (wasLoaded) {
        this.scopes = previous;
        this.broken = true;
      }
      throw error;
    }
  }

  generation(scopeId: string): number {
    return this.scopes.get(scopeId)?.generation ?? 1;
  }

  sourceEpoch(scopeId: string, sourceId: string): number {
    return this.scopes.get(scopeId)?.sourceEpochs[sourceId] ?? 1;
  }

  override find(scopeId: string, channel: HistoryChannel, externalId: string): HistoryMapping[] {
    const state = this.scopes.get(scopeId);
    if (!state || state.retired) return [];
    return state.mappings.filter((row) =>
      row.scopeId === scopeId && row.channel === channel && row.externalId === externalId
      && row.generation === state.generation).map(cloneMapping);
  }

  override list(scopeId: string, channel: HistoryChannel, generation?: number): HistoryMapping[] {
    const state = this.scopes.get(scopeId);
    if (!state || state.retired) return [];
    const current = generation ?? state.generation;
    return state.mappings.filter((row) =>
      row.scopeId === scopeId && row.channel === channel && row.generation === current).map(cloneMapping);
  }

  async commit(mapping: HistoryMapping): Promise<{ accepted: boolean; reason?: string }> {
    return this.withWrite(() => this.commitUnlocked(mapping));
  }

  private async commitUnlocked(mapping: HistoryMapping): Promise<{ accepted: boolean; reason?: string }> {
    await this.ensureWritable();
    const incoming = cloneMapping(mapping);
    const state = this.scope(incoming.scopeId);
    if (state.retired) return { accepted: false, reason: "scope is retired" };
    if (incoming.generation !== state.generation) {
      return { accepted: false, reason: "late mapping generation cannot revive the current index" };
    }
    const currentEpoch = state.sourceEpochs[incoming.sourceId] ?? 1;
    const offeredEpoch = incoming.sourceEpoch ?? 1;
    if (offeredEpoch !== currentEpoch) {
      return { accepted: false, reason: "late mapping from a removed source cannot revive the current index" };
    }
    const before = cloneScopes(this.scopes);
    state.mappings = state.mappings.filter((row) =>
      !(row.channel === incoming.channel && row.externalId === incoming.externalId && row.sourceId === incoming.sourceId
        && row.caseId === incoming.caseId && row.evidenceVersionId === incoming.evidenceVersionId));
    state.mappings.push({ ...incoming, sourceEpoch: currentEpoch });
    try {
      await this.persist();
    } catch (error) {
      this.restore(before);
      throw error;
    }
    return { accepted: true };
  }

  async removeSource(scopeId: string, sourceId: string): Promise<number> {
    return this.withWrite(async () => {
      await this.ensureWritable();
      const state = this.scope(scopeId);
      const before = cloneScopes(this.scopes);
      const kept = state.mappings.filter((row) => row.sourceId !== sourceId);
      const removed = state.mappings.length - kept.length;
      state.mappings = kept;
      state.sourceEpochs[sourceId] = (state.sourceEpochs[sourceId] ?? 1) + 1;
      try {
        await this.persist();
      } catch (error) {
        this.restore(before);
        throw error;
      }
      return removed;
    });
  }

  async retireScope(scopeId: string): Promise<number> {
    await this.retire([scopeId]);
    return this.generation(scopeId);
  }

  async retire(scopes: readonly string[]): Promise<void> {
    await this.withWrite(async () => {
      await this.ensureWritable();
      const before = cloneScopes(this.scopes);
      for (const scopeId of scopes) {
        const state = this.scopes.get(scopeId) ?? emptyScope();
        this.scopes.set(scopeId, {
          generation: state.generation + 1,
          retired: false,
          mappings: [],
          sourceEpochs: {},
        });
      }
      try {
        await this.persist();
      } catch (error) {
        this.restore(before);
        throw error;
      }
    });
  }

  async importLocal(
    scopeId: string,
    rows: HistoryMapping[],
    local: LocalEvidence,
  ): Promise<{ imported: number; omitted: string[] }> {
    return this.withWrite(async () => {
      await this.ensureWritable();
      const omitted: string[] = [];
      let imported = 0;
      const generation = this.generation(scopeId);
      const frozenEpochs = new Map<string, number>();
      for (const row of rows) {
        if (!frozenEpochs.has(row.sourceId)) {
          frozenEpochs.set(row.sourceId, this.sourceEpoch(scopeId, row.sourceId));
        }
      }
      for (const row of rows) {
        if (!local.versionIds.has(row.versionId) || !local.versionIds.has(row.evidenceVersionId)) {
          omitted.push(`history:${row.externalId}:local evidence is missing`);
          continue;
        }
        if (local.hashes.get(row.evidenceVersionId) !== row.sha256) {
          omitted.push(`history:${row.externalId}:local hash does not match`);
          continue;
        }
        const frozenEpoch = frozenEpochs.get(row.sourceId) ?? 1;
        if (row.generation !== undefined && row.generation !== generation) {
          omitted.push(`history:${row.externalId}:late mapping generation cannot revive the current index`);
          continue;
        }
        if (row.sourceEpoch !== undefined && row.sourceEpoch !== frozenEpoch) {
          omitted.push(`history:${row.externalId}:late mapping from a removed source cannot revive the current index`);
          continue;
        }
        const accepted = await this.commitUnlocked({
          ...cloneMapping(row),
          scopeId,
          generation,
          sourceEpoch: frozenEpoch,
        });
        if (!accepted.accepted) {
          omitted.push(`history:${row.externalId}:${accepted.reason}`);
          continue;
        }
        imported += 1;
      }
      return { imported, omitted };
    });
  }

  snapshot(scopeId: string): HistoryMapping[] {
    return (this.scopes.get(scopeId)?.mappings ?? []).map(cloneMapping);
  }

  private scope(scopeId: string): ScopeState {
    const current = this.scopes.get(scopeId) ?? emptyScope();
    this.scopes.set(scopeId, current);
    return current;
  }

  private async ensureWritable(): Promise<void> {
    if (this.broken) throw new Error("history mapping store is damaged");
    if (!this.loaded) await this.loadFromDisk();
    if (this.broken) throw new Error("history mapping store is damaged");
  }

  private restore(scopes: Map<string, ScopeState>): void {
    this.scopes = scopes;
    this.rebuildMemory();
  }

  private rebuildMemory(): void {
    for (const state of this.scopes.values()) {
      for (const mapping of state.mappings) super.put(cloneMapping(mapping));
    }
  }

  private async persist(): Promise<void> {
    const scopes: Record<string, ScopeState> = {};
    for (const [scopeId, state] of this.scopes) scopes[scopeId] = cloneScope(state);
    await writeAtomic(mappingPath(this.dataDir), {
      format: HISTORY_MAPPING_FORMAT,
      scopes,
    } satisfies MappingFile);
    this.rebuildMemory();
  }

  private async withWrite<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(operation, operation);
    this.writeChain = run.then(() => undefined, () => undefined);
    return run;
  }
}
