// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, access } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import { detectAppContainerCapability, detectSandboxCapability, detectSeatbeltCapability, appContainerUnusableMessage, sandboxUnusableMessage, procFallbackMessage, disableUsernsOmittedMessage, missingSandboxExecutableMessage } from "@sciencediscovery/sandbox-capability";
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
  /**
   * Issue #1690 review item 8: set when the server wanted this sandbox kind but
   * its startup probe failed and fell back to direct execution. Every probe
   * result then carries the attempted provider and refusal reason, so /health
   * and /execution-capability cannot misreport the fallback as an intentional
   * `sandbox: "none"`.
   */
  private fallbackFrom?: { provider: SandboxKind; reason: string };
  constructor(
    private readonly sandbox: SandboxKind,
    private readonly executable: string,
    private readonly shellProbe?: () => Promise<NonNullable<RunnerExecutionCapability["shell"]>>,
  ) {}

  /** Record the startup fallback so later `get()` results report it honestly. */
  setFallbackFrom(provider: SandboxKind, reason: string): void {
    this.fallbackFrom = { provider, reason };
    this.cached = this.cached ? { ...this.cached, fallbackFrom: this.fallbackFrom } : undefined;
  }

  async get(refresh = false): Promise<RunnerExecutionCapability> {
    if (this.pending) return this.pending;
    // The managed environment can finish setup after Runner startup. Its
    // lightweight file probe must therefore not stay cached as unavailable.
    // AppContainer re-evaluates the same cheap managed-Shell probe while the
    // actual `sdbox --probe` verdict stays cached in sandbox-capability.
    if (!refresh && this.cached && !((this.sandbox === "none" || this.sandbox === "appcontainer") && this.shellProbe)) return this.cached;
    this.pending = this.probe(refresh).then(value => {
      const decorated = this.fallbackFrom ? { ...value, fallbackFrom: this.fallbackFrom } : value;
      this.cached = decorated;
      return decorated;
    }).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async probe(refresh = false): Promise<RunnerExecutionCapability> {
    if (this.sandbox === "appcontainer") return await this.probeAppContainer(refresh);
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

  /**
   * The AppContainer launcher has no `-h` mode to probe: its only verdict is
   * `--probe`, which starts a real AppContainer child and prints
   * `appcontainer=ok`. A missing executable is reported as a missing
   * dependency (with build/point instructions) instead of a broken sandbox.
   */
  private async probeAppContainer(refresh = false): Promise<RunnerExecutionCapability> {
    const report: RunnerExecutionCapability = {
      instanceId: this.instanceId, checkedAt: new Date().toISOString(), sandbox: "appcontainer",
      dependencyAvailable: false, sandboxUsable: false, ready: false, reason: "dependency-unavailable",
      readyFor: { python: false, shell: false },
      platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux",
    };
    try {
      await access(this.executable, constants.X_OK);
    } catch (error) {
      // Only an explicit path can be checked directly; a bare command name is
      // resolved by the spawn itself, so let the probe below decide.
      if (isAbsolute(this.executable)) {
        const message = error instanceof Error ? error.message : String(error);
        return { ...report, detail: missingSandboxExecutableMessage("appcontainer", this.executable, message) };
      }
    }
    if (process.platform !== "win32") {
      return { ...report, dependencyAvailable: true, reason: "incompatible", detail: "AppContainer sandbox is available only on Windows" };
    }
    const capability = await detectAppContainerCapability(this.executable, { refresh });
    if (!capability.sandboxUsable && capability.detail && /ENOENT|EACCES/.test(capability.detail)
      && !capability.detail.startsWith("appcontainer=")) {
      return { ...report, detail: missingSandboxExecutableMessage("appcontainer", this.executable, capability.detail) };
    }
    if (!capability.sandboxUsable) console.warn(appContainerUnusableMessage(this.executable, capability));
    const shell = await this.shellProbe?.();
    const shellUnavailable = shell?.available === false;
    // `ready` stays the Python channel, exactly like the direct-execution
    // provider: a dead managed Shell must not block Python, and `readyFor` /
    // `reason` tell Shell routes apart.
    return {
      ...report, checkedAt: new Date().toISOString(), dependencyAvailable: true,
      sandboxUsable: capability.sandboxUsable,
      // Zero network capabilities deny outbound sockets in the container, so
      // the host itself holds the no-network boundary.
      networkIsolation: "enforced",
      ready: capability.sandboxUsable,
      reason: !capability.sandboxUsable ? "sandbox-unusable" : shellUnavailable ? "shell-unavailable" : "ready",
      readyFor: { python: capability.sandboxUsable, shell: capability.sandboxUsable && !shellUnavailable },
      ...(capability.detail ? { detail: capability.detail } : {}),
      ...(shell ? { shell } : {}),
    };
  }
}
