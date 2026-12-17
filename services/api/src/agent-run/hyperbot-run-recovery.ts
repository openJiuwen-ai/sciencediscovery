// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { HyperbotClient, HyperbotHttpError } from "@hyperbot/sdk";

type Endpoint = { url: URL; token: string };
const externalIdPattern = /^sd-[0-9a-f]{64}$/;
const recheckMissingMs = 60_000;
const terminal = new Set(["cancelled", "interrupted", "failed", "succeeded"]);
const active = new Set<string>();

function journalRoot(dataDir: string, endpoint: Endpoint): string {
  const instance = createHash("sha256").update(endpoint.url.href).digest("hex");
  return join(dataDir, "hyperbot", "executions", instance);
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

/** Record ownership before submission. A process restart leaves the marker behind. */
export async function trackHyperbotRun(dataDir: string, endpoint: Endpoint, externalId: string) {
  const directory = journalRoot(dataDir, endpoint);
  const path = join(directory, externalId);
  active.add(path);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(path, "", { flag: "wx", mode: 0o600, flush: true }).catch((error: unknown) => {
      if (errorCode(error) !== "EEXIST") throw error;
    });
  } catch (error) {
    active.delete(path);
    throw error;
  }
  return async (settled: boolean) => {
    try { if (settled) await rm(path, { force: true }); }
    finally { active.delete(path); }
  };
}

/** Revoke the initial attempt owned by the dead API. The product restores only committed context. */
export async function recoverHyperbotRuns(dataDir: string, endpoint: Endpoint, signal: AbortSignal): Promise<void> {
  const directory = journalRoot(dataDir, endpoint);
  const names = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  });
  const pending = new Set(names.filter((entry) => entry.isFile() && externalIdPattern.test(entry.name)).map((entry) => entry.name));
  const client = new HyperbotClient(endpoint.url.href, endpoint.token, { requestTimeoutMs: 5_000 });
  while (pending.size && !signal.aborted) {
    for (const id of pending) {
      if (signal.aborted) return;
      const path = join(directory, id);
      if (active.has(path)) { pending.delete(id); continue; }
      try {
        const info = await stat(path);
        const settled = await client.cancelHostExecution(id, 0, signal).then(
          result => result.externalId === id && terminal.has(result.run?.state ?? ""),
          (error: unknown) => {
            if (!(error instanceof HyperbotHttpError)) throw error;
            if (error.status === 409 && error.code === "run_attempt_changed") return true;
            // A sender can die before an accepted submission becomes visible. Recheck a missing run.
            return error.status === 404 && error.code === "run_not_found" && Date.now() - info.mtimeMs >= recheckMissingMs;
          },
        );
        if (settled) {
          await rm(path, { force: true });
          pending.delete(id);
        }
      } catch (error) {
        if (errorCode(error) === "ENOENT") pending.delete(id);
        else if (signal.aborted) return;
        // Leave the marker in place when the remote outcome cannot be verified.
      }
    }
    if (pending.size) await delay(2_000, undefined, { signal, ref: false }).catch(() => undefined);
  }
}
