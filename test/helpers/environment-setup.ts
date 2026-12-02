// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import {
  STARTER_BOOTSTRAP_WORST_CASE_WINDOW_MS,
} from "../../packages/schema/src/starter-bootstrap-timing.ts";
import { MANAGED_ENVIRONMENT_DISABLED } from "../support/tagged/retry.mjs";

export interface EnvironmentSetupRetryStatus {
  attempt: number;
  maxAttempts: number;
  lastError: string | null;
}

export interface EnvironmentSetupComponentStatus {
  error?: string | null;
  retry?: EnvironmentSetupRetryStatus | null;
}

export interface EnvironmentSetup {
  components?: {
    conda?: EnvironmentSetupComponentStatus;
    micromamba?: EnvironmentSetupComponentStatus;
  };
  error?: string | null;
  message: string;
  state: string;
}

export function assertScientificEnvironmentReady(setup: EnvironmentSetup, step: string): void {
  if (setup.state === "disabled") {
    throw new Error(`${MANAGED_ENVIRONMENT_DISABLED}: ${step}: ${setup.message}`);
  }
  if (setup.state !== "ready") {
    throw new Error(`${step}: expected ready, received ${setup.state}: ${setup.message}`);
  }
}

/** Other journeys keep the original cutoff so a stuck setup still fails inside their shorter test timeout. */
export const DEFAULT_ENVIRONMENT_SETUP_TIMEOUT_MS = 180_000;

/** J5 waits past the full 3-attempt Runner bootstrap window and its backoff, with margin. */
export const J5_ENVIRONMENT_SETUP_TIMEOUT_MS = Math.max(
  600_000,
  STARTER_BOOTSTRAP_WORST_CASE_WINDOW_MS + 30_000,
);
/** Time J5 allows the real model run after the managed Python base is ready. */
export const J5_RUN_TIMEOUT_MS = 540_000;
/** J5's Playwright timeout covers readiness, the run wait and setup/artifact overhead. */
export const J5_TEST_TIMEOUT_MS = J5_ENVIRONMENT_SETUP_TIMEOUT_MS + J5_RUN_TIMEOUT_MS + 60_000;

const ENVIRONMENT_SETUP_DIAGNOSTIC_LIMIT = 500;

function boundedDiagnostic(value: string): string {
  return value.length <= ENVIRONMENT_SETUP_DIAGNOSTIC_LIMIT
    ? value
    : `${value.slice(0, ENVIRONMENT_SETUP_DIAGNOSTIC_LIMIT - 1)}…`;
}

/** BLOCKED reason for a journey skip; keeps retry progress visible even when the message omits it. */
export function environmentSetupBlockedReason(setup: EnvironmentSetup): string {
  const retry = setup.components?.conda?.retry ?? setup.components?.micromamba?.retry;
  const details: string[] = [];
  if (retry && !setup.message.includes(`attempt ${retry.attempt}/${retry.maxAttempts}`)) {
    details.push(
      `attempt ${retry.attempt}/${retry.maxAttempts} failed`
      + (retry.lastError ? `: ${boundedDiagnostic(retry.lastError)}` : ""),
    );
  }
  if (setup.error && !setup.message.includes(setup.error)) {
    details.push(`error: ${boundedDiagnostic(setup.error)}`);
  }
  const suffix = details.length ? `; ${details.join("; ")}` : "";
  return `BLOCKED: managed Python base is not ready (${setup.state}: ${setup.message}${suffix})`;
}

export interface WaitForEnvironmentSetupOptions {
  /** Total readiness deadline; defaults to 180 s. */
  timeoutMs?: number;
}

/** Observe the runner's existing installation; the reader must not start another one. */
export async function waitForEnvironmentSetup(
  read: (timeoutMs: number) => Promise<EnvironmentSetup>,
  options: WaitForEnvironmentSetupOptions = {},
): Promise<EnvironmentSetup> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_ENVIRONMENT_SETUP_TIMEOUT_MS;
  const requestTimeoutMs = 10_000;
  const started = Date.now();
  let requestTimer: ReturnType<typeof setTimeout> | undefined;
  let latest: EnvironmentSetup = {
    state: "unknown",
    message: "No environment setup status received before the readiness deadline",
  };
  let expired = false;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    deadlineTimer = setTimeout(() => {
      expired = true;
      resolve(undefined);
    }, timeoutMs);
  });

  try {
    while (!expired) {
      // Bound both the HTTP request and the wait, including a reader that
      // ignores its transport timeout. A late response cannot open the gate.
      const remaining = Math.max(1, timeoutMs - (Date.now() - started));
      const requestBudget = Math.min(requestTimeoutMs, remaining);
      let setup: EnvironmentSetup | undefined;
      try {
        setup = await Promise.race([
          read(requestBudget),
          new Promise<undefined>(resolve => { requestTimer = setTimeout(resolve, requestBudget); }),
          deadline,
        ]);
      } finally {
        clearTimeout(requestTimer);
      }
      if (expired) break;
      if (!setup) throw new Error(`Environment setup request did not complete within ${requestBudget} ms`);
      latest = setup;
      if (["ready", "failed", "disabled"].includes(setup.state)) return setup;
      await Promise.race([
        new Promise<void>((resolve) => { pollTimer = setTimeout(resolve, 5_000); }),
        deadline,
      ]);
    }
    return latest;
  } finally {
    clearTimeout(requestTimer);
    clearTimeout(deadlineTimer);
    clearTimeout(pollTimer);
  }
}
