// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { useLayoutEffect, useState } from "react";
import { ApiRequestError, type ApiClient } from "../api/client.js";
import { readCopy, type CopyOperation } from "../api/research-package.js";
import { peekSnapshotRetry, snapshotOperationId } from "./research-package-copy-retry.js";

type Reading = { requestId: string; operation: CopyOperation };
const maximumWait = 15_000;

// Only a verified page handoff may follow a previous request. Keep observation
// independent of the active click task. It cannot submit, navigate, consume a
// retry id, or refresh the workspace list.
export function useResumedCopy(client: ApiClient, sourceId: string | undefined, key: string | undefined, generation?: number) {
  const [reading, setReading] = useState<Reading>();
  useLayoutEffect(() => {
    setReading(undefined);
    if (!sourceId || !key) return;
    const slot = peekSnapshotRetry(key);
    if (!slot) return;
    const { requestId, expiresAt } = slot;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    let failures = 0;
    const current = () => !stopped && peekSnapshotRetry(key)?.requestId === requestId;
    const stop = () => {
      stopped = true;
      clearTimeout(expiry);
      clearTimeout(timer);
      controller?.abort();
    };
    const end = () => {
      if (!stopped) setReading(undefined);
      stop();
    };
    // A completed status must disappear when its promise to open expires.
    const expiry = setTimeout(end, Math.max(0, expiresAt - Date.now()));
    const poll = async (id: string) => {
      if (!current()) return end();
      const pending = new AbortController();
      controller = pending;
      // An adapter may ignore abort. The deadline also invalidates its result.
      timer = setTimeout(end, maximumWait);
      let receipt: CopyOperation & { requestId?: string };
      try {
        receipt = await readCopy(client, sourceId, id, pending.signal);
      } catch (error) {
        clearTimeout(timer);
        if (!current() || (error instanceof ApiRequestError && [401, 403, 404, 410].includes(error.status))
          || ++failures >= 5) return end();
        timer = setTimeout(() => void poll(id), 3000);
        return;
      }
      clearTimeout(timer);
      if (!current() || !receipt || receipt.id !== id || receipt.sourceSessionId !== sourceId
        || receipt.sourceMessageId !== undefined || (receipt.requestId !== undefined && receipt.requestId !== requestId)
        || !["copying", "ready", "failed"].includes(receipt.state)) return end();
      const entry = receipt.entrySessionId;
      if (receipt.state === "ready" && (typeof entry !== "string" || !entry.trim() || entry === sourceId
        || (receipt.sessionIds !== undefined && (!Array.isArray(receipt.sessionIds) || !receipt.sessionIds.includes(entry))))) return end();
      failures = 0;
      setReading({ requestId, operation: receipt });
      if (receipt.state === "copying") timer = setTimeout(() => void poll(id), 1000);
    };
    timer = setTimeout(end, maximumWait);
    void snapshotOperationId(sourceId, requestId).then(id => {
      clearTimeout(timer);
      if (current()) void poll(id);
    }, end);
    return stop;
  }, [client, sourceId, key, generation]);
  return reading;
}
