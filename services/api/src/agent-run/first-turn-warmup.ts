// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { setTimeout as delay } from "node:timers/promises";
import { apiLog } from "../logging.js";
import { harnessBuildDigest } from "../native-agent/versioning.js";
import { listJiuwenSwarmSkills } from "./jiuwenswarm-skills.js";
import type { JiuwenSwarmAgentConfig } from "./jiuwenswarm-agent.js";

/**
 * Do at startup what the first turn of a new process otherwise does on the reader's clock.
 *
 * Every run records a build fingerprint of the code it ran under, and hashing the sources
 * takes a moment the first time. With JiuwenSwarm the first run also reads the skill catalog
 * through the adapter, and that first read takes much longer than the ones after it. Neither
 * depends on anything a reader sends, so both are produced once when the store has loaded.
 *
 * Nothing here is required by a run: one that finds neither ready does the work itself. The
 * catalog is tried a bounded number of times because the adapter may still be starting, and a
 * run that gives up is logged rather than raised.
 */
export interface FirstTurnWarmupOptions {
  /** Present when runs go through JiuwenSwarm; without it only the fingerprint is warmed. */
  jiuwenSwarm?: Pick<JiuwenSwarmAgentConfig, "adapterToken" | "adapterUrl" | "fetch">;
  /** Closing the service stops waiting for an adapter that never answered. */
  signal?: AbortSignal;
  /** How many times the catalog is read before the warm-up gives up. */
  attempts?: number;
  /** How long to wait between two reads of the catalog. */
  retryDelayMs?: number;
}

export const FIRST_TURN_WARMUP_ATTEMPTS = 5;
export const FIRST_TURN_WARMUP_RETRY_DELAY_MS = 3_000;

async function warmFingerprint(): Promise<void> {
  const started = Date.now();
  try {
    await harnessBuildDigest();
    apiLog.info("first_turn_warmup_ready", { component: "harness_build_digest", durationMs: Date.now() - started });
  } catch (error) {
    // The next trajectory start reports the same failure as its own.
    apiLog.warn("first_turn_warmup_failed", { component: "harness_build_digest", errorMessage: error instanceof Error ? error.message : String(error) });
  }
}

async function warmSkillCatalog(
  config: Pick<JiuwenSwarmAgentConfig, "adapterToken" | "adapterUrl" | "fetch">,
  attempts: number,
  retryDelayMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const started = Date.now();
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (signal?.aborted) return;
    try {
      await listJiuwenSwarmSkills(config, signal);
      apiLog.info("first_turn_warmup_ready", { component: "skill_catalog", attempts: attempt + 1, durationMs: Date.now() - started });
      return;
    } catch (error) {
      // A closed service is not a catalog that failed to load.
      if (signal?.aborted) return;
      if (attempt + 1 >= attempts) {
        apiLog.info("first_turn_warmup_unavailable", {
          attempts: attempt + 1,
          component: "skill_catalog",
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      await delay(retryDelayMs, undefined, signal ? { signal } : undefined).catch(() => undefined);
    }
  }
}

/** Warm what the first turn of a new process would otherwise compute itself. Never rejects. */
export async function warmUpFirstTurn(options: FirstTurnWarmupOptions = {}): Promise<void> {
  const catalog = options.jiuwenSwarm
    ? warmSkillCatalog(
      options.jiuwenSwarm,
      options.attempts ?? FIRST_TURN_WARMUP_ATTEMPTS,
      options.retryDelayMs ?? FIRST_TURN_WARMUP_RETRY_DELAY_MS,
      options.signal,
    )
    : Promise.resolve();
  await Promise.all([warmFingerprint(), catalog]);
}
