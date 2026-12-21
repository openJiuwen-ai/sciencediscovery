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
 * E01: the contract that says when one engine compute round is complete.
 *
 * Three clocks run at once and must not be substituted for each other.
 * A conversation turn is a message round. An engine round is a compute round.
 * `search_finished` and the run record describe the whole run. `lastSeq` only
 * says how far the event log was read. None of those may stand in for a
 * round commit.
 *
 * Current engines do not emit `round_completed`. This module records the
 * contract, the capability table, and the ledger that later publication (E02)
 * will read. It does not publish a result manifest.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { EvolveAlgorithm, EvolveEvent, EvolveEventRecord } from "@sciencediscovery/schema";

import { replaceFile } from "../atomic-file.js";
import { assertValidRunId, EvolutionStoreError, isValidRunId } from "./store.js";

export const ROUND_COMMIT_FORMAT = "sd-evolve-round-commits-v1";
export const ROUND_MANIFEST_FORMAT = "sd-evolve-round-v1";

const COMMIT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** What a progress signal actually measures. */
export type ProgressKind = "message" | "compute" | "run";

export type EngineRoundCapability = {
  algorithm: EvolveAlgorithm;
  /** Current sidecar emits `round_completed` after each compute round. */
  emitsRoundCompleted: boolean;
  /** A later run may inherit a completed round without re-executing it. */
  inheritCompletedRounds: boolean;
  /** Exact in-round resume is a separate evaluation (V02). */
  exactResume: boolean;
  reason: string;
};

/**
 * What each current engine can honestly claim.
 *
 * Inheritance stays closed until an engine emits a round commit and SD has
 * published a complete manifest. Exact resume is not inferred from a finished
 * run.
 */
export const ENGINE_ROUND_CAPABILITIES: Record<EvolveAlgorithm, EngineRoundCapability> = {
  puct: {
    algorithm: "puct",
    emitsRoundCompleted: false,
    inheritCompletedRounds: false,
    exactResume: false,
    reason: "the sidecar emits search_finished for the whole run and has no round_completed event",
  },
  openevolve: {
    algorithm: "openevolve",
    emitsRoundCompleted: false,
    inheritCompletedRounds: false,
    exactResume: false,
    reason: "the sidecar emits search_finished for the whole run and has no round_completed event",
  },
  cdr: {
    algorithm: "cdr",
    emitsRoundCompleted: false,
    inheritCompletedRounds: false,
    exactResume: false,
    reason: "the sidecar emits search_finished for the whole run and has no round_completed event",
  },
};

/** One accepted compute-round commit. The manifest itself is E02. */
export type RoundCommit = {
  runId: string;
  engineRound: number;
  commitId: string;
  endSequence: number;
  /** SHA-256 of the accepted event. Recovery refuses a log line that no longer matches. */
  eventDigest?: string;
};

/**
 * The handover list E02 will publish after references are checked.
 *
 * Defined here so later work shares one format. E01 does not write this file.
 */
export type RoundManifest = {
  format: typeof ROUND_MANIFEST_FORMAT;
  runId: string;
  engineRound: number;
  commitId: string;
  endSequence: number;
  items: RoundManifestItem[];
};

export type RoundManifestItem = {
  itemId: string;
  inputDigest: string;
  programVersion: string;
  modelVersion: string;
  configDigest: string;
  randomness: string;
  status: "completed" | "failed" | "skipped";
  versionId?: string;
  sha256?: string;
  dependsOn: string[];
  caseId?: string;
  /** Persisted on the committed manifest. Independent of the artifact index. */
  artifactSource?: "file";
};

export type RoundCommitDecision =
  | { accepted: true; commit: RoundCommit }
  | { accepted: false; reason: string; commit?: RoundCommit };

type CommitFile = {
  format: typeof ROUND_COMMIT_FORMAT;
  commits: RoundCommit[];
};

/**
 * Classify a progress signal so a message turn or a finished run cannot be
 * mistaken for a compute-round commit.
 */
function stableJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}

/** Digest of one progress event. Key order does not change the result. */
export function roundEventDigest(event: unknown): string {
  return createHash("sha256").update(stableJson(event), "utf8").digest("hex");
}

export function classifyProgress(signal: { type?: string; kind?: string }): ProgressKind | undefined {
  if (signal.kind === "message" || signal.type === "observe_turn" || signal.type === "message") return "message";
  if (signal.type === "round_completed" || signal.kind === "compute") return "compute";
  if (signal.type === "search_finished" || signal.kind === "run" || signal.type === "run") return "run";
  return undefined;
}

export function engineRoundCapability(algorithm: EvolveAlgorithm): EngineRoundCapability {
  return ENGINE_ROUND_CAPABILITIES[algorithm];
}

function validCommitId(value: unknown): value is string {
  return typeof value === "string" && COMMIT_ID_PATTERN.test(value);
}

function validRound(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function validSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/** True when a stored commit still has the identity fields E01 accepts. */
export function isRoundCommit(value: unknown): value is RoundCommit {
  if (!value || typeof value !== "object") return false;
  const commit = value as Partial<RoundCommit>;
  return isValidRunId(commit.runId)
    && validRound(commit.engineRound)
    && validCommitId(commit.commitId)
    && validSequence(commit.endSequence);
}

/** Serialises ledger reads and writes that share one run directory. */
class RunCommitLocks {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.tails.set(key, next.catch(() => undefined));
    return next;
  }
}

const COMMIT_LOCKS = new RunCommitLocks();

/**
 * File-backed ledger of accepted compute-round commits.
 *
 * One file per run. A duplicate or out-of-order event is a no-op: the ledger
 * keeps the first complete commit for that round and does not invent a later
 * one from a replay. Concurrent callers that share a directory take the same
 * process-wide lock, so only one accept can observe an empty round.
 */
export class RoundCommitLog {
  constructor(private readonly dataDir: string) {}

  private lockKey(runId: string): string {
    return resolve(this.dataDir, "evolution", "runs", runId);
  }

  private filePath(runId: string): string {
    assertValidRunId(runId);
    return resolve(this.dataDir, "evolution", "runs", runId, "round-commits.json");
  }

  async read(runId: string): Promise<RoundCommit[]> {
    return COMMIT_LOCKS.run(this.lockKey(runId), () => this.readUnlocked(runId));
  }

  async lastComplete(runId: string): Promise<RoundCommit | undefined> {
    return (await this.read(runId)).at(-1);
  }

  private async readUnlocked(runId: string): Promise<RoundCommit[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath(runId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    let parsed: CommitFile;
    try {
      parsed = JSON.parse(raw) as CommitFile;
    } catch {
      throw new EvolutionStoreError(`Corrupt evolve round commit record: ${runId}`);
    }
    if (parsed.format !== ROUND_COMMIT_FORMAT || !Array.isArray(parsed.commits)) {
      throw new EvolutionStoreError(`Corrupt evolve round commit record: ${runId}`);
    }
    return parsed.commits;
  }

  /**
   * Accept one progress signal.
   *
   * Message turns, whole-run terminals, and the event watermark are refused.
   * A replay of an already accepted commit, or a round that is not the next
   * one, leaves the ledger unchanged.
   */
  async accept(runId: string, signal: unknown, sequence?: number): Promise<RoundCommitDecision> {
    assertValidRunId(runId);
    if (!signal || typeof signal !== "object") {
      return { accepted: false, reason: "progress signal is missing" };
    }
    const event = signal as { type?: string; kind?: string; engineRound?: unknown; commitId?: unknown };
    const kind = classifyProgress(event);
    if (kind === "message") return { accepted: false, reason: "a message round is not a compute-round commit" };
    if (kind === "run") return { accepted: false, reason: "a finished run is not a compute-round commit" };
    if (kind !== "compute" || event.type !== "round_completed") {
      return { accepted: false, reason: "only a round_completed event can commit a compute round" };
    }
    if (!validRound(event.engineRound) || !validCommitId(event.commitId) || !validSequence(sequence)) {
      return { accepted: false, reason: "round commit is incomplete" };
    }
    const engineRound = event.engineRound;
    const commitId = event.commitId;
    const endSequence = sequence;

    return COMMIT_LOCKS.run(this.lockKey(runId), async () => {
      const commits = await this.readUnlocked(runId);
      const sameCommit = commits.find((item) => item.commitId === commitId);
      if (sameCommit) return { accepted: false, reason: "duplicate round commit", commit: sameCommit };
      const sameRound = commits.find((item) => item.engineRound === engineRound);
      if (sameRound) return { accepted: false, reason: "compute round already committed", commit: sameRound };

      const last = commits.at(-1);
      const expectedRound = (last?.engineRound ?? 0) + 1;
      if (engineRound !== expectedRound) {
        return { accepted: false, reason: "out-of-order round commit" };
      }
      if (last && endSequence <= last.endSequence) {
        return { accepted: false, reason: "round commit sequence is not after the previous commit" };
      }

      const commit: RoundCommit = {
        runId,
        engineRound,
        commitId,
        endSequence,
        eventDigest: roundEventDigest(event),
      };
      await this.write(runId, [...commits, commit]);
      return { accepted: true, commit };
    });
  }

  /** Fold one stored event record. Non-commit events are ignored, not errors. */
  async acceptRecord(runId: string, record: EvolveEventRecord): Promise<RoundCommitDecision> {
    if (record.event.type !== "round_completed") {
      const kind = classifyProgress(record.event);
      if (kind === "run") return { accepted: false, reason: "a finished run is not a compute-round commit" };
      return { accepted: false, reason: "event is not a compute-round commit" };
    }
    return this.accept(runId, record.event, record.sequence);
  }

  private async write(runId: string, commits: RoundCommit[]): Promise<void> {
    const directory = resolve(this.dataDir, "evolution", "runs", runId);
    await mkdir(directory, { recursive: true });
    const target = this.filePath(runId);
    const temporary = resolve(directory, `.round-commits-${process.pid}-${randomUUID()}.tmp`);
    const body: CommitFile = { format: ROUND_COMMIT_FORMAT, commits };
    await writeFile(temporary, `${JSON.stringify(body, null, 2)}\n`, "utf8");
    try {
      await replaceFile(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }
}

/** True when an evolve event is the E01 compute-round marker. */
export function isRoundCompletedEvent(event: EvolveEvent): event is Extract<EvolveEvent, { type: "round_completed" }> {
  return event.type === "round_completed";
}
