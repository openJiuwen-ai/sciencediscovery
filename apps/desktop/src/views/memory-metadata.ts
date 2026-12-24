// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0

// This budget is for status and list GETs only. It covers the whole startup
// retry loop, including response body reads. Queries and writes have their
// own lifetimes and are never replayed by this helper.
const METADATA_READ_MS = 15_000;
const STARTUP_DELAY_MS = 50;
const STARTUP_ATTEMPTS = 60;

function waitForStartup(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, STARTUP_DELAY_MS);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

async function load<T>(
  read: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  retryStartup: boolean,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await read(signal);
    } catch (reason) {
      signal.throwIfAborted();
      if (!retryStartup || attempt >= STARTUP_ATTEMPTS || !reason || typeof reason !== "object"
        || !("status" in reason) || Number(reason.status) !== 503) throw reason;
      await waitForStartup(signal);
    }
  }
}

export async function readMemoryMetadata<T>(
  owner: AbortSignal,
  read: (signal: AbortSignal) => Promise<T>,
  options?: { retryStartup?: boolean },
): Promise<T> {
  owner.throwIfAborted();
  // A timeout is reportable to the open panel. Never abort its owner.
  const deadline = new AbortController();
  const signal = AbortSignal.any([owner, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(new DOMException("Metadata read timed out", "TimeoutError")), METADATA_READ_MS);
  const stopped = Promise.withResolvers<never>();
  const cancel = () => {
    clearTimeout(timer);
    stopped.reject(signal.reason);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    // Some clients cannot interrupt a pending transport or body parser.
    return await Promise.race([stopped.promise, load(read, signal, options?.retryStartup ?? false)]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}
