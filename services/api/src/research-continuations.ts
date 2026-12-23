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
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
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
    await mkdir(root, { recursive: true });
    const path = resolve(root, `${operation.id}.json`);
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(operation));
    await rename(temporary, path);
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
  const getContinuation = async (sourceSessionId: string, id: string): Promise<ResearchContinuationOperation> => {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new SessionStoreHttpError("Invalid operation id", 400);
    let operation: ResearchContinuationOperation;
    try { operation = await readReceipt(id, 2); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") throw Object.assign(new SessionStoreHttpError("Operation not found", 404), { code: "ENOENT" });
      // Disk faults stay explicit and keep their errno, without echoing a path.
      if (typeof code === "string" && code) throw Object.assign(new Error(RECEIPT_UNREAD), { code });
      throw error;
    }
    if (operation.sourceSessionId !== sourceSessionId) throw new SessionStoreHttpError("Operation not found", 404);
    return operation;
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
      // The copy is usable now; its derived indexes catch up afterwards. A rebuild
      // failure must not turn a successful copy into a failed one, so it is logged
      // and left for the status surface's retry.
      void Promise.resolve(onRestored?.(operation.entrySessionId))
        .catch((error: unknown) => apiLog.warn("research_continuation_index_rebuild_failed",
          { operationId: operation.id, errorMessage: shortErrorMessage(error) }));
    } catch (error) {
      apiLog.warn("research_continuation_failed", { operationId: operation.id, errorMessage: shortErrorMessage(error) });
      operation.state = "failed";
      const detail = shortErrorMessage(error);
      operation.error = operation.sourceMessageId
        ? `创建聊天分支失败：${detail}`
        : `创建研究会话失败（${phase}）：${detail}。原始导入快照保持不变。`;
      await compensate(operation.id).catch((cleanupError) => apiLog.warn("research_continuation_cleanup_pending", { operationId: operation.id, errorMessage: shortErrorMessage(cleanupError) }));
    } finally {
      try { await write(operation); }
      finally { active.delete(operation.id); }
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
      try { return await getContinuation(sourceSessionId, id); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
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
      try { return await getContinuation(sourceSessionId, id); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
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
        continue;
      }
      if (active.has(operation.id) || operation.state === "ready") continue;
      if (operation.state === "failed") { await compensate(operation.id).catch(() => undefined); continue; }
      const sessions = store.researchOperationSessions(operation.id);
      if (sessions.length && sessions.every((session) => session.researchSnapshot?.state === "ready")) {
        operation.state = "ready"; operation.sessionIds = sessions.map((session) => session.id);
        // Match the live restore path: an imported package still carries its
        // original source IDs, while this operation names the local snapshot
        // Session. In that case its first restored Session is the entry.
        operation.entrySessionId = sessions.find((session) => session.researchSnapshot?.sourceSnapshotSessionId === operation.sourceSessionId)?.id
          ?? sessions[0]?.id;
        if (!operation.entrySessionId) {
          operation.state = "failed";
          operation.error = "找不到复制后的入口会话，请检查会话列表。";
        } else {
          void Promise.resolve(onRestored?.(operation.entrySessionId))
            .catch((error: unknown) => apiLog.warn("research_continuation_index_rebuild_failed",
              { operationId: operation.id, errorMessage: shortErrorMessage(error) }));
        }
      } else {
        operation.state = "failed"; operation.error = "服务重启中断了复制，请重试。未完成的会话保持锁定。";
        if (sessions.length) await store.setResearchSnapshots(sessions.map((session) => ({ sessionId: session.id, snapshot: { ...session.researchSnapshot!, state: "failed" } })));
        await compensate(operation.id).catch(() => undefined);
      }
      await write(operation);
    }
    for (const project of store.listProjects()) {
      const interrupted = store.researchSessions(project.id).filter((session) =>
        session.researchSnapshot?.state === "importing" && !unread.has(session.researchSnapshot.operationId));
      if (interrupted.length) await store.setResearchSnapshots(interrupted.map((session) => ({ sessionId: session.id, snapshot: { ...session.researchSnapshot!, state: "failed", continuationAvailable: false } })));
    }
  };
  return { startContinuation, startConversationBranch, getContinuation, recoverContinuations };
}
