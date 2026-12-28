// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, readFile, readlink, rm, type FileHandle } from "node:fs/promises";
import { dirname, resolve, toNamespacedPath } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";

import { fileContentStream, hashOpenFile } from "./file-hasher.js";
// [windows-desktop] Windows cannot fsync a directory handle (EPERM), so
// directory durability goes through the platform facade (posix: fsync, win32: no-op).
import { syncDirectory } from "./platform/index.js";

export type Pool = "data" | "agent-state";
export interface ObjectRef<P extends Pool = Pool> {
  pool: P;
  digest: `sha256:${string}`;
  size: number;
  mediaType: string;
}
export type DataRef = ObjectRef<"data">;
export type AgentStateRef = ObjectRef<"agent-state">;
export const RECORD_MEDIA_TYPE = "application/vnd.sciencediscovery.record.v1+json";
const hash = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

interface EncodeJcsOptions {
  jsonWire?: boolean;
  kind?: string;
  deps?: Map<string, ObjectRef>;
}

function encodeJcs(value: unknown, options: EncodeJcsOptions = {}): string {
  const active = new Set<object>();
  const pathKeys: string[] = [];
  const { jsonWire = false, kind = "record", deps } = options;

  const formatPath = () => pathKeys.length ? `$.${pathKeys.join(".")}` : "$";

  const unwrapJson = (v: unknown, key?: string): unknown => {
    if (!jsonWire || v === null || typeof v !== "object") return v;
    const candidate = v as { toJSON?: (k?: string) => unknown };
    if (typeof candidate.toJSON === "function") return candidate.toJSON(key);
    return v;
  };

  const encode = (raw: unknown, key?: string): string => {
    const v = unwrapJson(raw, key);
    if (v === null || typeof v === "boolean") return JSON.stringify(v);
    if (typeof v === "string") {
      if (!v.isWellFormed()) throw new Error("JCS rejects lone surrogates");
      return JSON.stringify(v);
    }
    if (typeof v === "number") {
      if (Number.isFinite(v)) return JSON.stringify(v);
      if (jsonWire) return "null";
      throw new Error("JCS requires JSON values");
    }
    if (typeof v !== "object" || !v) {
      if (jsonWire) return "null";
      throw new Error("JCS requires JSON values");
    }
    if (active.has(v)) throw new Error("JCS rejects cycles");
    active.add(v);
    try {
      if (Array.isArray(v)) {
        const parts: string[] = new Array(v.length);
        for (let i = 0; i < v.length; i++) {
          if (deps) pathKeys.push(String(i));
          const element = v[i];
          if (jsonWire && (element === undefined || typeof element === "function" || typeof element === "symbol")) {
            parts[i] = "null";
          } else {
            parts[i] = encode(element, String(i));
          }
          if (deps) pathKeys.pop();
        }
        return `[${parts.join(",")}]`;
      }
      if (!jsonWire && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) {
        throw new Error("JCS requires plain objects");
      }
      const record = v as Record<string, unknown>;
      if (deps && "pool" in record && "digest" in record) {
        const ref = record as unknown as ObjectRef;
        try { assertRef(ref); } catch (error) {
          throw new Error(`Invalid or cross-pool reference in ${kind} at ${formatPath()} (pool=${String(ref.pool).slice(0, 40)}, digestLength=${String(ref.digest).length}, size=${ref.size}, mediaType=${String(ref.mediaType).slice(0, 80)})`, { cause: error });
        }
        deps.set(canonicalize(ref), ref);
      }
      const keys = Object.keys(record).sort();
      const parts: string[] = [];
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        if (!k.isWellFormed()) throw new Error("JCS rejects lone surrogates");
        const rawChild = record[k];
        if (jsonWire) {
          if (rawChild === undefined || typeof rawChild === "function" || typeof rawChild === "symbol") continue;
          const resolved = unwrapJson(rawChild, k);
          if (resolved === undefined || typeof resolved === "function" || typeof resolved === "symbol") continue;
          if (deps) pathKeys.push(k);
          parts.push(`${JSON.stringify(k)}:${encode(resolved, k)}`);
          if (deps) pathKeys.pop();
        } else {
          if (deps) pathKeys.push(k);
          parts.push(`${JSON.stringify(k)}:${encode(rawChild, k)}`);
          if (deps) pathKeys.pop();
        }
      }
      return `{${parts.join(",")}}`;
    } finally { active.delete(v); }
  };

  return encode(value);
}

/** RFC 8785: ECMAScript numbers, UTF-16 key ordering, no Unicode normalization. */
export function canonicalize(value: unknown): string {
  return encodeJcs(value);
}

export function assertRef(ref: ObjectRef, pool?: Pool): void {
  if (!ref || (ref.pool !== "data" && ref.pool !== "agent-state") || (pool && ref.pool !== pool)
    || !/^sha256:[a-f0-9]{64}$/.test(ref.digest) || !Number.isSafeInteger(ref.size) || ref.size < 0
    || typeof ref.mediaType !== "string" || !ref.mediaType) throw new Error("Invalid or cross-pool reference");
}

/** Publish without replacing existing bytes, including under concurrent writers. */
async function publish(path: string, bytes: Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally { await file.close(); }
    try { await link(temporary, path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!(await readFile(path)).equals(bytes)) throw new Error(`Corrupt immutable object: ${path}`);
    }
    await syncDirectory(dirname(path));
  } finally { await rm(temporary, { force: true }); }
}

export interface RecordObject<T = unknown> {
  schemaVersion: 1;
  kind: string;
  value: T;
  dependencies: ObjectRef[];
}

interface ObjectIdentity {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

/** Stored-object identity; mediaType only decides whether the bytes are parsed as a record. */
const admissionKey = (ref: ObjectRef): string => `${ref.pool}:${ref.digest}:${ref.size}`;
const snapshotMetricsStorage = new AsyncLocalStorage<SnapshotWorkspaceMetrics>();

/** Each pool is a standalone OCI image layout. Live refs are owned by SQLite, not index.json. */
export class VersionStore {
  private initialized?: Promise<void>;
  /**
   * Objects this instance has verified, mapped to whether they were verified as
   * a record together with their whole dependency closure. CAS objects are
   * never rewritten or deleted, so ref commits stop at admitted objects instead
   * of rehashing history. Trust boundary: nothing outside this store changes an
   * object after this process verified it. Admission says only that this instance
   * saw those bytes; existence is re-checked on every admitted read, and reads,
   * full audits and new instances still rehash. File metadata is never taken as
   * evidence of content, with one stated exception: `storedSize` compares the length
 * only, for preview sizing. It never authorises a read, and `read` still re-hashes.
   */
  private readonly admitted = new Map<string, boolean>();
  /** Bumped when admission is revoked, so an in-flight validation cannot re-admit a stale closure. */
  private admissionGeneration = 0;
  /** Refs whose bytes this store hashed; reuse still re-derives the source digest on every call. */
  private readonly workspaceFiles = new Map<string, { source: ObjectIdentity; ref: DataRef }>();
  constructor(readonly dataDir: string) {}

  /**
   * Reuse only bytes this store has already hashed, after re-deriving the digest of the
   * current bytes and re-verifying the stored object. Metadata narrows the work but is
   * never evidence: a same-size in-place rewrite keeps every stat field of its tick.
   * The source bytes are re-hashed on every call; the stored object is verified once per
   * store instance, because it is content-addressed and this process writes it once.
   */
  async putWorkspaceFile(path: Buffer, file: FileHandle): Promise<DataRef> {
    const key = path.toString("base64");
    const before = await file.stat({ bigint: true });
    const cached = this.workspaceFiles.get(key);
    if (cached && this.sameIdentity(before, cached.source)) {
      const source = await this.unchangedWorkspaceBytes(file, before, cached.ref);
      if (source) { this.workspaceFiles.set(key, { source, ref: cached.ref }); return cached.ref; }
    }
    const ref = await this.publishWorkspaceFile(file, before.size);
    const after = await file.stat({ bigint: true });
    if (!this.sameIdentity(before, after)) throw new Error("Workspace changed during snapshot");
    this.workspaceFiles.set(key, { source: after, ref });
    return ref;
  }

  /**
   * Hash the source first, and copy it only if the store does not already hold
   * those bytes. A snapshot mostly re-reads content this store published long
   * ago; streaming that straight into a temporary object made every unchanged
   * file pay for a full copy, an fsync of it, and a second read to verify it —
   * tens of milliseconds per thousand files that are not changing at all. The
   * digest decides now: a present object is verified once per instance, an
   * absent one is copied from a second pass over the same handle.
   */
  private async publishWorkspaceFile(file: FileHandle, sizeHint: bigint): Promise<DataRef> {
    await this.initialize();
    const metrics = snapshotMetricsStorage.getStore();
    const hashStarted = performance.now();
    const { hex, size, usedWorker } = await hashOpenFile(file, sizeHint);
    if (metrics) {
      metrics.bytesHashed += size;
      metrics.hashMs += performance.now() - hashStarted;
      if (usedWorker) metrics.workerHashedFiles++;
    }
    const ref: DataRef = { pool: "data", digest: `sha256:${hex}`, size, mediaType: "application/octet-stream" };
    if (await this.objectExists(ref)) {
      if (!this.admitted.has(admissionKey(ref))) {
        await this.verifyRef(ref);
        if (metrics) metrics.reverifiedObjects++;
        this.admitted.set(admissionKey(ref), false); // verified here as a non-record; `checked` revokes it on any integrity failure
      }
      return ref;
    }
    await this.publishWorkspaceObject(file, ref);
    if (metrics) metrics.bytesCopied += size;
    return ref;
  }

  /** Copy the source into a temporary object and link it under its digest.
   *  Public like the rest of this class's pipeline steps: the snapshot tests
   *  count it to tell a reused object from a copied one. */
  async publishWorkspaceObject(file: FileHandle, ref: DataRef): Promise<void> {
    const directory = resolve(this.poolRoot("data"), "blobs", "sha256");
    const temporary = resolve(directory, `${randomUUID()}.tmp`);
    try {
      const output = await open(temporary, "wx", 0o600);
      try {
        const digest = createHash("sha256");
        for await (const chunk of fileContentStream(file, ref.size)) {
          const bytes = chunk as Buffer;
          digest.update(bytes);
          await output.writeFile(bytes);
        }
        // The name came from an earlier pass over the same handle, and a
        // same-size rewrite in place keeps every stat field of its tick: only
        // the bytes actually written can say the object is what it claims.
        if (`sha256:${digest.digest("hex")}` !== ref.digest) throw new Error("Workspace changed during snapshot");
        await output.sync();
      } finally { await output.close(); }
      try { await link(temporary, this.objectPath(ref)); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        await this.verifyRef(ref);
      }
      await syncDirectory(directory);
    } finally { await rm(temporary, { force: true }); }
  }

  /** A missing entry, a directory or a symlink is not an object: the caller
   *  republishes, and `link` then fails closed on bytes that do not match. */
  private async objectExists(ref: ObjectRef): Promise<boolean> {
    try { return (await lstat(this.objectPath(ref))).isFile(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  }

  /**
   * The post-read identity when the handle still holds exactly the cached bytes and the
   * stored object still verifies; undefined means the bytes must be republished. An object
   * this instance already verified is admitted instead of read a second time.
   */
  private async unchangedWorkspaceBytes(file: FileHandle, before: ObjectIdentity, ref: DataRef): Promise<ObjectIdentity | undefined> {
    const metrics = snapshotMetricsStorage.getStore();
    const hashStarted = performance.now();
    const { hex, size, usedWorker } = await hashOpenFile(file, before.size);
    if (metrics) {
      metrics.bytesHashed += size;
      metrics.hashMs += performance.now() - hashStarted;
      if (usedWorker) metrics.workerHashedFiles++;
    }
    if (size !== ref.size || hex !== ref.digest.slice(7)) return undefined;
    const key = admissionKey(ref);
    if (this.admitted.has(key)) {
      // An object can disappear under a live process (restore, cleanup of the same dataDir, disk
      // fault), and admission covers the bytes, not their continued presence. Re-checking existence
      // keeps the republish path self-healing for a cost that is noise next to the source re-hash.
      await this.dropIfVanished(ref);
      if (!this.admitted.has(key)) return undefined;
      if (metrics) metrics.cacheHits++;
    } else {
      try { await this.verifyRef(ref); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return undefined;
      }
      if (metrics) metrics.reverifiedObjects++;
      this.admitted.set(key, false); // verified here as a non-record; `checked` revokes it on any integrity failure
    }
    const after = await file.stat({ bigint: true });
    if (!this.sameIdentity(before, after)) throw new Error("Workspace changed during snapshot");
    return after;
  }

  poolRoot(pool: Pool): string { return resolve(this.dataDir, "versioning", pool); }

  async initialize(): Promise<void> {
    this.initialized ??= (async () => {
      for (const pool of ["data", "agent-state"] as const) {
        const root = this.poolRoot(pool);
        await mkdir(resolve(root, "blobs", "sha256"), { recursive: true });
        await publish(resolve(root, "oci-layout"), Buffer.from('{"imageLayoutVersion":"1.0.0"}'));
        await publish(resolve(root, "index.json"), Buffer.from('{"schemaVersion":2,"manifests":[]}'));
        await syncDirectory(resolve(root, "blobs"));
        await syncDirectory(root);
      }
      await syncDirectory(resolve(this.dataDir, "versioning"));
      await syncDirectory(this.dataDir);
    })();
    return this.initialized;
  }

  objectPath(ref: ObjectRef): string {
    assertRef(ref);
    return resolve(this.poolRoot(ref.pool), "blobs", "sha256", ref.digest.slice(7));
  }

  /**
   * The stored byte count of an object, or undefined when it is not there — the
   * size `read` would verify, obtained without reading the bytes.
   *
   * A size preview only needs the number: `read` verifies, and verification costs a
   * full read of an object whose length the reference already carries (#1140 §7.6).
   * A file whose length disagrees with its reference is treated as absent, because
   * `read` would refuse it too.
   */
  /**
   * The object's length, taken from file metadata, or `undefined` when it is missing
   * or its length disagrees with the reference.
   *
   * This exists so a size preview does not read every object it measures (#1140 §7.6),
   * and the trade-off is deliberate: a same-length replacement of the bytes is
   * reported as present. Nothing exports from that answer — `read` re-hashes and fails
   * closed — but a preview may therefore size an object the export later refuses, and
   * no `version:…:unavailable source object` omission is recorded for it. Callers
   * that need the bytes verified must use `read`, and this method deliberately does
   * not revoke admissions: an admission means "this closure was hashed at publish
   * time", which a length check cannot disprove or confirm.
   */
  async storedSize(ref: ObjectRef): Promise<number | undefined> {
    assertRef(ref);
    try {
      const info = await lstat(this.objectPath(ref));
      return info.isFile() && info.size === ref.size ? info.size : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async put<P extends Pool>(pool: P, content: string | Buffer, mediaType = "application/octet-stream"): Promise<ObjectRef<P>> {
    await this.initialize();
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const ref: ObjectRef<P> = { pool, digest: `sha256:${hash(bytes)}`, size: bytes.length, mediaType };
    // Publish only what is missing. A snapshot re-emits the same directory
    // records on every pass, and rewriting them cost a copy, an fsync and a
    // read-back each time for bytes that were already there.
    if (await this.objectExists(ref)) {
      const key = admissionKey(ref);
      // A record's admission also claims its dependency closure was verified,
      // which itself did not happen here, so only data objects are admitted.
      if (!this.admitted.has(key)) await this.verifyRef(ref);
      if (pool === "data" && !this.admitted.has(key)) this.admitted.set(key, false);
      return ref;
    }
    await this.checked(ref, () => publish(this.objectPath(ref), bytes));
    return ref;
  }

  async putFile<P extends Pool>(pool: P, source: string): Promise<ObjectRef<P>> {
    const input = await open(source, "r");
    try { return await this.putStream(pool, input.createReadStream({ autoClose: false })); }
    finally { await input.close(); }
  }

  async putStream<P extends Pool>(pool: P, source: AsyncIterable<Buffer | string>): Promise<ObjectRef<P>> {
    await this.initialize();
    const directory = resolve(this.poolRoot(pool), "blobs", "sha256");
    const temporary = resolve(directory, `${randomUUID()}.tmp`);
    const digest = createHash("sha256");
    let size = 0;
    try {
      const output = await open(temporary, "wx", 0o600);
      try {
        for await (const chunk of source) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          digest.update(bytes); size += bytes.length;
          // writeFile handles short writes; stream chunks stay bounded in memory.
          await output.writeFile(bytes);
        }
        await output.sync();
      } finally { await output.close(); }
      const ref: ObjectRef<P> = { pool, digest: `sha256:${digest.digest("hex")}`, size, mediaType: "application/octet-stream" };
      try { await link(temporary, this.objectPath(ref)); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        await this.verifyRef(ref);
      }
      await syncDirectory(directory);
      return ref;
    } finally { await rm(temporary, { force: true }); }
  }

  async verifyRef(ref: ObjectRef): Promise<void> {
    return this.checked(ref, async () => {
      const file = await open(this.objectPath(ref), "r");
      let hex: string;
      let size: number;
      try {
        ({ hex, size } = await hashOpenFile(file, ref.size));
      } finally { await file.close(); }
      if (size !== ref.size || hex !== ref.digest.slice(7)) throw new Error("Object integrity failure");
    });
  }

  async readData(ref: DataRef): Promise<Buffer> { assertRef(ref, "data"); return this.read(ref); }
  async readState(ref: AgentStateRef): Promise<Buffer> { assertRef(ref, "agent-state"); return this.read(ref); }

  async read(ref: ObjectRef): Promise<Buffer> {
    return this.checked(ref, async () => {
      const bytes = await readFile(this.objectPath(ref));
      if (bytes.length !== ref.size || hash(bytes) !== ref.digest.slice(7)) throw new Error("Object integrity failure");
      return bytes;
    });
  }

  /** A missing or corrupt admitted object is tampering evidence: stop trusting any admission. */
  private async checked<T>(ref: ObjectRef, operation: () => Promise<T>): Promise<T> {
    try { return await operation(); } catch (error) {
      if (this.admitted.has(admissionKey(ref))) { this.admitted.clear(); this.admissionGeneration++; }
      throw error;
    }
  }

  /**
   * Admission is existence evidence, not content evidence, and the guard is one-directional — a hit
   * proves only that a regular file is still there, never that its bytes are the ones verified. A
   * missing object, or one replaced by a directory or a symlink, revokes every admission so the caller
   * falls back to its own read or verify path, which fails closed on bytes that are not there.
   */
  private async dropIfVanished(ref: ObjectRef): Promise<void> {
    try { if ((await lstat(this.objectPath(ref))).isFile()) return; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    this.admitted.clear();
    this.admissionGeneration++;
  }

  async putRecord<T>(kind: string, value: T, dependencies: ObjectRef[] = []): Promise<AgentStateRef> {
    return this.writeRecord(kind, value, dependencies, false);
  }

  /** Persist a record using JSON wire semantics (omitting undefined properties,
   *  calling `.toJSON()`, coercing non-finite numbers to null) in one pass. */
  async putJsonRecord<T>(kind: string, value: T, dependencies: ObjectRef[] = []): Promise<AgentStateRef> {
    return this.writeRecord(kind, value, dependencies, true);
  }

  private async writeRecord<T>(kind: string, value: T, dependencies: ObjectRef[], jsonWire: boolean): Promise<AgentStateRef> {
    for (const ref of dependencies) assertRef(ref);
    // Dependencies embedded in values cannot silently escape closure validation.
    const found = new Map<string, ObjectRef>();
    const encodedValue = encodeJcs(value, { jsonWire, kind, deps: found });
    for (const ref of dependencies) found.set(canonicalize(ref), ref);
    const sortedDeps = [...found.keys()].sort();
    if (!kind.isWellFormed()) throw new Error("JCS rejects lone surrogates");
    const encodedRecord = `{"dependencies":[${sortedDeps.join(",")}],"kind":${JSON.stringify(kind)},"schemaVersion":1,"value":${encodedValue}}`;
    return this.put("agent-state", encodedRecord, RECORD_MEDIA_TYPE);
  }

  async readRecord<T = unknown>(ref: AgentStateRef, kind?: string): Promise<RecordObject<T>> {
    assertRef(ref, "agent-state");
    if (ref.mediaType !== RECORD_MEDIA_TYPE) throw new Error("Expected record media type");
    const bytes = await this.readState(ref);
    const record = JSON.parse(bytes.toString("utf8")) as RecordObject<T>;
    if (record.schemaVersion !== 1 || typeof record.kind !== "string" || !Array.isArray(record.dependencies)
      || (kind && record.kind !== kind) || canonicalize(record) !== bytes.toString("utf8")) throw new Error("Unsupported or invalid record schema");
    const declared = new Set(record.dependencies.map((dependency) => { assertRef(dependency); return canonicalize(dependency); }));
    const verifyEdges = (value: unknown): void => {
      if (!value || typeof value !== "object") return;
      if ("pool" in value && "digest" in value) {
        assertRef(value as ObjectRef);
        if (!declared.has(canonicalize(value))) throw new Error("Undeclared record dependency");
      } else for (const child of Object.values(value)) verifyEdges(child);
    };
    verifyEdges(record.value);
    return record;
  }

  private sameIdentity(left: ObjectIdentity, right: ObjectIdentity): boolean {
    return left.dev === right.dev && left.ino === right.ino && left.size === right.size
      && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
  }

  /** Returns how many objects were read and hashed. */
  private async validateReachable(root: AgentStateRef, trustAdmitted: boolean): Promise<number> {
    const generation = this.admissionGeneration;
    const visited = new Set<string>();
    const pending: ObjectRef[] = [root];
    // Admit only after the complete closure succeeds.
    const verified = new Map<string, boolean>();
    let rehashed = 0;
    while (pending.length) {
      const ref = pending.pop()!;
      assertRef(ref);
      const key = canonicalize(ref);
      if (visited.has(key)) continue;
      visited.add(key);
      const asRecord = ref.mediaType === RECORD_MEDIA_TYPE;
      // Both admitted readers re-check existence first: an admission covers bytes this instance
      // verified, not their continued presence, so a vanished object must be verified (and fail) instead
      // of being skipped as an already-checked closure.
      if (trustAdmitted && this.admitted.has(admissionKey(ref))) await this.dropIfVanished(ref);
      const known = this.admitted.get(admissionKey(ref));
      // An admitted record already had its closure verified, so stop here.
      if (trustAdmitted && (known === true || (known === false && !asRecord))) continue;
      if (asRecord) {
        assertRef(ref, "agent-state");
        pending.push(...(await this.readRecord(ref as AgentStateRef)).dependencies);
      } else await this.verifyRef(ref);
      rehashed++;
      verified.set(admissionKey(ref), asRecord || verified.get(admissionKey(ref)) === true);
    }
    if (generation === this.admissionGeneration) {
      for (const [key, asRecord] of verified) this.admitted.set(key, asRecord || this.admitted.get(key) === true);
    }
    return rehashed;
  }

  /** Full byte-and-hash audit of every object reachable from root; never skips admitted objects. */
  async validateClosure(root: AgentStateRef): Promise<number> {
    return this.validateReachable(root, false);
  }

  /** Ref-commit validation: verify only objects this instance has not admitted yet. */
  async validateClosureForCommit(root: AgentStateRef): Promise<number> {
    return this.validateReachable(root, true);
  }
}

export type TreeEntry =
  | { name: string; type: "file"; executable: number; content: DataRef }
  | { name: string; type: "directory"; tree: AgentStateRef }
  | { name: string; type: "symlink"; target: string }
  /** A directory excluded from the snapshot by name; restore/fork report it. */
  | { name: string; type: "excluded" };
export interface WorkspaceTree { entries: TreeEntry[] }

interface WorkspaceIgnorePolicy {
  hasWorkspacePythonToolingMarker(entryNames: Iterable<string>): boolean;
  WORKSPACE_TOOLING_DIRECTORIES: readonly string[];
}

let workspaceIgnorePolicyPromise: Promise<WorkspaceIgnorePolicy> | undefined;

/** Generated/tooling defaults come from the shared workspace policy, loaded on
 *  first snapshot rather than at module import so no-build callers of CasStore
 *  do not need the schema package's built output. */
function loadWorkspaceIgnorePolicy(): Promise<WorkspaceIgnorePolicy> {
  workspaceIgnorePolicyPromise ??= import("@sciencediscovery/schema");
  return workspaceIgnorePolicyPromise;
}

export interface SnapshotWorkspaceMetrics {
  files: number;
  directories: number;
  symlinks: number;
  excluded: number;
  bytesHashed: number;
  bytesCopied: number;
  cacheHits: number;
  reverifiedObjects: number;
  workerHashedFiles: number;
  totalMs: number;
  hashMs: number;
  treePutMs: number;
}

export interface SnapshotWorkspaceOptions {
  /** Directory basenames to skip at any depth and record as `excluded` entries. */
  exclude?: readonly string[];
  /** Optional non-intrusive timing and throughput counters for diagnostics. */
  onMetrics?: (metrics: SnapshotWorkspaceMetrics) => void;
}

const sharedStores = new Map<string, VersionStore>();

/** Process-scoped store cache so consecutive runs and subagents reuse verified
 *  object admissions and source-file identities for the same data directory. */
export function sharedVersionStore(dataDir: string): VersionStore {
  const key = resolve(dataDir);
  let store = sharedStores.get(key);
  if (!store) {
    store = new VersionStore(key);
    sharedStores.set(key, store);
  }
  return store;
}

/** Caller must settle workspace writers first. Never follow symlinks, including raw-byte names. */
export async function snapshotWorkspace(store: VersionStore, root: string, options: SnapshotWorkspaceOptions = {}): Promise<AgentStateRef> {
  const startedAt = performance.now();
  const metrics: SnapshotWorkspaceMetrics = {
    files: 0, directories: 0, symlinks: 0, excluded: 0,
    bytesHashed: 0, bytesCopied: 0, cacheHits: 0, reverifiedObjects: 0, workerHashedFiles: 0,
    totalMs: 0, hashMs: 0, treePutMs: 0,
  };
  const useDefaultPolicy = options.exclude === undefined;
  const policy = useDefaultPolicy ? await loadWorkspaceIgnorePolicy() : undefined;
  const exclude = new Set(options.exclude ?? policy!.WORKSPACE_TOOLING_DIRECTORIES);
  const concurrency = 4;
  // Bound descriptors and read buffers across nested directories, not per
  // directory. Every file still goes through full content verification.
  let readers = 0;
  const waiting: Array<() => void> = [];
  let failure: { error: unknown } | undefined;
  const withReader = async <T>(operation: () => Promise<T>): Promise<T> => {
    if (readers === concurrency) await new Promise<void>(resolve => waiting.push(resolve));
    else readers++;
    try {
      if (failure) throw failure.error;
      return await operation();
    } finally {
      const next = waiting.shift();
      if (next) next(); else readers--;
    }
  };
  const scan = async (path: Buffer, rootDirectory = false): Promise<AgentStateRef | "excluded"> => {
    const before = await lstat(path, { bigint: true });
    if (!before.isDirectory()) throw new Error("Workspace root must be a directory, not a symlink");
    const names = (await readdir(path, { encoding: "buffer" })).sort(Buffer.compare);
    if (!rootDirectory && useDefaultPolicy && policy !== undefined
      && policy.hasWorkspacePythonToolingMarker(names.map((name) => name.toString("utf8")))) {
      return "excluded";
    }
    metrics.directories++;
    const entries: TreeEntry[] = new Array(names.length);
    const readEntry = async (name: Buffer): Promise<TreeEntry> => {
      const child = Buffer.concat([path, Buffer.from("/"), name]);
      const info = await lstat(child, { bigint: true });
      const encoded = name.toString("base64url");
      if (info.isDirectory() && exclude.has(name.toString("utf8"))) {
        // Excluded directories are neither traversed nor stability-checked:
        // the whole point is to stop paying their per-file cost.
        metrics.excluded++;
        return { name: encoded, type: "excluded" };
      }
      let entry: TreeEntry;
      if (info.isSymbolicLink()) {
        metrics.symlinks++;
        entry = { name: encoded, type: "symlink", target: (await readlink(child, { encoding: "buffer" })).toString("base64url") };
      } else if (info.isDirectory()) {
        const subtree = await scan(child);
        if (subtree === "excluded") {
          metrics.excluded++;
          return { name: encoded, type: "excluded" };
        }
        entry = { name: encoded, type: "directory", tree: subtree };
      } else if (info.isFile()) {
        metrics.files++;
        const content = await withReader(async () => {
          const file = await open(child, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            const opened = await file.stat({ bigint: true });
            if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev) throw new Error("Workspace changed during snapshot");
            const content = await store.putWorkspaceFile(child, file);
            const after = await file.stat({ bigint: true });
            if (opened.size !== after.size || opened.mtimeNs !== after.mtimeNs || opened.ctimeNs !== after.ctimeNs) throw new Error("Workspace changed during snapshot");
            return content;
          } finally { await file.close(); }
        });
        entry = { name: encoded, type: "file", executable: Number(info.mode & 0o111n), content };
      } else throw new Error("Workspace snapshot rejects FIFO, socket and device files");
      const after = await lstat(child, { bigint: true });
      if (info.ino !== after.ino || info.dev !== after.dev || info.ctimeNs !== after.ctimeNs) throw new Error("Workspace changed during snapshot");
      return entry;
    };
    let next = 0;
    // Drain every started reader on failure before the caller releases its
    // workspace lease. Stable indices keep byte-order tree identities intact.
    await Promise.all(Array.from({ length: Math.min(concurrency, names.length) }, async () => {
      while (!failure) {
        const index = next++;
        const name = names[index];
        if (!name) return;
        try { entries[index] = await readEntry(name); }
        catch (error) { failure ??= { error }; }
      }
    }));
    if (failure) throw failure.error;
    const after = await lstat(path, { bigint: true });
    if (before.ino !== after.ino || before.ctimeNs !== after.ctimeNs) throw new Error("Workspace changed during snapshot");
    const treeStarted = performance.now();
    const treeRef = await store.putRecord("WorkspaceTree", { entries } satisfies WorkspaceTree);
    metrics.treePutMs += performance.now() - treeStarted;
    return treeRef;
  };
  return snapshotMetricsStorage.run(metrics, async () => {
    try {
      const tree = await scan(Buffer.from(resolve(root)), true);
      if (tree === "excluded") throw new Error("Workspace root must be a directory, not a symlink");
      return tree;
    } finally {
      metrics.totalMs = performance.now() - startedAt;
      options.onMetrics?.(metrics);
    }
  });
}

export class RefConflictError extends Error {}

export class RefStore {
  private constructor(private readonly db: DatabaseSync) {}

  static async open(store: VersionStore): Promise<RefStore> {
    await store.initialize();
    const db = new DatabaseSync(toNamespacedPath(resolve(store.dataDir, "versioning", "refs.sqlite")));
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS live_refs (name TEXT PRIMARY KEY, target TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS history_refs (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, target TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS history_by_name ON history_refs(name, id);`);
    return new RefStore(db);
  }

  head(name: string): AgentStateRef | null {
    const row = this.db.prepare("SELECT target FROM live_refs WHERE name=?").get(name);
    return row ? JSON.parse(row.target as string) as AgentStateRef : null;
  }

  history(name: string): AgentStateRef[] {
    return this.db.prepare("SELECT target FROM history_refs WHERE name=? ORDER BY id").all(name)
      .map((row) => JSON.parse(row.target as string) as AgentStateRef);
  }

  /** Durable publication order, not file mtime or RPC completion time. */
  publicationSequence(name: string, target?: AgentStateRef): number | undefined {
    const row = target
      ? this.db.prepare("SELECT id FROM history_refs WHERE name=? AND target=? ORDER BY id DESC LIMIT 1").get(name, canonicalize(target))
      : this.db.prepare("SELECT id FROM history_refs WHERE name=? ORDER BY id DESC LIMIT 1").get(name);
    return row ? Number(row.id) : undefined;
  }

  roots(): AgentStateRef[] {
    return this.db.prepare("SELECT target FROM live_refs UNION SELECT target FROM history_refs").all()
      .map((row) => JSON.parse(row.target as string) as AgentStateRef);
  }

  /** Exact namespace, not SQL LIKE. Authorization belongs to the caller. */
  list(prefix: string): Array<{ name: string; target: AgentStateRef }> {
    return this.db.prepare("SELECT name,target FROM live_refs WHERE substr(name,1,?)=? ORDER BY name").all(prefix.length, prefix)
      .map(row => ({ name: String(row.name), target: JSON.parse(String(row.target)) as AgentStateRef }));
  }

  /** Closure is checked immediately before entering the synchronous transaction. No deletion API exists. */
  async commit(store: VersionStore, name: string, expected: AgentStateRef | null, target: AgentStateRef,
    fault?: (point: "before-transaction" | "after-live-ref") => void): Promise<void> {
    if (!name || name.length > 512 || /[\x00-\x1f]/.test(name)) throw new Error("Invalid ref name");
    assertRef(target, "agent-state");
    await store.validateClosureForCommit(target);
    fault?.("before-transaction");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (canonicalize(this.head(name)) !== canonicalize(expected)) throw new RefConflictError("Agent head changed");
      this.db.prepare("INSERT INTO live_refs(name,target) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET target=excluded.target").run(name, canonicalize(target));
      fault?.("after-live-ref");
      this.db.prepare("INSERT INTO history_refs(name,target) VALUES(?,?)").run(name, canonicalize(target));
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  close(): void { this.db.close(); }
}

export interface TrajectoryStep {
  startedAt?: string;
  finishedAt?: string;
  agentId: string;
  trajectoryId: string;
  turn: number;
  parent: AgentStateRef | null;
  revision: AgentStateRef;
  before: AgentStateRef;
  after: AgentStateRef;
  context: AgentStateRef;
  modelContext: AgentStateRef;
  actions: AgentStateRef[];
  childTrajectories: AgentStateRef[];
  eventSegments: { stream: string; start: number; end: number; events: AgentStateRef }[];
}

/** One queue per coordinator; SQLite expected-head comparison also protects independent processes. */
export class StepCommitCoordinator {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private readonly store: VersionStore, private readonly refs: RefStore, readonly name: string) {}

  commit(step: TrajectoryStep, fault?: Parameters<RefStore["commit"]>[4]): Promise<AgentStateRef> {
    const operation = this.tail.then(async () => {
      if (!Number.isSafeInteger(step.turn) || step.turn < 0 || !step.agentId || !step.trajectoryId) throw new Error("Invalid Step identity");
      await this.store.readRecord(step.revision, "AgentRevision");
      await this.store.readRecord(step.context, "ContextAssemblyRecord");
      await this.store.readRecord(step.modelContext, "ModelContextSnapshot");
      for (const stateRef of [step.before, step.after]) {
        const state = (await this.store.readRecord<{ agentId: string; agentRevision: AgentStateRef }>(stateRef, "AgentStateSnapshot")).value;
        if (state.agentId !== step.agentId || canonicalize(state.agentRevision) !== canonicalize(step.revision)) throw new Error("Step state belongs to a different Agent or Revision");
      }
      if (step.parent) {
        const parent = (await this.store.readRecord<TrajectoryStep>(step.parent, "TrajectoryStep")).value;
        if (parent.agentId !== step.agentId) throw new Error("Step parent belongs to a different Agent");
      }
      for (const child of step.childTrajectories) await this.store.readRecord(child, "TrajectoryStep");
      for (const segment of step.eventSegments) {
        if (!Number.isSafeInteger(segment.start) || !Number.isSafeInteger(segment.end) || segment.start < 0 || segment.end < segment.start) throw new Error("Invalid event range");
        const value = (await this.store.readRecord<{ stream: string; events: unknown[] }>(segment.events, "EventSegment")).value;
        if (value.stream !== segment.stream || value.events.length !== segment.end - segment.start) throw new Error("Event segment mismatch");
      }
      const ref = await this.store.putRecord("TrajectoryStep", step);
      await this.refs.commit(this.store, this.name, step.parent, ref, fault);
      return ref;
    });
    this.tail = operation.catch(() => undefined);
    return operation;
  }
}
