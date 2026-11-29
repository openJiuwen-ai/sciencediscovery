// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { RESEARCH_PACKAGE_MAX_METADATA_BYTES } from "@sciencediscovery/research-package";

/** Stable code: an export whose `records.json` is over the importer's metadata bound. */
export const RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE = "RESEARCH_PACKAGE_METADATA_TOO_LARGE";

const MIB = 1024 * 1024;
/** Rounded up, never down: the refusal fires for any size above the limit, so a
 *  rounded display must never read as the limit itself ("would be 64 MiB, over
 *  the 64 MiB limit") in the band just above it. */
const mebibytes = (bytes: number): string => `${Math.ceil(bytes / MIB)} MiB`;

/**
 * The refusal for a selection whose `records.json` the importer could not read (#1539 A1).
 *
 * The bound is the importer's own constant, not a second literal. `requestedFullTrajectory`
 * decides the sentence: only a `complete` export can ask for the trajectory, so telling a
 * `necessary` export — or a `complete` one with the box unchecked — to "export without the
 * full trajectory" would name a remedy the caller never had. The rest of the advice is the
 * same either way: narrow the selection until the entry fits underneath.
 *
 * An acknowledged over-cap export (`allowOverCap`) raises the archive cap only, so this
 * refusal has no acknowledgement that could bypass it.
 */
export function researchPackageMetadataRefusal(recordsBytes: number, requestedFullTrajectory: boolean,
  metadataMaxBytes: number = RESEARCH_PACKAGE_MAX_METADATA_BYTES): { status: 413; code: string; message: string } | undefined {
  if (recordsBytes <= metadataMaxBytes) return undefined;
  const size = mebibytes(recordsBytes);
  const limit = mebibytes(metadataMaxBytes);
  return {
    status: 413,
    code: RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE,
    message: requestedFullTrajectory
      ? `The full trajectory does not fit: records.json would be ${size}, over the ${limit} metadata limit the importer reads. Export without the full trajectory, or with a narrower selection.`
      : `This selection's records.json would be ${size}, over the ${limit} metadata limit the importer reads. Choose fewer sessions or a smaller export level, and try again.`,
  };
}
