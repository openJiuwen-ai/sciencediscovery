// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import type { ScientificArtifact } from "../api/types.js";

/** Case records are stored as artifacts, but they are not query objects.
 *  Prefer the remaining evidence so a mapped version is the default choice. */
export function historyQueryArtifacts(artifacts: readonly ScientificArtifact[]): ScientificArtifact[] {
  const evidence = artifacts.filter((artifact) =>
    !String(artifact.logicalName ?? artifact.name ?? "").startsWith("research-cases/"));
  return evidence.length > 0 ? evidence : [...artifacts];
}
