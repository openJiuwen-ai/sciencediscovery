// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

// Per-tab recovery of one opaque request id. Never persist a session, task,
// source name, receipt, endpoint, or authentication material.
const prefix = "sd.snapshot-copy.retry.v1:";
export const snapshotRetryLifetime = 30 * 60 * 1000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const scopeId = /^[0-9a-f]{64}$/;

export function snapshotRetryKey(owner: unknown, scope: unknown): string | undefined {
  if (typeof owner !== "string" || !uuid.test(owner) || typeof scope !== "string" || !scopeId.test(scope)) return;
  return prefix + owner + ":" + scope;
}

function parseRetry(raw: string | null, now: number) {
  if (!raw || raw.length > 160) return;
  try {
    const value = JSON.parse(raw) as { requestId?: unknown; expiresAt?: unknown } | null;
    if (value && Object.keys(value).length === 2
      && typeof value.requestId === "string" && uuid.test(value.requestId)
      && typeof value.expiresAt === "number" && Number.isSafeInteger(value.expiresAt)
      && value.expiresAt > now && value.expiresAt <= now + snapshotRetryLifetime) return { requestId: value.requestId, expiresAt: value.expiresAt };
  } catch { /* Invalid records cannot authorize a replay. */ }
}

function validId(raw: string | null, now: number) {
  return parseRetry(raw, now)?.requestId;
}

// Observing a previous operation cannot extend the retry window.
export function peekSnapshotRetry(key: string) {
  try { return parseRetry(window.sessionStorage.getItem(key), Date.now()); }
  catch { return undefined; }
}

// Called synchronously before the user's POST, never as a mount effect.
export function beginSnapshotRetry(key: string | undefined, inMemory?: string) {
  let requestId = inMemory;
  let recovered = false;
  if (key) {
    try {
      const storage = window.sessionStorage;
      const now = Date.now();
      // Reclaim expired retries before writing. A full tab can otherwise
      // lose this request id on reload even when enough space is reclaimable.
      try {
        for (let i = storage.length - 1; i >= 0; i--) {
          const other = storage.key(i);
          if (!other?.startsWith(prefix) || other === key) continue;
          const [owner, scope] = other.slice(prefix.length).split(":");
          if (snapshotRetryKey(owner, scope) === other && !validId(storage.getItem(other), now)) storage.removeItem(other);
        }
      } catch { /* Enumeration can be blocked independently of key access. */ }
      const saved = validId(storage.getItem(key), now);
      requestId ??= saved ?? crypto.randomUUID();
      recovered = saved === requestId;
      // A live retry must not overwrite a newer identity in the same tab.
      if ((!saved || saved === requestId) && uuid.test(requestId)) {
        storage.setItem(key, JSON.stringify({ requestId, expiresAt: now + snapshotRetryLifetime }));
      }
    } catch { /* Restricted storage leaves the component's in-memory retry intact. */ }
  }
  return { requestId: requestId ?? crypto.randomUUID(), recovered };
}

// The service derives snapshot operation ids from this exact UTF-8 input.
// This comparison never authorizes a read or replaces server-side validation.
export async function snapshotOperationId(sourceId: string, requestId: string): Promise<string> {
  const input = new TextEncoder().encode(sourceId + ":" + requestId);
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

// Check the slot again after the asynchronous digest. A newer slot cancels
// this click. If verification or storage failed, preserve the original id.
export function finishSnapshotCheck(key: string, expected: string, opened: boolean): string | undefined {
  try {
    const storage = window.sessionStorage;
    const now = Date.now();
    const saved = validId(storage.getItem(key), now);
    if (saved && saved !== expected) return;
    if (opened && saved === expected) {
      const requestId = crypto.randomUUID();
      storage.setItem(key, JSON.stringify({ requestId, expiresAt: now + snapshotRetryLifetime }));
      return requestId;
    }
  } catch { /* Retrying a known id is safer than creating an untracked copy. */ }
  return expected;
}

export function clearSnapshotRetry(key: string | undefined, requestId: string): void {
  if (!key) return;
  try {
    const storage = window.sessionStorage;
    if (validId(storage.getItem(key), Date.now()) === requestId) storage.removeItem(key);
  } catch { /* Do not block opening an already verified destination. */ }
}
