// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { CREDITS_PROVIDER_NAME, isCreditsProvider, isManagedCreditsBase } from "../src/auth/credits-model.js";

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
