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
 * #1539 C-b: where a Session's trajectory details live in a research package.
 *
 * `records.json` carried them, which made one Session's metadata entry
 * 701,240,776 B while the importer reads metadata whole under a 64 MiB bound.
 * These two functions move the details into content-addressed members on export
 * and put them back on import; the format that carries the members is C-a.
 */

import { jsonBytes, jsonByteLength, parseJsonBytes, sha256 } from "@sciencediscovery/research-package";
import type { TrajectoryDetail } from "@sciencediscovery/trajectory";

import type { PackageTrajectory } from "./research-package-trajectory.js";
import { SessionStoreHttpError } from "./store.js";

/** A trajectory member is content-addressed, so the same details cannot travel twice. */
export function trajectoryMemberPath(bytes: Uint8Array): string { return `trajectory/${sha256(bytes)}.json`; }

/**
 * A pointer of the width the writer produces, for a caller that measures but does not
 * hold the details — the preview, which must report the package the same selection
 * would produce without keeping a trajectory in memory.
 */
export const TRAJECTORY_MEMBER_PLACEHOLDER = `trajectory/${"0".repeat(64)}.json`;

/**
 * The payload length of each member `splitTrajectoryMembers` would write, given the
 * compact JSON length of every detail in order.
 *
 * The preview cannot hand the details to the size estimators, so it describes the
 * members by their sizes instead. This has to reproduce the shard boundaries of
 * `splitTrajectoryMembers` exactly: both count one comma per element and a two-byte
 * bracket pair per shard, and both charge the comma of the last element even though
 * the writer omits it.
 */
export function trajectoryMemberSizes(detailBytes: readonly number[], memberBytes = TRAJECTORY_MEMBER_BYTES): number[] {
  const sizes: number[] = [];
  let elements = 0;
  let charged = 2;
  let payload = 2;
  const flush = () => {
    if (!elements) return;
    sizes.push(payload);
    elements = 0;
    charged = 2;
    payload = 2;
  };
  for (const bytes of detailBytes) {
    if (elements && charged + bytes + 1 > memberBytes) flush();
    payload += bytes + (elements ? 1 : 0);
    charged += bytes + 1;
    elements += 1;
  }
  flush();
  return sizes;
}

/**
 * The most one member may weigh. The importer reads every metadata entry whole
 * under a 64 MiB bound — the very bound this issue is about — and a member is a
 * metadata entry, so one Session's trajectory (190 MB in the report) cannot be a
 * single member. Sixteen MiB leaves room for the JSON envelope and stays a size
 * the streamed importer already handles.
 */
export const TRAJECTORY_MEMBER_BYTES = 16 * 1024 * 1024;

type SessionWithTrajectory = { trajectory: PackageTrajectory };

/**
 * Move each Session's trajectory details out of `records.json` into package members
 * and leave the pointers behind. A session with no details is left exactly as it
 * was, so a preview — whose skeleton is always `details: []` — yields no members
 * and keeps booking their bytes in the caller's `additionalRecordBytes`, which is
 * what that number already meant.
 */
export function splitTrajectoryMembers<T extends SessionWithTrajectory>(records: T[], memberBytes = TRAJECTORY_MEMBER_BYTES): { records: T[]; members: Uint8Array[] } {
  const members = new Map<string, Uint8Array>();
  const split = records.map((record) => {
    const trajectory = record.trajectory;
    if (!trajectory?.details.length) return record;
    const detailsPaths: string[] = [];
    let shard: TrajectoryDetail[] = [];
    // Two brackets, plus one comma after every element but the last: the same
    // comma accounting the preview already uses for these bytes.
    let shardBytes = 2;
    const flush = () => {
      if (!shard.length) return;
      const bytes = jsonBytes(shard);
      const path = trajectoryMemberPath(bytes);
      members.set(path, bytes);
      detailsPaths.push(path);
      shard = [];
      shardBytes = 2;
    };
    for (const detail of trajectory.details) {
      const size = jsonByteLength(detail) + 1;
      // One element larger than the budget still gets its own member: an element
      // cannot be split, and such an element is pathological on its own.
      if (shard.length && shardBytes + size > memberBytes) flush();
      shard.push(detail);
      shardBytes += size;
    }
    flush();
    return { ...record, trajectory: { ...trajectory, details: [], detailsPaths } } as T;
  });
  return { records: split, members: [...members.values()] };
}

/**
 * The other half: put the details back before anything validates or restores them,
 * so the restore path downstream still sees one self-contained trajectory. Shards
 * are concatenated in the order the record names them. A record pointing at a
 * member the package does not carry is refused as an invalid package rather than
 * restored with a silently truncated trajectory.
 */
export function rejoinTrajectoryMembers(records: unknown, members: ReadonlyMap<string, Uint8Array>): unknown {
  const sessions = (records as { sessions?: Array<{ trajectory?: PackageTrajectory }> } | undefined)?.sessions;
  if (!Array.isArray(sessions)) return records;
  const joined = sessions.map((session) => {
    const trajectory = session.trajectory;
    const detailsPaths = trajectory?.detailsPaths;
    // A record without a details array is malformed input, not an internal error:
    // answer it with the package refusal the rest of this module uses.
    if (!trajectory || !detailsPaths?.length) return session;
    if (!Array.isArray(trajectory.details)) throw new SessionStoreHttpError("Invalid research package trajectory", 400);
    if (trajectory.details.length) return session;
    const details: TrajectoryDetail[] = [];
    for (const path of detailsPaths) {
      const bytes = members.get(path);
      if (!bytes) throw new SessionStoreHttpError("Invalid research package trajectory", 400);
      let shard: TrajectoryDetail[];
      try { shard = parseJsonBytes(bytes) as TrajectoryDetail[]; }
      catch { throw new SessionStoreHttpError("Invalid research package trajectory", 400); }
      if (!Array.isArray(shard)) throw new SessionStoreHttpError("Invalid research package trajectory", 400);
      // One at a time: a 16 MiB shard of small details is ~140,000 elements, and
      // spreading that many arguments overflows the call stack.
      for (const detail of shard) details.push(detail);
    }
    return { ...session, trajectory: { ...trajectory, details } };
  });
  return { ...(records as Record<string, unknown>), sessions: joined };
}

/** The same records with the pointers dropped: the inline layout a local copy uses. */
export function inlineTrajectoryRecords(records: unknown): unknown {
  const sessions = (records as { sessions?: Array<{ trajectory?: PackageTrajectory }> } | undefined)?.sessions;
  if (!Array.isArray(sessions)) return records;
  return { ...(records as Record<string, unknown>), sessions: sessions.map((session) => {
    const trajectory = session.trajectory;
    if (!trajectory?.detailsPaths?.length) return session;
    const { detailsPaths: _detailsPaths, ...rest } = trajectory;
    return { ...session, trajectory: rest };
  }) };
}
