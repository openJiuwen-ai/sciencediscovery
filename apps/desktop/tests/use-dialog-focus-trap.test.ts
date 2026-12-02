// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { DIALOG_FOCUSABLE, useDialogFocusTrap } from "../src/views/use-dialog-focus-trap.js";

function source(path: string): string {
  return readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
}

test("the focus trap is one hook, and the dialogs that had their own now use it", () => {
  // #1745 slice A: four dialogs each grew a version of this before the hook
  // existed. The two converted here must call it, and the hook must still be
  // the single place the behaviour lives.
  assert.equal(typeof useDialogFocusTrap, "function", "the hook is exported");
  assert.match(DIALOG_FOCUSABLE, /button/u, "and carries the control selector the dialogs share");

  for (const path of ["views/settings/McpModal.tsx", "views/settings/SettingsModal.tsx"]) {
    const text = source(path);
    assert.match(text, /useDialogFocusTrap\(/u, `${path} uses the shared trap`);
    assert.doesNotMatch(text, /addEventListener\("keydown", trap\)/u, `${path} no longer keeps its own trap`);
  }
});
