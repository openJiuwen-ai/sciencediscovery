// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

export interface ArtifactPublicationFailure {
  code: "ARTIFACT_CITATION_REQUIRED" | "ARTIFACT_CITATION_UNRESOLVED" | "ARTIFACT_UPLOAD_REDECLARED" | "ARTIFACT_EVALUATION_INVALID";
  message: string;
  guidance: string;
  missingAliases?: string[];
  retryable: true;
}

/** Expected publication precondition failure, preserved by single and batch tools. */
export class ArtifactPublicationError extends Error {
  constructor(readonly failure: ArtifactPublicationFailure) {
    super(failure.message);
    this.name = "ArtifactPublicationError";
  }
}
