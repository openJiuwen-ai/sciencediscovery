// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/**
 * Control-plane face of the Linux single-file self-updater.
 *
 * The Linux binary is the updater (services/launcher release-update.ts). The
 * browser UI cannot spawn it, so the local API exposes the small surface the
 * shared About page needs: read/write the channel file and run
 * `ScienceDiscovery update [--check] --json`. All work stays in the binary;
 * this module only stores the channel and maps JSON/exit status for the UI.
 */
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type UpdateChannel = "release" | "daily";
export const DEFAULT_UPDATE_CHANNEL: UpdateChannel = "release";
export const UPDATE_CHANNEL_FILE = "update-channel";

export function normalizeUpdateChannel(value: unknown): UpdateChannel | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "release" || normalized === "stable") return "release";
  if (normalized === "daily" || normalized === "dev") return "daily";
  return null;
}

/** Channel persisted by the binary / about page; corrupt files fall back to release. */
export async function readUpdateChannel(dataDir: string): Promise<UpdateChannel> {
  try {
    const raw = await readFile(join(dataDir, UPDATE_CHANNEL_FILE), "utf8");
    return normalizeUpdateChannel(raw) ?? DEFAULT_UPDATE_CHANNEL;
  } catch {
    return DEFAULT_UPDATE_CHANNEL;
  }
}

/** Atomic 0600 write, the same file/format `ScienceDiscovery update --channel` uses. */
export async function writeUpdateChannel(dataDir: string, value: unknown): Promise<UpdateChannel> {
  const channel = normalizeUpdateChannel(value);
  if (channel === null) throw new Error(`Invalid update channel: ${String(value)}`);
  await mkdir(dataDir, { recursive: true });
  const target = join(dataDir, UPDATE_CHANNEL_FILE);
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, `${channel}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(temp, 0o600).catch(() => undefined);
  await rename(temp, target);
  return channel;
}

export type UpdateCheckResult =
  | { kind: "up-to-date"; current: string }
  | { kind: "available"; version: string }
  | { kind: "busy" }
  | { kind: "error"; reason: "inactive" | "feed-missing" | "network" | "timeout" | "unknown" };

export interface UpdateApplyResult {
  ok: boolean;
  version?: string;
  restartRequired?: boolean;
  error?: string;
}

export function updateCommandArgs(dataDir: string, check: boolean): string[] {
  return ["update", ...(check ? ["--check"] : []), "--json", "--data-dir", dataDir];
}

/** Parse the last JSON line printed by `update --json`; null when absent. */
export function parseUpdateJson(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const parsed = JSON.parse(lines[index]!);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Keep scanning: progress lines can precede the JSON verdict.
    }
  }
  return null;
}

function textField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function targetOf(parsed: Record<string, unknown>): string | undefined {
  const decision = parsed.decision !== null && typeof parsed.decision === "object" ? parsed.decision as Record<string, unknown> : undefined;
  return textField(parsed.version) ?? textField(parsed.target) ?? textField(decision?.target) ?? textField(decision?.version);
}

function currentOf(parsed: Record<string, unknown>): string | undefined {
  const decision = parsed.decision !== null && typeof parsed.decision === "object" ? parsed.decision as Record<string, unknown> : undefined;
  return textField(parsed.current) ?? textField(decision?.current);
}

export function mapCheckJson(parsed: Record<string, unknown>): UpdateCheckResult {
  const outcome = textField(parsed.outcome);
  if (outcome === "up-to-date") return { kind: "up-to-date", current: currentOf(parsed) ?? "" };
  if (outcome === "update-available") {
    const version = targetOf(parsed);
    if (version !== undefined) return { kind: "available", version };
  }
  return { kind: "error", reason: "unknown" };
}

export function mapApplyJson(parsed: Record<string, unknown>): UpdateApplyResult {
  const outcome = textField(parsed.outcome);
  if (outcome === "updated" || parsed.ok === true) {
    const version = targetOf(parsed);
    return { ok: true, ...(version !== undefined ? { version } : {}), restartRequired: true };
  }
  if (outcome === "up-to-date") return { ok: true, ...(targetOf(parsed) !== undefined ? { version: targetOf(parsed) } : {}) };
  return { ok: false, error: textField(parsed.error) ?? textField(parsed.message) ?? "Update did not complete" };
}

function stderrOf(error: unknown): string {
  const record = error as { stderr?: unknown; message?: unknown } | null;
  const stderr = typeof record?.stderr === "string" ? record.stderr : "";
  const message = typeof record?.message === "string" ? record.message : "";
  return (stderr.trim() || message.trim()).trim();
}

function stdoutOf(error: unknown): string {
  const record = error as { stdout?: unknown } | null;
  return typeof record?.stdout === "string" ? record.stdout : "";
}

export function classifyUpdateFailure(error: unknown): "inactive" | "feed-missing" | "network" | "timeout" | "unknown" {
  const record = error as { code?: unknown; killed?: unknown; signal?: unknown } | null;
  const detail = stderrOf(error);
  if (record?.code === "ENOENT" || /ENOENT|no such file/i.test(detail)) return "inactive";
  if (record?.killed === true || record?.signal === "SIGTERM" || /timed? ?out|timeout/i.test(detail)) return "timeout";
  if (/fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|certificate|TLS|socket hang up/i.test(detail)) return "network";
  if (/release\.yaml|manifest|404|HTTP 403|not found|no mac-arm64 package|package path/i.test(detail)) return "feed-missing";
  return "unknown";
}

export interface RunUpdateOptions {
  binaryPath?: string;
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  run?: (file: string, args: string[], options: { timeout: number; env: NodeJS.ProcessEnv; windowsHide: boolean; encoding: "utf8" }) => Promise<{ stdout?: string; stderr?: string }>;
}

async function runUpdateCommand(options: RunUpdateOptions, check: boolean, timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  const binaryPath = options.binaryPath?.trim() ?? "";
  if (binaryPath === "") throw Object.assign(new Error("Update binary is not configured for this deployment"), { code: "ENOENT" });
  const args = updateCommandArgs(options.dataDir, check);
  const run = options.run ?? (async (file, args, opts) => await execFileAsync(file, args, opts));
  const result = await run(binaryPath, args, {
    timeout: timeoutMs,
    env: { ...process.env, ...(options.env ?? {}) },
    windowsHide: true,
    encoding: "utf8",
  });
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

export async function checkForUpdate(options: RunUpdateOptions): Promise<UpdateCheckResult> {
  try {
    const { stdout } = await runUpdateCommand(options, true, options.timeoutMs ?? 60_000);
    const parsed = parseUpdateJson(stdout);
    return parsed === null ? { kind: "error", reason: "unknown" } : mapCheckJson(parsed);
  } catch (error) {
    const parsed = parseUpdateJson(stdoutOf(error)) ?? parseUpdateJson(stderrOf(error));
    if (parsed !== null) {
      const mapped = mapCheckJson(parsed);
      if (mapped.kind !== "error") return mapped;
    }
    return { kind: "error", reason: classifyUpdateFailure(error) };
  }
}

export async function applyUpdate(options: RunUpdateOptions): Promise<UpdateApplyResult> {
  try {
    const { stdout } = await runUpdateCommand(options, false, options.timeoutMs ?? 30 * 60_000);
    const parsed = parseUpdateJson(stdout);
    if (parsed === null) return { ok: false, error: "Update returned no result" };
    return mapApplyJson(parsed);
  } catch (error) {
    const parsed = parseUpdateJson(stdoutOf(error)) ?? parseUpdateJson(stderrOf(error));
    if (parsed !== null) {
      const mapped = mapApplyJson(parsed);
      if (mapped.ok) return mapped;
    }
    return { ok: false, error: stderrOf(error).split(/\r?\n/).filter(Boolean).slice(-1)[0] ?? "Update failed" };
  }
}
