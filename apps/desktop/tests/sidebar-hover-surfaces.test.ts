// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/** One stylesheet, as the browser receives it. */
function stylesheet(name: string): string {
  return readFileSync(new URL(`../src/styles/${name}`, import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "");
}

/** Every top-level and nested rule body whose selector list contains one of `selectors`. */
function bodies(css: string, selectors: string[]): string[] {
  const out: string[] = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const group = match[1].split(",").map((part) => part.trim());
    if (group.some((selector) => selectors.includes(selector))) out.push(match[2]);
  }
  return out;
}

test("the sidebar's action strip and its buttons paint no fill of their own", () => {
  // #1709: `background: inherit` on the strip repainted an active row's own tint
  // a second time, and each button then added a hover fill of its own, so the
  // controls read as a darker plate than the row they sit on.
  const design = stylesheet("design.css");
  const shell = stylesheet("shell.css");

  const strip = bodies(design, [".side-row.side-project .side-actions", ".side-row.side-sub .side-actions"]);
  assert.ok(strip.length > 0, "the strip rule exists");
  for (const body of strip) {
    assert.doesNotMatch(body, /background:\s*inherit/u, "the strip does not inherit the row's fill");
  }
  assert.ok(strip.some((body) => /background:\s*transparent/u.test(body)), "and paints nothing at all");

  const hover = [
    ...bodies(design, [".side-mini-button:hover"]),
    ...bodies(shell, [".side-mini-button:hover"]),
  ];
  assert.ok(hover.length >= 2, "both sheets carry the hover rule");
  for (const body of hover) {
    assert.doesNotMatch(body, /background/u, "a hovered button changes colour, not fill");
  }

  // The `+` had its own higher-specificity hover rule; it must not reintroduce a fill.
  const addHover = [...bodies(design, [".side-mini-button:hover.is-add"]), ...bodies(shell, [".side-mini-button:hover.is-add"])];
  for (const body of addHover) {
    assert.doesNotMatch(body, /background/u, "nor does the project row's add control");
  }

  // The row's own fills are the only ones left, and they are untouched.
  const row = bodies(shell, [".side-row:hover", ".side-row.is-active"]);
  assert.ok(row.some((body) => /background/u.test(body)), "the row still paints its own hover/active fill");
});
