// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/** One stylesheet, as the browser receives it. */
function stylesheet(name: string): string {
  return readFileSync(new URL(`../src/styles/${name}`, import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "");
}

test("the settings surface has exactly three declared type sizes", () => {
  // #1642: the owner chose three sizes — 15 / 13 / 11 — with page headers held
  // to the same scale, separated by weight and colour instead of another step.
  const tokens = stylesheet("tokens.css");
  const size = (name: string) => {
    const match = new RegExp(`--${name}:\\s*([0-9.]+)px`).exec(tokens);
    assert.ok(match, `--${name} is declared`);
    return Number(match![1]);
  };
  const sizes = [size("settings-font-heading"), size("settings-font-body"), size("settings-font-meta")];
  assert.deepEqual(sizes, [15, 13, 11], "the scale is heading 15, body 13, meta 11");
  assert.equal(new Set(sizes).size, 3, "three sizes, not fewer");

  const lines = [size("settings-line-heading"), size("settings-line-body"), size("settings-line-meta")];
  assert.deepEqual(lines, [20, 18, 16], "each size carries its own line height");
  lines.forEach((line, index) => {
    assert.ok(line / sizes[index]! >= 1.3, `line height for size ${sizes[index]} keeps the text open`);
  });
});
