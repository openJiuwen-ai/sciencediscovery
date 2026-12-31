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

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type {
  SkillDescriptor,
  SkillHubLabel,
  SkillMarketplaceCatalog,
  SkillMarketplaceEntry,
  SkillMarketplaceEntryDetail,
  SkillMarketplaceInstallRequest,
  SkillMarketplaceInstallResult,
  SkillVersionProvenance,
} from "@sciencediscovery/schema";

import { sha256 } from "@sciencediscovery/cas";
import { BUNDLED_SKILL_IDS, isUsableSkillName, SkillCatalogError } from "@sciencediscovery/specialist";

import { apiLog } from "../logging.js";
import { SkillHubRequestError } from "./hub-client.js";
import { projectInstallation } from "./installations.js";
import {
  SKILL_HUB_DOMAIN_LABELS,
  SKILL_HUB_HARDWARE_LABELS,
  SKILL_HUB_SUBDOMAIN_LABELS,
  SKILL_HUB_TYPE_LABELS,
  skillHubLabel,
} from "./labels.js";

export type SkillMarketplaceErrorCode =
  | "SKILL_HUB_DISABLED"
  | "SKILL_HUB_INVALID_RESPONSE"
  | "SKILL_HUB_UNAVAILABLE"
  | "SKILL_MARKETPLACE_NOT_FOUND"
  | "SKILL_MARKETPLACE_SNAPSHOT";

export class SkillMarketplaceError extends Error {
  constructor(readonly code: SkillMarketplaceErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SkillMarketplaceError";
  }
}

/** The status a marketplace failure answers with, and undefined for any other error. */
export function skillMarketplaceErrorStatus(error: unknown): number | undefined {
  if (!(error instanceof SkillMarketplaceError)) return undefined;
  switch (error.code) {
    case "SKILL_HUB_DISABLED": return 404;
    case "SKILL_HUB_INVALID_RESPONSE": return 502;
    case "SKILL_HUB_UNAVAILABLE": return 503;
    case "SKILL_MARKETPLACE_NOT_FOUND": return 404;
    case "SKILL_MARKETPLACE_SNAPSHOT": return 409;
  }
}

/** The hub publishes only when its data changes, so its catalog stays worth
 *  reading for a while. Past this the next read asks again, in the background. */
const CATALOG_TTL_MS = 10 * 60_000;
/** A hub that could not be reached is not asked again on every read: one
 *  attempt per interval is enough to notice it coming back. */
const RETRY_INTERVAL_MS = 30_000;
/** Snapshots a reader may still be acting on. An install names the one it saw. */
const RETAINED_SNAPSHOTS = 4;
const CACHE_SCHEMA_VERSION = 1;
const SHA256_HEX = /^[a-f0-9]{64}$/u;

/** One hub catalog entry, reduced to what the marketplace reads. */
export interface HubSkillListing {
  assetId: string;
  author: string | null;
  description: string;
  displayName: string;
  domain: string;
  hardware: string | null;
  name: string;
  resources: Array<{ path: string; size: number }>;
  sha256: string;
  size: number;
  source: string | null;
  subdomain: string;
  type: string | null;
  version: string;
}

interface Snapshot {
  skills: HubSkillListing[];
  fetchedAt: string;
  snapshotId: string;
}

/** Skills that ship with the app are not offered: they are already installed
 *  and read-only, so a listing for one could only end in a refusal. */
const BUNDLED = new Set<string>(BUNDLED_SKILL_IDS);

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new SkillMarketplaceError("SKILL_HUB_INVALID_RESPONSE", `Skill hub ${label} is not an object`);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max ? value : undefined;
}

function optionalText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** One catalog entry, or an error saying why the marketplace cannot read it. */
function readListing(asset: Record<string, unknown>): HubSkillListing {
  const assetId = text(asset.id, 191);
  if (!assetId) throw new Error("no asset id");
  const rawName = text(asset.name, 255);
  // The hub's name is usually the SKILL.md package name, but community entries
  // publish a display name there. Keep that name for display and only use it as
  // the package name when it can be a Skill id; otherwise the path's last
  // segment stands in, as it did before the hub recorded a name at all.
  const name = rawName !== undefined && isUsableSkillName(rawName) ? rawName : assetId.split("/").at(-1)!;
  const displayName = rawName ?? name;
  const download = record(asset.download, `download for ${assetId}`);
  const digest = text(download.sha256, 64);
  if (!digest || !SHA256_HEX.test(digest)) throw new Error("no package digest");
  if (!Number.isSafeInteger(download.size) || (download.size as number) < 0) throw new Error("no package size");
  const category = asset.category === undefined ? {} : record(asset.category, `category for ${assetId}`);
  return {
    assetId,
    author: optionalText(asset.author),
    description: optionalText(asset.description) ?? "",
    displayName,
    domain: optionalText(category.domain) ?? "",
    hardware: optionalText(asset.hardware),
    name,
    resources: (Array.isArray(asset.resources) ? asset.resources : []).flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const path = text((entry as Record<string, unknown>).path, 1024);
      const size = (entry as Record<string, unknown>).size;
      return path && typeof size === "number" && Number.isFinite(size) && size >= 0 ? [{ path, size }] : [];
    }),
    sha256: digest,
    size: download.size as number,
    source: optionalText(asset.source),
    subdomain: optionalText(category.subdomain) ?? "",
    type: optionalText(asset.type),
    version: optionalText(asset.version) ?? "",
  };
}

/**
 * The Skills in a hub catalog, in a fixed order.
 *
 * An entry the marketplace cannot read is left out and counted, because one
 * odd entry should not hide the other few hundred; a catalog that is not a
 * catalog at all is refused, because there is nothing left to show.
 */
export function readHubSkills(payload: unknown): { skills: HubSkillListing[]; skipped: number } {
  const root = record(payload, "catalog");
  // The API answers `{ code, message, data }`; the catalog file it imports is the data on its own.
  const body = root.data === undefined ? root : record(root.data, "catalog data");
  if (body.schemaVersion !== 1 || !Array.isArray(body.assets)) {
    throw new SkillMarketplaceError("SKILL_HUB_INVALID_RESPONSE", "Skill hub catalog is not in a shape the marketplace reads");
  }
  const candidates: HubSkillListing[] = [];
  let skipped = 0;
  for (const raw of body.assets) {
    // The hub also lists connectors, specialists and sessions; they are other products, not unreadable ones.
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      skipped += 1;
      continue;
    }
    const asset = raw as Record<string, unknown>;
    if (asset.kind !== "skill" && asset.kind !== "team-skill") continue;
    try {
      candidates.push(readListing(asset));
    } catch {
      skipped += 1;
    }
  }
  // By the hub's id rather than by its listing order: that order follows the
  // last download, so the same catalog would read differently every hour.
  candidates.sort((left, right) => (left.assetId < right.assetId ? -1 : left.assetId > right.assetId ? 1 : 0));
  const skills: HubSkillListing[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  for (const listing of candidates) {
    // The resolved package name is what an install writes, so a second hub
    // entry with the same name could only fail after its download.
    if (BUNDLED.has(listing.name) || seenIds.has(listing.assetId) || seenNames.has(listing.name)) continue;
    seenIds.add(listing.assetId);
    seenNames.add(listing.name);
    skills.push(listing);
  }
  return { skills, skipped };
}

export interface SkillMarketplaceOptions {
  /** The hub's origin. Empty means no marketplace; the routes answer as disabled. */
  baseUrl: string;
  /** Where the last good catalog is kept, so a restart or an outage still has something to show. */
  cachePath: string;
  client: Pick<SkillHubClientLike, "catalog" | "package" | "readme">;
  /** The installed catalog, read on every call so a change made a moment ago is already in the answer. */
  installedSkills: () => readonly SkillDescriptor[];
  /** Reads the catalog kept on disk. A test replaces it to hold the first read
   *  open and see what a second caller does while it is still loading. */
  readCacheFile?: (path: string) => Promise<string>;
  /** Writes a package into the installed catalog: the catalog's own method, which
   *  measures the bytes against the release, holds them to every rule an upload
   *  meets, and refuses to replace a Skill whose revision is not the one named. */
  installPackage: SkillPackageInstaller;
  now?: () => number;
}

interface SkillHubClientLike {
  catalog(): Promise<{ bytes: Buffer; data: unknown }>;
  package(assetId: string, version: string): Promise<Buffer>;
  readme(assetId: string): Promise<string>;
}

export type SkillPackageInstaller = (
  bytes: Buffer,
  options: { expectedRevision?: number; expectedSkillId: string; provenance: SkillVersionProvenance },
) => Promise<SkillMarketplaceInstallResult>;

/** What the hub lists, with what each listing means on this machine. */
export class SkillMarketplace {
  private readonly baseUrl: string;
  private readonly cachePath: string;
  private readonly client: SkillMarketplaceOptions["client"];
  private readonly installedSkills: () => readonly SkillDescriptor[];
  private readonly readCacheFile: (path: string) => Promise<string>;
  private readonly installPackage: SkillPackageInstaller;
  private readonly now: () => number;
  private current?: { snapshot: Snapshot; stale: boolean };
  /** When the hub last answered, and when it was last asked. */
  private checkedAt = Number.NEGATIVE_INFINITY;
  private attemptedAt = Number.NEGATIVE_INFINITY;
  private pending?: Promise<Snapshot>;
  private failure?: SkillMarketplaceError;
  /** The one disk read this process shares, so a caller that arrives while it
   *  is still in flight waits for it rather than reading an empty catalog. */
  private cacheLoading?: Promise<void>;
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly instructions = new Map<string, Promise<string>>();

  constructor(options: SkillMarketplaceOptions) {
    this.baseUrl = options.baseUrl;
    this.cachePath = options.cachePath;
    this.client = options.client;
    this.installedSkills = options.installedSkills;
    this.readCacheFile = options.readCacheFile ?? ((path) => readFile(path, "utf8"));
    this.installPackage = options.installPackage;
    this.now = options.now ?? Date.now;
  }

  /**
   * The catalog as a reader should see it now.
   *
   * Within the TTL the last answer is returned as it is. Past it a new one is
   * asked for in the background and the old one is returned meanwhile, marked
   * `refreshing`, unless there is nothing to show yet or the caller insists on
   * waiting. When the hub cannot be reached the last good answer stays, marked
   * `stale`; only a reader with nothing to fall back on is told it failed.
   */
  async list(options: { forceRefresh?: boolean } = {}): Promise<SkillMarketplaceCatalog> {
    this.assertConfigured();
    await this.loadCache();
    const now = this.now();
    const current = this.current;
    if (current && !current.stale && !options.forceRefresh && now - this.checkedAt < CATALOG_TTL_MS) {
      return this.view(current.snapshot, false, false);
    }
    // Every caller that arrives while one refresh is running waits on that one.
    if (!this.pending && (options.forceRefresh || now - this.attemptedAt >= RETRY_INTERVAL_MS)) {
      const pending = this.refresh().finally(() => {
        if (this.pending === pending) this.pending = undefined;
      });
      // Whoever waits on the refresh gets its failure. A caller that was handed
      // the old answer at once is not waiting, and the process must not be
      // taken down by a failure nobody is listening for.
      void pending.catch(() => undefined);
      this.pending = pending;
    }
    if (current && !options.forceRefresh) return this.view(current.snapshot, current.stale, this.pending !== undefined);
    if (!this.pending) throw this.failure ?? unavailable("The Skill hub was not asked yet");
    const snapshot = await this.pending;
    return this.view(snapshot, false, false);
  }

  /** One entry as it stands in one listing. `snapshotId` names the listing; the
   *  current one is read when the caller does not. */
  async entry(assetId: string, snapshotId?: string): Promise<SkillMarketplaceEntryDetail> {
    this.assertConfigured();
    await this.loadCache();
    const snapshot = snapshotId === undefined ? this.current?.snapshot : this.snapshots.get(snapshotId);
    if (!snapshot) {
      throw new SkillMarketplaceError("SKILL_MARKETPLACE_SNAPSHOT", "The Skill marketplace listing this refers to is no longer available; read the catalog again");
    }
    const listing = snapshot.skills.find((skill) => skill.assetId === assetId);
    if (!listing) throw new SkillMarketplaceError("SKILL_MARKETPLACE_NOT_FOUND", `Skill hub does not list ${assetId}`);
    let instructions = this.instructions.get(`${snapshot.snapshotId}/${assetId}`);
    if (!instructions) {
      instructions = this.client.readme(assetId).catch((error: unknown) => {
        this.instructions.delete(`${snapshot.snapshotId}/${assetId}`);
        throw marketplaceError(error);
      });
      this.instructions.set(`${snapshot.snapshotId}/${assetId}`, instructions);
      while (this.instructions.size > 64) this.instructions.delete(this.instructions.keys().next().value!);
    }
    return { ...this.project(listing, this.installedById()), instructions: await instructions, resources: listing.resources };
  }

  /**
   * Install a Skill from one listing, or bring an installed one up to it.
   *
   * The listing is the one the reader saw, named by `snapshotId`, and the
   * package is measured against it: the hub is asked for exactly that release
   * and the catalog refuses bytes that are not what the listing promised. That
   * is what keeps a hub that changed in between from installing something
   * nobody looked at.
   *
   * A Skill installed from the hub and unedited since is replaced by its next
   * release without further ado. One edited here is replaced only when the
   * caller names the revision it read: that answer is what tells a request
   * that saw the edits apart from one that never did. A name owned by a Skill
   * from elsewhere is not touched.
   */
  async install(request: SkillMarketplaceInstallRequest): Promise<SkillMarketplaceInstallResult> {
    this.assertConfigured();
    await this.loadCache();
    const snapshot = this.snapshots.get(request.snapshotId);
    if (!snapshot) {
      throw new SkillMarketplaceError("SKILL_MARKETPLACE_SNAPSHOT", "The Skill marketplace listing this refers to is no longer available; read the catalog again");
    }
    const listing = snapshot.skills.find((skill) => skill.assetId === request.assetId);
    if (!listing) throw new SkillMarketplaceError("SKILL_MARKETPLACE_NOT_FOUND", `Skill hub does not list ${request.assetId}`);
    const state = projectInstallation(listing, this.installedById().get(listing.name));
    if (state.kind === "incompatible") {
      throw new SkillCatalogError("SKILL_VALIDATION", `Skill hub lists "${listing.name}", which cannot be a Skill id`);
    }
    if (state.kind === "name-taken") {
      throw new SkillCatalogError("SKILL_CONFLICT", `Skill "${listing.name}" is already installed from another source; remove it before installing the hub's`);
    }
    let expectedRevision = request.expectedRevision;
    if (state.kind === "installed") {
      if (state.locallyModified) {
        if (expectedRevision === undefined) {
          throw new SkillCatalogError(
            "SKILL_CONFLICT",
            `Skill "${listing.name}" has local changes; name its current revision ${state.revision} in expectedRevision to confirm replacing them`,
          );
        }
      } else if (expectedRevision === undefined) {
        // The installed revision is the hub's own: replacing it loses nothing the reader made.
        expectedRevision = state.revision;
      }
    }
    let bytes: Buffer;
    try {
      bytes = await this.client.package(listing.assetId, listing.version);
    } catch (error) {
      throw marketplaceError(error);
    }
    return this.installPackage(bytes, {
      expectedRevision,
      // The listing names the Skill this install is for; the package must
      // declare the same one. Without this, a package whose SKILL.md names B
      // served under a listing for A would overwrite B, whose name the guard
      // above checked and found free.
      expectedSkillId: listing.name,
      provenance: {
        skillHub: { assetId: listing.assetId, sha256: listing.sha256, size: listing.size, version: listing.version },
        source: "skill-hub",
      },
    });
  }

  private assertConfigured(): void {
    if (!this.baseUrl) {
      throw new SkillMarketplaceError("SKILL_HUB_DISABLED", "No Skill hub is configured; set SCIENCE_AGENT_SKILL_HUB_URL to enable the Skill marketplace");
    }
  }

  private async refresh(): Promise<Snapshot> {
    this.attemptedAt = this.checkedAt = this.now();
    let data: unknown;
    let snapshot: Snapshot;
    try {
      data = (await this.client.catalog()).data;
      snapshot = this.snapshot(data, new Date(this.now()).toISOString());
    } catch (error) {
      this.failure = marketplaceError(error);
      // The last good answer is still a true record of what the hub listed.
      if (this.current) this.current.stale = true;
      throw this.failure;
    }
    this.failure = undefined;
    this.remember(snapshot);
    this.current = { snapshot, stale: false };
    await this.persist(data);
    return snapshot;
  }

  private snapshot(data: unknown, fetchedAt: string): Snapshot {
    const { skills, skipped } = readHubSkills(data);
    if (skipped > 0) apiLog.warn("skill_hub_catalog_entries_unreadable", { count: skipped });
    // Over the listings rather than the bytes: the hub stamps every answer with
    // the time, so the same catalog would read as a new listing each time.
    return { skills, fetchedAt, snapshotId: sha256(JSON.stringify(skills)) };
  }

  private remember(snapshot: Snapshot): void {
    this.snapshots.delete(snapshot.snapshotId);
    this.snapshots.set(snapshot.snapshotId, snapshot);
    while (this.snapshots.size > RETAINED_SNAPSHOTS) this.snapshots.delete(this.snapshots.keys().next().value!);
  }

  private project(listing: HubSkillListing, installedById: ReadonlyMap<string, SkillDescriptor>): SkillMarketplaceEntry {
    const labels: SkillMarketplaceEntry["labels"] = {};
    const add = (key: keyof SkillMarketplaceEntry["labels"], table: Readonly<Record<string, SkillHubLabel>>, id: string | null): void => {
      const label = skillHubLabel(table, id);
      if (label) labels[key] = label;
    };
    add("domain", SKILL_HUB_DOMAIN_LABELS, listing.domain);
    add("subdomain", SKILL_HUB_SUBDOMAIN_LABELS, listing.subdomain);
    add("type", SKILL_HUB_TYPE_LABELS, listing.type);
    add("hardware", SKILL_HUB_HARDWARE_LABELS, listing.hardware);
    return {
      assetId: listing.assetId,
      author: listing.author,
      category: { domain: listing.domain, subdomain: listing.subdomain },
      description: listing.description,
      displayName: listing.displayName,
      download: { sha256: listing.sha256, size: listing.size },
      hardware: listing.hardware,
      labels,
      name: listing.name,
      source: listing.source,
      type: listing.type,
      version: listing.version,
      // Matched by name. The installed catalog is read on every call, so an
      // install or a removal a moment ago is already in the answer.
      installation: projectInstallation(listing, installedById.get(listing.name)),
    };
  }

  private installedById(): ReadonlyMap<string, SkillDescriptor> {
    return new Map(this.installedSkills().map((skill) => [skill.id, skill] as const));
  }

  private view(snapshot: Snapshot, stale: boolean, refreshing: boolean): SkillMarketplaceCatalog {
    const installed = this.installedById();
    return {
      entries: snapshot.skills.map((listing) => this.project(listing, installed)),
      fetchedAt: snapshot.fetchedAt,
      refreshing,
      snapshotId: snapshot.snapshotId,
      stale,
    };
  }

  /** The last good catalog from the previous run, if there is one.
   *
   *  Every caller waits on the same read. Marking the cache loaded before the
   *  read finished would let a second caller, arriving while the first is still
   *  reading, see no cache and report an outage the file on disk contradicts. */
  private loadCache(): Promise<void> {
    this.cacheLoading ??= this.readCache();
    return this.cacheLoading;
  }

  /** A cache file that cannot be read is ignored rather than failing the first
   *  read of the catalog. */
  private async readCache(): Promise<void> {
    let file: unknown;
    try {
      file = JSON.parse(await this.readCacheFile(this.cachePath)) as unknown;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        apiLog.warn("skill_hub_catalog_cache_unreadable", { errorMessage: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    try {
      const cache = record(file, "catalog cache");
      if (typeof cache.fetchedAt !== "string") throw new Error("no fetch time");
      const snapshot = this.snapshot(cache.hub, cache.fetchedAt);
      this.remember(snapshot);
      this.current = { snapshot, stale: false };
    } catch (error) {
      apiLog.warn("skill_hub_catalog_cache_unreadable", { errorMessage: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Written through a temporary file so an interrupted write leaves the
   *  previous catalog whole. A failure here loses the offline copy, not the answer. */
  private async persist(data: unknown): Promise<void> {
    try {
      await mkdir(dirname(this.cachePath), { recursive: true });
      const temporary = `${this.cachePath}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify({ fetchedAt: this.current?.snapshot.fetchedAt, hub: data, schemaVersion: CACHE_SCHEMA_VERSION })}\n`);
      await rename(temporary, this.cachePath);
    } catch (error) {
      apiLog.warn("skill_hub_catalog_cache_unwritable", { errorMessage: error instanceof Error ? error.message : String(error) });
    }
  }
}

function unavailable(message: string): SkillMarketplaceError {
  return new SkillMarketplaceError("SKILL_HUB_UNAVAILABLE", message);
}

function marketplaceError(error: unknown): SkillMarketplaceError {
  if (error instanceof SkillMarketplaceError) return error;
  if (error instanceof SkillHubRequestError) {
    return error.failure === "unavailable"
      ? unavailable(error.message)
      : new SkillMarketplaceError("SKILL_HUB_INVALID_RESPONSE", error.message, { cause: error });
  }
  return unavailable(`Unexpected error while reading the Skill hub: ${error instanceof Error ? error.message : String(error)}`);
}
