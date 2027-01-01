// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0

import assert from "node:assert/strict";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { ModelCallPolicyError, normalizeModelCallPolicy } from "./model-call-policy.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

test("#3170 an absent or empty policy adds nothing to the run", () => {
  assert.equal(normalizeModelCallPolicy(undefined), undefined);
  assert.equal(normalizeModelCallPolicy({}), undefined);
});

test("#3170 a well-formed policy keeps exactly the fields the caller set", () => {
  assert.deepEqual(normalizeModelCallPolicy({ disableAuxiliaryCalls: true }), { disableAuxiliaryCalls: true });
  assert.deepEqual(normalizeModelCallPolicy({ modelRequestRetries: 0 }), { modelRequestRetries: 0 });
  assert.deepEqual(normalizeModelCallPolicy({ disableAuxiliaryCalls: false, modelRequestRetries: 5 }),
    { disableAuxiliaryCalls: false, modelRequestRetries: 5 });
});

test("#3170 a malformed policy is refused rather than silently ignored", () => {
  const refused = (value: unknown, message: RegExp) => {
    assert.throws(() => normalizeModelCallPolicy(value), error => {
      assert.ok(error instanceof ModelCallPolicyError, `${JSON.stringify(value)} should be refused`);
      assert.match(error.message, message);
      return true;
    });
  };
  refused("none", /must be an object/);
  refused([], /must be an object/);
  refused(true, /must be an object/);
  refused({ disableAuxiliaryCalls: "yes" }, /disableAuxiliaryCalls must be a boolean/);
  refused({ modelRequestRetries: -1 }, /between 0 and 5/);
  refused({ modelRequestRetries: 6 }, /between 0 and 5/);
  refused({ modelRequestRetries: 1.5 }, /between 0 and 5/);
  refused({ modelRequestRetries: "2" }, /between 0 and 5/);
  refused({ disableAuxiliaryCall: true }, /Unknown modelCallPolicy field "disableAuxiliaryCall"/);
  refused({ maxRetries: 0 }, /Unknown modelCallPolicy field "maxRetries"/);
});
