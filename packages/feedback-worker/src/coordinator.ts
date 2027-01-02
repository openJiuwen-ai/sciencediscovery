// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import type { FeedbackFollowUpSubmission, FeedbackSubmission } from "@sciencediscovery/operational-logging/feedback";
import { deliverFeedback, deliverFollowUp, readConfig, type FeedbackDeps, type WorkerEnv } from "./index.js";

export interface CoordinationNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(input: string, init: RequestInit): Promise<Response> };
}
export interface AtomicStore {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<unknown>;
  list<T>(options: { startAfter?: string; limit: number }): Promise<Map<string, T>>;
}
export interface CoordinationStorage extends AtomicStore {
  transaction<T>(callback: (storage: AtomicStore) => Promise<T>): Promise<T>;
  getAlarm(): Promise<number | null>;
  setAlarm(time: number): Promise<void>;
}
export interface CoordinatedSubmission {
  submission: FeedbackSubmission;
  dedupKey: string;
  receipt: string;
  createdAt: string;
  counters: Array<{ key: string; limit: number; expiresAt: number; kind: "rate" | "quota"; legacyCount: number }>;
}
export interface CoordinatedFollowUp {
  submission: FeedbackFollowUpSubmission;
  issueNumber: number;
  dedupKey: string;
  receipt: string;
  createdAt: string;
  counters: Array<{ key: string; limit: number; expiresAt: number; kind: "rate"; legacyCount: number }>;
}
interface Receipt {
  receipt: string;
  createdAt: string;
  expiresAt: number;
  state: "pending" | "committed" | "unverified";
  counterKeys: string[];
}
interface FollowUpRecord extends Receipt {
  commentId?: string;
  commentCreatedAt?: string;
}
interface Counter { count: number; expiresAt: number; unresolvedCount: number }
interface GarbageCollectionCursor { after: string; nextAt: number | null }
const GC_CURSOR = "gc:sweep";
const GC_REQUESTED_DEADLINE = "gc:requested-deadline";
const GC_BATCH_SIZE = 128;
const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** One named SQLite-backed object owns all allowances for an entire repository.
 * Storage transactions reserve before network I/O; they never contain a fetch.
 * Pending/uncertain records survive object eviction and are never auto-replayed.
 */
export class FeedbackCoordinator {
  constructor(private readonly context: { storage: CoordinationStorage }, private readonly env: WorkerEnv,
    private readonly dependencies: FeedbackDeps = {}) {}

  private async scheduleAlarm(at: number): Promise<void> {
    const notified = await this.context.storage.get<number>(GC_REQUESTED_DEADLINE);
    const requested = Math.max(Date.now() + 1_000, Math.min(at, notified ?? Infinity)), current = await this.context.storage.getAlarm();
    if (current === null || current > requested) await this.context.storage.setAlarm(requested);
  }

  private async noteCleanupDeadline(storage: AtomicStore, at: number): Promise<void> {
    const prior = await storage.get<number>(GC_REQUESTED_DEADLINE);
    if (prior === undefined || prior > at) await storage.put(GC_REQUESTED_DEADLINE, at);
  }

  /** One bounded durable page per alarm. Unknown deliveries never expire. */
  async alarm(): Promise<void> {
    const now = Date.now();
    const nextAt = await this.context.storage.transaction(async storage => {
      const cursor = await storage.get<GarbageCollectionCursor>(GC_CURSOR);
      // A sweep covers everything registered before its first page. Requests
      // that settle behind its cursor keep a separate durable notification.
      if (!cursor) await storage.delete(GC_REQUESTED_DEADLINE);
      const page = await storage.list<Record<string, unknown>>({ limit: GC_BATCH_SIZE, ...(cursor ? { startAfter: cursor.after } : {}) });
      let future = cursor?.nextAt ?? null;
      for (const [key, value] of page) {
        if (key === GC_CURSOR || !value || typeof value !== "object" || typeof value.expiresAt !== "number" || !Number.isFinite(value.expiresAt)) continue;
        const eligible = key.startsWith("dedup:") || key.startsWith("followup:") ? value.state === "committed"
          : (key.startsWith("quota:") || key.startsWith("rl:")) && value.unresolvedCount === 0;
        if (!eligible) continue;
        if (value.expiresAt <= now) await storage.delete(key);
        else future = future === null ? value.expiresAt : Math.min(future, value.expiresAt);
      }
      if (page.size === GC_BATCH_SIZE) {
        await storage.put<GarbageCollectionCursor>(GC_CURSOR, { after: [...page.keys()].at(-1)!, nextAt: future });
        return now + 1_000;
      }
      await storage.delete(GC_CURSOR);
      const notified = await storage.get<number>(GC_REQUESTED_DEADLINE);
      if (notified !== undefined) future = future === null ? notified : Math.min(future, notified);
      return future;
    });
    // Delivery clears the current alarm. Preserve any earlier one a new
    // request scheduled while this sweep was running.
    if (nextAt !== null) await this.scheduleAlarm(nextAt);
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") return json({ error: "not_found" }, 404);
    const pathname = new URL(request.url).pathname;
    if (pathname === "/follow-up") return this.handleFollowUp(await request.json() as CoordinatedFollowUp);
    if (pathname !== "/submit") return json({ error: "not_found" }, 404);
    const input = await request.json() as CoordinatedSubmission;
    const config = readConfig(this.env);
    if (!config) return json({ error: "misconfigured" }, 503);
    const created = Date.parse(input.createdAt);
    if (!Number.isFinite(created) || created < Date.parse(`${config.legacyDrainedBefore}T00:00:00Z`)) return json({ error: "unavailable" }, 503);
    const decision = await this.context.storage.transaction(async storage => {
      const previous = await storage.get<Receipt>(input.dedupKey);
      if (previous && (previous.state !== "committed" || previous.expiresAt > created)) {
        return previous.state === "committed"
          ? { status: 409, body: { error: "duplicate", receipt: previous.receipt } }
          : { status: 503, body: { error: previous.state === "pending" ? "processing" : "delivery_unverified", receipt: previous.receipt } };
      }
      const counters: Array<{ key: string; value: Counter }> = [];
      for (const requested of input.counters) {
        const stored = await storage.get<Counter>(requested.key);
        const count = stored?.count ?? requested.legacyCount;
        // Pre-upgrade counters without ownership metadata stay conservative.
        const unresolvedCount = stored ? stored.unresolvedCount ?? stored.count : 0;
        if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(requested.limit) || requested.limit < 1) return { status: 503, body: { error: "unavailable" } };
        if (!Number.isSafeInteger(unresolvedCount) || unresolvedCount < 0 || unresolvedCount > count) return { status: 503, body: { error: "unavailable" } };
        if (count >= requested.limit) return { status: requested.kind === "rate" ? 429 : 503, body: { error: requested.kind === "rate" ? "rate_limited" : "unavailable" } };
        counters.push({ key: requested.key, value: { count: count + 1, expiresAt: requested.expiresAt, unresolvedCount: unresolvedCount + 1 } });
      }
      for (const counter of counters) await storage.put(counter.key, counter.value);
      await storage.put<Receipt>(input.dedupKey, { receipt: input.receipt, createdAt: input.createdAt,
        expiresAt: created + config.dedupTtlSeconds * 1000, state: "pending", counterKeys: counters.map(counter => counter.key) });
      await this.noteCleanupDeadline(storage, Math.min(created + config.dedupTtlSeconds * 1000, ...counters.map(counter => counter.value.expiresAt)));
      return undefined;
    });
    if (decision) return json(decision.body, decision.status);
    await this.scheduleAlarm(Math.min(created + config.dedupTtlSeconds * 1000, ...input.counters.map(counter => counter.expiresAt)));

    const delivered = await deliverFeedback(
      input.submission, config, input.receipt, input.createdAt, this.dependencies.fetchImpl ?? fetch, this.env.FEEDBACK_KV!,
    );
    const cleanupAt = await this.context.storage.transaction(async storage => {
      const receipt = await storage.get<Receipt>(input.dedupKey);
      if (!receipt || receipt.receipt !== input.receipt || receipt.state !== "pending") throw new Error("Feedback reservation changed during delivery");
      let expiresAt = receipt.expiresAt;
      for (const key of receipt.counterKeys) {
        const counter = await storage.get<Counter>(key);
        const unresolvedCount = counter ? counter.unresolvedCount ?? counter.count : 0;
        if (!counter || counter.count < 1 || unresolvedCount < 1) throw new Error("Feedback reservation counter is missing");
        expiresAt = Math.min(expiresAt, counter.expiresAt);
        if (delivered.definitiveFailure || delivered.status === 201) {
          await storage.put(key, { ...counter, count: counter.count - (delivered.definitiveFailure ? 1 : 0), unresolvedCount: unresolvedCount - 1 });
        }
      }
      if (delivered.definitiveFailure) {
        await storage.delete(input.dedupKey);
      } else {
        await storage.put(input.dedupKey, { ...receipt, state: delivered.status === 201 ? "committed" : "unverified" });
      }
      await this.noteCleanupDeadline(storage, expiresAt);
      return expiresAt;
    });
    await this.scheduleAlarm(cleanupAt);
    return json(delivered.body, delivered.status);
  }

  private async handleFollowUp(input: CoordinatedFollowUp): Promise<Response> {
    const config = readConfig(this.env);
    if (!config) return json({ error: "misconfigured" }, 503);
    const created = Date.parse(input.createdAt);
    if (!Number.isFinite(created)) return json({ error: "unavailable" }, 503);

    const decision = await this.context.storage.transaction(async storage => {
      const previous = await storage.get<FollowUpRecord>(input.dedupKey);
      if (previous && (previous.state !== "committed" || previous.expiresAt > created)) {
        return previous.state === "committed"
          ? { status: 409, body: {
            error: "duplicate", receipt: previous.receipt,
            ...(previous.commentId ? { commentId: previous.commentId } : {}),
            ...(previous.commentCreatedAt ? { createdAt: previous.commentCreatedAt } : {}),
          } }
          : { status: 503, body: { error: previous.state === "pending" ? "processing" : "delivery_unverified", receipt: previous.receipt } };
      }
      const counters: Array<{ key: string; value: Counter }> = [];
      for (const requested of input.counters) {
        const stored = await storage.get<Counter>(requested.key);
        const count = stored?.count ?? requested.legacyCount;
        const unresolvedCount = stored ? stored.unresolvedCount ?? stored.count : 0;
        if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(requested.limit) || requested.limit < 1) return { status: 503, body: { error: "unavailable" } };
        if (!Number.isSafeInteger(unresolvedCount) || unresolvedCount < 0 || unresolvedCount > count) return { status: 503, body: { error: "unavailable" } };
        if (count >= requested.limit) return { status: 429, body: { error: "rate_limited" } };
        counters.push({ key: requested.key, value: { count: count + 1, expiresAt: requested.expiresAt, unresolvedCount: unresolvedCount + 1 } });
      }
      for (const counter of counters) await storage.put(counter.key, counter.value);
      await storage.put<FollowUpRecord>(input.dedupKey, {
        receipt: input.receipt,
        createdAt: input.createdAt,
        expiresAt: created + config.dedupTtlSeconds * 1000,
        state: "pending",
        counterKeys: counters.map(counter => counter.key),
      });
      await this.noteCleanupDeadline(storage, Math.min(created + config.dedupTtlSeconds * 1000, ...counters.map(counter => counter.value.expiresAt)));
      return undefined;
    });
    if (decision) return json(decision.body, decision.status);
    await this.scheduleAlarm(Math.min(created + config.dedupTtlSeconds * 1000, ...input.counters.map(counter => counter.expiresAt)));

    const delivered = await deliverFollowUp(
      input.submission, input.issueNumber, config, input.createdAt, this.dependencies.fetchImpl ?? fetch,
    );
    const cleanupAt = await this.context.storage.transaction(async storage => {
      const record = await storage.get<FollowUpRecord>(input.dedupKey);
      if (!record || record.receipt !== input.receipt || record.state !== "pending") throw new Error("Follow-up reservation changed during delivery");
      let expiresAt = record.expiresAt;
      for (const key of record.counterKeys) {
        const counter = await storage.get<Counter>(key);
        const unresolvedCount = counter ? counter.unresolvedCount ?? counter.count : 0;
        if (!counter || counter.count < 1 || unresolvedCount < 1) throw new Error("Follow-up reservation counter is missing");
        expiresAt = Math.min(expiresAt, counter.expiresAt);
        if (delivered.definitiveFailure || delivered.status === 201) {
          await storage.put(key, { ...counter, count: counter.count - (delivered.definitiveFailure ? 1 : 0), unresolvedCount: unresolvedCount - 1 });
        }
      }
      if (delivered.definitiveFailure) {
        await storage.delete(input.dedupKey);
      } else {
        await storage.put<FollowUpRecord>(input.dedupKey, {
          ...record,
          state: delivered.status === 201 ? "committed" : "unverified",
          ...(delivered.commentId ? { commentId: delivered.commentId } : {}),
          ...(delivered.commentCreatedAt ? { commentCreatedAt: delivered.commentCreatedAt } : {}),
        });
      }
      await this.noteCleanupDeadline(storage, expiresAt);
      return expiresAt;
    });
    await this.scheduleAlarm(cleanupAt);
    return json(delivered.body, delivered.status);
  }
}
