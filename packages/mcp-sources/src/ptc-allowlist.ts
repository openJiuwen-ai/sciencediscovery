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

import type { McpToolManifest } from "@sciencediscovery/schema";

import type { McpSourceRegistry } from "./registry.js";

/** Canonical key used by the static PTC read-only allowlist. */
export function ptcToolKey(sourceId: string, toolId: string): string {
  return `${sourceId}:${toolId}`;
}

/**
 * Manually reviewed built-in read-only `sourceId:toolId` pairs permitted for
 * Programmatic Tool Calling (PTC) in v1.
 *
 * Explicitly excludes every `artifact-plan` / download-preparation tool and all
 * custom MCP connectors. Runtime admission additionally requires
 * `tool.readOnly === true` (fail-closed).
 */
export const PTC_READ_ONLY_ALLOWLIST: ReadonlySet<string> = new Set([
  // arXiv
  "arxiv:get_paper",
  "arxiv:search",
  // PubMed
  "pubmed:search",
  // Europe PMC
  "europe-pmc:search",
  // bioRxiv
  "biorxiv:lookup_doi",
  "biorxiv:search_preprints",
  // medRxiv
  "medrxiv:lookup_doi",
  "medrxiv:search_preprints",
  // PDB
  "pdb:lookup_structure",
  "pdb:search_structures",
  // Ensembl
  "ensembl:lookup_gene",
  "ensembl:lookup_transcript",
  "ensembl:overlap_region",
  "ensembl:variant_consequence",
  // Reactome
  "reactome:enrichment",
  "reactome:lookup_pathway",
  "reactome:search_pathways",
  // ClinVar
  "clinvar:get_assertions",
  "clinvar:lookup_accession",
  "clinvar:search_variants",
  // ChEMBL
  "chembl:search_activities",
  "chembl:search_molecules",
  "chembl:search_targets",
  "chembl:similarity_search",
  // GEO
  "geo:list_files",
  "geo:lookup_accession",
  "geo:search_studies",
  // UniProt
  "uniprot:lookup",
  "uniprot:search",
  // LLM Wiki
  "llm-wiki:get_page",
  "llm-wiki:get_pages",
  "llm-wiki:search",
]);

/**
 * Fail-closed check for whether a single MCP tool may be exposed/invoked
 * through the governed PTC bridge.
 */
export function isPtcToolAllowed(
  sourceId: string,
  tool: Pick<McpToolManifest, "id" | "kind" | "permission" | "readOnly">,
): boolean {
  return PTC_READ_ONLY_ALLOWLIST.has(ptcToolKey(sourceId, tool.id))
    && tool.readOnly === true
    && tool.kind !== "artifact-plan"
    && tool.permission.action === "connector";
}

export interface PtcAllowedToolEntry {
  description: string;
  displayName: string;
  inputSchema: Record<string, unknown>;
  sourceId: string;
  toolId: string;
}

/**
 * List every PTC-eligible tool currently registered for the given enabled
 * source IDs, in deterministic source/tool order.
 */
export function listPtcAllowedTools(
  registry: McpSourceRegistry,
  enabledSourceIds: readonly string[],
): PtcAllowedToolEntry[] {
  const enabled = new Set(enabledSourceIds);
  const entries: PtcAllowedToolEntry[] = [];
  for (const adapter of registry.list()) {
    const sourceId = adapter.manifest.id;
    if (!enabled.has(sourceId)) continue;
    for (const tool of Object.values(adapter.manifest.tools)) {
      if (!isPtcToolAllowed(sourceId, tool)) continue;
      entries.push({
        description: tool.description,
        displayName: `${adapter.manifest.displayName}: ${tool.displayName}`,
        inputSchema: structuredClone(tool.inputSchema),
        sourceId,
        toolId: tool.id,
      });
    }
  }
  entries.sort((left, right) =>
    left.sourceId.localeCompare(right.sourceId) || left.toolId.localeCompare(right.toolId));
  return entries;
}
