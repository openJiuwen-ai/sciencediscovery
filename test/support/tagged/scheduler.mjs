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
 * The one ST worker count, for every machine. It is a fixed default shared by
 * the x86 and arm64 gates, never derived from the host, so both platforms
 * schedule exactly the same thing. `CI_ST_WORKERS` may narrow it (1 for serial
 * diagnosis) but not exceed it.
 */
export const ST_WORKERS = 6;

export const DEFAULT_WORKER_TIMEOUT_MS = 600_000;

// Serial cases in a file can share one expensive setup. Leave the normal
// file budget for the remaining cases and teardown after its longest case.
export function workerTimeoutMs(entries) {
  let longest = 0;
  for (const entry of entries) {
    if (entry.runner === 'node' && entry.testTimeoutMs > DEFAULT_WORKER_TIMEOUT_MS) {
      longest = Math.max(longest, entry.testTimeoutMs);
    }
  }
  return DEFAULT_WORKER_TIMEOUT_MS + longest;
}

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
 * The execution lock for the run's JiuwenSwarm instances; every other group
 * needs none. One instance serves one test at a time, so a run that starts
 * several instances gives this lane one slot per instance.
 */
export const SWARM = 'jiuwenswarm';
export const declaresSwarm = entry => entry.tags.includes(SWARM_TAG) || entry.backend === SWARM;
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
    const backend = swarm ? SWARM : entry.backend;
    const key = `${entry.runner}:${source}:${backend ?? 'unbound'}${sdk ? ':sdk' : ''}`;
    const group = groups.get(key) ?? { name: backend ? `${source}.${backend}` : source, source, runner: entry.runner, resource: swarm ? SWARM : null, entries: [] };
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

/**
 * A resource slot that cannot serve work (for example a JiuwenSwarm instance
 * whose start failed). Rejecting a task with this retires the slot from its
 * lane: pending work moves to the lane's healthy slots, while the task bound to
 * the failed slot -- and any work left once every slot is dead -- is rejected.
 */
export class SlotUnavailableError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'SlotUnavailableError';
  }
}

/**
 * Bounded process tasks, with stable results even when completion is reordered.
 *
 * `resource` names a lane: a task that declares one starts only while a slot of
 * that lane is free, and `pools` says how many slots a lane has — one, unless
 * the caller started several interchangeable instances of something (the run's
 * JiuwenSwarm instances). `run` receives the slot it was given, so the task
 * talks to the instance it now holds instead of to whichever one is free.
 * A task that rejects with `SlotUnavailableError` retires its slot; the slot is
 * never assigned another task, and pending tasks are rejected explicitly if
 * every slot of their lane has retired. `deferResources` starts groups without
 * a resource first, for a pool whose instances are still coming up: those
 * groups overlap the start-up instead of idling every worker behind the first
 * resource tasks.
 */
export async function schedule(tasks, { workers = 1, signal, onChange = () => {}, pools = {}, deferResources = false } = {}) {
  if (!Number.isInteger(workers) || workers < 1) throw new Error('workers must be a positive integer');
  const slotsOf = resource => {
    const slots = pools[resource] ?? 1;
    if (!Number.isInteger(slots) || slots < 1) throw new Error(`Pool ${resource} must have a positive integer number of slots`);
    return slots;
  };
  const held = new Map(), dead = new Map(), lastSlotFailure = new Map();
  const freeSlot = resource => {
    const used = held.get(resource), retired = dead.get(resource);
    for (let slot = 0; slot < slotsOf(resource); slot++) {
      if (!used?.has(slot) && !retired?.has(slot)) return slot;
    }
    return -1;
  };
  const hasLiveSlot = resource => {
    const retired = dead.get(resource);
    for (let slot = 0; slot < slotsOf(resource); slot++) if (!retired?.has(slot)) return true;
    return false;
  };
  const pending = tasks.map((task, index) => ({ ...task, index }));
  // A resource is a serial lane: start it first so it overlaps everything
  // else instead of trailing the run — unless the caller defers resources while
  // their instances start. A serial run keeps the original order for
  // reproducible comparisons.
  if (workers > 1) pending.sort((a, b) => (deferResources ? -1 : 1) * ((a.resource ? 0 : 1) - (b.resource ? 0 : 1)) || a.index - b.index);
  const running = new Set(), results = new Array(tasks.length);
  while (pending.length || running.size) {
    if (signal?.aborted) {
      for (const task of pending.splice(0)) results[task.index] = { status: 'rejected', reason: new Error('UT scheduling aborted') };
    }
    while (running.size < workers) {
      const index = pending.findIndex(task => !task.resource || freeSlot(task.resource) >= 0);
      if (index < 0) break;
      const task = pending.splice(index, 1)[0];
      const slot = task.resource ? freeSlot(task.resource) : undefined;
      if (task.resource) {
        const used = held.get(task.resource) ?? new Set();
        used.add(slot);
        held.set(task.resource, used);
      }
      const promise = Promise.resolve().then(() => task.run(slot)).then(
        value => { results[task.index] = { status: 'fulfilled', value }; },
        reason => {
          results[task.index] = { status: 'rejected', reason };
          if (task.resource && reason instanceof SlotUnavailableError) {
            const retired = dead.get(task.resource) ?? new Set();
            retired.add(slot);
            dead.set(task.resource, retired);
            lastSlotFailure.set(task.resource, reason);
          }
        },
      ).finally(() => {
        running.delete(promise);
        if (task.resource) held.get(task.resource).delete(slot);
        onChange(running.size);
      });
      running.add(promise);
      onChange(running.size);
    }
    if (!running.size && pending.length) {
      // Nothing is runnable and nothing is running: every remaining task must
      // belong to a lane whose slots have all retired. Reject them explicitly
      // instead of waiting on an empty race forever.
      let rejected = 0;
      for (let index = pending.length - 1; index >= 0; index--) {
        const task = pending[index];
        if (!task.resource || hasLiveSlot(task.resource)) continue;
        pending.splice(index, 1);
        results[task.index] = {
          status: 'rejected',
          reason: lastSlotFailure.get(task.resource)
            ?? new SlotUnavailableError(`SWARM_UNAVAILABLE: no live slot remains for ${task.resource}`),
        };
        rejected++;
      }
      if (!rejected) break;
      continue;
    }
    if (running.size) await Promise.race(running);
  }
  return results;
}
