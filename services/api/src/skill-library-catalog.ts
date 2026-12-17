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

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import type {
  CommitSkillLibraryVersionRequest,
  CommitSkillLibraryVersionResult,
  ConfirmSkillReviewDraftResult,
  EnabledSkillLibrary,
  ProposeSkillLibraryUpdateRequest,
  PublishSkillLibraryUpdateProposalResult,
  PublishSkillLibraryUpdateProposalsResult,
  PromptSkillLibraryRef,
  SkillLibrary,
  SkillLibrarySearchCandidate,
  SkillLibrarySearchLibrary,
  SkillLibrarySearchRequest,
  SkillLibrarySearchResult,
  SkillLibraryConflict,
  SkillLibraryDiff,
  SkillLibraryPackageInput,
  SkillLibraryUpdateProposal,
  SkillLibraryVersion,
  SkillLibraryVersionSkill,
  SkillLibraryVersionSkillFileContent,
  SkillLibraryVersionSkillPackage,
  SkillValidationDiagnostic,
  RollbackSkillLibraryVersionRequest,
} from "@sciencediscovery/schema";
import { BUILT_IN_SKILL_LIBRARY_ID } from "@sciencediscovery/schema";

import { BUNDLED_SKILL_IDS, SKILL_LIMITS, validateSkillPackage } from "@sciencediscovery/specialist";
import type { PreparedSkillReviewDraft, RuntimeSkillSnapshot } from "@sciencediscovery/specialist";

import { apiLog } from "./logging.js";

const LIBRARY_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DEFAULT_LIBRARY_RECALL_LIMIT = 12;

interface CatalogIndex {
  libraries: Record<string, SkillLibrary>;
  proposals?: Record<string, SkillLibraryUpdateProposal>;
  schemaVersion: 1;
}

export class SkillLibraryCatalogError extends Error {
  code: "SKILL_LIBRARY_CONFLICT" | "SKILL_LIBRARY_NOT_FOUND" | "SKILL_LIBRARY_VALIDATION";

  constructor(code: SkillLibraryCatalogError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

/** A bundled package skipped while seeding the built-in library, kept so
 *  startup can report the broken file instead of it vanishing. */
export interface BuiltInSkillSeedFailure {
  code: string;
  id: string;
  message: string;
}

function validationError(message: string): SkillLibraryCatalogError {
  return new SkillLibraryCatalogError("SKILL_LIBRARY_VALIDATION", message);
}

/** The public reviewed-draft confirmation uses this durable publication identity. */
function reviewedDraftIdentity(evaluation: SkillLibraryVersion["evaluation"]): { draftId: string; source: string; sessionId?: string; sourceVersionId?: string } | undefined {
  const review = evaluation?.review;
  if (!review || typeof review !== "object" || Array.isArray(review)) return undefined;
  const value = review as Record<string, unknown>;
  if (typeof value.draftId !== "string" || !value.draftId.trim() || typeof value.source !== "string"
    || (value.sessionId !== undefined && typeof value.sessionId !== "string")
    || (value.sourceVersionId !== undefined && typeof value.sourceVersionId !== "string")) return undefined;
  return { draftId: value.draftId, source: value.source,
    ...(typeof value.sessionId === "string" ? { sessionId: value.sessionId } : {}),
    ...(typeof value.sourceVersionId === "string" ? { sourceVersionId: value.sourceVersionId } : {}) };
}

/** A readable file over the response cap is a stored-size limit, not bad input. */
export class SkillLibraryFileTooLargeError extends Error {
  readonly code = "PAYLOAD_TOO_LARGE";

  constructor(message: string) {
    super(message);
    this.name = "SkillLibraryFileTooLargeError";
  }
}

/** A version id is one filename segment inside the library; never a path. */
function assertSafeVersionId(versionId: string): void {
  if (!versionId
    || versionId.includes("/")
    || versionId.includes("\\")
    || versionId.includes("\0")
    || versionId === "."
    || versionId === ".."
    || /^[A-Za-z]:/.test(versionId)) {
    throw new SkillLibraryCatalogError("SKILL_LIBRARY_NOT_FOUND", `Skill library version not found: ${versionId}`);
  }
}

/** A package path as it may appear in a stored version: relative, no escapes. */
function assertSafePackagePath(path: string): string {
  if (!path || path.includes("\\") || path.includes("\0") || path.startsWith("/") || /^[A-Za-z]:/.test(path)) {
    throw validationError(`Unsafe skill package path: ${path || "(empty)"}`);
  }
  const segments = path.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw validationError(`Unsafe skill package path: ${path}`);
  }
  return path;
}

function decodePackage(input: SkillLibraryPackageInput): Map<string, Buffer> {
  if (!input || !Array.isArray(input.files) || input.files.length === 0) {
    throw validationError("Skill library upsert package must contain files");
  }
  const files = new Map<string, Buffer>();
  for (const file of input.files) {
    if (!file || typeof file.path !== "string" || typeof file.content !== "string") {
      throw validationError("Skill library package files must include path and content");
    }
    if (files.has(file.path)) throw validationError(`Duplicate package file path: ${file.path}`);
    files.set(file.path, Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8"));
  }
  return files;
}

function versionContentHash(skills: SkillLibraryVersionSkill[]): string {
  const hash = createHash("sha256");
  for (const skill of skills.toSorted((left, right) => left.id.localeCompare(right.id))) {
    hash.update(`${skill.id}\0${skill.hash}\0${skill.version}\n`);
  }
  return hash.digest("hex");
}

function diffSkills(
  before: SkillLibraryVersionSkill[],
  after: SkillLibraryVersionSkill[],
): SkillLibraryDiff {
  const beforeById = new Map(before.map((skill) => [skill.id, skill]));
  const afterById = new Map(after.map((skill) => [skill.id, skill]));
  const diff: SkillLibraryDiff = { added: [], deleted: [], modified: [] };
  for (const [skillId, afterSkill] of afterById) {
    const beforeSkill = beforeById.get(skillId);
    if (!beforeSkill) diff.added.push({ after: afterSkill, skillId });
    else if (beforeSkill.hash !== afterSkill.hash || beforeSkill.version !== afterSkill.version) {
      diff.modified.push({ after: afterSkill, before: beforeSkill, skillId });
    }
  }
  for (const [skillId, beforeSkill] of beforeById) {
    if (!afterById.has(skillId)) diff.deleted.push({ before: beforeSkill, skillId });
  }
  for (const entries of [diff.added, diff.deleted, diff.modified]) {
    entries.sort((left, right) => left.skillId.localeCompare(right.skillId));
  }
  return diff;
}

async function writePackageDirectory(root: string, files: ReadonlyMap<string, Buffer>): Promise<void> {
  for (const [path, bytes] of files) {
    const target = resolve(root, ...path.split("/"));
    const relativeTarget = relative(root, target);
    if (!relativeTarget || relativeTarget === ".." || relativeTarget.startsWith(`..${sep}`) || isAbsolute(relativeTarget)) {
      throw validationError(`Unsafe skill package path: ${path}`);
    }
    await mkdir(resolve(target, ".."), { recursive: true });
    await writeFile(target, bytes, { flag: "wx" });
  }
}

async function readPackageDirectory(directory: string, prefix = ""): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    const absolute = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      for (const [childPath, bytes] of await readPackageDirectory(absolute, path)) files.set(childPath, bytes);
    } else if (entry.isFile()) {
      files.set(path, await readFile(absolute));
    }
  }
  return files;
}

async function validateStoredPackageHash(directory: string, expectedHash: string): Promise<void> {
  const loaded = validateSkillPackage(await readPackageDirectory(directory));
  if (loaded.detail.hash !== expectedHash) {
    throw validationError(`Stored skill package hash does not match content: ${expectedHash}`);
  }
}

function queryTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length >= 2))];
}

function scoreSkill(skill: SkillLibraryVersionSkill, query: string): number {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return 0;
  const id = skill.id.toLowerCase();
  const description = skill.description.toLowerCase();
  if (id === normalizedQuery) return 100;
  let score = id.includes(normalizedQuery) ? 40 : description.includes(normalizedQuery) ? 20 : 0;
  for (const term of queryTerms(query)) {
    if (id === term) score += 12;
    else if (id.includes(term)) score += 6;
    if (description.includes(term)) score += 3;
  }
  return score;
}

function packageInputFromFiles(files: ReadonlyMap<string, Buffer>): SkillLibraryPackageInput {
  return {
    files: [...files].map(([path, content]) => ({
      content: content.toString("base64"),
      encoding: "base64" as const,
      path,
    })).toSorted((left, right) => left.path.localeCompare(right.path)),
  };
}

function diffCount(diff: SkillLibraryDiff): number {
  return diff.added.length + diff.deleted.length + diff.modified.length;
}

export class SkillLibraryCatalog {
  private seedFailuresBySkillId = new Map<string, BuiltInSkillSeedFailure>();
  private index: CatalogIndex = { libraries: {}, schemaVersion: 1 };
  private loaded = false;
  private mutationQueue: Promise<void> = Promise.resolve();
  private readonly root: string;

  constructor(dataDir: string) {
    this.root = resolve(dataDir, "skill-libraries");
  }

  private get indexPath(): string {
    return resolve(this.root, "catalog.json");
  }

  private libraryRoot(libraryId: string): string {
    return resolve(this.root, "libraries", libraryId);
  }

  private packageRoot(hash: string): string {
    // A package is addressed only by the sha256 recorded for it. A version file
    // that carries anything else must not turn into a filesystem path.
    if (!/^[0-9a-f]{64}$/.test(hash)) throw validationError("Invalid recorded skill package hash");
    return resolve(this.root, "packages", "sha256", hash.slice(0, 2), hash, "package");
  }

  private versionPath(libraryId: string, versionId: string): string {
    return resolve(this.libraryRoot(libraryId), "versions", `${versionId}.json`);
  }

  private async saveIndex(): Promise<void> {
    const temporary = resolve(this.root, `.catalog-${randomUUID()}.json`);
    await writeFile(temporary, `${JSON.stringify(this.index, null, 2)}\n`, { flag: "wx" });
    await rename(temporary, this.indexPath);
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    await mkdir(this.root, { recursive: true });
    for (const entry of await readdir(this.root, { withFileTypes: true }).catch(() => [])) {
      if (entry.name.startsWith(".catalog-")) await rm(resolve(this.root, entry.name), { force: true, recursive: true });
    }
    try {
      const saved = JSON.parse(await readFile(this.indexPath, "utf8")) as Partial<CatalogIndex>;
      if (saved.schemaVersion !== 1 || !saved.libraries || typeof saved.libraries !== "object") {
        throw validationError("Skill library catalog has an unsupported schema");
      }
      this.index = { proposals: {}, ...(saved as CatalogIndex) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await this.saveIndex();
    }
    this.loaded = true;
  }

  private assertLoaded(): void {
    if (!this.loaded) throw new Error("Skill library catalog is not loaded");
  }

  private async mutate<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.mutationQueue;
    let release!: () => void;
    this.mutationQueue = new Promise<void>((resolveRelease) => { release = resolveRelease; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  list(): SkillLibrary[] {
    this.assertLoaded();
    return Object.values(this.index.libraries)
      .map((library) => structuredClone(library))
      .toSorted((left, right) => left.name.localeCompare(right.name));
  }

  get(libraryId: string): SkillLibrary | undefined {
    this.assertLoaded();
    return this.index.libraries[libraryId] ? structuredClone(this.index.libraries[libraryId]) : undefined;
  }

  listProposals(libraryId?: string): SkillLibraryUpdateProposal[] {
    this.assertLoaded();
    return Object.values(this.index.proposals ?? {})
      .filter((proposal) => !libraryId || proposal.libraryId === libraryId)
      .map((proposal) => structuredClone(proposal))
      .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  getProposal(proposalId: string): SkillLibraryUpdateProposal | undefined {
    this.assertLoaded();
    const proposal = this.index.proposals?.[proposalId];
    return proposal ? structuredClone(proposal) : undefined;
  }

  async create(input: { id?: string; name?: string } = {}): Promise<SkillLibrary> {
    return await this.mutate(async () => {
      this.assertLoaded();
      const id = input.id?.trim() || randomUUID();
      if (input.id && (!LIBRARY_ID.test(id) || id.length > 64)) {
        throw validationError("Skill library id must contain 1-64 lowercase letters, digits, or single hyphens");
      }
      if (this.index.libraries[id]) throw new SkillLibraryCatalogError("SKILL_LIBRARY_CONFLICT", `Skill library already exists: ${id}`);
      const now = new Date().toISOString();
      const library: SkillLibrary = {
        createdAt: now,
        id,
        name: input.name?.trim() || id,
        updatedAt: now,
      };
      this.index.libraries[id] = library;
      try {
        await mkdir(resolve(this.libraryRoot(id), "versions"), { recursive: true });
        await this.saveIndex();
      } catch (error) {
        delete this.index.libraries[id];
        throw error;
      }
      return structuredClone(library);
    });
  }

  async seedBuiltInSkillLibrary(repositoryRoot: string): Promise<SkillLibrary> {
    this.assertLoaded();
    this.seedFailuresBySkillId.clear();
    const library = this.get(BUILT_IN_SKILL_LIBRARY_ID)
      ?? await this.create({ id: BUILT_IN_SKILL_LIBRARY_ID, name: "Built-in Skills" });
    const current = library.headVersionId ? await this.getVersion(library.id, library.headVersionId) : undefined;
    const bundledIds = new Set<string>(BUNDLED_SKILL_IDS);
    const operations: CommitSkillLibraryVersionRequest["operations"] = [];
    for (const id of BUNDLED_SKILL_IDS) {
      try {
        const files = await readPackageDirectory(resolve(repositoryRoot, "skills", id));
        // Validate here, one package at a time: `commitVersion` refuses its
        // whole batch on one bad package because a caller's package is caller
        // input, but a bundled file on disk is not. Skipping the broken one
        // leaves the other built-ins seeded and keeps startup alive. The
        // directory name is part of the check, exactly as the catalog checks a
        // bundled package: a frontmatter name that disagrees with `skills/<id>`
        // must fail both surfaces rather than seed a library skill under a
        // name the catalog reports as broken.
        validateSkillPackage(files, { directoryName: id });
        operations.push({ package: packageInputFromFiles(files), type: "upsert" });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        this.seedFailuresBySkillId.set(id, {
          code: error instanceof SkillLibraryCatalogError ? error.code : typeof code === "string" ? code : "SKILL_LOAD_FAILED",
          id,
          message: error instanceof Error ? error.message : String(error),
        });
        apiLog.warn("built_in_skill_library_package_skipped", {
          errorMessage: error instanceof Error ? error.message : String(error),
          skillId: id,
        });
      }
    }
    // Keep the built-in library describing the packages this load could
    // actually install. A bundled id that was seeded from an earlier, good
    // package and now fails validation is dropped from the head too: leaving
    // it would let library recall resolve a package the catalog reports as
    // broken, and would make the same skill behave differently on a machine
    // that upgraded from one that installed it fresh.
    const failedIds = new Set(this.seedFailuresBySkillId.keys());
    for (const skill of current?.skills ?? []) {
      if (!bundledIds.has(skill.id) || failedIds.has(skill.id)) {
        operations.push({ skillId: skill.id, type: "delete" });
      }
    }
    const preview = await this.commitVersion(library.id, {
      author: { kind: "system", name: "Built-in skill catalog" },
      baseVersionId: library.headVersionId,
      dryRun: true,
      operations,
    });
    if (!diffCount(preview.diff)) return this.get(library.id)!;
    const committed = await this.commitVersion(library.id, {
      author: { kind: "system", name: "Built-in skill catalog" },
      baseVersionId: library.headVersionId,
      operations,
    });
    if (committed.conflicts.length) {
      throw validationError(committed.conflicts.map((conflict) => conflict.message).join(" "));
    }
    return this.get(library.id)!;
  }

  /** Built-in packages skipped during the last seed, for startup reporting. */
  builtInSeedFailures(): BuiltInSkillSeedFailure[] {
    return [...this.seedFailuresBySkillId.values()]
      .map((failure) => ({ ...failure }))
      .toSorted((left, right) => left.id.localeCompare(right.id));
  }

  async getVersion(libraryId: string, versionId: string): Promise<SkillLibraryVersion> {
    this.assertLoaded();
    if (!this.index.libraries[libraryId]) {
      throw new SkillLibraryCatalogError("SKILL_LIBRARY_NOT_FOUND", `Skill library not found: ${libraryId}`);
    }
    assertSafeVersionId(versionId);
    try {
      return JSON.parse(await readFile(this.versionPath(libraryId, versionId), "utf8")) as SkillLibraryVersion;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new SkillLibraryCatalogError("SKILL_LIBRARY_NOT_FOUND", `Skill library version not found: ${versionId}`);
      }
      throw error;
    }
  }

  async listVersions(libraryId: string): Promise<SkillLibraryVersion[]> {
    this.assertLoaded();
    if (!this.index.libraries[libraryId]) {
      throw new SkillLibraryCatalogError("SKILL_LIBRARY_NOT_FOUND", `Skill library not found: ${libraryId}`);
    }
    const versionsRoot = resolve(this.libraryRoot(libraryId), "versions");
    const versions: SkillLibraryVersion[] = [];
    for (const entry of await readdir(versionsRoot).catch(() => [])) {
      if (entry.endsWith(".json")) versions.push(JSON.parse(await readFile(resolve(versionsRoot, entry), "utf8")) as SkillLibraryVersion);
    }
    return versions.toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  /** Resolve one published skill package strictly from the hash its version recorded. */
  private async readVersionSkill(
    libraryId: string,
    versionId: string,
    skillId: string,
  ): Promise<{ files: Map<string, Buffer>; skill: SkillLibraryVersionSkill; version: SkillLibraryVersion }> {
    const version = await this.getVersion(libraryId, versionId);
    const skill = version.skills.find((candidate) => candidate.id === skillId);
    if (!skill) {
      throw new SkillLibraryCatalogError(
        "SKILL_LIBRARY_NOT_FOUND",
        `Skill ${skillId} is not present in library version ${versionId}`,
      );
    }
    try {
      return { files: await this.readStoredPackage(skill.hash), skill, version };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new SkillLibraryCatalogError(
          "SKILL_LIBRARY_NOT_FOUND",
          `Skill package is not stored for ${skillId} in library version ${versionId}`,
        );
      }
      throw error;
    }
  }

  /** The immutable file list of one skill in one published library version. */
  async versionSkillPackage(libraryId: string, versionId: string, skillId: string): Promise<SkillLibraryVersionSkillPackage> {
    this.assertLoaded();
    const { files, skill, version } = await this.readVersionSkill(libraryId, versionId, skillId);
    return {
      files: [...files]
        .map(([path, bytes]) => ({
          hash: createHash("sha256").update(bytes).digest("hex"),
          path,
          size: bytes.length,
        }))
        .toSorted((left, right) => left.path.localeCompare(right.path)),
      libraryId,
      skill: structuredClone(skill),
      versionContentHash: version.contentHash,
      versionId: version.id,
    };
  }

  /** One readable file of a published library version's skill package. */
  async versionSkillFile(
    libraryId: string,
    versionId: string,
    skillId: string,
    rawPath: string,
  ): Promise<SkillLibraryVersionSkillFileContent> {
    this.assertLoaded();
    const path = assertSafePackagePath(rawPath);
    const { files } = await this.readVersionSkill(libraryId, versionId, skillId);
    const bytes = files.get(path);
    if (!bytes) {
      throw new SkillLibraryCatalogError(
        "SKILL_LIBRARY_NOT_FOUND",
        `Skill package file not found: ${path}`,
      );
    }
    if (bytes.length > SKILL_LIMITS.runtimeTextBytes) {
      throw new SkillLibraryFileTooLargeError(
        `Skill package file exceeds ${SKILL_LIMITS.runtimeTextBytes} readable bytes: ${path}`,
      );
    }
    let content: string;
    let encoding: SkillLibraryVersionSkillFileContent["encoding"] = "utf8";
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      content = bytes.toString("base64");
      encoding = "base64";
    }
    return {
      content,
      encoding,
      hash: createHash("sha256").update(bytes).digest("hex"),
      path,
      size: bytes.length,
    };
  }

  private async persistPackage(hash: string, files: ReadonlyMap<string, Buffer>): Promise<void> {
    const destination = this.packageRoot(hash);
    let created = false;
    try {
      await mkdir(resolve(destination, ".."), { recursive: true });
      await mkdir(destination, { recursive: false });
      created = true;
      await writePackageDirectory(destination, files);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      if (created) {
        try {
          await validateStoredPackageHash(destination, hash);
        } catch (error) {
          await rm(destination, { force: true, recursive: true });
          throw error;
        }
      }
    }
  }

  private async buildCommit(
    libraryId: string,
    request: CommitSkillLibraryVersionRequest,
    rollbackOfVersionId?: string,
  ): Promise<{ conflicts: SkillLibraryConflict[]; diagnostics: SkillValidationDiagnostic[]; diff: SkillLibraryDiff; packages: Map<string, ReadonlyMap<string, Buffer>>; version: SkillLibraryVersion }> {
    const library = this.index.libraries[libraryId];
    if (!library) throw new SkillLibraryCatalogError("SKILL_LIBRARY_NOT_FOUND", `Skill library not found: ${libraryId}`);
    if (!request.author || !["self-evolution", "system", "user"].includes(request.author.kind)) {
      throw validationError("Skill library commit author.kind is required");
    }
    if (!Array.isArray(request.operations)) throw validationError("Skill library commit operations must be an array");

    const base = request.baseVersionId ? await this.getVersion(libraryId, request.baseVersionId) : undefined;
    const currentHead = library.headVersionId ? await this.getVersion(libraryId, library.headVersionId) : undefined;
    const conflicts: SkillLibraryConflict[] = [];
    if (library.headVersionId !== request.baseVersionId) {
      conflicts.push({
        code: "STALE_BASE_VERSION",
        message: `Base version ${request.baseVersionId ?? "(empty)"} does not match head ${library.headVersionId ?? "(empty)"}`,
      });
    }
    const nextSkills = new Map((base?.skills ?? []).map((skill) => [skill.id, skill]));
    const packages = new Map<string, ReadonlyMap<string, Buffer>>();
    const diagnostics: SkillValidationDiagnostic[] = [];
    const touched = new Set<string>();

    for (const operation of request.operations) {
      if (operation.type === "upsert") {
        const loaded = validateSkillPackage(decodePackage(operation.package));
        if (touched.has(loaded.detail.id)) {
          conflicts.push({ code: "DUPLICATE_OPERATION", message: `Skill is edited more than once: ${loaded.detail.id}`, skillId: loaded.detail.id });
          continue;
        }
        touched.add(loaded.detail.id);
        diagnostics.push(...loaded.detail.diagnostics);
        packages.set(loaded.detail.hash, loaded.files);
        nextSkills.set(loaded.detail.id, {
          ...(loaded.detail.declaredVersion ? { declaredVersion: loaded.detail.declaredVersion } : {}),
          description: loaded.detail.description,
          hash: loaded.detail.hash,
          id: loaded.detail.id,
          version: loaded.detail.version,
        });
      } else if (operation.type === "delete") {
        const skillId = operation.skillId?.trim();
        if (!skillId) throw validationError("Skill library delete operation requires skillId");
        if (touched.has(skillId)) {
          conflicts.push({ code: "DUPLICATE_OPERATION", message: `Skill is edited more than once: ${skillId}`, skillId });
          continue;
        }
        touched.add(skillId);
        if (!nextSkills.delete(skillId)) {
          conflicts.push({ code: "DELETE_MISSING_SKILL", message: `Skill is not present in the base version: ${skillId}`, skillId });
        }
      } else {
        throw validationError("Unsupported skill library operation type");
      }
    }

    const skills = [...nextSkills.values()].toSorted((left, right) => left.id.localeCompare(right.id));
    const createdAt = new Date().toISOString();
    const version: SkillLibraryVersion = {
      author: structuredClone(request.author),
      ...(base ? { baseVersionId: base.id, parentVersionId: base.id } : {}),
      contentHash: versionContentHash(skills),
      createdAt,
      ...(request.evaluation ? { evaluation: structuredClone(request.evaluation) } : {}),
      id: randomUUID(),
      libraryId,
      ...(rollbackOfVersionId ? { rollbackOfVersionId } : {}),
      skills,
    };
    return {
      conflicts,
      diagnostics,
      diff: diffSkills(currentHead?.skills ?? [], skills),
      packages,
      version,
    };
  }

  async commitVersion(libraryId: string, request: CommitSkillLibraryVersionRequest): Promise<CommitSkillLibraryVersionResult> {
    return await this.mutate(async () => {
      this.assertLoaded();
      const built = await this.buildCommit(libraryId, request);
      if (request.dryRun || built.conflicts.length) {
        return {
          conflicts: built.conflicts,
          diagnostics: built.diagnostics,
          diff: built.diff,
          dryRun: Boolean(request.dryRun),
          ...(request.dryRun ? { version: built.version } : {}),
        };
      }
      const identity = reviewedDraftIdentity(request.evaluation);
      if (identity && request.operations.length === 1 && request.operations[0]?.type === "upsert") {
        const reviewed = built.version.skills.find(skill => built.packages.has(skill.hash));
        const library = this.index.libraries[libraryId]!;
        const head = library.headVersionId ? await this.getVersion(libraryId, library.headVersionId) : undefined;
        const visited = new Set<string>();
        let prior = head;
        while (reviewed && prior && !visited.has(prior.id)) {
          visited.add(prior.id);
          const published = reviewedDraftIdentity(prior.evaluation);
          if (published && published.draftId === identity.draftId && published.source === identity.source
            && published.sessionId === identity.sessionId && published.sourceVersionId === identity.sourceVersionId
            && prior.skills.some(skill => skill.id === reviewed.id && skill.hash === reviewed.hash)) {
            // The Library archive committed before managed installation failed.
            // Reuse its receipt without moving a head advanced by other work.
            await this.readStoredPackage(reviewed.hash);
            return { conflicts: [], diagnostics: built.diagnostics, diff: diffSkills(head?.skills ?? [], head?.skills ?? []), dryRun: false, version: structuredClone(prior) };
          }
          prior = prior.parentVersionId ? await this.getVersion(libraryId, prior.parentVersionId) : undefined;
        }
      }
      await this.publishVersion(libraryId, built.version, built.packages);
      return {
        conflicts: [],
        diagnostics: built.diagnostics,
        diff: built.diff,
        dryRun: false,
        version: structuredClone(built.version),
      };
    });
  }

  async publishReviewedDraft(
    libraryId: string,
    draftId: string,
    prepared: PreparedSkillReviewDraft,
    sourceVersionId?: string,
  ): Promise<ConfirmSkillReviewDraftResult> {
    return await this.mutate(async () => {
      this.assertLoaded();
      const library = this.index.libraries[libraryId];
      if (!library) throw new SkillLibraryCatalogError("SKILL_LIBRARY_NOT_FOUND", `Skill library not found: ${libraryId}`);
      if (libraryId === BUILT_IN_SKILL_LIBRARY_ID) throw validationError("Built-in Skill Library is read-only");
      const { id: skillId, hash } = prepared.detail;
      const authorName = "Reviewed Skill draft";
      // Publication is durable before installation. Find a matching receipt
      // along the current head's ancestry without changing the current head.
      const visited = new Set<string>();
      for (let id = library.headVersionId; id;) {
        if (visited.has(id)) throw new Error(`Circular version ancestry in Skill Library ${libraryId}`);
        visited.add(id);
        const version = await this.getVersion(libraryId, id);
        const review = version.evaluation?.review;
        if (!version.rollbackOfVersionId && version.author.kind === "user" && version.author.name === authorName
          && review && typeof review === "object" && "draftId" in review && review.draftId === draftId
          && version.skills.some((skill) => skill.id === skillId && skill.hash === hash)) {
          return { contentHash: version.contentHash, libraryId, skillId, versionId: version.id };
        }
        id = version.parentVersionId;
      }

      const { source, sessionId } = prepared.provenance;
      const { conflicts, version, packages } = await this.buildCommit(libraryId, {
        author: { ...(sessionId ? { id: sessionId } : {}), kind: "user", name: authorName },
        baseVersionId: library.headVersionId,
        evaluation: { review: { draftId, source, ...(sessionId ? { sessionId } : {}), ...(sourceVersionId ? { sourceVersionId } : {}) } },
        operations: [{
          package: { files: [...prepared.files].map(([path, bytes]) => ({
            content: bytes.toString("base64"), encoding: "base64" as const, path,
          })) },
          type: "upsert",
        }],
      });
      if (conflicts.length) {
        throw new SkillLibraryCatalogError("SKILL_LIBRARY_CONFLICT", conflicts.map((conflict) => conflict.message).join(" "));
      }
      if (!version.skills.some((skill) => skill.id === skillId && skill.hash === hash)) {
        throw new Error(`Published Skill is missing from library version: ${skillId}`);
      }
      await this.publishVersion(libraryId, version, packages);
      return { contentHash: version.contentHash, libraryId, skillId, versionId: version.id };
    });
  }

  async proposeUpdate(libraryId: string, request: ProposeSkillLibraryUpdateRequest): Promise<SkillLibraryUpdateProposal> {
    return await this.mutate(async () => {
      this.assertLoaded();
      if (libraryId === BUILT_IN_SKILL_LIBRARY_ID) {
        throw validationError("Built-in skill libraries are read-only and cannot receive self-evolution proposals");
      }
      if (!request.rationale?.trim()) throw validationError("Skill library update proposal requires rationale");
      if (!request.sourceRefs?.length) throw validationError("Skill library update proposal requires sourceRefs");
      const dryRunRequest: CommitSkillLibraryVersionRequest = {
        ...structuredClone(request),
        author: { ...request.author, kind: "self-evolution" },
        dryRun: true,
      };
      const built = await this.buildCommit(libraryId, dryRunRequest);
      const result: CommitSkillLibraryVersionResult = {
        conflicts: built.conflicts,
        diagnostics: built.diagnostics,
        diff: built.diff,
        dryRun: true,
        version: structuredClone(built.version),
      };
      const now = new Date().toISOString();
      const proposal: SkillLibraryUpdateProposal = {
        ...(dryRunRequest.baseVersionId ? { baseVersionId: dryRunRequest.baseVersionId } : {}),
        createdAt: now,
        id: randomUUID(),
        libraryId,
        rationale: request.rationale.trim(),
        request: dryRunRequest,
        result,
        sourceRefs: structuredClone(request.sourceRefs),
        status: "pending",
        updatedAt: now,
      };
      this.index.proposals ??= {};
      this.index.proposals[proposal.id] = proposal;
      await this.saveIndex();
      return structuredClone(proposal);
    });
  }

  async rejectProposal(proposalId: string): Promise<SkillLibraryUpdateProposal> {
    return await this.mutate(async () => {
      this.assertLoaded();
      const proposal = this.index.proposals?.[proposalId];
      if (!proposal) throw new SkillLibraryCatalogError("SKILL_LIBRARY_NOT_FOUND", `Skill library update proposal not found: ${proposalId}`);
      if (proposal.status === "published") throw validationError("Published skill library update proposals cannot be rejected");
      proposal.status = "rejected";
      proposal.updatedAt = new Date().toISOString();
      await this.saveIndex();
      return structuredClone(proposal);
    });
  }

  async publishProposal(proposalId: string): Promise<PublishSkillLibraryUpdateProposalResult> {
    const published = await this.publishProposals([proposalId]);
    return {
      proposal: published.proposals[0]!,
      result: published.result,
    };
  }

  async publishProposals(proposalIds: readonly string[]): Promise<PublishSkillLibraryUpdateProposalsResult> {
    return await this.mutate(async () => {
      this.assertLoaded();
      const uniqueProposalIds = Array.from(new Set(proposalIds.map((id) => id.trim()).filter(Boolean)));
      if (!uniqueProposalIds.length) throw validationError("At least one skill library update proposal is required");
      if (uniqueProposalIds.length > 50) throw validationError("At most 50 skill library update proposals can be published at once");
      const proposals = uniqueProposalIds.map((proposalId) => {
        const proposal = this.index.proposals?.[proposalId];
        if (!proposal) throw new SkillLibraryCatalogError("SKILL_LIBRARY_NOT_FOUND", `Skill library update proposal not found: ${proposalId}`);
        // Publishing is idempotent: a proposal that already reached a version
        // is satisfied and reports that version. Only `rejected` is a caller
        // mistake, and it names the id and the status it actually has.
        if (proposal.status === "rejected") throw validationError(`Skill library update proposal ${proposalId} is ${proposal.status}`);
        return proposal;
      });
      const [first] = proposals;
      const libraryId = first!.libraryId;
      if (libraryId === BUILT_IN_SKILL_LIBRARY_ID) {
        throw validationError("Built-in skill libraries are read-only and cannot publish self-evolution proposals");
      }
      if (proposals.some((proposal) => proposal.libraryId !== libraryId)) {
        throw validationError("Skill library update proposals must belong to the same library");
      }
      const library = this.index.libraries[libraryId];
      if (!library) throw new SkillLibraryCatalogError("SKILL_LIBRARY_NOT_FOUND", `Skill library not found: ${libraryId}`);
      // Version/head publication precedes the proposal receipt. Reconcile only
      // committed ancestry: a version file alone may be an interrupted orphan.
      const unresolved = new Map(proposals.filter(proposal => proposal.status === "pending").map(proposal => [proposal.id, proposal]));
      const visited = new Set<string>();
      let versionId = library.headVersionId;
      let reconciled = false;
      while (versionId && unresolved.size && !visited.has(versionId)) {
        visited.add(versionId);
        const version = await this.getVersion(libraryId, versionId);
        const ids = version.evaluation?.proposalIds;
        if (Array.isArray(ids)) for (const id of ids) {
          if (typeof id !== "string") continue;
          const proposal = unresolved.get(id);
          if (!proposal) continue;
          proposal.status = "published";
          proposal.publishedVersionId = version.id;
          proposal.updatedAt = version.createdAt;
          unresolved.delete(id);
          reconciled = true;
        }
        versionId = version.parentVersionId;
      }
      if (reconciled) await this.saveIndex();
      const pending = proposals.filter((proposal) => proposal.status === "pending");
      if (!pending.length) {
        // A prior failed receipt write can also leave this process's in-memory
        // proposal published. A successful retry must make that receipt durable.
        if (!reconciled) await this.saveIndex();
        // Nothing to publish: answer with the versions that already hold these
        // proposals and create no version. A lost response can be retried.
        return {
          proposals: structuredClone(proposals),
          result: {
            conflicts: [],
            diagnostics: [],
            diff: { added: [], deleted: [], modified: [] },
            dryRun: false,
          },
        };
      }
      const request: CommitSkillLibraryVersionRequest = {
        author: { kind: "self-evolution", name: pending.length === 1 ? "Agent self-evolution proposal" : "Merged agent self-evolution proposals" },
        baseVersionId: library.headVersionId,
        dryRun: false,
        evaluation: { proposalIds: pending.map((proposal) => proposal.id) },
        operations: pending.flatMap((proposal) => structuredClone(proposal.request.operations)),
      };
      const built = await this.buildCommit(libraryId, request);
      if (built.conflicts.length) {
        return {
          proposals: structuredClone(proposals),
          result: {
            conflicts: built.conflicts,
            diagnostics: built.diagnostics,
            diff: built.diff,
            dryRun: false,
          },
        };
      }
      await this.publishVersion(libraryId, built.version, built.packages);
      const now = new Date().toISOString();
      for (const proposal of pending) {
        proposal.status = "published";
        proposal.publishedVersionId = built.version.id;
        proposal.updatedAt = now;
      }
      await this.saveIndex();
      return {
        proposals: structuredClone(proposals),
        result: {
          conflicts: [],
          diagnostics: built.diagnostics,
          diff: built.diff,
          dryRun: false,
          version: structuredClone(built.version),
        },
      };
    });
  }

  private async publishVersion(libraryId: string, version: SkillLibraryVersion, packages: Map<string, ReadonlyMap<string, Buffer>>): Promise<void> {
    const library = this.index.libraries[libraryId]!;
    for (const [hash, files] of packages) await this.persistPackage(hash, files);
    const versionPath = this.versionPath(libraryId, version.id);
    await mkdir(resolve(versionPath, ".."), { recursive: true });
    await writeFile(versionPath, `${JSON.stringify(version, null, 2)}\n`, { flag: "wx" });
    const previous = structuredClone(library);
    library.headVersionId = version.id;
    library.updatedAt = version.createdAt;
    try {
      await this.saveIndex();
    } catch (error) {
      this.index.libraries[libraryId] = previous;
      await rm(versionPath, { force: true });
      throw error;
    }
  }

  async diffVersions(libraryId: string, fromVersionId: string, toVersionId: string): Promise<SkillLibraryDiff> {
    const [fromVersion, toVersion] = await Promise.all([
      this.getVersion(libraryId, fromVersionId),
      this.getVersion(libraryId, toVersionId),
    ]);
    return diffSkills(fromVersion.skills, toVersion.skills);
  }

  async resolveEnabledRefs(libraries: readonly EnabledSkillLibrary[] | undefined): Promise<PromptSkillLibraryRef[]> {
    this.assertLoaded();
    if (!libraries?.length) return [];
    const refs: PromptSkillLibraryRef[] = [];
    const seen = new Set<string>();
    for (const mount of libraries) {
      const libraryId = mount.libraryId.trim();
      const library = this.index.libraries[libraryId];
      if (!library) throw new SkillLibraryCatalogError("SKILL_LIBRARY_NOT_FOUND", `Skill library not found: ${libraryId}`);
      const requestedVersionId = mount.versionId?.trim();
      const versionId = !requestedVersionId || requestedVersionId === "head" ? library.headVersionId : requestedVersionId;
      if (!versionId) throw validationError(`Skill library has no head version: ${libraryId}`);
      const version = await this.getVersion(libraryId, versionId);
      const key = `${libraryId}\0${version.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push({ contentHash: version.contentHash, libraryId, versionId: version.id });
    }
    return refs;
  }

  async search(request: SkillLibrarySearchRequest): Promise<SkillLibrarySearchResult> {
    this.assertLoaded();
    const limit = Math.min(Math.max(request.limit ?? DEFAULT_LIBRARY_RECALL_LIMIT, 1), 100);
    const refs: PromptSkillLibraryRef[] = [];
    const candidates: SkillLibrarySearchCandidate[] = [];
    const conflicts: SkillLibraryConflict[] = [];
    const bestBySkillId = new Map<string, SkillLibrarySearchCandidate>();
    const seenRefs = new Set<string>();

    for (const libraryRef of request.libraries) {
      const libraryId = libraryRef.libraryId.trim();
      const versionId = libraryRef.versionId.trim();
      const version = await this.getVersion(libraryId, versionId);
      if (libraryRef.contentHash && libraryRef.contentHash !== version.contentHash) {
        throw validationError(`Skill library reference hash mismatch for ${libraryId}@${versionId}`);
      }
      const refKey = `${libraryId}\0${versionId}`;
      if (!seenRefs.has(refKey)) {
        refs.push({ contentHash: version.contentHash, libraryId, versionId });
        seenRefs.add(refKey);
      }
      const priority = libraryRef.priority ?? 0;
      const perLibraryLimit = Math.min(Math.max((libraryRef as SkillLibrarySearchLibrary & { limit?: number }).limit ?? limit, 1), 100);
      for (const candidate of version.skills
        .map((skill) => ({ libraryId, priority, score: scoreSkill(skill, request.query), skill, versionId }))
        .filter((candidate) => candidate.score > 0)
        .toSorted((left, right) => right.score - left.score || left.skill.id.localeCompare(right.skill.id))
        .slice(0, perLibraryLimit)) {
        const current = bestBySkillId.get(candidate.skill.id);
        if (!current || candidate.priority > current.priority || (candidate.priority === current.priority && candidate.score > current.score)) {
          bestBySkillId.set(candidate.skill.id, candidate);
        } else if (current.priority === candidate.priority && current.skill.hash !== candidate.skill.hash) {
          conflicts.push({
            code: "DUPLICATE_SKILL_PRIORITY_CONFLICT",
            message: `Skill ${candidate.skill.id} appears with different hashes at priority ${candidate.priority}`,
            skillId: candidate.skill.id,
          });
        }
      }
    }

    candidates.push(...bestBySkillId.values());
    candidates.sort((left, right) => right.priority - left.priority || right.score - left.score || left.skill.id.localeCompare(right.skill.id));
    return {
      candidates: candidates.slice(0, limit).map((candidate) => structuredClone(candidate)),
      conflicts,
      skillLibraryRefs: refs.toSorted((left, right) => `${left.libraryId}/${left.versionId}`.localeCompare(`${right.libraryId}/${right.versionId}`)),
    };
  }

  async resolveSkills(candidates: readonly SkillLibrarySearchCandidate[]): Promise<RuntimeSkillSnapshot[]> {
    this.assertLoaded();
    const snapshots: RuntimeSkillSnapshot[] = [];
    for (const candidate of candidates) {
      const files = await this.readStoredPackage(candidate.skill.hash);
      const loaded = validateSkillPackage(files);
      const detail = structuredClone(loaded.detail);
      const clonedFiles = new Map([...loaded.files].map(([path, bytes]) => [path, Buffer.from(bytes)]));
      snapshots.push({
        content: detail.instructions,
        description: detail.description,
        hash: detail.hash,
        id: detail.id,
        metadata: structuredClone(detail.metadata ?? {}),
        readResource: (path: string) => {
          const resource = detail.resources.find((item) => item.path === path);
          const bytes = clonedFiles.get(path);
          if (!resource || !bytes) throw validationError(`Skill resource not found: ${path}`);
          return {
            content: bytes.toString("utf8"),
            hash: resource.hash,
            path: resource.path,
            revision: detail.currentRevision,
            skillId: detail.id,
            size: resource.size,
          };
        },
        readPackageFiles: () => [...clonedFiles]
          .map(([path, bytes]) => ({
            bytes: Buffer.from(bytes),
            hash: createHash("sha256").update(bytes).digest("hex"),
            path,
            size: bytes.length,
          }))
          .toSorted((left, right) => left.path.localeCompare(right.path)),
        resources: structuredClone(detail.resources),
        revision: detail.currentRevision,
        version: detail.version,
      });
    }
    return snapshots;
  }

  async validateRefs(refs: readonly PromptSkillLibraryRef[] | undefined): Promise<PromptSkillLibraryRef[]> {
    this.assertLoaded();
    if (!refs?.length) return [];
    const seen = new Set<string>();
    const validated: PromptSkillLibraryRef[] = [];
    for (const ref of refs) {
      const libraryId = ref.libraryId?.trim();
      const versionId = ref.versionId?.trim();
      const contentHash = ref.contentHash?.trim();
      if (!libraryId || !versionId || !contentHash) {
        throw validationError("Skill library references require libraryId, versionId, and contentHash");
      }
      const key = `${libraryId}\0${versionId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const version = await this.getVersion(libraryId, versionId);
      if (version.contentHash !== contentHash) {
        throw validationError(`Skill library reference hash mismatch for ${libraryId}@${versionId}`);
      }
      validated.push({ contentHash, libraryId, versionId });
    }
    return validated.toSorted((left, right) => `${left.libraryId}/${left.versionId}`.localeCompare(`${right.libraryId}/${right.versionId}`));
  }

  async rollback(libraryId: string, request: RollbackSkillLibraryVersionRequest): Promise<CommitSkillLibraryVersionResult> {
    return await this.mutate(async () => {
      this.assertLoaded();
      if (!request.author || !["self-evolution", "system", "user"].includes(request.author.kind)) {
        throw validationError("Skill library rollback author.kind is required");
      }
      const target = await this.getVersion(libraryId, request.targetVersionId);
      const library = this.index.libraries[libraryId]!;
      const current = library.headVersionId ? await this.getVersion(libraryId, library.headVersionId) : undefined;
      const currentById = new Map((current?.skills ?? []).map((skill) => [skill.id, skill]));
      const targetById = new Map(target.skills.map((skill) => [skill.id, skill]));
      const conflicts: SkillLibraryConflict[] = [];
      if (library.headVersionId !== request.baseVersionId) {
        conflicts.push({
          code: "STALE_BASE_VERSION",
          message: `Base version ${request.baseVersionId ?? "(empty)"} does not match head ${library.headVersionId ?? "(empty)"}`,
        });
      }
      if (conflicts.length) {
        return { conflicts, diagnostics: [], diff: diffSkills(current?.skills ?? [], target.skills), dryRun: false };
      }
      const packages = new Map<string, ReadonlyMap<string, Buffer>>();
      for (const skill of target.skills) {
        packages.set(skill.hash, await this.readStoredPackage(skill.hash));
      }
      const version: SkillLibraryVersion = {
        author: structuredClone(request.author),
        ...(current ? { baseVersionId: current.id, parentVersionId: current.id } : {}),
        contentHash: target.contentHash,
        createdAt: new Date().toISOString(),
        ...(request.evaluation ? { evaluation: structuredClone(request.evaluation) } : {}),
        id: randomUUID(),
        libraryId,
        rollbackOfVersionId: target.id,
        skills: [...targetById.values()].toSorted((left, right) => left.id.localeCompare(right.id)),
      };
      const diff = diffSkills([...currentById.values()], version.skills);
      await this.publishVersion(libraryId, version, packages);
      return { conflicts: [], diagnostics: [], diff, dryRun: false, version: structuredClone(version) };
    });
  }

  private async readStoredPackage(hash: string, directory = this.packageRoot(hash), prefix = ""): Promise<Map<string, Buffer>> {
    const files = new Map<string, Buffer>();
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const childPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        for (const [path, bytes] of await this.readStoredPackage(hash, absolute, childPath)) files.set(path, bytes);
      } else if (entry.isFile()) {
        files.set(childPath, await readFile(absolute));
      }
    }
    if (!prefix && validateSkillPackage(files).detail.hash !== hash) {
      throw validationError("Stored skill package hash does not match its published identity");
    }
    return files;
  }
}
