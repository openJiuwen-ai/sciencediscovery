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
import { createReadStream } from "node:fs";
import { lstat, open, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";

import type { CasObjectRef } from "@sciencediscovery/schema";
import { VersionStore, type ObjectRef, type Pool } from "./versioning.js";

export * from "./versioning.js";
export * from "./workspace-lease.js";
export * from "./workspace-lifecycle.js";
export * from "./workspace-snapshot.js";
export * from "./workspace-copy.js";
export * from "./external-workspaces.js";

export interface ContentStore {
  hash(content: string | Buffer): string;
  has(hash: string): Promise<boolean>;
  /** Presence only: no payload read, so the caller can decide before streaming. */
  exists(hash: string): Promise<boolean>;
  /**
   * The stored byte length from file metadata, or `undefined` when no layout has
   * the object. Never reads or verifies the payload; callers that need verified
   * bytes must use `read` or `stream`.
   */
  storedSize(hash: string): Promise<number | undefined>;
  put(content: string | Buffer): Promise<CasObjectRef>;
  putFile(path: string): Promise<CasObjectRef>;
  read(hash: string): Promise<Buffer>;
  verify(hash: string): Promise<boolean>;
}

export function sha256(content: string | Buffer): string {
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return createHash("sha256").update(bytes).digest("hex");
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Raised when every copy of an object is present but none matches its hash. */
class CasIntegrityError extends Error {
  constructor() {
    super("CAS integrity failure");
    this.name = "CasIntegrityError";
  }
}

/** Legacy hash facade: dual-pool writes, compatible reads of the old mixed layout. */
export class CasStore implements ContentStore {
  constructor(private readonly dataDir: string, private readonly pool: Pool = "agent-state") {}

  private objectPath(hash: string): string {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid CAS hash");
    return resolve(this.dataDir, "versioning", this.pool, "blobs", "sha256", hash);
  }

  hash(content: string | Buffer): string {
    return sha256(content);
  }

  async put(content: string | Buffer): Promise<CasObjectRef> {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const hash = this.hash(bytes);
    await new VersionStore(this.dataDir).put(this.pool, bytes);
    return { hash, size: bytes.length };
  }

  async putFile(sourcePath: string): Promise<CasObjectRef> {
    const ref = await new VersionStore(this.dataDir).putFile(this.pool, sourcePath);
    return { hash: ref.digest.slice(7), size: ref.size };
  }

  async has(hash: string): Promise<boolean> {
    try {
      await this.read(hash);
      return true;
    } catch (error) {
      // A corrupt object is not usable, so has() answers as verify() does: absent.
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as Error).message === "CAS integrity failure") return false;
      throw error;
    }
  }

  /**
   * Whether the object has a file in any layout, without reading its payload.
   *
   * `has()` answers through `read()`, so it buffers the whole object and verifies
   * it. A caller that only needs to know the object is there — the package
   * inventory, which then streams the same bytes into the archive — would pay the
   * largest allocation of the export for an answer it throws away (#1216 F1).
   *
   * The layouts are the ones `read()` walks, so a copy in the other pool or in the
   * legacy tree is still present. Integrity is deliberately not part of the answer:
   * `stream()` verifies every candidate before the first byte leaves the store, so
   * an object whose copies are all corrupt reads as present here and then fails the
   * write loudly instead of being dropped as missing.
   */
  async exists(hash: string): Promise<boolean> {
    for (const path of this.readPaths(hash)) {
      try {
        await stat(path);
        return true;
      } catch (error) {
        // Only a missing copy falls through to the next layout; any other
        // filesystem failure is this store's problem, not the object's.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return false;
  }

  /**
   * The object's length from file metadata, without reading its payload.
   *
   * A size preview only needs the number. `stream()` would hash the file twice
   * before returning its first byte, which made the "metadata only" estimate the
   * most expensive read in the export (#1365). Integrity is not part of this
   * answer: the writer still verifies every object it copies, so a corrupt copy
   * reads as present here and then fails the export loudly instead of being
   * silently sized as if it were intact.
   *
   * When more than one layout exists with different lengths, the answer is
   * `undefined`: the caller must use `read()` so it sizes the same intact copy
   * the writer would fall back to. Returning the first layout's shorter length
   * would under-count an object whose primary copy is truncated.
   */
  async storedSize(hash: string): Promise<number | undefined> {
    const sizes = new Set<number>();
    for (const path of this.readPaths(hash)) {
      try {
        const info = await lstat(path);
        if (info.isFile()) sizes.add(info.size);
      } catch (error) {
        // Only a missing copy falls through to the next layout; any other
        // filesystem failure is this store's problem, not the object's.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (!sizes.size || sizes.size > 1) return undefined;
    return [...sizes][0];
  }

  async verify(hash: string): Promise<boolean> {
    this.objectPath(hash);
    try {
      return this.hash(await this.read(hash)) === hash;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof CasIntegrityError) return false;
      throw error;
    }
  }

  async read(hash: string): Promise<Buffer> {
    let corrupted = false;
    for (const path of this.readPaths(hash)) {
      let bytes: Buffer;
      try {
        bytes = await readFile(path);
      } catch (error) {
        // Only a missing copy falls through to the next layout; any other
        // filesystem failure is this store's problem, not the object's.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        continue;
      }
      // A corrupt copy in one layout must not hide an intact copy in the next one.
      if (sha256(bytes) !== hash) {
        corrupted = true;
        continue;
      }
      return bytes;
    }
    // Every copy we found is corrupt: report corruption, not a missing object.
    if (corrupted) throw new CasIntegrityError();
    throw Object.assign(new Error("CAS object not found"), { code: "ENOENT" });
  }

  /** Stream immutable content without placing large artifacts in memory. */
  async *stream(hash: string): AsyncGenerator<Buffer> {
    let corrupted = false;
    for (const path of this.readPaths(hash)) {
      // Verify the candidate before the first byte leaves the store: a corrupt copy
      // must fall through to the next layout instead of reaching the caller.
      try { if ((await sha256File(path)) !== hash) { corrupted = true; continue; } }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      let file;
      try { file = await open(path, "r"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      const digest = createHash("sha256");
      try {
        for await (const chunk of file.createReadStream({ autoClose: false })) {
          digest.update(chunk as Buffer);
          yield chunk as Buffer;
        }
        // Second guard: the file could have been replaced between the check and the read.
        if (digest.digest("hex") !== hash) throw new CasIntegrityError();
      } finally { await file.close(); }
      return;
    }
    if (corrupted) throw new CasIntegrityError();
    throw Object.assign(new Error("CAS object not found"), { code: "ENOENT" });
  }

  /** Promote a legacy reference into a typed pool without buffering large historical files. */
  async retain<P extends Pool>(reference: CasObjectRef, pool: P): Promise<ObjectRef<P>> {
    let corrupted = false;
    for (const path of this.readPaths(reference.hash)) {
      try {
        const target = await new VersionStore(this.dataDir).putFile(pool, path);
        if (target.digest !== `sha256:${reference.hash}` || target.size !== reference.size) {
          corrupted = true;
          continue;
        }
        return target;
      } catch (error) {
        // A corrupt copy in one layout must not hide an intact copy in the next one.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
    }
    if (corrupted) throw new Error("Legacy reference integrity failure");
    throw Object.assign(new Error("CAS object not found"), { code: "ENOENT" });
  }

  private readPaths(hash: string): string[] {
    const current = this.objectPath(hash); // validates before resolving any path
    const other = this.pool === "data" ? "agent-state" : "data";
    return [current, resolve(this.dataDir, "versioning", other, "blobs", "sha256", hash),
      resolve(this.dataDir, "cas", "sha256", hash.slice(0, 2), hash)];
  }
}
