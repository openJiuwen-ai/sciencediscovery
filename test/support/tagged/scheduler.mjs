// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

/**
 * The one UT worker count, for every machine. It is sized for the public
 * GitHub-hosted `ubuntu-latest` runner the UT job uses (4 vCPUs, 16 GB RAM),
 * never for the host it happens to run on, so a local `pnpm ci:ut` schedules
 * exactly what CI schedules. `CI_UT_WORKERS` may narrow it (1 for serial
 * diagnosis) but not exceed it.
 */
export const UT_WORKERS = 4;

export function utWorkers(value = String(UT_WORKERS)) {
  const text = String(value);
  if (!/^[1-9][0-9]*$/.test(text) || Number(text) > UT_WORKERS) {
    throw new Error(`CI_UT_WORKERS must be an integer from 1 to ${UT_WORKERS}`);
  }
  return Number(text);
}

/**
 * The one ST worker count, for every machine. Sized to match the public
 * GitHub-hosted `ubuntu-latest` runner (4 vCPUs, 16 GB RAM) so local
 * `pnpm ci:st` schedules the same bounded group concurrency as CI.
 * `CI_ST_WORKERS` may narrow it (1 for serial diagnosis) but not exceed it.
 */
export const ST_WORKERS = 4;

export function stWorkers(value = String(ST_WORKERS)) {
  const text = String(value);
  if (!/^[1-9][0-9]*$/.test(text) || Number(text) > ST_WORKERS) {
    throw new Error(`CI_ST_WORKERS must be an integer from 1 to ${ST_WORKERS}`);
  }
  return Number(text);
}

/** The tag a test carries when it needs a real JiuwenSwarm instance. */
export const SWARM_TAG = 'swarm:required';
/**
 * The execution resource for JiuwenSwarm instances; every other group needs
 * none. Capacity defaults to 1 slot (UT), and ST widens it to one isolated
 * instance per active slot so declaring groups run concurrently without
 * sharing an adapter.
 */
export const SWARM = 'jiuwenswarm';
export const declaresSwarm = entry => entry.tags.includes(SWARM_TAG);
const sdkBatchSize = 8;

/**
 * Split executable plan entries into worker groups: one process per Node test
 * file and one per Python project, as always. A file's (or project's) tests
 * that declare `swarm:required` get a process of their own, which holds the
 * JiuwenSwarm lock, so the queue covers those tests and nothing else in the
 * file; the rest of the file runs beside other groups without the instance.
 * `name` is unique per group, so each process files its coverage separately.
 */
export function planGroups(entries) {
  const groups = new Map();
  for (const entry of entries.filter(e => e.runner === 'node' || e.runner === 'python')) {
    const source = entry.runner === 'python' ? entry.source.split('/').slice(0, 2).join('/') : entry.source;
    const swarm = declaresSwarm(entry);
    const sdk = entry.runner === 'node' && entry.tags.includes('fixture:sdk');
    const key = `${entry.runner}:${source}:${swarm}${sdk ? ':sdk' : ''}`;
    const group = groups.get(key) ?? { name: swarm ? `${source}.${SWARM}` : source, source, runner: entry.runner, resource: swarm ? SWARM : null, entries: [] };
    group.entries.push(entry);
    groups.set(key, group);
  }
  return [...groups].flatMap(([key, group]) => {
    if (!key.endsWith(':sdk')) return [group];
    // Each SDK case starts its own runtime, so the 80-case source cannot
    // finish inside the normal worker deadline as a single process.
    const batches = [];
    for (let start = 0; start < group.entries.length; start += sdkBatchSize) {
      batches.push({ ...group, name: `${group.name}.sdk.${batches.length + 1}`, entries: group.entries.slice(start, start + sdkBatchSize) });
    }
    return batches;
  });
}

/** Bounded process tasks, with stable results even when completion is reordered. */
export async function schedule(tasks, { workers = 1, resourceLimits = {}, isSlotReady, signal, onChange = () => {} } = {}) {
  const maxWorkers = Math.max(UT_WORKERS, ST_WORKERS);
  const workerText = String(workers);
  if (!/^[1-9][0-9]*$/.test(workerText) || Number(workerText) > maxWorkers) {
    throw new Error(`workers must be an integer from 1 to ${maxWorkers}`);
  }
  const workerLimit = Number(workerText);
  const pending = tasks.map((task, index) => ({ ...task, index }));
  // Start resource-bound groups first so they overlap everything else instead
  // of trailing the run. A serial run keeps the original order for
  // reproducible comparisons.
  if (workerLimit > 1) pending.sort((a, b) => (a.resource ? 0 : 1) - (b.resource ? 0 : 1) || a.index - b.index);
  const freeSlots = new Map();
  const slotsFor = resource => {
    if (!freeSlots.has(resource)) {
      const limit = resourceLimits[resource] ?? 1;
      if (!Number.isInteger(limit) || limit < 1) {
        throw new Error(`Resource limit for ${resource} must be a positive integer`);
      }
      freeSlots.set(resource, Array.from({ length: limit }, (_, slot) => slot));
    }
    return freeSlots.get(resource);
  };
  const pickIndex = () => {
    if (workerLimit > 1 && isSlotReady) {
      // While staggered resource slots are still starting, keep workers busy
      // on non-resource groups or already-warm slots before waiting on a cold
      // slot.
      const immediate = pending.findIndex(task => !task.resource || slotsFor(task.resource).some(slot => isSlotReady(task.resource, slot)));
      if (immediate >= 0) return immediate;
    }
    return pending.findIndex(task => !task.resource || slotsFor(task.resource).length > 0);
  };
  const running = new Set(), results = new Array(tasks.length);
  while (pending.length || running.size) {
    if (signal?.aborted) {
      for (const task of pending.splice(0)) results[task.index] = { status: 'rejected', reason: new Error('Task scheduling aborted') };
    }
    while (running.size < workerLimit) {
      const index = pickIndex();
      if (index < 0) break;
      const task = pending.splice(index, 1)[0];
      let slot = null;
      if (task.resource) {
        const slots = slotsFor(task.resource);
        const readyPos = workerLimit > 1 && isSlotReady
          ? slots.findIndex(candidate => isSlotReady(task.resource, candidate))
          : -1;
        slot = slots.splice(readyPos >= 0 ? readyPos : 0, 1)[0];
      }
      const promise = Promise.resolve().then(() => task.run({ slot })).then(
        value => { results[task.index] = { status: 'fulfilled', value }; },
        reason => { results[task.index] = { status: 'rejected', reason }; },
      ).finally(() => {
        running.delete(promise);
        if (task.resource) {
          const slots = slotsFor(task.resource);
          slots.push(slot);
          slots.sort((a, b) => a - b);
        }
        onChange(running.size);
      });
      running.add(promise);
      onChange(running.size);
    }
    if (running.size) await Promise.race(running);
  }
  return results;
}
