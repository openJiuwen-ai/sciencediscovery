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

/**
 * Read a named declared Session Artifact through the packaged client API.
 *
 * Declared Artifacts can be produced in a subagent workspace, so they are not
 * guaranteed to appear in the main session workspace's `/files` listing. This
 * module deliberately has no Playwright or environment-variable dependency so
 * its selection and validation behavior can be unit-tested directly.
 */

export interface DeclaredArtifactOutputLike {
  artifact?: {
    id?: string;
    logicalName?: string;
    name?: string;
  } | null;
  version?: {
    createdAt?: string;
    id?: string;
    version?: number;
  } | null;
}

export interface DeclaredArtifactMatch {
  artifactName: string;
  createdAt: string;
  versionId: string;
  versionNumber: number;
}

export interface DeclaredArtifactContent extends DeclaredArtifactMatch {
  content: string;
}

export interface ReadDeclaredArtifactOptions {
  apiOrigin: string;
  artifactName: string;
  fetchImpl?: typeof fetch;
  headers: Record<string, string>;
  sessionId: string;
}

function artifactNames(output: DeclaredArtifactOutputLike): string[] {
  return [output.artifact?.name, output.artifact?.logicalName]
    .filter((name): name is string => typeof name === "string" && name.length > 0);
}

function matchesArtifactName(output: DeclaredArtifactOutputLike, artifactName: string): boolean {
  return artifactNames(output).some(name => name === artifactName || name.endsWith(`/${artifactName}`));
}

function createdAtMs(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

export function selectDeclaredArtifactVersion(
  outputs: unknown,
  artifactName: string,
): DeclaredArtifactMatch {
  if (!Array.isArray(outputs)) {
    throw new Error(`Declared artifact list for ${artifactName} was not an array`);
  }
  let selected: DeclaredArtifactMatch | undefined;
  for (const candidate of outputs as DeclaredArtifactOutputLike[]) {
    if (!candidate || typeof candidate !== "object" || !candidate.artifact || !candidate.version) continue;
    if (!matchesArtifactName(candidate, artifactName)) continue;
    const versionId = typeof candidate.version.id === "string" ? candidate.version.id : "";
    if (!versionId) continue;
    const versionNumber = typeof candidate.version.version === "number" && Number.isFinite(candidate.version.version)
      ? candidate.version.version
      : 0;
    const createdAt = typeof candidate.version.createdAt === "string" ? candidate.version.createdAt : "";
    const names = artifactNames(candidate);
    const match: DeclaredArtifactMatch = {
      artifactName: names.find(name => name === artifactName || name.endsWith(`/${artifactName}`)) ?? artifactName,
      createdAt,
      versionId,
      versionNumber,
    };
    if (!selected
      || match.versionNumber > selected.versionNumber
      || (match.versionNumber === selected.versionNumber
        && createdAtMs(match.createdAt) >= createdAtMs(selected.createdAt))) {
      selected = match;
    }
  }
  if (!selected) {
    throw new Error(`Declared artifact ${artifactName} was not found in the session artifact outputs`);
  }
  return selected;
}

export async function readDeclaredArtifact({
  apiOrigin,
  artifactName,
  fetchImpl = globalThis.fetch,
  headers,
  sessionId,
}: ReadDeclaredArtifactOptions): Promise<DeclaredArtifactContent> {
  if (typeof fetchImpl !== "function") {
    throw new Error("A fetch implementation is required to read declared artifacts");
  }
  const prefix = `${apiOrigin.replace(/\/+$/u, "")}/api/sessions/${encodeURIComponent(sessionId)}`;
  const outputsResponse = await fetchImpl(`${prefix}/artifact-outputs`, { headers });
  if (!outputsResponse.ok) {
    throw new Error(`Failed to list declared artifacts for session ${sessionId}: HTTP ${outputsResponse.status}`);
  }
  const outputs: unknown = await outputsResponse.json();
  const selected = selectDeclaredArtifactVersion(outputs, artifactName);
  const contentResponse = await fetchImpl(
    `${prefix}/artifact-versions/${encodeURIComponent(selected.versionId)}/content`,
    { headers },
  );
  if (!contentResponse.ok) {
    throw new Error(
      `Declared artifact ${artifactName} (version ${selected.versionId}) content request failed: HTTP ${contentResponse.status}`,
    );
  }
  const content = await contentResponse.text();
  if (!content.trim()) {
    throw new Error(`Declared artifact ${artifactName} (version ${selected.versionId}) content is empty`);
  }
  return { ...selected, content };
}
