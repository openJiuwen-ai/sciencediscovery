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

import { createMcpSourceRegistry, type McpSourceRegistry } from "./registry.js";
import { uniprotMcpSource } from "./uniprot.js";
import { createPublicBiomedSources } from "./public-biomed.js";
import { createLlmWikiSource } from "./llm-wiki.js";
import { createStevinSource } from "./stevin.js";

export function createBuiltinMcpSourceRegistry(options: { exclude?: readonly string[] } = {}): McpSourceRegistry {
  const registry = createMcpSourceRegistry();
  if (!options.exclude?.includes("uniprot")) registry.register(uniprotMcpSource);
  try {
    registry.register(createLlmWikiSource());
  } catch {
    // An optional connector must not become a registry single point of failure.
  }
  try {
    registry.register(createStevinSource());
  } catch {
    // As above: an invalid Stevin address leaves only Stevin out.
  }
  for (const source of createPublicBiomedSources()) registry.register(source);
  return registry;
}
