// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  FIRST_RUN_MODEL_PROBE_MAX_ATTEMPTS,
  FIRST_RUN_MODEL_PROBE_RETRY_DELAY_MS,
  isTransientFirstRunModelProbeVerdict,
  shouldRetryFirstRunModelProbe,
  type FirstRunModelProbeVerdict,
} from "../e2e/first-run-model-probe.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

test("first-run model probe keeps the existing 6-attempt and 5s retry bounds", () => {
  assert.equal(FIRST_RUN_MODEL_PROBE_MAX_ATTEMPTS, 6);
  assert.equal(FIRST_RUN_MODEL_PROBE_RETRY_DELAY_MS, 5_000);
});

test("first-run model probe treats rate_limited HTTP 429 as transient and retryable", () => {
  for (const verdict of [
    { ok: false, category: "rate_limited", providerStatus: 429 },
    { category: "rate_limited", providerStatus: "429" },
  ]) {
    assert.equal(
      isTransientFirstRunModelProbeVerdict(verdict),
      true,
      `${verdict.category} (${String(verdict.providerStatus)}) must be retryable`,
    );
    assert.equal(shouldRetryFirstRunModelProbe(verdict, 0), true);
    assert.equal(shouldRetryFirstRunModelProbe(verdict, 4), true);
  }
});

test("first-run model probe keeps the existing transient provider_error, network and timeout retries", () => {
  for (const status of [429, 502, 503, 504]) {
    assert.equal(
      isTransientFirstRunModelProbeVerdict({ category: "provider_error", providerStatus: status }),
      true,
      `provider_error HTTP ${status} must remain retryable`,
    );
  }
  assert.equal(isTransientFirstRunModelProbeVerdict({ category: "network" }), true);
  assert.equal(isTransientFirstRunModelProbeVerdict({ category: "timeout" }), true);
});

test("first-run model probe still terminates on non-retryable classifications", () => {
  for (const verdict of [
    { category: "authorization", providerStatus: 401 },
    { category: "authorization", providerStatus: 403 },
    { category: "not_found", providerStatus: 404 },
    { category: "rate_limited" },
    { category: "rate_limited", providerStatus: 400 },
    { category: "provider_error", providerStatus: 400 },
    { category: "provider_error", providerStatus: 500 },
    { category: "invalid_response" },
    { category: "missing_token" },
    { category: "provider_error" },
  ]) {
    assert.equal(
      isTransientFirstRunModelProbeVerdict(verdict),
      false,
      `${verdict.category} (${String(verdict.providerStatus)}) must not be retried`,
    );
    assert.equal(shouldRetryFirstRunModelProbe(verdict, 0), false);
  }
});

test("first-run model probe stops retrying after six attempts and never retries a successful verdict", () => {
  const rateLimited = { ok: false, category: "rate_limited", providerStatus: 429 };
  for (let attempt = 0; attempt < FIRST_RUN_MODEL_PROBE_MAX_ATTEMPTS - 1; attempt += 1) {
    assert.equal(shouldRetryFirstRunModelProbe(rateLimited, attempt), true, `attempt ${attempt} should retry`);
  }
  assert.equal(
    shouldRetryFirstRunModelProbe(rateLimited, FIRST_RUN_MODEL_PROBE_MAX_ATTEMPTS - 1),
    false,
    "the sixth attempt must be terminal",
  );
  assert.equal(shouldRetryFirstRunModelProbe({ ok: true, category: "ok" }, 0), false);
  assert.equal(shouldRetryFirstRunModelProbe({ ok: true, category: "network" }, 0), false);
  assert.equal(shouldRetryFirstRunModelProbe(rateLimited, -1), false);
  assert.equal(shouldRetryFirstRunModelProbe(rateLimited, 1.5), false);
});

test("first-run model probe retries a transient 429 once, then succeeds, and a persistent 429 exhausts six attempts", () => {
  function simulate(verdictAt: (attempt: number) => FirstRunModelProbeVerdict): {
    attempts: number;
    sleeps: number;
  } {
    let attempts = 0;
    let sleeps = 0;
    for (let attempt = 0; attempt < FIRST_RUN_MODEL_PROBE_MAX_ATTEMPTS; attempt += 1) {
      attempts += 1;
      const verdict = verdictAt(attempt);
      if (verdict.ok) break;
      if (!shouldRetryFirstRunModelProbe(verdict, attempt)) break;
      sleeps += 1;
    }
    return { attempts, sleeps };
  }

  assert.deepEqual(
    simulate((attempt) => attempt === 0
      ? { ok: false, category: "rate_limited", providerStatus: 429 }
      : { ok: true, category: "ok" }),
    { attempts: 2, sleeps: 1 },
  );
  assert.deepEqual(
    simulate(() => ({ ok: false, category: "rate_limited", providerStatus: 429 })),
    { attempts: 6, sleeps: 5 },
  );
  assert.deepEqual(
    simulate(() => ({ ok: false, category: "authorization", providerStatus: 401 })),
    { attempts: 1, sleeps: 0 },
  );
});

test("support.ts uses the shared first-run probe retry helper and bounds", () => {
  const source = readFileSync(resolve(repoRoot, "application/e2e/support.ts"), "utf8");
  assert.match(
    source,
    /import\s*\{[\s\S]*?\bshouldRetryFirstRunModelProbe\b[\s\S]*?\}\s*from\s*"\.\/first-run-model-probe\.ts";/u,
    "support.ts must import the extracted first-run retry helper",
  );
  assert.match(
    source,
    /attempt\s*<\s*FIRST_RUN_MODEL_PROBE_MAX_ATTEMPTS/u,
    "support.ts must use the shared maximum attempt bound",
  );
  assert.match(
    source,
    /win\.waitForTimeout\(FIRST_RUN_MODEL_PROBE_RETRY_DELAY_MS\)/u,
    "support.ts must use the shared retry delay",
  );
  assert.match(
    source,
    /shouldRetryFirstRunModelProbe\(verdict,\s*attempt\)/u,
    "support.ts must use the shared transient retry predicate",
  );
});
