// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { devicePlatformFor } from "../src/auth/account.js";

test("process.platform maps onto the account service's three platform names", () => {
  // #1697: the device list is built from this name. A macOS build must say
  // macos; anything the service does not name is sent as nothing, so the service
  // keeps what it derives instead of being told something wrong.
  assert.equal(devicePlatformFor("darwin"), "macos");
  assert.equal(devicePlatformFor("win32"), "windows");
  assert.equal(devicePlatformFor("linux"), "linux");
  for (const other of ["freebsd", "aix", "", undefined]) {
    assert.equal(devicePlatformFor(other), undefined, `${String(other)} is not given a name`);
  }
});
