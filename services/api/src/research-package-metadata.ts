// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { RESEARCH_PACKAGE_MAX_METADATA_BYTES } from "@sciencediscovery/research-package";

/** Stable code: an export whose `records.json` is over the importer's metadata bound. */
export const RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE = "RESEARCH_PACKAGE_METADATA_TOO_LARGE";

const MIB = 1024 * 1024;
const mebibytes = (bytes: number): string => `${Math.round(bytes / MIB)} MiB`;

/**
 * The refusal for a selection whose `records.json` the importer could not read (#1539 A1).
 *
 * The bound is the importer's own constant, not a second literal, and the trajectory is
 * named as the cause because it is what takes the entry over: the same export without it
 * is the way back under. An acknowledged over-cap export (`allowOverCap`) raises the
 * archive cap only, so this refusal has no acknowledgement that could bypass it.
 */
export function researchPackageMetadataRefusal(recordsBytes: number,
  metadataMaxBytes: number = RESEARCH_PACKAGE_MAX_METADATA_BYTES): { status: 413; code: string; message: string } | undefined {
  if (recordsBytes <= metadataMaxBytes) return undefined;
  return {
    status: 413,
    code: RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE,
    message: `The full trajectory does not fit: records.json would be ${mebibytes(recordsBytes)}, over the ${mebibytes(metadataMaxBytes)} metadata limit the importer reads. Export without the full trajectory, or with a narrower selection.`,
  };
}
