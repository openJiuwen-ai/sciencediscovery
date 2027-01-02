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

import { access, copyFile, lstat, mkdir, mkdtemp, open, readdir, rename, rm, stat, type FileHandle } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";

import { isWindowsReservedDeviceName, resolveWorkspaceFile } from "@sciencediscovery/workspace";
import { sha256File } from "@sciencediscovery/cas";
import type { WorkspaceFile } from "@sciencediscovery/schema";

export type WorkspaceConflictPolicy = "reject" | "overwrite" | "rename";

/** Per-file multipart upload default: 1 GiB. 0 = unlimited. */
export const DEFAULT_WORKSPACE_UPLOAD_MAX_FILE_BYTES = 1_073_741_824;
/** Multipart request body default: 10 GiB, aligned with workspace total. 0 = unlimited. */
export const DEFAULT_WORKSPACE_UPLOAD_MAX_REQUEST_BYTES = 10_737_418_240;
/** Align with runner default workspace quota: 10 GiB. 0 = unlimited. */
export const DEFAULT_WORKSPACE_MAX_BYTES = 10_737_418_240;

/**
 * The code a part-header ceiling refusal carries. The ceiling is a bound this
 * server once accepted bodies past, so a caller crossing it is client input:
 * the route answers 400 by this code rather than by the refusal's wording,
 * the way `INVALID_UPLOAD_PATH` keeps a refused name at 400.
 */
export const WORKSPACE_UPLOAD_HEADERS_MALFORMED_CODE = "WORKSPACE_UPLOAD_HEADERS_MALFORMED";

export interface WorkspaceUploadLimits {
  maxFileBytes: number;
  maxRequestBytes: number;
  maxWorkspaceBytes: number;
}

type UploadRefusal = Error & { code: string };

/** A file part whose content was received whole and spooled to a private file. */
export interface SpooledUploadPart {
  fieldName: string;
  /** The received content, written to disk while the request arrived. */
  file: { path: string; size: number };
  filename: string;
  refusal?: undefined;
}

/** A file part refused while it arrived; its content was not kept. */
export interface RefusedUploadPart {
  fieldName: string;
  file?: undefined;
  filename: string;
  /** Why the part was refused. A batch reports it against this entry. */
  refusal: UploadRefusal;
}

export type MultipartUploadPart = SpooledUploadPart | RefusedUploadPart;

/** The file parts of one request, with the spool that holds their content. */
export interface MultipartUploadBatch {
  /** Removes the spooled content; call it once the parts are placed or refused. */
  dispose(): Promise<void>;
  parts: MultipartUploadPart[];
}

export interface WorkspaceUploadItemResult {
  error?: string;
  hash?: string;
  originalName: string;
  path?: string;
  /** Byte size of the uploaded content; absent on failed entries. */
  size?: number;
  status: "created" | "overwritten" | "renamed" | "failed";
}

export interface WorkspaceUploadResult {
  errors: Array<{ error: string; name: string }>;
  files: WorkspaceFile[];
  uploaded: WorkspaceUploadItemResult[];
}

export function parseConflictPolicy(value: string | null | undefined): WorkspaceConflictPolicy {
  const normalized = value?.trim().toLowerCase();
  if (!normalized || normalized === "rename") return "rename";
  if (normalized === "overwrite" || normalized === "reject") return normalized;
  throw new Error("conflict must be one of rename, overwrite, or reject");
}

export function sanitizeUploadFilename(filename: string): string {
  const normalized = filename.replaceAll("\\", "/").trim();
  if (!normalized) {
    throw Object.assign(new Error("Upload filename is missing or invalid"), { code: "INVALID_UPLOAD_PATH" });
  }
  if (normalized.includes("\0")) {
    throw Object.assign(new Error("Upload filename contains a NUL byte"), { code: "INVALID_UPLOAD_PATH" });
  }
  // Reject traversal / absolute / nested paths instead of silently taking basename.
  // Accept only a plain single-segment basename (WSP-003).
  const absoluteOrDrive =
    normalized.startsWith("/")
    || /^[a-zA-Z]:(\/|$)/.test(normalized)
    || normalized.startsWith("//");
  const hasSeparator = normalized.includes("/");
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  const hasTraversal = segments.some((segment) => segment === "." || segment === "..");
  if (absoluteOrDrive || hasSeparator || hasTraversal || normalized === "." || normalized === "..") {
    throw Object.assign(
      new Error("Upload filename must be a plain basename without path separators or traversal"),
      { code: "INVALID_UPLOAD_PATH" },
    );
  }
  const base = basename(normalized);
  if (!base || base === "." || base === "..") {
    throw Object.assign(new Error("Upload filename is missing or invalid"), { code: "INVALID_UPLOAD_PATH" });
  }
  if (isWindowsReservedDeviceName(base)) {
    throw Object.assign(
      new Error(`Upload filename "${base}" is a reserved device name on Windows; rename the file before uploading`),
      { code: "INVALID_UPLOAD_PATH" },
    );
  }
  return base;
}

/**
 * Receive a multipart workspace upload without holding it in memory.
 *
 * A workspace upload may be as large as the request quota (10 GiB by default),
 * far more than the API process should keep resident, so each file's content is
 * written to a private spool file under `dataDir` while it arrives — the same
 * receive-to-disk shape as `readBytesToFile`, which streams a body that is one
 * file and cannot split one that carries several. Both size limits are checked
 * as the bytes arrive: a part past the per-file limit stops being kept at that
 * point and is reported against its own entry, and a request past its limit is
 * refused at once. A refused, malformed or interrupted request leaves no spooled
 * content behind; the caller disposes of the batch once the parts are placed.
 */
export async function readMultipartUploads(
  request: IncomingMessage,
  limits: Pick<WorkspaceUploadLimits, "maxFileBytes" | "maxRequestBytes">,
  dataDir: string,
): Promise<MultipartUploadBatch> {
  const contentType = request.headers["content-type"] ?? "";
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!boundary || boundary.length > 200) {
    throw Object.assign(new Error("Workspace upload must be multipart/form-data with a valid boundary"), {
      code: "UNSUPPORTED_MEDIA_TYPE",
    });
  }

  const reader = new MultipartUploadReader(boundary, limits.maxFileBytes, dataDir);
  let received = 0;
  try {
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      received += buffer.length;
      // maxRequestBytes === 0 means unlimited (same as per-file / workspace quotas)
      if (limits.maxRequestBytes > 0 && received > limits.maxRequestBytes) {
        throw Object.assign(new Error(`Workspace upload exceeds the ${limits.maxRequestBytes} byte limit`), {
          code: "PAYLOAD_TOO_LARGE",
        });
      }
      await reader.push(buffer);
    }
    const parts = reader.finish();
    if (!parts.length) throw new Error("Workspace upload must contain at least one file field");
    return { dispose: () => reader.dispose(), parts };
  } catch (error) {
    await reader.dispose();
    throw error;
  }
}

function fileTooLarge(maxFileBytes: number): UploadRefusal {
  return Object.assign(new Error(`File exceeds the ${maxFileBytes} byte upload limit`), { code: "PAYLOAD_TOO_LARGE" });
}

/**
 * A private directory for the parts of one request, beside the research-package
 * uploads. It is outside every workspace, so the workspace's own quota, listing
 * and version snapshot never see a file that is still arriving.
 */
async function openUploadSpool(dataDir: string): Promise<string> {
  const root = resolve(dataDir, "workspace-uploads");
  await mkdir(root, { recursive: true });
  return await mkdtemp(resolve(root, "upload-"));
}

async function writeAll(handle: FileHandle, bytes: Buffer): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    offset += (await handle.write(bytes, offset, bytes.length - offset)).bytesWritten;
  }
}

const EMPTY: Buffer = Buffer.alloc(0);

/**
 * Finds a fixed byte sequence in a stream. The bytes before a match are handed
 * back; the ones that could still begin a match are kept for the next chunk, so
 * a sequence that falls across two chunks is found as well.
 */
class ByteSearch {
  private carried: Buffer = EMPTY;

  constructor(private readonly needle: Buffer) {}

  split(bytes: Buffer): { before: Buffer; match: boolean; rest: Buffer } {
    const data = this.carried.length > 0 ? Buffer.concat([this.carried, bytes]) : bytes;
    const index = data.indexOf(this.needle);
    if (index >= 0) {
      this.carried = EMPTY;
      return { before: data.subarray(0, index), match: true, rest: data.subarray(index + this.needle.length) };
    }
    // A copy: `data` may be the chunk itself, which the caller keeps using.
    this.carried = Buffer.from(data.subarray(data.length - Math.min(this.needle.length - 1, data.length)));
    return { before: data.subarray(0, data.length - this.carried.length), match: false, rest: EMPTY };
  }
}

/**
 * One part's headers are held in memory while they arrive, so they have a
 * ceiling of their own; without it an endless header line would grow the
 * process the way an endless file used to. This is the HTTP server's own
 * header ceiling (`--max-http-header-size`), far above any `Content-Disposition`.
 */
const MAX_PART_HEADER_BYTES = 16 * 1024;

/**
 * Splits a multipart body while it arrives.
 *
 * A part's headers are held in memory only up to `MAX_PART_HEADER_BYTES`; a
 * file part's content goes straight to its spool file, so nothing that grows
 * with the upload is ever kept in memory. The accepted bodies and the refusals
 * are those of the whole-body parser this replaces: the first `--boundary` may
 * be preceded by anything, every delimiter must be followed by exactly a line
 * break or the closing `--`, and a part ends at the first `\r\n--boundary`.
 */
class MultipartUploadReader {
  private readonly closing = Buffer.from("--");
  private readonly lineBreak = Buffer.from("\r\n");
  private readonly bodyStart: ByteSearch;
  private readonly headerEnd = new ByteSearch(Buffer.from("\r\n\r\n"));
  private readonly partEnd: ByteSearch;
  private state: "preamble" | "delimiter" | "headers" | "content" | "epilogue" = "preamble";
  /** The one byte a two-byte delimiter marker may be split after; the headers while they arrive. */
  private carried: Buffer = EMPTY;
  private headers: Buffer = EMPTY;
  private readonly parts: MultipartUploadPart[] = [];
  private part: SpooledUploadPart | undefined;
  private handle: FileHandle | undefined;
  private spool: string | undefined;

  constructor(boundary: string, private readonly maxFileBytes: number, private readonly dataDir: string) {
    this.bodyStart = new ByteSearch(Buffer.from(`--${boundary}`));
    this.partEnd = new ByteSearch(Buffer.from(`\r\n--${boundary}`));
  }

  async push(bytes: Buffer): Promise<void> {
    let rest = bytes;
    for (;;) {
      if (this.state === "epilogue") return;
      if (this.state === "preamble") {
        const found = this.bodyStart.split(rest);
        if (!found.match) return;
        rest = found.rest;
        this.state = "delimiter";
      } else if (this.state === "delimiter") {
        // `--boundary` opens the body or follows a part; the next two bytes say
        // which: `--` closes the body, a line break starts the part's headers.
        const head = this.carried.length > 0 ? Buffer.concat([this.carried, rest]) : rest;
        if (head.length < 2) {
          this.carried = head;
          return;
        }
        this.carried = EMPTY;
        const marker = head.subarray(0, 2);
        rest = head.subarray(2);
        if (marker.equals(this.closing)) {
          this.state = "epilogue";
          return;
        }
        if (!marker.equals(this.lineBreak)) throw new Error("Workspace upload multipart body is malformed");
        this.state = "headers";
      } else if (this.state === "headers") {
        const found = this.headerEnd.split(rest);
        this.headers = Buffer.concat([this.headers, found.before]);
        if (this.headers.length > MAX_PART_HEADER_BYTES) {
          throw Object.assign(new Error("Workspace upload multipart headers are malformed"), {
            code: WORKSPACE_UPLOAD_HEADERS_MALFORMED_CODE,
          });
        }
        if (!found.match) return;
        rest = found.rest;
        await this.beginPart(this.headers);
        this.headers = EMPTY;
        this.state = "content";
      } else {
        const found = this.partEnd.split(rest);
        await this.receiveContent(found.before);
        if (!found.match) return;
        rest = found.rest;
        await this.endPart();
        this.state = "delimiter";
      }
    }
  }

  /** Ends the body; the parts that were complete are the ones returned. */
  finish(): MultipartUploadPart[] {
    if (this.state === "headers") throw new Error("Workspace upload multipart headers are malformed");
    if (this.state === "content") throw new Error("Workspace upload multipart body has no closing boundary");
    if (this.state === "delimiter") throw new Error("Workspace upload multipart body is malformed");
    return this.parts;
  }

  /** Removes what was received so far, for a request that was refused or interrupted. */
  async dispose(): Promise<void> {
    await this.endPart().catch(() => undefined);
    if (this.spool) await rm(this.spool, { recursive: true, force: true }).catch(() => undefined);
  }

  private async beginPart(headerBytes: Buffer): Promise<void> {
    const headers = headerBytes.toString("utf8");
    const contentDisposition = headers.split("\r\n").find((line) => /^content-disposition:/i.test(line));
    const parameters = contentDisposition ? contentDispositionParameters(contentDisposition) : new Map<string, string>();
    const fieldName = parameters.get("name") ?? "";
    // RFC 7578 4.2: only `filename*` is percent-encoded; a plain `filename`
    // is sent verbatim (browsers escape only quote, CR and LF).
    // RFC 6266 4.3: prefer `filename*`, but an unusable one (empty or not
    // decodable) must not shadow a usable plain `filename`.
    const extendedFilename = parameters.get("filename*");
    const filename = (extendedFilename === undefined ? undefined : decodeExtendedFilename(extendedFilename))
      ?? parameters.get("filename");
    if ((fieldName !== "file" && fieldName !== "files") || !filename) return;
    // Keep 0-byte parts: empty templates/placeholders are valid uploads.
    this.spool ??= await openUploadSpool(this.dataDir);
    const part: SpooledUploadPart = { fieldName, file: { path: join(this.spool, `part-${this.parts.length}`), size: 0 }, filename };
    this.handle = await open(part.file.path, "wx");
    this.part = part;
    this.parts.push(part);
  }

  /** Keeps the content of the part being received, or drains it once the part was refused. */
  private async receiveContent(bytes: Buffer): Promise<void> {
    const part = this.part;
    const handle = this.handle;
    if (bytes.length === 0 || !part || !handle) return;
    if (this.maxFileBytes > 0 && part.file.size + bytes.length > this.maxFileBytes) {
      // Past the per-file limit while it arrives: stop keeping it here. The
      // request is still well-formed, so the rest of this part is drained and
      // the entry fails on its own, the way an oversized file always has.
      await handle.close().catch(() => undefined);
      this.handle = undefined;
      await rm(part.file.path, { force: true });
      this.parts[this.parts.indexOf(part)] = { fieldName: part.fieldName, filename: part.filename, refusal: fileTooLarge(this.maxFileBytes) };
      return;
    }
    await writeAll(handle, bytes);
    part.file.size += bytes.length;
  }

  private async endPart(): Promise<void> {
    const handle = this.handle;
    this.handle = undefined;
    this.part = undefined;
    await handle?.close();
  }
}

/**
 * Split `Content-Disposition` parameters the way a multipart part is written:
 * `;` separates parameters only outside a quoted-string, and a quoted value
 * runs to its closing quote, where a backslash escapes the next character.
 * The disposition type before the first `;` is not a parameter.
 */
function contentDispositionParameters(header: string): Map<string, string> {
  const parameters = new Map<string, string>();
  const value = header.slice(header.indexOf(":") + 1);
  let index = value.indexOf(";");
  while (index >= 0 && index < value.length) {
    while (index < value.length && (value[index] === ";" || /\s/.test(value[index]!))) index += 1;
    if (index >= value.length) break;
    const equals = value.indexOf("=", index);
    if (equals < 0) break;
    const separator = value.indexOf(";", index);
    if (separator >= 0 && separator < equals) {
      index = separator + 1;
      continue;
    }
    const name = value.slice(index, equals).trim().toLowerCase();
    index = equals + 1;
    let parsed = "";
    if (value[index] === '"') {
      index += 1;
      while (index < value.length && value[index] !== '"') {
        if (value[index] === "\\" && index + 1 < value.length) index += 1;
        parsed += value[index];
        index += 1;
      }
      if (value[index] === '"') index += 1;
    } else {
      const end = value.indexOf(";", index);
      parsed = (end < 0 ? value.slice(index) : value.slice(index, end)).trim();
      index = end < 0 ? value.length : end;
    }
    if (name && !parameters.has(name)) parameters.set(name, parsed);
  }
  return parameters;
}

/**
 * RFC 5987 value (`charset'lang'percent-encoded`), decoded exactly once.
 * Returns `undefined` when the value carries no usable name (empty, empty after
 * decoding, or not percent-decodable) so the caller can fall back to `filename`.
 */
function decodeExtendedFilename(value: string): string | undefined {
  const encoded = /^[^']*'[^']*'(.*)$/.exec(value)?.[1] ?? value;
  const trimmed = encoded.trim();
  if (!trimmed) return undefined;
  try {
    return decodeURIComponent(trimmed).trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function measureWorkspaceBytes(workspaceRoot: string): Promise<number> {
  let total = 0;
  async function visit(directory: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = resolve(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await visit(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const metadata = await stat(fullPath);
      total += metadata.size;
    }
  }
  await visit(workspaceRoot);
  return total;
}

async function assertSafeWorkspaceTarget(workspaceRoot: string, relativePath: string): Promise<string> {
  const target = resolveWorkspaceFile(workspaceRoot, relativePath);
  const root = resolve(workspaceRoot);
  let current = root;
  const segments = relative(root, target).split(sep).filter(Boolean);
  for (let index = 0; index < segments.length; index += 1) {
    current = resolve(current, segments[index]!);
    let metadata;
    try {
      metadata = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
    if (metadata.isSymbolicLink()) {
      throw new Error(`Path escapes the workspace through a symbolic link: ${relativePath}`);
    }
    if (index < segments.length - 1 && !metadata.isDirectory()) {
      throw new Error(`Upload path parent is not a directory: ${relativePath}`);
    }
    if (index === segments.length - 1 && !metadata.isFile() && !metadata.isDirectory()) {
      throw new Error(`Refusing to write special device path: ${relativePath}`);
    }
  }
  return target;
}

export async function allocateUploadPath(
  workspaceRoot: string,
  filename: string,
  conflict: WorkspaceConflictPolicy,
): Promise<{ path: string; status: "created" | "overwritten" | "renamed" }> {
  const safeName = sanitizeUploadFilename(filename);
  const primary = await assertSafeWorkspaceTarget(workspaceRoot, safeName);
  try {
    await access(primary);
  } catch {
    return { path: safeName, status: "created" };
  }
  if (conflict === "reject") {
    throw Object.assign(new Error(`File already exists: ${safeName}`), { code: "CONFLICT" });
  }
  if (conflict === "overwrite") {
    return { path: safeName, status: "overwritten" };
  }
  const extension = extname(safeName);
  const stem = extension ? safeName.slice(0, -extension.length) : safeName;
  for (let index = 1; index < 10_000; index += 1) {
    const candidateName = `${stem}-${index}${extension}`;
    const candidate = await assertSafeWorkspaceTarget(workspaceRoot, candidateName);
    try {
      await access(candidate);
    } catch {
      return { path: candidateName, status: "renamed" };
    }
  }
  throw new Error(`Could not allocate a unique name for ${safeName}`);
}

export async function writeWorkspaceUpload(options: {
  /** Refuse an allocated path before any filesystem write (artifact identity). */
  assertArtifactPath?: (path: string) => void | Promise<void>;
  conflict: WorkspaceConflictPolicy;
  /** The content, already received and spooled to a file (see `readMultipartUploads`). */
  file: { path: string; size: number };
  filename: string;
  limits: WorkspaceUploadLimits;
  workspaceRoot: string;
  workspaceBytes?: number;
}): Promise<WorkspaceUploadItemResult & { absolutePath: string; bytesWritten: number }> {
  const originalName = sanitizeUploadFilename(options.filename);
  if (options.limits.maxFileBytes > 0 && options.file.size > options.limits.maxFileBytes) {
    throw fileTooLarge(options.limits.maxFileBytes);
  }
  const allocation = await allocateUploadPath(options.workspaceRoot, originalName, options.conflict);
  const target = await assertSafeWorkspaceTarget(options.workspaceRoot, allocation.path);
  const currentBytes = options.workspaceBytes ?? await measureWorkspaceBytes(options.workspaceRoot);
  let replacedBytes = 0;
  if (allocation.status === "overwritten") {
    try {
      replacedBytes = (await stat(target)).size;
    } catch {
      replacedBytes = 0;
    }
  }
  if (
    options.limits.maxWorkspaceBytes > 0
    && currentBytes - replacedBytes + options.file.size > options.limits.maxWorkspaceBytes
  ) {
    throw Object.assign(
      new Error(`Upload would exceed the ${options.limits.maxWorkspaceBytes} byte workspace quota`),
      { code: "QUOTA_EXCEEDED" },
    );
  }
  // Allocation is finished (including a rename for a unique name), so this is
  // the exact path that would be written. Refuse before mkdir/write: on a
  // case-insensitive desktop filesystem REPORT.md would otherwise replace the
  // existing report.md before the catalog guard runs.
  await options.assertArtifactPath?.(allocation.path);
  await mkdir(dirname(target), { recursive: true });
  const staging = `${target}.uploading-${process.pid}-${Date.now()}`;
  let hash: string;
  try {
    // The spooled content is moved, never read back into memory: a rename keeps
    // it one copy on disk while the spool is on the workspace's filesystem, and
    // a workspace on another volume is copied instead.
    try {
      await rename(options.file.path, staging);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      await copyFile(options.file.path, staging);
    }
    const staged = await lstat(staging);
    if (!staged.isFile()) throw new Error("Upload staging path is not a regular file");
    hash = await readFileSha256(staging);
    await rename(staging, target);
  } catch (error) {
    await rm(staging, { force: true }).catch(() => undefined);
    throw error;
  }
  return {
    absolutePath: target,
    bytesWritten: options.file.size,
    hash,
    originalName,
    path: allocation.path,
    status: allocation.status,
  };
}

export async function uploadWorkspaceParts(options: {
  assertArtifactPath?: (path: string) => void | Promise<void>;
  conflict: WorkspaceConflictPolicy;
  limits: WorkspaceUploadLimits;
  listFiles: () => Promise<WorkspaceFile[]>;
  parts: MultipartUploadPart[];
  registerArtifact?: (path: string) => Promise<void>;
  workspaceRoot: string;
}): Promise<WorkspaceUploadResult> {
  const uploaded: WorkspaceUploadItemResult[] = [];
  const errors: Array<{ error: string; name: string }> = [];
  let invalidNameFailures = 0;
  let firstInvalidName: (Error & { code?: string }) | undefined;
  let workspaceBytes = await measureWorkspaceBytes(options.workspaceRoot);
  for (const part of options.parts) {
    try {
      // A part refused while it arrived (past the per-file limit) fails on its
      // own here, exactly as an oversized file did once it was fully read.
      if (part.refusal) throw part.refusal;
      if (options.limits.maxFileBytes > 0 && part.file.size > options.limits.maxFileBytes) {
        throw fileTooLarge(options.limits.maxFileBytes);
      }
      const written = await writeWorkspaceUpload({
        ...(options.assertArtifactPath ? { assertArtifactPath: options.assertArtifactPath } : {}),
        conflict: options.conflict,
        file: part.file,
        filename: part.filename,
        limits: options.limits,
        workspaceBytes,
        workspaceRoot: options.workspaceRoot,
      });
      workspaceBytes += written.bytesWritten;
      if (written.status === "overwritten") {
        // replaced size already subtracted inside writeWorkspaceUpload quota check via replacedBytes,
        // but workspaceBytes tracker here only adds; remeasure cheaply for correctness after overwrite.
        workspaceBytes = await measureWorkspaceBytes(options.workspaceRoot);
      }
      if (written.path && options.registerArtifact) await options.registerArtifact(written.path);
      uploaded.push({
        hash: written.hash,
        originalName: written.originalName,
        path: written.path,
        size: written.bytesWritten,
        status: written.status,
      });
    } catch (error) {
      // An unusable name fails only its own entry; the rest of the batch still
      // lands. A batch with no usable entry at all is rejected after the loop,
      // so a traversal attempt never looks like a partial success.
      if ((error as NodeJS.ErrnoException).code === "INVALID_UPLOAD_PATH") {
        invalidNameFailures += 1;
        firstInvalidName ??= error as Error & { code?: string };
      }
      const message = error instanceof Error ? error.message : "Upload failed";
      const name = (() => {
        try {
          return sanitizeUploadFilename(part.filename);
        } catch {
          return part.filename || "unnamed";
        }
      })();
      uploaded.push({ error: message, originalName: name, status: "failed" });
      errors.push({ error: message, name });
    }
  }
  // Every entry was rejected for its name: there is nothing to report as a
  // partial upload, so keep WSP-003's "bad request, nothing written" answer.
  if (uploaded.length > 0 && invalidNameFailures === uploaded.length && firstInvalidName) throw firstInvalidName;
  return {
    errors,
    files: await options.listFiles(),
    uploaded,
  };
}

export async function readFileSha256(path: string): Promise<string> {
  return await sha256File(path);
}

/** Map an upload filename to a media type by extension, for the memory graph's
 * SourceFile node. Returns ``undefined`` for unknown extensions so the graph
 * stores an absent (not a wrong) media_type. Case-insensitive on the suffix. */
export function inferMediaType(filename: string): string | undefined {
  const ext = extname(filename).toLowerCase();
  switch (ext) {
    case ".csv":
      return "text/csv";
    case ".tsv":
      return "text/tab-separated-values";
    case ".json":
      return "application/json";
    case ".jsonl":
      return "application/jsonl+json";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".svg":
      return "image/svg+xml";
    case ".pdf":
      return "application/pdf";
    case ".md":
      return "text/markdown";
    case ".txt":
      return "text/plain";
    case ".parquet":
      return "application/vnd.apache.parquet";
    case ".xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case ".h5":
    case ".hdf5":
      return "application/x-hdf5";
    // Common research formats beyond the basics. None of these are PDFs —
    // what matters for the graph's cite gates is only that a known non-PDF
    // type is recorded, so the claim route (cites_source_file_aliases) can
    // proceed; the specific string is informational.
    case ".npy":
      return "application/x-npy";
    case ".npz":
      return "application/x-npz";
    case ".pkl":
    case ".pickle":
      return "application/x-pickle";
    case ".fasta":
    case ".fa":
    case ".fna":
    case ".faa":
      return "text/x-fasta";
    case ".fastq":
    case ".fq":
      return "text/x-fastq";
    case ".vcf":
      return "text/x-vcf";
    case ".hypo":
      return "application/octet-stream";
    case ".zip":
      return "application/zip";
    case ".tar":
      return "application/x-tar";
    case ".gz":
    case ".tgz":
      return "application/gzip";
    case ".xml":
      return "application/xml";
    case ".yaml":
    case ".yml":
      return "application/yaml";
    case ".toml":
      return "application/toml";
    case ".rds":
      return "application/x-rds";
    case ".dta":
      return "application/x-stata";
    case ".sav":
      return "application/x-spss-sav";
    case ".mat":
      return "application/x-matlab-data";
    case ".tif":
    case ".tiff":
      return "image/tiff";
    case ".bmp":
      return "image/bmp";
    case ".webp":
      return "image/webp";
    default:
      return undefined;
  }
}
