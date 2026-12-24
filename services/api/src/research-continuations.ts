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
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { MemoryGraphClient } from "@sciencediscovery/memory";
import { sha256 } from "@sciencediscovery/research-package";
import type { ResearchContinuationOperation } from "@sciencediscovery/schema";
import { SessionStoreHttpError, type SessionStore } from "./store.js";
import { listWorkspaceFiles } from "./artifacts/index.js";
import { apiLog } from "./logging.js";
import { shortErrorMessage } from "@sciencediscovery/operational-logging";

type Restore = (projectId: string, sessionId: undefined, bytes: Buffer, options: { operationId: string; sourceSessionId: string; sourceMessageId?: string }) => Promise<{ importedSessionIds: string[]; sessionMapping: Record<string, string> }>;

/** Durable request identities survive client disconnects and API restarts. */
export function createContinuationOperations({ store, memoryGraphClient, onRestored }: {
  store: SessionStore;
  memoryGraphClient: MemoryGraphClient;
  /** Called once a restored Session is ready, so derived indexes can be rebuilt. */
  onRestored?: (sessionId: string) => void | Promise<void>;
}, restore: Restore, prepareBranch?: (sessionId: string, messageId: string) => Promise<Uint8Array>) {
  const root = resolve(store.dataDir, "research-continuations");
  const starting = new Map<string, Promise<ResearchContinuationOperation>>();
  const active = new Set<string>();
  // Only a startup recovery or a known failed commit may finish a copying
  // receipt. A normal poll must never infer success just from a catalog row.
  const startupIoIsolated = new Set<string>();
  const uncommitted = new Map<string, { terminal: ResearchContinuationOperation; legacy: boolean }>();
  const needsRepair = (id: string) => startupIoIsolated.has(id) || uncommitted.has(id);
  const publishing = new Map<string, Promise<ResearchContinuationOperation>>();
  const compensate = async (operationId: string) => {
    const sessions = store.researchOperationSessions(operationId);
    if (!sessions.length) return;
    if (sessions.some((session) => session.researchSnapshot?.role !== "research_copy" || session.researchSnapshot.state === "ready")) throw new Error("Cannot clean published research");
    // Leave a locked, unpublished operation if the graph cannot be cleaned yet.
    // Recovery retries only this operation's newly allocated scopes.
    await memoryGraphClient.discardSnapshot(sessions.map((session) => session.id));
    await store.discardResearchCopies(operationId);
  };
  const write = async (operation: ResearchContinuationOperation) => {
    const path = resolve(root, `${operation.id}.json`);
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await mkdir(root, { recursive: true });
      await writeFile(temporary, JSON.stringify(operation));
      await rename(temporary, path);
    } catch {
      await unlink(temporary).catch(() => undefined);
      throw new SessionStoreHttpError("Continuation receipt could not be written", 503);
    }
  };
  const commitTerminal = async (operation: ResearchContinuationOperation, legacy = false) => {
    try { await write(operation); }
    catch {
      // Keep the durable acknowledgement. Retry only the final write on demand,
      // never the restore, cleanup or a premature notification.
      uncommitted.set(operation.id, { terminal: operation, legacy });
      apiLog.warn("research_continuation_receipt_write_failed", { operationId: operation.id });
      return false;
    }
    uncommitted.delete(operation.id);
    startupIoIsolated.delete(operation.id);
    const entry = operation.entrySessionId;
    if (operation.state === "ready" && entry && onRestored) {
      // Neither synchronous nor asynchronous callback failures undo publication.
      void Promise.resolve().then(() => {
        // The receipt is historical. Its entry may have been deleted or reused
        // for another import while the write was pending. Notify only its owner.
        const target = store.researchOperationSessions(operation.id).find(session => session.id === entry);
        const snapshot = target?.researchSnapshot;
        if (snapshot?.role === "research_copy" && snapshot.state === "ready" && snapshot.operationId === operation.id) {
          return onRestored(entry);
        }
      })
        .catch((error: unknown) => apiLog.warn("research_continuation_index_rebuild_failed",
          { operationId: operation.id, errorMessage: shortErrorMessage(error) }));
    }
    return true;
  };
  const RECEIPT_UNREADABLE = "Continuation receipt is unreadable";
  const RECEIPT_UNREAD = "Continuation receipt could not be read";
  const receiptBusy = (error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EBUSY" || code === "EAGAIN";
  };
  const pause = (ms: number) => new Promise<void>((resolvePause) => { setTimeout(resolvePause, ms); });
  const readReceiptOnce = async (id: string): Promise<ResearchContinuationOperation> => {
    const raw = await readFile(resolve(root, `${id}.json`), "utf8");
    let operation: ResearchContinuationOperation;
    try { operation = JSON.parse(raw) as ResearchContinuationOperation; }
    catch { throw new Error(RECEIPT_UNREADABLE); }
    // The file name is the durable identity. A swapped or truncated receipt must
    // not be treated as missing, and must not be answered as another operation.
    if (!operation || typeof operation !== "object" || operation.id !== id
      || typeof operation.sourceSessionId !== "string" || !operation.sourceSessionId
      || (operation.state !== "copying" && operation.state !== "ready" && operation.state !== "failed")
      || (operation.state === "ready" && (typeof operation.entrySessionId !== "string" || !operation.entrySessionId))) {
      throw new Error(RECEIPT_UNREADABLE);
    }
    // sessionIds is optional on older receipts. When the list is present it must
    // be a string array, and a ready entry must belong to that list.
    if (operation.sessionIds !== undefined) {
      if (!Array.isArray(operation.sessionIds)
        || operation.sessionIds.some((sessionId) => typeof sessionId !== "string" || !sessionId)
        || (operation.state === "ready" && !operation.sessionIds.includes(operation.entrySessionId!))) {
        throw new Error(RECEIPT_UNREADABLE);
      }
    }
    return operation;
  };
  const readReceipt = async (id: string, retries = 0): Promise<ResearchContinuationOperation> => {
    let last: unknown;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try { return await readReceiptOnce(id); }
      catch (error) {
        last = error;
        if (!receiptBusy(error) || attempt === retries) throw error;
        await pause(20);
      }
    }
    throw last;
  };
  const insideDir = (parent: string, child: string) => {
    const rel = relative(parent, child);
    // A different Windows drive makes relative() return an absolute path.
    return Boolean(rel) && !isAbsolute(rel) && !rel.startsWith("..") && !rel.split(sep).includes("..");
  };
  const sanitizeReceiptReadError = (error: unknown, isolated: boolean): never => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && !isolated) throw Object.assign(new SessionStoreHttpError("Operation not found", 404), { code: "ENOENT" });
    // Known isolated receipts must not look absent: POST would allocate again.
    if (code === "ENOENT" && isolated) throw Object.assign(new Error(RECEIPT_UNREAD), { code: "EIO" });
    if (typeof code === "string" && code) throw Object.assign(new Error(RECEIPT_UNREAD), { code });
    throw error;
  };
  const getContinuation = async (sourceSessionId: string, id: string): Promise<ResearchContinuationOperation> => {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new SessionStoreHttpError("Invalid operation id", 400);
    let operation: ResearchContinuationOperation;
    try { operation = await readReceipt(id, 2); }
    catch (error) { sanitizeReceiptReadError(error, needsRepair(id) || active.has(id)); }
    if (operation!.sourceSessionId !== sourceSessionId) throw new SessionStoreHttpError("Operation not found", 404);
    return await repairReceipt(operation!);
  };
  const sameSessionIds = (left: string[] | undefined, right: string[]) =>
    Array.isArray(left) && left.length === right.length && left.every((id, index) => id === right[index]);
  const readSourceArchive = async (source: {
    id: string;
    projectId: string;
    researchSnapshot?: { storagePath?: string; snapshotChecksum?: string; packageChecksum?: string; sessionIds?: string[] };
  }) => {
    const storagePath = source.researchSnapshot?.storagePath;
    const sourceChecksum = source.researchSnapshot?.snapshotChecksum ?? source.researchSnapshot?.packageChecksum;
    if (!storagePath || !sourceChecksum) return undefined;
    const packageRoot = resolve(store.dataDir, "projects", source.projectId, "research-packages");
    const snapshotPath = resolve(store.dataDir, storagePath);
    if (!insideDir(packageRoot, snapshotPath)) return undefined;
    const receiptPath = storagePath.replace(/\\/g, "/").endsWith("/snapshot.sdresearch")
      ? resolve(snapshotPath, "..", "receipt.json")
      : resolve(snapshotPath, "receipt.json");
    if (!insideDir(packageRoot, receiptPath)) return undefined;
    try {
      const receipt = JSON.parse(await readFile(receiptPath, "utf8")) as {
        projectId?: string;
        packageChecksum?: string;
        sessionMapping?: Record<string, string>;
        importedSessionIds?: string[];
      };
      const sourceMembers = source.researchSnapshot?.sessionIds;
      if (receipt.projectId !== source.projectId || receipt.packageChecksum !== sourceChecksum) return undefined;
      if (!receipt.sessionMapping || typeof receipt.sessionMapping !== "object" || Array.isArray(receipt.sessionMapping)) return undefined;
      if (!Array.isArray(receipt.importedSessionIds) || !Array.isArray(sourceMembers)
        || !sameSessionIds(receipt.importedSessionIds, sourceMembers)) return undefined;
      const mapped = Object.values(receipt.sessionMapping);
      const originals = Object.keys(receipt.sessionMapping);
      if (mapped.some((id) => typeof id !== "string" || !id) || originals.some((id) => !id)
        || receipt.importedSessionIds.some((id) => typeof id !== "string" || !id)
        || mapped.length !== sourceMembers.length || new Set(mapped).size !== mapped.length
        || new Set(originals).size !== originals.length
        || !sourceMembers.every((id) => mapped.includes(id))) return undefined;
      return receipt as {
        projectId: string;
        packageChecksum: string;
        sessionMapping: Record<string, string>;
        importedSessionIds: string[];
      };
    } catch {
      // Archive read failures stay unpublished; they must not look like a missing receipt.
      return undefined;
    }
  };
  // A readable startup receipt may have one already-published legacy member
  // with a direct local source link but no surviving source or archive. Only
  // that exact shape (or a retry of its failed write) may use this path.
  const legacyStartupCopy = (operation: ResearchContinuationOperation) => {
    const group = store.researchOperationSessions(operation.id);
    const copy = group.length === 1 ? group[0] : undefined;
    const snapshot = copy?.researchSnapshot;
    if (!copy || !copy.id || copy.id === operation.sourceSessionId || !copy.projectId
      || operation.sourceMessageId !== undefined || copy.conversationBranch
      || snapshot?.role !== "research_copy" || snapshot.state !== "ready" || snapshot.operationId !== operation.id
      || snapshot.sourceSnapshotSessionId !== operation.sourceSessionId || !sameSessionIds(snapshot.sessionIds, [copy.id])
      || !snapshot.createdAt || !/^[a-f0-9]{64}$/.test(snapshot.packageChecksum ?? "")
      || snapshot.snapshotChecksum !== undefined || snapshot.storagePath !== undefined
      || store.getSession(operation.sourceSessionId)) return undefined;
    return { sessionIds: [copy.id], entrySessionId: copy.id };
  };
  const publishedCopySet = async (operation: ResearchContinuationOperation) => {
    const sessions = store.researchOperationSessions(operation.id);
    // Check the whole group before looking up the source. Mixed roles or an
    // unpublished member stay copying, including fixtures without getSession.
    if (!sessions.length
      || sessions.some((session) => session.researchSnapshot?.role !== "research_copy")
      || sessions.some((session) => session.researchSnapshot?.state !== "ready")) return undefined;
    const source = store.getSession(operation.sourceSessionId);
    if (!source) return undefined;
    if (sessions.some((session) =>
      session.projectId !== source.projectId
      || session.researchSnapshot?.operationId !== operation.id)) return undefined;
    const declared = sessions[0]?.researchSnapshot?.sessionIds;
    if (!Array.isArray(declared) || !declared.length || declared.some((id) => typeof id !== "string" || !id)
      || new Set(declared).size !== declared.length
      || sessions.length !== declared.length
      || !declared.every((id) => sessions.some((session) => session.id === id))
      || sessions.some((session) => !sameSessionIds(session.researchSnapshot?.sessionIds, declared))) return undefined;
    const ordered = declared.map((id) => sessions.find((session) => session.id === id)!);
    const originals = ordered.map((session) => session.researchSnapshot?.sourceSnapshotSessionId);
    if (operation.sourceMessageId) {
      // A conversation branch packages only the current source Session, so the
      // published copy is a single member even when that source belongs to a
      // multi-member writable snapshot. Ordinary Sessions without a snapshot
      // can branch as well.
      if (sessions.length !== 1 || declared.length !== 1) return undefined;
      const copy = ordered[0]!;
      if (copy.researchSnapshot?.sourceSnapshotSessionId !== operation.sourceSessionId
        || copy.conversationBranch?.sourceSessionId !== operation.sourceSessionId
        || copy.conversationBranch?.sourceMessageId !== operation.sourceMessageId) return undefined;
      return { sessionIds: declared, entrySessionId: copy.id };
    }
    if (sessions.some((session) => session.conversationBranch)) return undefined;
    if (source.researchSnapshot?.role !== "imported_snapshot" || source.researchSnapshot.state !== "ready") return undefined;
    const sourceMembers = source.researchSnapshot.sessionIds;
    if (!Array.isArray(sourceMembers) || !sourceMembers.length || new Set(sourceMembers).size !== sourceMembers.length
      || !sourceMembers.includes(operation.sourceSessionId)) return undefined;
    const sourceChecksum = source.researchSnapshot.snapshotChecksum ?? source.researchSnapshot.packageChecksum;
    if (!sourceChecksum || ordered.some((session) => session.researchSnapshot?.packageChecksum !== sourceChecksum)) return undefined;
    const positionalDirect = declared.length === sourceMembers.length
      && ordered.every((session, index) => session.researchSnapshot?.sourceSnapshotSessionId === sourceMembers[index]);
    if (!positionalDirect) {
      if (declared.length !== sourceMembers.length) return undefined;
      if (originals.some((id) => typeof id !== "string" || !id) || new Set(originals).size !== originals.length) return undefined;
      const archive = await readSourceArchive(source);
      const mapping = archive?.sessionMapping;
      if (!mapping) return undefined;
      // Ordinary remapped copies must match the source member at the same
      // declared position. A key that merely exists, or any mapped value that
      // happens to hit the source, is not enough.
      if (ordered.some((session, index) => mapping[session.researchSnapshot!.sourceSnapshotSessionId!] !== sourceMembers[index])) return undefined;
    }
    const localEntry = ordered.find((session) => session.researchSnapshot?.sourceSnapshotSessionId === operation.sourceSessionId);
    // Source attribution is separate from entry selection. Match local S first;
    // a verified remap uses the declared order, never catalog order.
    return { sessionIds: declared, entrySessionId: localEntry?.id ?? declared[0]! };
  };
  const sameRequest = (a: ResearchContinuationOperation, b: ResearchContinuationOperation) =>
    a.id === b.id && a.sourceSessionId === b.sourceSessionId && a.sourceMessageId === b.sourceMessageId && a.createdAt === b.createdAt;
  const repairReceipt = async (operation: ResearchContinuationOperation, readableStartup = false): Promise<ResearchContinuationOperation> => {
    if (operation.state !== "copying" || active.has(operation.id) || !needsRepair(operation.id)) return operation;
    const deferred = uncommitted.get(operation.id);
    const expected = deferred?.terminal;
    if (expected && !sameRequest(operation, expected)) throw new Error(RECEIPT_UNREADABLE);
    const pending = publishing.get(operation.id);
    if (pending) {
      const result = await pending;
      if (!sameRequest(operation, result)) throw new Error(RECEIPT_UNREADABLE);
      return result;
    }
    const work = (async () => {
      let current: ResearchContinuationOperation;
      try { current = await readReceipt(operation.id, 2); }
      catch (error) { sanitizeReceiptReadError(error, true); }
      if (!sameRequest(current!, operation)) throw new Error(RECEIPT_UNREADABLE);
      if (current!.state !== "copying" || active.has(operation.id) || !needsRepair(operation.id)) return current!;
      if (expected?.state === "failed") {
        // Compensation was already attempted. Do not repeat it on a poll or
        // turn a published copy into a failed operation.
        if (store.researchOperationSessions(operation.id).some(row => row.researchSnapshot?.state === "ready")) return current!;
        return await commitTerminal(expected) ? expected : current!;
      }
      const legacy = readableStartup || deferred?.legacy ? legacyStartupCopy(current!) : undefined;
      const published = legacy ?? await publishedCopySet(current!);
      if (!published || (expected && (expected.entrySessionId !== published.entrySessionId
        || !sameSessionIds(expected.sessionIds, published.sessionIds)))) return current!;
      const ready: ResearchContinuationOperation = { ...current!, state: "ready", ...published };
      return await commitTerminal(ready, !!legacy) ? ready : current!;
    })();
    publishing.set(operation.id, work);
    try { return await work; }
    finally { publishing.delete(operation.id); }
  };
  const run = async (operation: ResearchContinuationOperation, projectId: string, prepare: () => Promise<Buffer>) => {
    active.add(operation.id);
    let phase = "prepare";
    try {
      const bytes = await prepare();
      phase = "restore";
      const restored = await restore(projectId, undefined, bytes, { operationId: operation.id, sourceSessionId: operation.sourceSessionId, sourceMessageId: operation.sourceMessageId });
      operation.sessionIds = restored.importedSessionIds;
      // Imported snapshot sessions use the target session id as the operation
      // source, while the package manifest still contains the original source
      // id. In that case the first restored session is the continuation entry.
      operation.entrySessionId = restored.sessionMapping[operation.sourceSessionId] ?? restored.importedSessionIds[0];
      if (!operation.entrySessionId) throw new Error("Continuation entry session missing");
      operation.state = "ready";
    } catch (error) {
      apiLog.warn("research_continuation_failed", { operationId: operation.id, errorMessage: shortErrorMessage(error) });
      operation.state = "failed";
      const detail = shortErrorMessage(error);
      operation.error = operation.sourceMessageId
        ? `创建聊天分支失败：${detail}`
        : `创建研究会话失败（${phase}）：${detail}。原始导入快照保持不变。`;
      await compensate(operation.id).catch((cleanupError) => apiLog.warn("research_continuation_cleanup_pending", { operationId: operation.id, errorMessage: shortErrorMessage(cleanupError) }));
    } finally {
      try { await commitTerminal(operation); }
      finally { active.delete(operation.id); }
    }
  };
  // Only POST derives the id from the full request. GET must not reveal
  // another source's catalog membership when its receipt is unavailable.
  const findExistingForStart = async (sourceSessionId: string, id: string) => {
    try { return await getContinuation(sourceSessionId, id); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || needsRepair(id) || active.has(id)) throw error;
      // A missing file alone does not authorize a second restore. Neither
      // partial nor published rows can reconstruct a trusted receipt.
      try {
        if (store.researchOperationSessions(id).length === 0) return undefined;
      } catch { /* An unavailable catalog cannot establish absence. */ }
      throw new SessionStoreHttpError(RECEIPT_UNREAD, 503);
    }
  };
  const startContinuation = (sourceSessionId: string, requestId: string): Promise<ResearchContinuationOperation> => {
    if (!/^[a-zA-Z0-9-]{16,128}$/.test(requestId)) return Promise.reject(new SessionStoreHttpError("Invalid request id", 400));
    const id = createHash("sha256").update(`${sourceSessionId}:${requestId}`).digest("hex");
    const pending = starting.get(id);
    if (pending) return pending;
    const start = (async () => {
      const source = store.getSession(sourceSessionId);
      const snapshot = source?.researchSnapshot;
      if (!source || snapshot?.role !== "imported_snapshot" || snapshot.state !== "ready" || !snapshot.continuationAvailable || !snapshot.storagePath) {
        throw new SessionStoreHttpError("只有完整恢复的导入证据快照可以创建研究会话。", 409);
      }
      const existing = await findExistingForStart(sourceSessionId, id);
      if (existing) return existing;
      const operation: ResearchContinuationOperation = { id, sourceSessionId, state: "copying", createdAt: new Date().toISOString() };
      await write(operation);
      // Acknowledge the durable task before expensive IO/validation; disconnects cannot cancel it.
      void run(structuredClone(operation), source.projectId, async () => {
        const bytes = await readFile(resolve(store.dataDir, snapshot.storagePath!));
        if (sha256(bytes) !== snapshot.snapshotChecksum) throw new SessionStoreHttpError("Snapshot checksum mismatch", 409);
        return bytes;
      }).catch(() => undefined);
      return operation;
    })();
    starting.set(id, start);
    void start.finally(() => starting.delete(id)).catch(() => undefined);
    return start;
  };
  const assertBranchSourceIdle = async (sourceSessionId: string) => {
    const source = store.getSession(sourceSessionId);
    if (!source) throw new SessionStoreHttpError("Session not found", 404);
    if (source.researchSnapshot?.role === "imported_snapshot") throw new SessionStoreHttpError("导入证据会话不可直接分叉，请先创建新会话继续研究。", 409);
    if (source.researchSnapshot && source.researchSnapshot.state !== "ready") throw new SessionStoreHttpError("请等待证据恢复完成后再分叉。", 409);
    const runs = await store.listSessionRuns(sourceSessionId);
    if (runs.some((row) => ["queued", "running", "blocked"].includes(row.status))
      || store.shellExecutions.snapshot(sourceSessionId).some((row) => ["queued", "running", "unknown"].includes(row.state))
      || store.listSubagents(sourceSessionId).some((row) => ["queued", "running"].includes(row.status))
      || store.listRemoteJobs(sourceSessionId).some((row) => !["completed", "failed", "denied"].includes(row.state))) {
      throw new SessionStoreHttpError("原会话仍有任务执行中，请完成或停止任务后再分叉。", 409);
    }
    const files = await listWorkspaceFiles(store, sourceSessionId, true);
    return JSON.stringify({ session: source, messages: await store.readMessages(sourceSessionId), runs, files,
      revisions: [...store.snapshotWorkspaceFileRevisions(sourceSessionId)] });
  };
  const startConversationBranch = (sourceSessionId: string, sourceMessageId: string, requestId: string): Promise<ResearchContinuationOperation> => {
    if (typeof sourceMessageId !== "string" || !sourceMessageId || sourceMessageId.length > 256
      || typeof requestId !== "string" || !/^[a-zA-Z0-9-]{16,128}$/.test(requestId)) {
      return Promise.reject(new SessionStoreHttpError("Invalid branch request", 400));
    }
    const id = createHash("sha256").update(JSON.stringify(["conversation-branch", sourceSessionId, sourceMessageId, requestId])).digest("hex");
    const pending = starting.get(id);
    if (pending) return pending;
    const start = (async () => {
      // A lost response must return the same operation, even if the source has since changed.
      const existing = await findExistingForStart(sourceSessionId, id);
      if (existing) return existing;
      const before = await assertBranchSourceIdle(sourceSessionId);
      const source = store.getSession(sourceSessionId)!;
      const messages = await store.readMessages(sourceSessionId);
      const message = messages.find((row) => row.id === sourceMessageId);
      const selectedRun = (await store.listSessionRuns(sourceSessionId)).find((row) => row.assistantMessageId === sourceMessageId);
      if (!message || message.role !== "assistant" || message.kind && message.kind !== "message" || !message.content.trim()
        || selectedRun && selectedRun.status !== "completed") throw new SessionStoreHttpError("只能从已完成的正式回复创建分支。", 409);
      if (!prepareBranch) throw new SessionStoreHttpError("Conversation branching unavailable", 503);
      const operation: ResearchContinuationOperation = { id, sourceSessionId, sourceMessageId, state: "copying", createdAt: new Date().toISOString() };
      await write(operation);
      void run(structuredClone(operation), source.projectId, async () => {
        const bytes = Buffer.from(await prepareBranch(sourceSessionId, sourceMessageId));
        if (before !== await assertBranchSourceIdle(sourceSessionId)) throw new Error("复制期间原会话发生变化，请重试。");
        return bytes;
      }).catch(() => undefined);
      return operation;
    })();
    starting.set(id, start);
    void start.finally(() => starting.delete(id)).catch(() => undefined);
    return start;
  };
  const recoverContinuations = async () => {
    const files = await readdir(root).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; });
    const unread = new Set<string>();
    for (const file of files.filter((name) => /^[a-f0-9]{64}\.json$/.test(name))) {
      const fileId = file.slice(0, 64);
      let operation: ResearchContinuationOperation;
      try { operation = await readReceipt(fileId, 2); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // A listed receipt that cannot be trusted keeps its filename operation
        // out of the project sweep. Recovery continues with the other files.
        unread.add(fileId);
        if (code === "ENOENT") {
          apiLog.warn("research_continuation_receipt_missing", { operationId: fileId });
          continue;
        }
        apiLog.warn("research_continuation_receipt_unreadable", {
          operationId: fileId,
          errorMessage: typeof code === "string" && code ? RECEIPT_UNREAD : RECEIPT_UNREADABLE,
        });
        if (typeof code === "string" && code && code !== "ENOENT") startupIoIsolated.add(fileId);
        continue;
      }
      if (active.has(operation.id) || operation.state === "ready") continue;
      if (operation.state === "failed") { await compensate(operation.id).catch(() => undefined); continue; }
      const sessions = store.researchOperationSessions(operation.id);
      if (uncommitted.has(fileId) || sessions.some(session => session.researchSnapshot?.state === "ready"
        || session.researchSnapshot?.role !== "research_copy")) {
        // Validate complete groups as for previously busy receipts. Never
        // downgrade ready members of a mixed group or block their neighbours.
        const readableStartup = !needsRepair(fileId);
        startupIoIsolated.add(fileId);
        unread.add(fileId);
        await repairReceipt(operation, readableStartup).catch(() =>
          apiLog.warn("research_continuation_receipt_unreadable", { operationId: fileId, errorMessage: RECEIPT_UNREAD }));
        continue;
      }
      operation.state = "failed"; operation.error = "服务重启中断了复制，请重试。未完成的会话保持锁定。";
      if (sessions.length) await store.setResearchSnapshots(sessions.map((session) => ({ sessionId: session.id, snapshot: { ...session.researchSnapshot!, state: "failed" } })));
      await compensate(operation.id).catch(() => undefined);
      await commitTerminal(operation);
    }
    for (const project of store.listProjects()) {
      const interrupted = store.researchSessions(project.id).filter((session) =>
        session.researchSnapshot?.state === "importing" && !unread.has(session.researchSnapshot.operationId));
      if (interrupted.length) await store.setResearchSnapshots(interrupted.map((session) => ({ sessionId: session.id, snapshot: { ...session.researchSnapshot!, state: "failed", continuationAvailable: false } })));
    }
  };
  return { startContinuation, startConversationBranch, getContinuation, recoverContinuations };
}
