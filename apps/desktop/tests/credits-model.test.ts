// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { CREDITS_PROVIDER_NAME, isCreditsModel, isCreditsProvider, isManagedCreditsBase } from "../src/auth/credits-model.js";

test("a renamed or duplicated credits provider is still recognized by its gateway URL", () => {
  assert.equal(isManagedCreditsBase("https://accounts.example.test/v1", "https://accounts.example.test"), true);
  assert.equal(isManagedCreditsBase("https://accounts.example.test/v1/", "https://accounts.example.test/"), true);
  assert.equal(isManagedCreditsBase("https://custom.example.test/v1", "https://accounts.example.test"), false);
  assert.equal(isManagedCreditsBase("https://accounts.example.test/v1", ""), false,
    "without a configured account service the URL must not match anything");
});

test("the first-launch provider name still identifies the credits provider", () => {
  assert.equal(isCreditsProvider({ name: CREDITS_PROVIDER_NAME, baseUrl: "https://custom.example.test/v1" }), true);
  assert.equal(isCreditsProvider({ name: "自定义网关", baseUrl: "https://custom.example.test/v1" }), false);
  assert.equal(isCreditsProvider(undefined), false);
});

// #2474: the model menu marks the credits model. A row's predicate must answer
// from the provider record *or* from the profile's own gateway URL, because a
// profile does not have to carry a providerId — that is the standalone row in
// the report, whose stored name has no provider half either.
const ACCOUNTS = "https://accounts.example.test";
const CREDITS_MODEL_BASE = `${ACCOUNTS}/v1`;
const CUSTOM_MODEL_BASE = "https://custom.example.test/v1";

test("a credits model is recognized by its provider record", () => {
  assert.equal(
    isCreditsModel({ baseUrl: CUSTOM_MODEL_BASE }, { name: CREDITS_PROVIDER_NAME, baseUrl: CUSTOM_MODEL_BASE }, ACCOUNTS),
    true,
    "the first-launch provider name is enough even when the profile itself points elsewhere",
  );
  // A provider renamed after the profile was written: the name no longer says
  // credits, so the gateway URL has to.
  assert.equal(
    isCreditsModel({ baseUrl: CUSTOM_MODEL_BASE }, { name: "我的账号模型", baseUrl: CREDITS_MODEL_BASE }, ACCOUNTS),
    true,
  );
});

test("a credits model is recognized by the profile's own baseUrl when no provider says so", () => {
  // A standalone profile carries no providerId — the row in the report, whose
  // stored name has no provider half either.
  assert.equal(isCreditsModel({ baseUrl: CREDITS_MODEL_BASE }, undefined, ACCOUNTS), true);
  assert.equal(isCreditsModel({ baseUrl: `${CREDITS_MODEL_BASE}/` }, undefined, ACCOUNTS), true,
    "a trailing slash is the same gateway");
  // A provider record that no longer exists resolves to no record at all —
  // the same `undefined` above — while a stale providerId that still resolves
  // to some other gateway must not hide the profile's own URL either.
  assert.equal(
    isCreditsModel({ baseUrl: CREDITS_MODEL_BASE }, { name: "我的自定义网关", baseUrl: CUSTOM_MODEL_BASE }, ACCOUNTS),
    true,
  );
});

test("another gateway's model is not a credits model", () => {
  assert.equal(isCreditsModel({ baseUrl: CUSTOM_MODEL_BASE }, undefined, ACCOUNTS), false);
  assert.equal(isCreditsModel({ baseUrl: CUSTOM_MODEL_BASE }, { name: "自定义网关", baseUrl: CUSTOM_MODEL_BASE }, ACCOUNTS), false);
  // With no account service configured there is no managed gateway to match, so
  // a build without one never badges a row.
  assert.equal(isCreditsModel({ baseUrl: CREDITS_MODEL_BASE }, undefined, ""), false);
  assert.equal(isCreditsModel({ baseUrl: CREDITS_MODEL_BASE }, undefined), false,
    "the default base is the build's own, which is empty under node:test");
});
