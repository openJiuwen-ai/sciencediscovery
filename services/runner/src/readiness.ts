// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, access } from "node:fs/promises";
import { promisify } from "node:util";
import { detectSandboxCapability, detectSeatbeltCapability, sandboxUnusableMessage, procFallbackMessage, disableUsernsOmittedMessage, missingSandboxExecutableMessage } from "@sciencediscovery/sandbox-capability";
import type { RunnerExecutionCapability, SandboxKind } from "@sciencediscovery/schema";

const execute = promisify(execFile);
const requiredOptions = ["--cap-drop", "--die-with-parent", "--new-session", "--seccomp", "--unshare-all", "--unshare-user"];

/** The Shell the none-provider routes launch on POSIX/darwin: the host's own. */
export const HOST_SHELL_PATH = "/bin/bash";

/**
 * Probe the Shell a none-provider POSIX/darwin Runner will actually launch.
 * Only the executable is checked; a launch that still fails fails closed at the
 * execution. Windows keeps its managed m2-bash contract instead. The path is a
 * parameter so the negative verdict is testable without removing /bin/bash.
 */
export async function hostShellCapability(
  executable = HOST_SHELL_PATH,
): Promise<NonNullable<RunnerExecutionCapability["shell"]>> {
  try {
    await access(executable, constants.X_OK);
  } catch {
    return { available: false, name: "bash", utilities: [],
      unavailableReason: `The host Shell ${executable} is unavailable or not executable; Shell execution is refused` };
  }
  return { available: true, name: "bash", utilities: [] };
}

/** One bounded, single-flight probe in the actual execution process. */
export class RunnerReadiness {
  private readonly instanceId = randomUUID();
  private cached?: RunnerExecutionCapability;
  private pending?: Promise<RunnerExecutionCapability>;
  constructor(
    private readonly sandbox: SandboxKind,
    private readonly executable: string,
    private readonly shellProbe?: () => Promise<NonNullable<RunnerExecutionCapability["shell"]>>,
  ) {}

  async get(refresh = false): Promise<RunnerExecutionCapability> {
    if (this.pending) return this.pending;
    // The managed environment can finish setup after Runner startup. Its
    // lightweight file probe must therefore not stay cached as unavailable.
    if (!refresh && this.cached && !(this.sandbox === "none" && this.shellProbe)) return this.cached;
    this.pending = this.probe().then(value => (this.cached = value)).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async probe(): Promise<RunnerExecutionCapability> {
    if (this.sandbox === "none") {
      // [windows-desktop] direct execution has no sandbox dependency to
      // probe. A missing managed shell must not block Python execution, but it
      // must also not be reported as a general green light: `ready`/`reason` are
      // derived from the probe rather than fixed at "ready", and `readyFor` says
      // which route the verdict applies to (#1108). An absent `shell` field is an
      // older Runner that cannot report it, so it stays unknown rather than
      // counting as unavailable.
      const shell = await this.shellProbe?.();
      const shellUnavailable = shell?.available === false;
      return {
        instanceId: this.instanceId, checkedAt: new Date().toISOString(), sandbox: "none",
        dependencyAvailable: true, sandboxUsable: false,
        // Direct execution runs on the host network. The runner proxy filters
        // what honours it; nothing stops a raw socket, so execution readiness
        // is not network isolation (#2056).
        networkIsolation: "proxy-only",
        // `ready` stays the Python channel, which a Shell gap must never block;
        // `reason` and `readyFor` are what tell a caller the routes apart.
        ready: true,
        reason: shellUnavailable ? "shell-unavailable" : "ready",
        readyFor: { python: true, shell: !shellUnavailable },
        detail: shell?.unavailableReason ?? "unsandboxed direct execution",
        platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux",
        ...(shell ? { shell } : {}),
      };
    }
    const report: RunnerExecutionCapability = {
      instanceId: this.instanceId, checkedAt: new Date().toISOString(), sandbox: this.sandbox,
      dependencyAvailable: false, sandboxUsable: false, ready: false, reason: "dependency-unavailable",
      readyFor: { python: false, shell: false },
    };
    try {
      const result = await execute(this.executable, this.sandbox === "bubblewrap" ? ["--help"] : ["-h"],
        { timeout: 5000, maxBuffer: 1024 * 1024 });
      report.dependencyAvailable = true;
      if (this.sandbox === "bubblewrap") {
        const missing = requiredOptions.filter(option => !`${result.stdout}\n${result.stderr}`.includes(option));
        if (missing.length) return { ...report, reason: "incompatible", detail: `Missing sandbox options: ${missing.join(", ")}` };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A spawn failure means the executable is missing or not executable; say
      // how to install it instead of passing on the bare ENOENT.
      if (["ENOENT", "EACCES"].includes(String((error as NodeJS.ErrnoException).code))) {
        return { ...report, detail: missingSandboxExecutableMessage(this.sandbox, this.executable, message) };
      }
      // sandbox-exec's help returns nonzero on some macOS versions. Only a
      // spawn failure proves it missing; the real profile probe is authoritative.
      if (this.sandbox === "bubblewrap") return { ...report, detail: message };
      report.dependencyAvailable = true;
    }
    try {
      const capability = this.sandbox === "seatbelt"
        ? await detectSeatbeltCapability(this.executable, { refresh: true })
        : await this.probeBubblewrap();
      return { ...report, checkedAt: new Date().toISOString(), sandboxUsable: capability.sandboxUsable,
        // bubblewrap runs in its own network namespace and Seatbelt denies
        // outbound traffic by default, so the host itself holds the boundary.
        networkIsolation: "enforced",
        ready: capability.sandboxUsable, reason: capability.sandboxUsable ? "ready" : "sandbox-unusable",
        // A sandboxed Runner reports the managed Shell only on Windows direct
        // execution, so an absent field means "not probed here" and shell
        // readiness follows the sandbox verdict.
        readyFor: { python: capability.sandboxUsable, shell: capability.sandboxUsable },
        ...(capability.detail ? { detail: capability.detail } : {}) };
    } catch (error) {
      return { ...report, reason: "sandbox-unusable", detail: String(error) };
    }
  }

  private async probeBubblewrap() {
    const capability = await detectSandboxCapability(this.executable, { refresh: true });
    if (!capability.sandboxUsable) console.warn(sandboxUnusableMessage(this.executable, capability));
    else {
      if (capability.procFallback) console.warn(procFallbackMessage(this.executable, capability));
      if (!capability.disableUserns) console.warn(disableUsernsOmittedMessage(this.executable, capability));
    }
    return capability;
  }
}
