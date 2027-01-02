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

import { createHash } from "node:crypto";

import type {
  DisabledMcpSource,
  McpCatalog,
  McpCatalogTool,
  McpSourceManifest,
  McpSourceStatus,
  ResolvedProxy,
} from "@sciencediscovery/schema";
import type { McpSourceRegistry } from "@sciencediscovery/mcp-sources";

import type { McpTransportClient } from "./transport.js";
import { SourceOutages, sourceOutages } from "./source-outage.js";

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function schemaHash(schema: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalJson(schema)).digest("hex");
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** Conservative compatibility check: locally advertised calls must satisfy the remote tool contract. */
export function inputSchemasCompatible(
  local: Record<string, unknown>,
  remote: Record<string, unknown>,
): boolean {
  if (local.type && remote.type && local.type !== remote.type) return false;
  const localProperties = local.properties;
  const remoteProperties = remote.properties;
  if (!localProperties || !remoteProperties || typeof localProperties !== "object" || typeof remoteProperties !== "object"
    || Array.isArray(localProperties) || Array.isArray(remoteProperties)) {
    return schemaHash(local) === schemaHash(remote);
  }
  const localNames = new Set(Object.keys(localProperties));
  const remoteNames = new Set(Object.keys(remoteProperties));
  const remoteAllowsExtra = remote.additionalProperties !== false;
  if (!remoteAllowsExtra && [...localNames].some((name) => !remoteNames.has(name))) return false;
  const localRequired = new Set(stringArray(local.required));
  if (stringArray(remote.required).some((name) => !localRequired.has(name))) return false;
  return true;
}

/** What an app-supplied readiness probe can say about a ready source. */
export interface SourceReadinessOverride {
  error?: string;
  /** `waiting` means the service the source needs has not been started yet;
   *  it is a hint, not a configuration fault. */
  status: "misconfigured" | "unavailable" | "waiting";
}

function statusFor(manifest: McpSourceManifest, catalog: McpCatalog): McpSourceStatus {
  const toolIds = Object.keys(manifest.tools);
  const server = catalog.servers.find((candidate) => candidate.id === manifest.transport.mcpServerId);
  if (!server || server.error || !server.enabled) {
    return {
      availableTools: [],
      catalogRevision: catalog.revision,
      error: server?.error ?? `MCP server is not available: ${manifest.transport.mcpServerId ?? "(missing id)"}`,
      lastCheckedAt: catalog.loadedAt,
      missingTools: toolIds,
      sourceId: manifest.id,
      status: "unavailable",
    };
  }
  const available: string[] = [];
  const missing: string[] = [];
  for (const [toolId, tool] of Object.entries(manifest.tools)) {
    const remote = server.tools.find((candidate: McpCatalogTool) => candidate.name === tool.mcpToolName);
    if (remote && inputSchemasCompatible(tool.inputSchema, remote.inputSchema)) available.push(toolId);
    else missing.push(toolId);
  }
  return {
    availableTools: available,
    catalogRevision: catalog.revision,
    ...(missing.length ? { error: `Missing or incompatible MCP tools: ${missing.join(", ")}` } : {}),
    lastCheckedAt: catalog.loadedAt,
    missingTools: missing,
    sourceId: manifest.id,
    status: missing.length ? "degraded" : "ready",
  };
}

export class McpSourceCatalog {
  private catalog?: McpCatalog;
  private readonly statuses = new Map<string, McpSourceStatus>();

  constructor(
    private readonly registry: McpSourceRegistry,
    private readonly gateway: McpTransportClient,
    /** Current resolved proxies apply to initial discovery and later refreshes. */
    private readonly proxyMapProvider?: () => Record<string, ResolvedProxy>,
    private readonly onCatalog?: (catalog: McpCatalog) => void,
    /** The broker's outage memory. It only decorates `getStatus`, so the
     *  readiness view can report a dead provider without changing the gate:
     *  every caller decides on `status`, which this never touches (#1081). */
    private readonly outages: SourceOutages = sourceOutages,
    /** Reject discovery results captured before a configuration/auth mutation. */
    private readonly configurationRevision?: () => string,
    /** Per-source readiness supplied by the app layer: the shared catalog knows
     *  nothing about one connector's configuration or the environment it reads
     *  (review F3). Returning an override replaces the listed status; throwing
     *  marks the source unavailable with the thrown message. */
    private readonly readinessProbe?: (sourceId: string) => Promise<SourceReadinessOverride | undefined> | SourceReadinessOverride | undefined,
    /** App-layer configuration lookup for genuinely switched-off custom MCP servers.
     *  Kept separate from `statuses`: an enabled server can also be unavailable. */
    private readonly disabledSourceLookup?: () => readonly DisabledMcpSource[],
  ) {}

  private apply(catalog: McpCatalog): McpCatalog {
    this.onCatalog?.(catalog);
    this.catalog = catalog;
    this.statusGeneration += 1;
    this.statuses.clear();
    for (const source of this.registry.list()) {
      this.statuses.set(source.manifest.id, statusFor(source.manifest, catalog));
    }
    return structuredClone(catalog);
  }

  /** Ask the app layer whether each ready source is actually usable. The
   *  catalog stays a generic status table; the probe owns any connector-specific
   *  configuration and upstream request (review F3). */
  private async probeReadiness(statuses: Map<string, McpSourceStatus> = this.statuses): Promise<void> {
    if (!this.readinessProbe) return;
    for (const source of this.registry.list()) {
      const id = source.manifest.id;
      const current = statuses.get(id);
      if (!current) continue;
      const down = (status: SourceReadinessOverride["status"], error?: string): void => {
        statuses.set(id, {
          ...current, availableTools: [], missingTools: Object.keys(source.manifest.tools),
          status, ...(error ? { error } : {}),
        });
      };
      try {
        // Probes run for every source, not only the ready ones: a connector whose
        // transport the catalog could not start (an unconfigured Wiki hides its
        // server from the bundled gateway) is exactly the state the app layer has
        // to explain, and skipping it made that override unreachable (#2043 F3/F5).
        const override = await this.readinessProbe(id);
        if (override) down(override.status, override.error);
      } catch (error) {
        if (current.status === "ready") down("unavailable", error instanceof Error ? error.message : String(error));
      }
    }
  }

  async refresh(signal?: AbortSignal): Promise<McpCatalog> {
    const revision = this.configurationRevision?.();
    const run = this.gateway.catalog(signal, this.proxyMapProvider?.())
      .then(async (catalog) => {
        const applied = this.applyCurrent(catalog, revision);
        if (revision === this.configurationRevision?.()) await this.probeReadiness();
        return applied;
      });
    return this.trackInFlight(run);
  }

  async reload(signal?: AbortSignal): Promise<McpCatalog> {
    const revision = this.configurationRevision?.();
    const run = this.gateway.reload(this.proxyMapProvider?.(), signal)
      .then(async (catalog) => {
        const applied = this.applyCurrent(catalog, revision);
        if (revision === this.configurationRevision?.()) await this.probeReadiness();
        return applied;
      });
    return this.trackInFlight(run);
  }

  /** Publish the in-flight snapshot so reloadIfChanged can await it instead
   * of stacking a second full reload behind the boot wave. [W31-④ follow-up] */
  private trackInFlight(run: Promise<McpCatalog>): Promise<McpCatalog> {
    this.inFlight = run;
    return run.finally(() => {
      if (this.inFlight === run) this.inFlight = undefined;
    });
  }

  /** [W31-④] Reset-and-reconnect only when something actually changed.
   *
   * The first-chat warmup used to call `reload()` unconditionally: the
   * boot-time refresh had just connected every stdio server (three child
   * processes, ~1.3s), and the warmup's `reload` closed all of them and
   * re-spawned the full set — the "pre-warm" was pure reset. This variant
   * compares the configuration revision that produced the current catalog
   * with the live one: unchanged (and a catalog present) returns the
   * current snapshot with zero reconnects. A revision mismatch or a missing
   * catalog falls through to the full `reload`, so a real configuration
   * change still rebuilds everything exactly as before.
   *
   * [W31-④ follow-up] The warmup can also lose a race with the boot-time
   * refresh itself: with the refresh off the health gate (W31-②) the
   * shell's warmup POST sometimes arrives before the boot wave has applied
   * its catalog — `this.catalog` is still unset, so the check below would
   * fall through and issue a second full reload right behind the first one
   * (observed live: warmup POST right after ready, boot catalog ~1s later,
   * second full wave immediately after). Instead of falling through blind,
   * wait for the in-flight `refresh`/`reload` to settle, then re-check:
   * when the boot wave lands first and the revision matches, the warmup
   * returns the fresh catalog with zero reconnects. */
  async reloadIfChanged(signal?: AbortSignal): Promise<McpCatalog> {
    if (this.inFlight) await this.inFlight.catch(() => undefined);
    const liveRevision = this.configurationRevision?.();
    if (this.catalog && liveRevision !== undefined && this.catalogRevision === liveRevision) {
      // A source waiting for a local service changes no configuration: the
      // cached snapshot would otherwise stay `waiting` for this explicit
      // reload path until some unrelated read re-probes it.
      if (this.listStatuses().some((status) => status.status === "waiting")) await this.reprobeReadiness();
      return this.getCatalog()!;
    }
    return this.reload(signal);
  }

  /** Re-run the app-layer readiness probe against the CURRENT catalog snapshot.
   *
   * `refresh` and `reload` probe right after re-reading the catalog, and
   * `reloadIfChanged` returns the snapshot without either when the
   * configuration revision is unchanged. A source whose readiness depends on
   * something outside the configuration — LLM Wiki waits for a local service
   * the reader starts later — changes without a revision bump, so a settings
   * page poll can ask again here without rebuilding connections. The snapshot's
   * own statuses are derived again first, so a source that now answers returns
   * to ready. */
  async reprobeReadiness(): Promise<void> {
    if (this.inFlight) await this.inFlight.catch(() => undefined);
    if (this.readinessRun) return this.readinessRun;
    const catalog = this.catalog;
    if (!catalog || !this.readinessProbe) return;
    this.readinessRun = (async () => {
      // Derive the next status map off to the side and publish it only once
      // the probe has settled: a reader during the probe keeps seeing the
      // previous status (e.g. `waiting`) instead of an unverified, catalog-
      // derived `ready`.
      const generation = this.statusGeneration;
      const next = new Map<string, McpSourceStatus>();
      for (const source of this.registry.list()) next.set(source.manifest.id, statusFor(source.manifest, catalog));
      await this.probeReadiness(next);
      // A refresh/reload that landed while the probe was in flight has already
      // published newer statuses (and possibly a different source set): this
      // map was derived from the superseded catalog, so discard it.
      if (this.statusGeneration !== generation) return;
      this.statuses.clear();
      for (const [id, status] of next) this.statuses.set(id, status);
    })().finally(() => { this.readinessRun = undefined; });
    return this.readinessRun;
  }

  /** The in-flight `reprobeReadiness` call, so concurrent polls share one probe. */
  private readinessRun?: Promise<void>;

  /** Bumped whenever a catalog is applied, so a stale re-probe can tell its
   *  status map no longer describes the current catalog. */
  private statusGeneration = 0;

  /** Revision of the configuration that produced the CURRENT catalog snapshot
   * (undefined until the first refresh/reload lands). [W31-④] */
  private catalogRevision?: string;

  /** The in-flight refresh/reload (W31-② moved the boot refresh off the
   * health gate, so callers can now overlap it). [W31-④ follow-up] */
  private inFlight?: Promise<unknown>;

  /** Leave the current registry untouched when an in-flight snapshot expired. */
  private applyCurrent(catalog: McpCatalog, revision: string | undefined): McpCatalog {
    if (revision !== this.configurationRevision?.()) {
      return { ...catalog, revision: createHash("sha256").update("[]").digest("hex"), servers: [] };
    }
    this.catalogRevision = revision;
    return this.apply(catalog);
  }

  getCatalog(): McpCatalog | undefined {
    return this.catalog ? structuredClone(this.catalog) : undefined;
  }

  getStatus(sourceId: string): McpSourceStatus {
    const status = this.statuses.get(sourceId);
    const base: McpSourceStatus = status ? structuredClone(status) : {
      availableTools: [],
      error: "MCP catalog has not been refreshed",
      lastCheckedAt: new Date(0).toISOString(),
      missingTools: Object.keys(this.registry.get(sourceId).manifest.tools),
      sourceId,
      status: "unavailable",
    };
    // Advisory decoration only: `status`, `error` and `missingTools` are exactly
    // what configuration says they are, so no gate changes behaviour here.
    const lastOutage = this.outages.read(sourceId);
    return lastOutage ? { ...base, lastOutage } : base;
  }

  listStatuses(): McpSourceStatus[] {
    return this.registry.list().map((source) => this.getStatus(source.manifest.id));
  }

  /** Genuinely switched-off sources among this selection, as reported by the
   *  app layer's server configuration. Never inferred from catalog `status`:
   *  an enabled server that failed or has not been discovered stays out. */
  disabledSources(selectedSourceIds: readonly string[]): DisabledMcpSource[] {
    if (!this.disabledSourceLookup) return [];
    const selected = new Set(selectedSourceIds);
    const seen = new Set<string>();
    const result: DisabledMcpSource[] = [];
    for (const source of this.disabledSourceLookup()) {
      if (!selected.has(source.sourceId) || seen.has(source.sourceId)) continue;
      seen.add(source.sourceId);
      result.push({ sourceId: source.sourceId, name: source.name });
    }
    return result;
  }
}
