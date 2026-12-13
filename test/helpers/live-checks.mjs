// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

/** Independent checks each own their cleanup. Keep all outcomes even when an
 * earlier check fails; the caller still exits nonzero if any check failed.
 */
export async function runLiveChecks(checks, names, { record = (_outcomes) => {}, reportFailure = (_name, _error) => {} } = {}) {
  for (const name of names) {
    if (!Object.hasOwn(checks, name) || typeof checks[name] !== "function") throw new Error(`unknown check ${name}; known: ${Object.keys(checks).join(", ")}`);
  }
  const outcomes = [];
  record(outcomes);
  for (const name of names) {
    const result = { name, outcome: "FAIL" };
    outcomes.push(result);
    record(outcomes);
    try {
      await checks[name]();
      result.outcome = "PASS";
    } catch (error) {
      reportFailure(name, error);
    }
    record(outcomes);
  }
  return outcomes;
}
