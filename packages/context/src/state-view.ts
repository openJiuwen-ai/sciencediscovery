// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { performance } from "node:perf_hooks";

/** JSON snapshots only: no live services, credentials or mutable handles. */
export interface ComponentState {
  id: string;
  schemaVersion: number;
  revision: string;
  value: unknown;
  fidelity: "captured" | "reference-only";
}

export interface StateCheckpoint {
  id: string;
  scope: string;
  components: readonly ComponentState[];
}

export interface StateView {
  readonly checkpoint: StateCheckpoint;
  read<T>(id: string, schemaVersion?: number): T;
  restrict(ids: readonly string[]): StateView;
}

/** Reject values which JSON would silently drop or coerce before hashing. */
export function canonicalState(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) {
    const elements: string[] = [];
    for (let index = 0; index < value.length; index++) {
      if (!Object.hasOwn(value, index)) throw new Error(`State must contain only finite JSON values: missing array index ${index}`);
      elements.push(canonicalState(value[index]));
    }
    return `[${elements.join(",")}]`;
  }
  if (typeof value === "object" && value !== null
    && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalState((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  throw new Error("State must contain only finite JSON values");
}

function freezeValidatedStateView(snapshot: StateCheckpoint): StateView {
  if (!snapshot.id || !snapshot.scope) throw new Error("State checkpoint identity is required");
  const states = new Map<string, ComponentState>();
  for (const state of snapshot.components) {
    if (!/^[a-z][a-z0-9._-]*$/.test(state.id) || states.has(state.id)) throw new Error(`Invalid or duplicate state: ${state.id}`);
    if (!Number.isSafeInteger(state.schemaVersion) || state.schemaVersion < 1 || !state.revision) throw new Error(`Invalid state version: ${state.id}`);
    if (state.fidelity !== "captured" && state.fidelity !== "reference-only") throw new Error(`Invalid state fidelity: ${state.id}`);
    states.set(state.id, state);
  }
  return Object.freeze({
    get checkpoint() { return structuredClone(snapshot); },
    read<T>(id: string, schemaVersion = 1): T {
      const state = states.get(id);
      if (!state) throw new Error(`State not available in this scope: ${id}`);
      if (state.schemaVersion !== schemaVersion) throw new Error(`Unsupported state schema: ${id}@${state.schemaVersion}`);
      return structuredClone(state.value) as T;
    },
    restrict(ids: readonly string[]): StateView {
      const allowed = new Set(ids);
      for (const id of allowed) if (!states.has(id)) throw new Error(`State not available in this scope: ${id}`);
      return createStateView({ ...snapshot, components: snapshot.components.filter((state) => allowed.has(state.id)) });
    },
  });
}

/** Never return the retained object: a consumer cannot mutate another projection. */
export function createStateView(input: StateCheckpoint): StateView {
  const snapshot = JSON.parse(canonicalState(input)) as StateCheckpoint;
  return freezeValidatedStateView(snapshot);
}

export interface StateProvider {
  readonly id: string;
  capture(signal: AbortSignal): Promise<ComponentState>;
  /** Optional scoped capture for providers whose capture already enforces
   *  immutability under an exclusive lease (such as workspace snapshots), so the
   *  barrier captures it once and double-checks all remaining providers inside. */
  withCapturedState?<T>(signal: AbortSignal, run: (captured: ComponentState) => Promise<T>): Promise<T>;
}

export interface StateCaptureMetrics {
  attempts: number;
  totalMs: number;
  providerMs: Record<string, number>;
}

/**
 * Optimistic barrier for cooperating local providers. Two complete reads must
 * agree, including revisions. Reference-only observations are pinned once per
 * checkpoint: they are not participants in the local consistency barrier.
 */
export async function captureStateView(input: {
  id: string;
  scope: string;
  providers: readonly StateProvider[];
  signal: AbortSignal;
  maxAttempts?: number;
  onMetrics?: (metrics: StateCaptureMetrics) => void;
}): Promise<StateView> {
  const startedAt = performance.now();
  const providers = [...input.providers].sort((a, b) => a.id.localeCompare(b.id));
  if (new Set(providers.map((p) => p.id)).size !== providers.length) throw new Error("Duplicate state provider");
  const attempts = input.maxAttempts ?? 3;
  if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 10) throw new Error("Invalid state capture retry limit");
  const scopedProviders = providers.filter((provider) => typeof provider.withCapturedState === "function");
  const barrierProviders = providers.filter((provider) => typeof provider.withCapturedState !== "function");
  const providerMs: Record<string, number> = {};
  const references = new Map<string, { snapshot: ComponentState; canonical: string }>();

  const validateComponent = (provider: StateProvider, state: ComponentState): { snapshot: ComponentState; canonical: string } => {
    if (state.id !== provider.id) throw new Error(`State provider identity mismatch: ${provider.id}`);
    const canonical = canonicalState(state);
    return { snapshot: JSON.parse(canonical) as ComponentState, canonical };
  };

  const readBarrier = async () => {
    const values: Array<{ snapshot: ComponentState; canonical: string }> = [];
    for (const provider of barrierProviders) {
      input.signal.throwIfAborted();
      const cached = references.get(provider.id);
      if (cached) {
        values.push(cached);
        continue;
      }
      const t0 = performance.now();
      const state = await provider.capture(input.signal);
      providerMs[provider.id] = (providerMs[provider.id] ?? 0) + (performance.now() - t0);
      const entry = validateComponent(provider, state);
      if (entry.snapshot.fidelity === "reference-only") references.set(provider.id, entry);
      values.push(entry);
    }
    input.signal.throwIfAborted();
    return values;
  };

  const runInsideScopes = (index: number, scopedSnapshots: Map<string, ComponentState>): Promise<StateView> => {
    if (index < scopedProviders.length) {
      const provider = scopedProviders[index]!;
      input.signal.throwIfAborted();
      const t0 = performance.now();
      return provider.withCapturedState!(input.signal, async (state) => {
        providerMs[provider.id] = (providerMs[provider.id] ?? 0) + (performance.now() - t0);
        const entry = validateComponent(provider, state);
        scopedSnapshots.set(provider.id, entry.snapshot);
        return runInsideScopes(index + 1, scopedSnapshots);
      });
    }
    return (async () => {
      let attemptCount = 0;
      const changed = new Set<string>();
      const finalize = (barrierValues: Array<{ snapshot: ComponentState; canonical: string }>) => {
        const barrierById = new Map(barrierProviders.map((provider, i) => [provider.id, barrierValues[i]!.snapshot]));
        const components = providers.map((provider) => scopedSnapshots.get(provider.id) ?? barrierById.get(provider.id)!);
        input.onMetrics?.({ attempts: attemptCount, totalMs: performance.now() - startedAt, providerMs });
        return freezeValidatedStateView({
          id: JSON.parse(canonicalState(input.id)) as string,
          scope: JSON.parse(canonicalState(input.scope)) as string,
          components,
        });
      };
      if (barrierProviders.length === 0) {
        attemptCount = 1;
        return finalize([]);
      }
      for (let attempt = 0; attempt < attempts; attempt++) {
        attemptCount = attempt + 1;
        const before = await readBarrier();
        const after = await readBarrier();
        if (before.every((item, i) => item.canonical === after[i]!.canonical)) {
          return finalize(after);
        }
        for (let i = 0; i < before.length; i++) {
          if (before[i]!.canonical !== after[i]!.canonical) changed.add(before[i]!.snapshot.id);
        }
      }
      throw new Error(`State changed during checkpoint capture: ${[...changed].join(", ")}`);
    })();
  };

  return runInsideScopes(0, new Map());
}
