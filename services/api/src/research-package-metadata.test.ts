// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";
import test from "node:test";
import { RESEARCH_PACKAGE_MAX_METADATA_BYTES } from "@sciencediscovery/research-package";
import { RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE, researchPackageMetadataRefusal } from "./research-package-metadata.js";

const MIB = 1024 * 1024;

test("a selection inside the importer's metadata bound is not refused", () => {
  assert.equal(researchPackageMetadataRefusal(0), undefined);
  assert.equal(researchPackageMetadataRefusal(RESEARCH_PACKAGE_MAX_METADATA_BYTES - 1), undefined);
  // The bound is inclusive: a package exactly at the limit is one the importer accepts.
  assert.equal(researchPackageMetadataRefusal(RESEARCH_PACKAGE_MAX_METADATA_BYTES), undefined);
});

test("the bound is the importer's own 64 MiB, not a second literal", () => {
  assert.equal(RESEARCH_PACKAGE_MAX_METADATA_BYTES, 64 * MIB);
  assert.equal(researchPackageMetadataRefusal(64 * MIB + 1)?.status, 413);
});

test("an over-bound export is refused with a stable code that names the trajectory", () => {
  const refusal = researchPackageMetadataRefusal(700 * MIB);
  assert.ok(refusal);
  assert.equal(refusal.status, 413);
  assert.equal(refusal.code, RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE);
  assert.equal(refusal.code, "RESEARCH_PACKAGE_METADATA_TOO_LARGE");
  // A refusal that does not name the cause reads as the app refusing its own feature.
  assert.match(refusal.message, /full trajectory/u);
  assert.match(refusal.message, /700 MiB/u);
  assert.match(refusal.message, /64 MiB/u);
  assert.match(refusal.message, /without the full trajectory/u);
});

test("an explicit smaller bound is refused on the same rule", () => {
  assert.equal(researchPackageMetadataRefusal(MIB, 2 * MIB), undefined);
  const refusal = researchPackageMetadataRefusal(3 * MIB, 2 * MIB);
  assert.equal(refusal?.code, RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE);
  assert.match(refusal!.message, /2 MiB/u);
});
