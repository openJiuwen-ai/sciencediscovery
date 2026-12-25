// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
// http://www.apache.org/licenses/LICENSE-2.0

import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { delimiter, resolve } from "node:path";

/**
 * CPU affinity limits for Runner executions.
 *
 * The Runner only has core-count affinity (`taskset -c`), not cgroup CPU
 * bandwidth or memory quotas. A limit is expressed either as the first N
 * allowed cores or as an explicit list of core IDs; all Runner tasks share the
 * same set. Linux applies the mask; other platforms treat the limit as a no-op.
 */

export interface CpuAffinityInput {
  /** Bind to the first N allowed cores; 0 means unrestricted. */
  maxCpuCores?: number;
  /** Bind to these exact core IDs; empty means unrestricted. */
  cpuCoreIds?: number[];
}

export interface CpuCapacity {
  /** Cores usable right now, honouring affinity and cgroup CPU quota. */
  availableCpuCores: number;
  /** Sorted core IDs this process may run on. */
  allowedCpuIds: number[];
}

export interface ResolvedCpuAffinity {
  assignedCpuCores: number;
  cpuAffinity: string;
  cpuCoreIds: number[];
}

/** Parse a kernel-style CPU list (`0-1,4,6-7`) into sorted unique core IDs. */
export function parseCpuIdList(value: string, label = "CPU core list"): number[] {
  const trimmed = value.trim();
  if (!trimmed) return [];
  const ids = new Set<number>();
  for (const rawPart of trimmed.split(",")) {
    const part = rawPart.trim();
    if (!part) throw new Error(`${label} contains an empty range`);
    const range = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!range) throw new Error(`${label} must use core IDs or ranges such as 0-1,4`);
    const start = Number(range[1]);
    const end = range[2] === undefined ? start : Number(range[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
      throw new Error(`${label} contains an invalid range: ${part}`);
    }
    for (let id = start; id <= end; id += 1) ids.add(id);
  }
  return [...ids].sort((left, right) => left - right);
}

/** Normalize an array of core IDs: integers only, duplicates collapsed, sorted. */
export function normalizeCpuCoreIds(ids: readonly number[] | undefined, label = "cpuCoreIds"): number[] {
  if (ids === undefined) return [];
  if (!Array.isArray(ids)) throw new Error(`${label} must be an array of non-negative integers`);
  const normalized = new Set<number>();
  for (const id of ids) {
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0) {
      throw new Error(`${label} must contain non-negative integers`);
    }
    normalized.add(id);
  }
  return [...normalized].sort((left, right) => left - right);
}

/** Compact sorted core IDs into the `0-1,4` spelling `taskset -c` accepts. */
export function formatCpuIdList(ids: readonly number[]): string {
  const sorted = [...new Set(ids)].sort((left, right) => left - right);
  const parts: string[] = [];
  for (let index = 0; index < sorted.length; index += 1) {
    const start = sorted[index]!;
    let end = start;
    while (index + 1 < sorted.length && sorted[index + 1] === end + 1) {
      index += 1;
      end = sorted[index]!;
    }
    parts.push(start === end ? String(start) : `${start}-${end}`);
  }
  return parts.join(",");
}

/** Parse Linux `/proc/self/status` `Cpus_allowed_list`. */
export function parseCpusAllowedList(status: string): number[] {
  const match = /^Cpus_allowed_list:\s*(\S+)\s*$/m.exec(status);
  if (!match) throw new Error("Cpus_allowed_list is missing from /proc/self/status");
  return parseCpuIdList(match[1]!, "Cpus_allowed_list");
}

/**
 * Current process CPU capacity. Linux reads the kernel affinity mask so a
 * Docker `--cpuset-cpus` restriction is respected; `availableParallelism()`
 * accounts for cgroup CPU quota and affinity independently.
 */
export async function currentCpuCapacity(platform: NodeJS.Platform = process.platform): Promise<CpuCapacity> {
  const availableCpuCores = availableParallelism();
  if (platform !== "linux") {
    return {
      availableCpuCores,
      allowedCpuIds: Array.from({ length: availableCpuCores }, (_, index) => index),
    };
  }
  try {
    const status = await readFile("/proc/self/status", "utf8");
    const allowedCpuIds = parseCpusAllowedList(status);
    if (allowedCpuIds.length > 0) return { availableCpuCores, allowedCpuIds };
  } catch {
    // Fall through to the conservative contiguous mask below.
  }
  return {
    availableCpuCores,
    allowedCpuIds: Array.from({ length: availableCpuCores }, (_, index) => index),
  };
}

function validateCount(value: number | undefined, label: string): number {
  const count = value ?? 0;
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return count;
}

/**
 * Resolve the effective affinity for one execution.
 *
 * An explicit request field (even 0 or an empty list) overrides the Runner's
 * configured default so clearing the product setting really lifts the limit.
 * Returns undefined when unrestricted or on a platform without an affinity
 * enforcement path.
 */
export function resolveCpuAffinity(
  request: CpuAffinityInput | undefined,
  configured: CpuAffinityInput | undefined,
  capacity: CpuCapacity,
  platform: NodeJS.Platform = process.platform,
): ResolvedCpuAffinity | undefined {
  const hasRequest = request !== undefined
    && (request.maxCpuCores !== undefined || request.cpuCoreIds !== undefined);
  const source = hasRequest ? request : configured;
  const count = validateCount(source?.maxCpuCores, "maxCpuCores");
  const requestedIds = normalizeCpuCoreIds(source?.cpuCoreIds);
  if (count > 0 && requestedIds.length > 0) {
    throw new Error("Set either maxCpuCores or cpuCoreIds, not both");
  }
  if (count === 0 && requestedIds.length === 0) return undefined;
  if (platform !== "linux") return undefined;

  if (count > 0) {
    if (capacity.allowedCpuIds.length === 0) {
      throw new Error("The Runner has no CPU cores available for CPU affinity");
    }
    if (count > capacity.availableCpuCores) {
      throw new Error(`CPU core limit ${count} exceeds the Runner's ${capacity.availableCpuCores} available cores`);
    }
    if (count > capacity.allowedCpuIds.length) {
      throw new Error(`CPU core limit ${count} exceeds the Runner's ${capacity.allowedCpuIds.length} allowed cores`);
    }
    const selected = capacity.allowedCpuIds.slice(0, count);
    return { assignedCpuCores: selected.length, cpuAffinity: formatCpuIdList(selected), cpuCoreIds: selected };
  }

  const allowed = new Set(capacity.allowedCpuIds);
  const unavailable = requestedIds.find((id) => !allowed.has(id));
  if (unavailable !== undefined) {
    throw new Error(
      `CPU core ${unavailable} is not available on this Runner (allowed: ${formatCpuIdList(capacity.allowedCpuIds)})`,
    );
  }
  if (requestedIds.length > capacity.availableCpuCores) {
    throw new Error(
      `CPU core list selects ${requestedIds.length} cores but only ${capacity.availableCpuCores} are available`,
    );
  }
  return {
    assignedCpuCores: requestedIds.length,
    cpuAffinity: formatCpuIdList(requestedIds),
    cpuCoreIds: requestedIds,
  };
}

/** Find `taskset` on PATH; throw an actionable error when util-linux is absent. */
export async function resolveTasksetExecutable(
  searchPath: string | undefined = process.env.PATH,
): Promise<string> {
  for (const directory of (searchPath ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = resolve(directory, "taskset");
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try the next PATH entry.
    }
  }
  throw new Error(
    "CPU affinity requires 'taskset' (util-linux) on PATH; install util-linux or set the CPU limit to unlimited",
  );
}

/** Resolve an execution affinity from the current host capacity. */
export async function resolveRunnerCpuAffinity(
  request: CpuAffinityInput | undefined,
  configured: CpuAffinityInput | undefined,
  platform: NodeJS.Platform = process.platform,
): Promise<ResolvedCpuAffinity | undefined> {
  const capacity = await currentCpuCapacity(platform);
  return resolveCpuAffinity(request, configured, capacity, platform);
}
