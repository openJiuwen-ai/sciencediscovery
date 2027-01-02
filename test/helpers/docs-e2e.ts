// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { expect, type Page } from "@playwright/test";
import { apiBaseUrl, authorizationHeader } from "../e2e-auth.js";

export interface SessionArtifact {
  id: string;
  logicalName?: string;
  name?: string;
  origin?: string;
  deletedAt?: string;
}

export interface SessionArtifactVersion {
  id: string;
  version: number;
  artifactId: string;
  executionRunIds?: string[];
  mediaType?: string;
  sourcePath?: string;
}

export interface SessionRecord {
  id: string;
  projectId: string;
  title: string;
  approvalMode?: string;
}

export interface CsvTable {
  header: string[];
  rows: string[][];
}

export async function apiJson<T>(
  page: Pick<Page, "request">,
  path: string,
  init: { data?: unknown; method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" } = {},
): Promise<T> {
  const response = await page.request.fetch(`${apiBaseUrl()}${path}`, {
    ...(init.data === undefined ? {} : { data: init.data as Record<string, unknown> }),
    headers: { ...authorizationHeader(), connection: "close" },
    method: init.method ?? "GET",
  });
  if (!response.ok()) {
    throw new Error(`${init.method ?? "GET"} ${path} -> ${response.status()}: ${await response.text()}`);
  }
  return response.json() as Promise<T>;
}

export async function uploadWorkspaceFile(
  page: Pick<Page, "request">,
  sessionId: string,
  name: string,
  content: string | Buffer,
  mimeType = "text/csv",
): Promise<void> {
  const response = await page.request.post(
    `${apiBaseUrl()}/api/sessions/${encodeURIComponent(sessionId)}/workspace/upload`,
    {
      headers: authorizationHeader(),
      multipart: {
        files: {
          name,
          mimeType,
          buffer: Buffer.isBuffer(content) ? content : Buffer.from(content),
        },
      },
    },
  );
  expect(response.status(), `upload ${name}`).toBe(201);
  const result = await response.json() as { errors?: unknown[]; uploaded?: Array<{ path: string }> };
  expect(result.errors ?? []).toEqual([]);
  expect(result.uploaded?.some((file) => file.path === name)).toBe(true);
}

export async function createProjectSession(
  page: Pick<Page, "request">,
  projectId: string,
  title: string,
  modelId?: string,
): Promise<SessionRecord> {
  return apiJson<SessionRecord>(
    page,
    `/api/projects/${encodeURIComponent(projectId)}/sessions`,
    { data: { title, ...(modelId ? { modelId } : {}) }, method: "POST" },
  );
}

export function patchSession<T = SessionRecord>(
  page: Pick<Page, "request">,
  sessionId: string,
  data: Record<string, unknown>,
): Promise<T> {
  return apiJson<T>(page, `/api/sessions/${encodeURIComponent(sessionId)}`, { data, method: "PATCH" });
}

export function parseCsv(text: string): CsvTable {
  const lines = text.replace(/^\uFEFF/u, "").split(/\r?\n/u).filter((line) => line.trim().length > 0);
  if (!lines.length) return { header: [], rows: [] };

  const parseLine = (line: string): string[] => {
    const cells: string[] = [];
    let cell = "";
    let quoted = false;
    for (let index = 0; index < line.length; index += 1) {
      const char = line[index]!;
      if (char === "\"") {
        if (quoted && line[index + 1] === "\"") {
          cell += "\"";
          index += 1;
        } else {
          quoted = !quoted;
        }
      } else if (char === "," && !quoted) {
        cells.push(cell);
        cell = "";
      } else {
        cell += char;
      }
    }
    cells.push(cell);
    return cells.map((value) => value.trim());
  };

  return { header: parseLine(lines[0]!), rows: lines.slice(1).map(parseLine) };
}

export async function sessionArtifacts(
  page: Pick<Page, "request">,
  sessionId: string,
): Promise<SessionArtifact[]> {
  const artifacts = await apiJson<SessionArtifact[]>(
    page,
    `/api/sessions/${encodeURIComponent(sessionId)}/artifacts`,
  );
  return artifacts.filter((artifact) => !artifact.deletedAt);
}

function artifactName(artifact: SessionArtifact): string {
  return artifact.logicalName ?? artifact.name ?? "";
}

export function findArtifact(
  artifacts: readonly SessionArtifact[],
  name: string,
): SessionArtifact | undefined {
  const matches = artifacts.filter((artifact) => {
    const logical = artifactName(artifact);
    return logical === name || logical.endsWith(`/${name}`);
  });
  return matches.find((artifact) => !artifactName(artifact).startsWith("subagents/")) ?? matches[0];
}

export async function waitForArtifact(
  page: Pick<Page, "request">,
  sessionId: string,
  name: string,
  timeout = 180_000,
): Promise<SessionArtifact> {
  let found: SessionArtifact | undefined;
  await expect.poll(async () => {
    found = findArtifact(await sessionArtifacts(page, sessionId), name);
    return found?.id;
  }, {
    message: `Artifact ${name} should be registered in Session ${sessionId}`,
    timeout,
    intervals: [500, 1_000, 2_000],
  }).toBeTruthy();
  return found!;
}

export async function artifactVersions(
  page: Pick<Page, "request">,
  sessionId: string,
  artifactId: string,
): Promise<SessionArtifactVersion[]> {
  const versions = await apiJson<SessionArtifactVersion[]>(
    page,
    `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/versions`,
  );
  return [...versions].sort((left, right) => right.version - left.version);
}

export async function fetchArtifactVersion(
  page: Pick<Page, "request">,
  sessionId: string,
  versionId: string,
): Promise<{ buffer: Buffer; text: string; contentType: string }> {
  const response = await page.request.get(
    `${apiBaseUrl()}/api/sessions/${encodeURIComponent(sessionId)}/artifact-versions/${encodeURIComponent(versionId)}/content`,
    { headers: authorizationHeader() },
  );
  if (!response.ok()) {
    throw new Error(`artifact version ${versionId} -> HTTP ${response.status()}: ${await response.text()}`);
  }
  const buffer = await response.body();
  return {
    buffer,
    text: buffer.toString("utf8"),
    contentType: response.headers()["content-type"] ?? "",
  };
}

export async function fetchArtifactByName(
  page: Pick<Page, "request">,
  sessionId: string,
  name: string,
  timeout = 180_000,
): Promise<{
  artifact: SessionArtifact;
  versions: SessionArtifactVersion[];
  version: SessionArtifactVersion;
  buffer: Buffer;
  text: string;
}> {
  const artifact = await waitForArtifact(page, sessionId, name, timeout);
  const versions = await artifactVersions(page, sessionId, artifact.id);
  expect(versions.length, `Artifact ${name} should have at least one version`).toBeGreaterThan(0);
  const version = versions[0]!;
  const content = await fetchArtifactVersion(page, sessionId, version.id);
  return { artifact, versions, version, buffer: content.buffer, text: content.text };
}

export async function sessionTrajectory(
  page: Pick<Page, "request">,
  sessionId: string,
): Promise<{ index: any; entries: any[] }> {
  const index = await apiJson<any>(
    page,
    `/api/sessions/${encodeURIComponent(sessionId)}/trajectory`,
  );
  const entries = [
    ...(Array.isArray(index.entries) ? index.entries : []),
    ...(Array.isArray(index.untimedEntries) ? index.untimedEntries : []),
    ...(Array.isArray(index.historicalEntries) ? index.historicalEntries : []),
  ];
  return { index, entries };
}

export async function trajectoryContains(
  page: Page,
  sessionId: string,
  marker: string | RegExp,
): Promise<boolean> {
  const pattern = typeof marker === "string" ? new RegExp(marker, "iu") : marker;
  const { index, entries } = await sessionTrajectory(page, sessionId);
  if (pattern.test(JSON.stringify(index))) return true;
  const recent = entries
    .filter((entry) => entry?.kind === "tool" || entry?.kind === "mcp")
    .slice(-80);
  for (const entry of recent) {
    if (typeof entry?.id !== "string") continue;
    const detail = await apiJson<any>(
      page,
      `/api/sessions/${encodeURIComponent(sessionId)}/trajectory/detail?id=${encodeURIComponent(entry.id)}`,
    );
    if (pattern.test(JSON.stringify(detail?.value ?? detail))) return true;
  }
  return false;
}

export interface McpInvocationSummary {
  errorCode?: string;
  id?: string;
  resultCount?: number;
  sourceId?: string;
  status?: string;
  toolId?: string;
}

/**
 * The Session's MCP audit trail. A trajectory index entry only labels an MCP
 * call with its tool id, so this record is what proves which source ran.
 */
export async function sessionMcpInvocations(
  page: Pick<Page, "request">,
  sessionId: string,
): Promise<McpInvocationSummary[]> {
  return apiJson<McpInvocationSummary[]>(
    page,
    `/api/sessions/${encodeURIComponent(sessionId)}/mcp/invocations`,
  );
}

/** Sources with at least one succeeded invocation in the Session's audit trail. */
export function succeededMcpSources(invocations: readonly McpInvocationSummary[]): string[] {
  return [...new Set(
    invocations
      .filter((invocation) => invocation.status === "succeeded" && invocation.sourceId)
      .map((invocation) => invocation.sourceId!),
  )];
}

const DOI_PATTERN = /10\.\d{4,9}\/[^\s)\]|,;"'<>`]+/giu;
const URL_PATTERN = /https?:\/\/[^\s)\]|,;"'<>`]+/giu;
const PMID_PATTERN = /\bPMID\s*[:#]?\s*\d{4,9}\b/giu;
const PMCID_PATTERN = /\bPMC\d{6,9}\b/giu;
const NUMERIC_PATTERN = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u;

/**
 * Canonical identities of the references a text cites. One paper named by its
 * DOI and by a DOI link, or by a PMID and a PubMed link, counts once.
 */
export function distinctReferenceIds(text: string): string[] {
  const ids = new Set<string>();
  const addDoi = (value: string): void => {
    const doi = value.replace(/[.,;:)\]]+$/u, "").toLowerCase();
    if (doi.length > 3) ids.add(`doi:${doi}`);
  };

  for (const match of text.match(DOI_PATTERN) ?? []) addDoi(match);
  for (const match of text.match(PMID_PATTERN) ?? []) ids.add(`pmid:${match.match(/\d{4,9}/u)![0]}`);
  for (const match of text.match(PMCID_PATTERN) ?? []) ids.add(`pmc:${match.toUpperCase()}`);

  for (const raw of text.match(URL_PATTERN) ?? []) {
    const url = raw.replace(/[.,;:)\]]+$/u, "");
    let host: string;
    let path: string;
    try {
      const parsed = new URL(url);
      host = parsed.hostname.toLowerCase();
      path = decodeURIComponent(parsed.pathname);
    } catch {
      ids.add(`url:${url.toLowerCase()}`);
      continue;
    }
    const doiPath = path.match(/^\/(10\.\d{4,9}\/.+)$/u);
    if (host.endsWith("doi.org") && doiPath) {
      addDoi(doiPath[1]!);
      continue;
    }
    const pmidPath = path.match(/(?:^|\/)(\d{4,9})\/?$/u);
    if (host.includes("pubmed.ncbi.nlm.nih.gov") && pmidPath) {
      ids.add(`pmid:${pmidPath[1]}`);
      continue;
    }
    const pmcidPath = path.match(/(PMC\d{6,9})/iu);
    if ((host.includes("ncbi.nlm.nih.gov") || host.includes("europepmc.org")) && pmcidPath) {
      ids.add(`pmc:${pmcidPath[1]!.toUpperCase()}`);
      continue;
    }
    const europePmid = path.match(/\/MED\/(\d{4,9})/u);
    if (host.includes("europepmc.org") && europePmid) {
      ids.add(`pmid:${europePmid[1]}`);
      continue;
    }
    ids.add(`url:${`${host}${path}`.toLowerCase().replace(/\/+$/u, "")}`);
  }

  return [...ids];
}

/** A cell holds a finite number when it parses as one; an empty cell does not. */
export function isNumericCell(value: string | undefined): boolean {
  const cell = (value ?? "").trim();
  return NUMERIC_PATTERN.test(cell) && Number.isFinite(Number(cell));
}

export function groupStatsFromCsv(
  csv: string,
  groupColumn: string,
  valueColumn: string,
): Array<{ group: string; n: number; mean: number; std: number }> {
  const table = parseCsv(csv);
  const groupIndex = table.header.findIndex((column) => column === groupColumn);
  const valueIndex = table.header.findIndex((column) => column === valueColumn);
  if (groupIndex < 0 || valueIndex < 0) {
    throw new Error(`CSV must contain columns ${groupColumn} and ${valueColumn}`);
  }
  const grouped = new Map<string, number[]>();
  for (const row of table.rows) {
    const group = row[groupIndex];
    const value = Number(row[valueIndex]);
    if (!group || !Number.isFinite(value)) continue;
    const values = grouped.get(group) ?? [];
    values.push(value);
    grouped.set(group, values);
  }
  return [...grouped].map(([group, values]) => {
    const mean = values.reduce((total, value) => total + value, 0) / values.length;
    const variance = values.length > 1
      ? values.reduce((total, value) => total + (value - mean) ** 2, 0) / (values.length - 1)
      : 0;
    return { group, n: values.length, mean, std: Math.sqrt(variance) };
  });
}

export function assertPng(buffer: Buffer, label: string): void {
  expect(buffer.length, `${label} should not be empty`).toBeGreaterThan(1_000);
  expect(
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    `${label} should be a PNG`,
  ).toBe(true);
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function drawNormal(rand: () => number): number {
  const u = Math.max(rand(), 1e-12);
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** Deterministic DA-14-1-shaped fixture: 3,948 patients, 38 immune scores, four latent groups. */
export function generateImmuneScoresCsv(): {
  csv: string;
  features: string[];
  plantedGroups: Map<string, string>;
} {
  const patientCount = 3_948;
  const featureCount = 38;
  const groupCount = 4;
  const rand = mulberry32(20261222);
  const features = Array.from(
    { length: featureCount },
    (_, index) => `immune_feature_${String(index + 1).padStart(2, "0")}`,
  );
  const plantedGroups = new Map(
    features.map((feature, index) => [feature, `G${(index % groupCount) + 1}`]),
  );
  const lines = [`subject_id,cohort,${features.join(",")}`];
  const loading = 0.9;
  const residual = Math.sqrt(1 - loading ** 2);

  for (let patient = 0; patient < patientCount; patient += 1) {
    const latent = Array.from({ length: groupCount }, () => drawNormal(rand));
    const cohort = rand() < 0.5 ? "cohort_A" : "cohort_B";
    const scores = features.map((_, index) => {
      const group = index % groupCount;
      const value = 50 + 10 * (loading * latent[group]! + residual * drawNormal(rand));
      return value.toFixed(3);
    });
    lines.push(`P${String(patient + 1).padStart(5, "0")},${cohort},${scores.join(",")}`);
  }

  return { csv: `${lines.join("\n")}\n`, features, plantedGroups };
}

/** Adjusted Rand Index between a model's feature clusters and the planted truth. */
export function adjustedRandIndex(
  assignments: Map<string, string>,
  truth: Map<string, string>,
): number {
  const keys = [...truth.keys()].filter((key) => assignments.has(key));
  const n = keys.length;
  if (n < 2) return 0;

  const truthTotals = new Map<string, number>();
  const assignedTotals = new Map<string, number>();
  const pairs = new Map<string, number>();
  for (const key of keys) {
    const truthLabel = truth.get(key)!;
    const assignedLabel = assignments.get(key)!;
    truthTotals.set(truthLabel, (truthTotals.get(truthLabel) ?? 0) + 1);
    assignedTotals.set(assignedLabel, (assignedTotals.get(assignedLabel) ?? 0) + 1);
    const pairKey = `${truthLabel}\u0000${assignedLabel}`;
    pairs.set(pairKey, (pairs.get(pairKey) ?? 0) + 1);
  }

  const choose2 = (value: number) => (value * (value - 1)) / 2;
  const sumPairs = [...pairs.values()].reduce((total, value) => total + choose2(value), 0);
  const sumTruth = [...truthTotals.values()].reduce((total, value) => total + choose2(value), 0);
  const sumAssigned = [...assignedTotals.values()].reduce((total, value) => total + choose2(value), 0);
  const expected = (sumTruth * sumAssigned) / choose2(n);
  const maximum = 0.5 * (sumTruth + sumAssigned);
  return maximum === expected ? 1 : (sumPairs - expected) / (maximum - expected);
}
