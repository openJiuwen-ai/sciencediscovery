// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/** A desktop source file, as it ships. */
function source(path: string): string {
  return readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
}

test("the three cleaned dialogs no longer draw the function chip", () => {
  // #1712: each of these repeated the dialog's own title in a blue pill. The
  // chip is fine where it names a context (host, provider, section); these three
  // named the action instead, so the line is gone.
  for (const path of [
    "views/MemoryCardDialog.tsx",
    "feedback/FeedbackDialog.tsx",
    "views/evolve/EvolveRuntimeDialog.tsx",
  ]) {
    assert.doesNotMatch(source(path), /modal-eyebrow/u, `${path} no longer draws the chip`);
  }
});

test("the chip itself survives for the dialogs that name a context", () => {
  // The sweep must not delete the mechanism: ConfirmDialog still renders an
  // eyebrow when one is given, and the memory card keeps its type chips.
  const confirm = source("views/ConfirmDialog.tsx");
  assert.match(confirm, /eyebrow === "" \? null : <span className="modal-eyebrow">/u,
    "a context confirmation still wears the chip");

  const memory = source("views/MemoryCardDialog.tsx");
  assert.match(memory, /memory-kind-chip/u, "the type chips are untouched");
});
