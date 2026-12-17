// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { setTimeout as delay } from "node:timers/promises";
import type { ExecutionOwner } from "@sciencediscovery/schema";
import type { SessionStore } from "../store.js";

export async function collectForegroundExecutionDelivery(
  store: Pick<SessionStore, "notifications" | "shellExecutions">,
  owner: ExecutionOwner,
  signal: AbortSignal,
  previousExecutionIds?: ReadonlySet<string>,
) {
  const foreground = () => store.shellExecutions.list(owner).filter((record) =>
    record.background === false && !previousExecutionIds?.has(record.id));
  const pendingExecution = (record: { state: string }) => record.state === "queued" || record.state === "running";
  let executions = foreground();
  while (true) {
    signal.throwIfAborted();
    const unconfirmed = executions.find((record) => record.state === "unknown");
    if (unconfirmed) throw new Error(`Foreground execution ${unconfirmed.id} has an unconfirmed outcome.`);
    const pending = executions.filter(pendingExecution);
    if (!pending.length) break;
    const observed = await Promise.all(pending.map((record) => store.shellExecutions.wait(record.id, owner, 30_000, signal)));
    // An execution may have no local observer after a restart. Keep the
    // recheck abortable without spinning when wait returns immediately.
    if (observed.some(pendingExecution)) await delay(100, undefined, { signal });
    executions = foreground();
  }
  const delivery = executions.length ? store.notifications.prepareDelivery(owner, executions.map((record) => record.id)) : undefined;
  return { delivery, executions };
}
