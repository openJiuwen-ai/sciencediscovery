// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

test("a permission menu opened while the session record loads survives the landing flip (#3156)", async () => {
  // App imports CSS through unrelated artifact views. Keep the CSS loader,
  // classic-JSX React global, and browser globals out of the shared UT
  // process, exactly as the app render suite does.
  const { stdout } = await run(process.execPath, [
    "--import", "tsx",
    "--import", fileURLToPath(new URL("./support/css-preload.mjs", import.meta.url)),
    fileURLToPath(new URL("./support/landing-composer-stability-render.ts", import.meta.url)),
  ], {
    cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    timeout: 90_000,
  });
  assert.equal(stdout.trim(), "F-LANDING permission menu survives the landing flip");
});
