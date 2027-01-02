// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  PACKAGED_L5_MODEL_CATALOG_POLL_INTERVAL_MS,
  PACKAGED_L5_MODEL_CATALOG_READY_MESSAGE,
  PACKAGED_L5_MODEL_CATALOG_READY_TIMEOUT_MS,
  PACKAGED_L5_MODEL_CATALOG_REQUEST_TIMEOUT_MS,
  waitForModelCatalogReady,
  type ModelCatalogResponse,
} from "../e2e/packaged-l5-timeouts.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function fakeResponse(
  status: number,
  body: unknown,
  onDispose?: () => void,
): ModelCatalogResponse {
  return {
    ok: () => status >= 200 && status < 300,
    status: () => status,
    json: async () => body,
    dispose: async () => {
      onDispose?.();
    },
  };
}

test("model catalog readiness keeps the existing 15s budget and 3s request bound", () => {
  assert.equal(PACKAGED_L5_MODEL_CATALOG_READY_TIMEOUT_MS, 15_000);
  assert.equal(PACKAGED_L5_MODEL_CATALOG_REQUEST_TIMEOUT_MS, 3_000);
  assert.equal(PACKAGED_L5_MODEL_CATALOG_READY_MESSAGE, "The authenticated model catalog must be ready");
  assert.ok(PACKAGED_L5_MODEL_CATALOG_POLL_INTERVAL_MS > 0);
  assert.ok(PACKAGED_L5_MODEL_CATALOG_POLL_INTERVAL_MS < PACKAGED_L5_MODEL_CATALOG_REQUEST_TIMEOUT_MS);
});

test("waitForModelCatalogReady retries a request timeout and returns an empty 200 catalog", async () => {
  let clock = 0;
  let calls = 0;
  let disposed = 0;
  const urls: string[] = [];
  const requestInits: Array<{ headers: Record<string, string>; timeout: number }> = [];
  const timeoutError = Object.assign(
    new Error("apiRequestContext.get: Timeout 3000ms exceeded."),
    { name: "TimeoutError" },
  );
  const result = await waitForModelCatalogReady({
    apiOrigin: "http://127.0.0.1:43210/",
    headers: { authorization: "Bearer packaged-token" },
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    timeoutMs: PACKAGED_L5_MODEL_CATALOG_READY_TIMEOUT_MS,
    requestTimeoutMs: PACKAGED_L5_MODEL_CATALOG_REQUEST_TIMEOUT_MS,
    pollIntervalMs: 100,
    request: async (url, init) => {
      urls.push(url);
      requestInits.push(init);
      calls += 1;
      if (calls === 1) throw timeoutError;
      return fakeResponse(200, [], () => { disposed += 1; });
    },
  });

  assert.deepEqual(result, { status: 200, catalog: [], attempts: 2 });
  assert.equal(calls, 2);
  assert.equal(disposed, 1);
  assert.deepEqual(urls, [
    "http://127.0.0.1:43210/api/models",
    "http://127.0.0.1:43210/api/models",
  ]);
  assert.deepEqual(requestInits[0], {
    headers: { authorization: "Bearer packaged-token" },
    timeout: 3_000,
  });
  assert.deepEqual(requestInits[1], {
    headers: { authorization: "Bearer packaged-token" },
    timeout: 3_000,
  });
  assert.equal(clock, 100);
});

test("waitForModelCatalogReady retries persistent timeouts inside the deadline and preserves the final timeout diagnostic", async () => {
  let clock = 0;
  const requestTimeouts: number[] = [];
  await assert.rejects(
    waitForModelCatalogReady({
      apiOrigin: "http://127.0.0.1:43210",
      headers: {},
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      timeoutMs: 1_000,
      requestTimeoutMs: 300,
      pollIntervalMs: 100,
      request: async (_url, init) => {
        requestTimeouts.push(init.timeout);
        clock += init.timeout;
        throw Object.assign(
          new Error(`apiRequestContext.get: Timeout ${init.timeout}ms exceeded.`),
          { name: "TimeoutError" },
        );
      },
    }),
    (error: Error) => {
      assert.match(error.message, /The authenticated model catalog must be ready/u);
      assert.match(error.message, /timed out after 1000ms after 3 attempt\(s\)/u);
      assert.match(
        error.message,
        /GET http:\/\/127\.0\.0\.1:43210\/api\/models timed out after 200ms: apiRequestContext\.get: Timeout 200ms exceeded\./u,
      );
      return true;
    },
  );

  assert.deepEqual(requestTimeouts, [300, 300, 200]);
  assert.equal(clock, 1_000);
});

test("waitForModelCatalogReady retries non-200 responses and preserves the final status diagnostic", async () => {
  let clock = 0;
  let calls = 0;
  let disposed = 0;
  await assert.rejects(
    waitForModelCatalogReady({
      apiOrigin: "http://127.0.0.1:43210/",
      headers: {},
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      timeoutMs: 200,
      pollIntervalMs: 100,
      request: async () => {
        calls += 1;
        return fakeResponse(503, null, () => { disposed += 1; });
      },
    }),
    (error: Error) => {
      assert.match(error.message, /The authenticated model catalog must be ready/u);
      assert.match(
        error.message,
        /GET http:\/\/127\.0\.0\.1:43210\/api\/models returned HTTP 503/u,
      );
      return true;
    },
  );
  assert.equal(calls, 2);
  assert.equal(disposed, 2);
  assert.equal(clock, 200);
});

test("waitForModelCatalogReady returns a nonempty catalog for the caller's empty-catalog assertion", async () => {
  let disposed = 0;
  const result = await waitForModelCatalogReady({
    apiOrigin: "http://127.0.0.1:43210",
    headers: { authorization: "Bearer packaged-token" },
    now: () => 0,
    sleep: async () => undefined,
    request: async () => fakeResponse(
      200,
      [{ id: "configured-model" }],
      () => { disposed += 1; },
    ),
  });

  assert.deepEqual(result, {
    status: 200,
    catalog: [{ id: "configured-model" }],
    attempts: 1,
  });
  assert.equal(disposed, 1);
});

test("waitForModelCatalogReady rethrows unexpected non-timeout errors without retrying", async () => {
  let calls = 0;
  let sleeps = 0;
  const failure = new Error("connect ECONNREFUSED 127.0.0.1:43210");
  await assert.rejects(
    waitForModelCatalogReady({
      apiOrigin: "http://127.0.0.1:43210",
      headers: {},
      now: () => 0,
      sleep: async () => { sleeps += 1; },
      request: async () => {
        calls += 1;
        throw failure;
      },
    }),
    (error: unknown) => {
      assert.equal(error, failure);
      return true;
    },
  );
  assert.equal(calls, 1);
  assert.equal(sleeps, 0);

  let disposed = 0;
  const parseFailure = new SyntaxError("Unexpected token in JSON");
  await assert.rejects(
    waitForModelCatalogReady({
      apiOrigin: "http://127.0.0.1:43210",
      headers: {},
      now: () => 0,
      sleep: async () => { sleeps += 1; },
      request: async () => ({
        ok: () => true,
        status: () => 200,
        json: async () => { throw parseFailure; },
        dispose: async () => { disposed += 1; },
      }),
    }),
    (error: unknown) => {
      assert.equal(error, parseFailure);
      return true;
    },
  );
  assert.equal(disposed, 1);
  assert.equal(sleeps, 0);
});

test("both Windows L5 model catalog readiness call sites use the shared helper and keep their assertions", () => {
  const sites = [
    "application/e2e/packaged-biomnibench-windows-test.spec.ts",
    "application/e2e/packaged-windows-real.ts",
  ];
  for (const site of sites) {
    const source = readFileSync(resolve(repoRoot, site), "utf8");
    assert.match(
      source,
      /import\s*\{[\s\S]*?\bwaitForModelCatalogReady\b[\s\S]*?\}\s*from\s*"\.\/packaged-l5-timeouts\.ts";/u,
      `${site} must import waitForModelCatalogReady`,
    );
    assert.equal(
      (source.match(/\bwaitForModelCatalogReady\(\{/gu) ?? []).length,
      1,
      `${site} must use the shared helper for its model catalog readiness poll`,
    );
    assert.match(
      source,
      /waitForModelCatalogReady\(\{[\s\S]*?apiOrigin:[\s\S]*?headers(?:\s*:|\s*,)[\s\S]*?request: \(url, init\) => win\.request\.get\(url, init\)[\s\S]*?timeoutMs: PACKAGED_L5_MODEL_CATALOG_READY_TIMEOUT_MS[\s\S]*?requestTimeoutMs: PACKAGED_L5_MODEL_CATALOG_REQUEST_TIMEOUT_MS/u,
      `${site} must poll /api/models through the helper within the 15s/3s bounds`,
    );
    assert.match(
      source,
      /expect\(\w+\.status,\s*PACKAGED_L5_MODEL_CATALOG_READY_MESSAGE\)\.toBe\(200\);/u,
      `${site} must keep the authenticated 200 assertion and readiness message`,
    );
    assert.match(
      source,
      /expect\(\w+\.catalog,\s*"The test must start with an empty model catalog"\)\.toEqual\(\[\]\);/u,
      `${site} must keep the empty-catalog assertion`,
    );
  }
});
