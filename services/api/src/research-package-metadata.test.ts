// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import { RESEARCH_PACKAGE_MAX_METADATA_BYTES } from "@sciencediscovery/research-package";
import { RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE, researchPackageMetadataRefusal } from "./research-package-metadata.js";

const MIB = 1024 * 1024;

test("a selection inside the importer's metadata bound is not refused", () => {
  assert.equal(researchPackageMetadataRefusal(0, true), undefined);
  assert.equal(researchPackageMetadataRefusal(RESEARCH_PACKAGE_MAX_METADATA_BYTES - 1, true), undefined);
  // The bound is inclusive: a package exactly at the limit is one the importer accepts.
  assert.equal(researchPackageMetadataRefusal(RESEARCH_PACKAGE_MAX_METADATA_BYTES, true), undefined);
});

test("the bound is the importer's own 64 MiB, not a second literal", () => {
  assert.equal(RESEARCH_PACKAGE_MAX_METADATA_BYTES, 64 * MIB);
  assert.equal(researchPackageMetadataRefusal(64 * MIB + 1, true)?.status, 413);
});

test("the displayed size is never the limit it just exceeded", () => {
  // The band a real selection hits first: one byte over. A rounded display used
  // to read "would be 64 MiB, over the 64 MiB metadata limit" - a refusal that
  // contradicts itself.
  for (const bytes of [64 * MIB + 1, 64 * MIB + MIB / 2, 64 * MIB + MIB - 1]) {
    const refusal = researchPackageMetadataRefusal(bytes, true);
    assert.ok(refusal);
    const shown = /would be (\d+) MiB/u.exec(refusal.message)?.[1];
    assert.ok(shown !== undefined, refusal.message);
    assert.ok(Number(shown) > 64, '"' + refusal.message + '" reads as the limit itself');
  }
});

test("an over-bound export is refused with a stable code that names the trajectory", () => {
  const refusal = researchPackageMetadataRefusal(700 * MIB, true);
  assert.ok(refusal);
  assert.equal(refusal.status, 413);
  assert.equal(refusal.code, RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE);
  assert.equal(refusal.code, "RESEARCH_PACKAGE_METADATA_TOO_LARGE");
  assert.match(refusal.message, /full trajectory/u);
  assert.match(refusal.message, /700 MiB/u);
  assert.match(refusal.message, /64 MiB/u);
  assert.match(refusal.message, /without the full trajectory/u);
});

test("an export that never asked for the trajectory is not told to drop it", () => {
  // A `necessary` export, or a `complete` one with the box unchecked: the
  // remedy has to be one the caller can actually follow.
  const refusal = researchPackageMetadataRefusal(700 * MIB, false);
  assert.ok(refusal);
  assert.equal(refusal.code, RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE);
  assert.doesNotMatch(refusal.message, /without the full trajectory/u);
  assert.match(refusal.message, /fewer sessions or a smaller export level/u);
  assert.match(refusal.message, /700 MiB/u);
});

test("an explicit smaller bound is refused on the same rule", () => {
  assert.equal(researchPackageMetadataRefusal(MIB, true, 2 * MIB), undefined);
  const refusal = researchPackageMetadataRefusal(3 * MIB, true, 2 * MIB);
  assert.equal(refusal?.code, RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE);
  assert.match(refusal.message, /2 MiB/u);
});
