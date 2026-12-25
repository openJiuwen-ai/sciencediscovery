// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, access } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { promisify } from "node:util";
import { detectAppContainerCapability, detectSandboxCapability, detectSeatbeltCapability, appContainerUnusableMessage, sandboxUnusableMessage, procFallbackMessage, disableUsernsOmittedMessage, missingSandboxExecutableMessage } from "@sciencediscovery/sandbox-capability";
import type { RunnerExecutionCapability, SandboxKind } from "@sciencediscovery/schema";

const execute = promisify(execFile);
const requiredOptions = ["--cap-drop", "--die-with-parent", "--new-session", "--seccomp", "--unshare-all", "--unshare-user"];

/** The Shell the none-provider routes launch on POSIX/darwin: the host's own. */
export const HOST_SHELL_PATH = "/bin/bash";

/** Marker the live probe demands from the interpreter inside the container. */
export const APP_CONTAINER_LIVE_MARKER = "SDBOX_LIVE_OK";

/**
 * One real in-container trial run (W17, D3 F-C): start the managed
 * environment's interpreter through the sdbox launcher exactly like a Shell
 * execution would (read grant on the interpreter's directory, no network, a
 * bounded timeout) and demand the marker line. This is what
 * `sandboxUsable` was missing: `sdbox --probe` proves a container can be
 * created, not that the environment's binaries can run in one — a machine
 * where every run_shell died kept reporting `sandboxUsable=true` (user
 * test report defect C).
 *
 * The probe uses its own throwaway AppContainer profile so it never reuses
 * (or disturbs) an execution profile's grants, and cleans nothing itself —
 * the launcher deletes the profile when the child exits (W9 fixed the
 * kill-path; a normally-exited probe cleans itself up).
 */
export async function appContainerLiveProbe(
  sdboxExecutable: string,
  interpreterPath: string,
  runtimeRoots: readonly string[] = [dirname(interpreterPath)],
): Promise<{ ok: boolean; detail: string }> {
  const profile = `sciencediscovery-probe-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  // Read grants mirror a real execution (review F32): a venv interpreter sits
  // in `<venv>\Scripts` while its `pyvenv.cfg` lives in the venv root, and an
  // external runtime may need its linked trees too. Granting only the
  // interpreter's own directory made a perfectly runnable venv probe fail —
  // the container saw a bare base interpreter (L15: no pyvenv.cfg read, no
  // prefix), and `sandboxUsable` reported the sandbox unusable.
  const readRoots = [...new Set([...runtimeRoots, dirname(interpreterPath)])];
  try {
    const { stdout } = await execute(sdboxExecutable, [
      "--profile", profile,
      ...readRoots.flatMap((root) => ["--ro", root]),
      "--cwd", dirname(interpreterPath),
      "--network", "none",
      "--timeout-ms", "15000",
      "--",
      interpreterPath, "-I", "-S", "-c", `print('${APP_CONTAINER_LIVE_MARKER}')`,
    ], { timeout: 20000, maxBuffer: 1024 });
    if (stdout.includes(APP_CONTAINER_LIVE_MARKER)) return { ok: true, detail: stdout.trim() };
    return {
      ok: false,
      detail: `in-container trial run produced no marker (exit output: ${stdout.trim().slice(0, 200) || "none"})`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, detail: `in-container trial run failed: ${message.slice(0, 400)}` };
  }
}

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
    /**
     * Real in-container trial run (W17, D3 F-C): resolves the interpreter a
     * Shell/Python execution would launch, then actually starts it inside the
     * sandbox and waits for a marker line. `sdbox --probe` proves the launcher
     * can create a container; it proves nothing about executing the managed
     * environment's binaries, which once left run_shell dead while
     * `sandboxUsable` said true (user test report defect C). Absent on
     * providers whose launcher probe already starts a real child, and on
     * setups without a resolvable runtime (the error then names it).
     */
    private readonly liveProbe?: (executable: string) => Promise<{ ok: boolean; detail: string }>,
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
    if (this.sandbox === "appcontainer") return await this.probeAppContainer(refresh, this.liveProbe);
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
   *
   * W17 (D3 F-C): `--probe` proves the launcher can create a container, not
   * that the managed environment's binaries run inside one — that gap left
   * `sandboxUsable=true` on a machine where every run_shell actually died.
   * When `liveProbe` resolves an interpreter, the probe starts it inside the
   * container for real and requires its marker output; a probe that cannot
   * even resolve a runtime (store not enabled) falls back to the launcher
   * verdict with the shell file check, exactly like before.
   */
  private async probeAppContainer(
    refresh = false,
    liveProbe?: (executable: string) => Promise<{ ok: boolean; detail: string }>,
  ): Promise<RunnerExecutionCapability> {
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
    // Real trial run: a Shell/Python execution launches the managed
    // environment's interpreter inside the container, so the probe does the
    // same and demands the marker line before calling the sandbox usable.
    let live: { ok: boolean; detail: string } | undefined;
    if (capability.sandboxUsable && liveProbe) {
      try {
        live = await liveProbe(this.executable);
      } catch (error) {
        live = { ok: false, detail: error instanceof Error ? error.message : String(error) };
      }
    }
    const shell = await this.shellProbe?.();
    const shellUnavailable = shell?.available === false;
    const sandboxUsable = capability.sandboxUsable && (live?.ok ?? true);
    const reason = !capability.sandboxUsable
      ? "sandbox-unusable"
      : live && !live.ok
        ? "sandbox-unusable"
        : shellUnavailable ? "shell-unavailable" : "ready";
    // `ready` stays the Python channel, exactly like the direct-execution
    // provider: a dead managed Shell must not block Python, and `readyFor` /
    // `reason` tell Shell routes apart.
    return {
      ...report, checkedAt: new Date().toISOString(), dependencyAvailable: true,
      sandboxUsable,
      // Zero network capabilities deny outbound sockets in the container, so
      // the host itself holds the no-network boundary.
      networkIsolation: "enforced",
      ready: sandboxUsable,
      reason,
      readyFor: { python: sandboxUsable, shell: sandboxUsable && !shellUnavailable },
      ...(capability.detail ? { detail: capability.detail } : {}),
      ...(live && !live.ok ? { detail: live.detail } : {}),
      ...(shell ? { shell } : {}),
    };
  }
}
