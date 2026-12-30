// Seatbelt self-probe (B2-1, D2 §8): decides whether this macOS can run the
// sandboxed execution path at all, BEFORE the wizard lets the user into the
// main UI. Upstream red line: a failed probe must not pass go (fail-closed).
//
// Layering follows the shell's established split (F12 philosophy, proven
// across B1): the DECISION is pure (exit code + signal → verdict, with the
// reason string the error page will show), and the IO is one thin spawn
// that any test can fake. Nothing imports Electron here.
//
// The probe runs sandbox-exec with a minimal allow-default profile against
// /usr/bin/true: success proves both that the binary exists and that the
// kernel accepted a profile compile — the same machinery the payload's
// runner (services/runner seatbelt.ts) uses per task. MDM-controlled Macs
// and nested virtualization can break one or both; those users get the
// error page instead of a mid-run surprise.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/** Minimal profile: version header + allow default (no deny rules). */
export const SEATBELT_PROBE_PROFILE = "(version 1)(allow default)";

/** The target /usr/bin/true — exists on every macOS since time began. */
export const SEATBELT_PROBE_TARGET = "/usr/bin/true";

/** Spawn-contract type: everything the decision needs, faked in tests. */
export interface SeatbeltProbeOutcome {
  /** Exit code (null when killed by a signal). */
  code: number | null;
  /** Signal that killed the process, if any (e.g. "SIGKILL"). */
  signal: NodeJS.Signals | null;
  /** True when spawn itself failed (ENOENT: no sandbox-exec on PATH). */
  spawnError?: string;
}

/** What the Windows launcher probe reports back. Same shape as the Seatbelt
 *  outcome plus the launcher's stdout: sdbox.exe prints its own verdict line
 *  (`appcontainer=ok` / `appcontainer=fail:<why>`) because a container that
 *  starts but is not really isolated can still exit 0 — the text is the
 *  authority, the exit code only corroborates it. */
export interface AppContainerProbeOutcome extends SeatbeltProbeOutcome {
  stdout: string;
  /** The executable that was probed, named in the diagnostics. */
  launcherPath?: string;
}

/** Machine-readable failure shape (review follow-up): the shell passes this
 *  to the error page, which renders its copy per locale from `failCode` +
 *  `signal`/`exitCode`/`spawnError`. The zh `reason` stays on the verdict as
 *  the log line and the no-JS/static fallback — the page's EN dictionary is
 *  keyed by `failCode`, never by translating that string. */
export type SeatbeltFailCode = "spawn-error" | "signal" | "exit-code";
/** The Windows launcher's own failure classes, added to the Seatbelt set so
 *  the settings row can localize a cause on either platform. `launcher-refused`
 *  is sdbox.exe reporting `appcontainer=fail:<why>`; `timeout` is a probe that
 *  gave no verdict within the ceiling. */
export type SandboxFailCode = SeatbeltFailCode | "launcher-refused" | "timeout";

export interface SeatbeltFailureDetail {
  failCode: SandboxFailCode;
  /** Set when failCode === "signal" (the signal that killed the probe). */
  signal?: NodeJS.Signals;
  /** Set when failCode === "exit-code" (sandbox-exec's non-zero exit). */
  exitCode?: number;
  /** The spawn error message when failCode === "spawn-error". */
  spawnError?: string;
  /** The launcher's own `appcontainer=fail:` text when failCode === "launcher-refused". */
  launcherReason?: string;
}

/** A sandbox verdict for either desktop platform that has a native sandbox.
 *  "not-applicable" is the answer when the probe asked about does not belong
 *  to the platform: Linux to the shell (a development host whose bubblewrap is
 *  checked by the launcher CLI), or a platform asked about the other one's
 *  sandbox. The main process normalizes it away before the settings row. */
export type SeatbeltVerdict =
  | { kind: "ok"; platform: "darwin" | "win32" }
  | { kind: "failed"; platform: "darwin" | "win32"; reason: string; diagnostics: string[]; detail: SeatbeltFailureDetail }
  | { kind: "not-applicable"; platform: NodeJS.Platform };

/**
 * Pure decision over a probe outcome (and the platform, so linux
 * short-circuits without ever spawning). [F25] The reason strings feed the
 * settings status row's tooltip (设置 › 连接 › 沙箱网络) — the retired fail-closed
 * error page was their old consumer; diagnostics are the commands the
 * tooltip suggests the user runs.
 */
export function interpretSeatbeltProbe(
  outcome: SeatbeltProbeOutcome,
  platform: NodeJS.Platform,
): SeatbeltVerdict {
  if (platform !== "darwin") {
    // Windows has its own probe and interpreter below (runAppContainerProbe);
    // Linux is a dev-only host with no desktop status row.
    return { kind: "not-applicable", platform };
  }
  if (outcome.spawnError) {
    return {
      kind: "failed",
      platform: "darwin",
      reason:
        "未检测到 macOS 沙箱（Seatbelt）：找不到 sandbox-exec 命令。本次会话将以无沙箱模式运行本地代码。",
      diagnostics: [
        "ls -l /usr/bin/sandbox-exec   # 检查命令是否存在",
        "sudo profiles status -all     # 查看是否有 MDM 下发的受限配置（建议联系管理员）",
      ],
      detail: { failCode: "spawn-error", spawnError: outcome.spawnError },
    };
  }
  if (outcome.code === 0) return { kind: "ok", platform: "darwin" };
  if (outcome.code === null && outcome.signal) {
    return {
      kind: "failed",
      platform: "darwin",
      reason: `沙箱探测进程被 ${outcome.signal} 信号终止，无法确认 Seatbelt 可用。本次会话将以无沙箱模式运行本地代码。`,
      diagnostics: [
        "ls -l /usr/bin/sandbox-exec   # 检查命令是否存在",
        "sudo profiles status -all     # 查看是否有 MDM 下发的受限配置（建议联系管理员）",
      ],
      detail: { failCode: "signal", signal: outcome.signal },
    };
  }
  return {
    kind: "failed",
    platform: "darwin",
    reason: `沙箱探测失败（sandbox-exec 退出码 ${outcome.code}）。在 MDM 受控或嵌套虚拟化环境中 Seatbelt 可能被禁用。本次会话将以无沙箱模式运行本地代码。`,
    diagnostics: [
      "sandbox-exec -p '(version 1)(allow default)' /usr/bin/true   # 手动复现探测",
      "sudo profiles status -all     # 查看是否有 MDM 下发的受限配置（建议联系管理员）",
    ],
    detail: { failCode: "exit-code", exitCode: outcome.code ?? undefined },
  };
}

/** Minimal spawn shape the thin IO needs (tests fake this). */
export type ProbeSpawn = (command: string, args: string[])
  => Pick<ChildProcessWithoutNullStreams, "on">;

/**
 * F12: the probe must never hang the startup gate. A wedged sandbox-exec
 * (MDM-controlled kernel, nested virtualization weirdness) can fire
 * neither close nor error — without this ceiling the fail-closed gate
 * would wait forever with no UI. On timeout the verdict is the same as a
 * killed probe: signal SIGKILL, fail-closed.
 */
export const SEATBELT_PROBE_TIMEOUT_MS = 10_000;

/**
 * Thin IO: run the actual sandbox-exec probe. The spawn function is
 * injectable so tests never touch a real sandbox-exec (the agent sandbox
 * itself denies sandbox-exec — exit 71 — which would fake a "failed"
 * verdict on every dev machine; B1-3 documented the same trap for
 * process-group signals).
 */
export async function runSeatbeltProbe(
  platform: NodeJS.Platform,
  spawnImpl: ProbeSpawn,
  timeoutMs: number = SEATBELT_PROBE_TIMEOUT_MS,
  timerSetTimeout: typeof setTimeout = setTimeout,
  timerClearTimeout: typeof clearTimeout = clearTimeout,
): Promise<SeatbeltVerdict> {
  // Non-darwin short-circuits BEFORE spawning (and before any outcome
  // matters): the verdict is platform-only there.
  if (platform !== "darwin") return interpretSeatbeltProbe({ code: 0, signal: null }, platform);
  return new Promise<SeatbeltVerdict>((resolve) => {
    let settled = false;
    let child: ReturnType<ProbeSpawn> | null = null;
    const finish = (outcome: SeatbeltProbeOutcome) => {
      if (!settled) {
        settled = true;
        if (timer) timerClearTimeout(timer);
        resolve(interpretSeatbeltProbe(outcome, platform));
      }
    };
    const timer = timeoutMs > 0
      ? timerSetTimeout(() => {
          // F12: wedged probe — the same verdict shape as a killed one;
          // also kill the child so it cannot linger holding resources.
          const c = child;
          if (c && typeof (c as { kill?: unknown }).kill === "function") {
            try { (c as unknown as { kill: (sig?: NodeJS.Signals) => void }).kill("SIGKILL"); } catch { /* already gone */ }
          }
          finish({ code: null, signal: "SIGKILL" });
        }, timeoutMs)
      : null;
    try {
      child = spawnImpl("sandbox-exec", [
        "-p", SEATBELT_PROBE_PROFILE, SEATBELT_PROBE_TARGET,
      ]);
      child.on("error", (err: NodeJS.ErrnoException) =>
        finish({ code: null, signal: null, spawnError: err.message }));
      child.on("close", (code: number | null, signal: NodeJS.Signals | null) =>
        finish({ code, signal }));
    } catch (err) {
      // Synchronous spawn throw (bad args / no child_process module) —
      // treated as a spawn failure, never as "available".
      finish({ code: null, signal: null, spawnError: String(err) });
    }
  });
}

/**
 * [U5c, owner decision 2026-11-23] The startup gate and its error page are
 * retired: a failed probe blocks nothing — the session records the failure,
 * the stack spawns direct, and 设置 › 连接 › 沙箱网络's status row is where it is
 * shown. seatbeltGateDecision / seatbeltErrorPageQuery (and the page they
 * served, seatbelt-error.html) were removed with the gate; this module now
 * exports only the probe itself (runSeatbeltProbe + the pure interpreter).
 */

// --- Windows AppContainer (issue #1690) -------------------------------------------
// Windows is sandboxed by default like macOS, through the launcher the
// installer carries (`native/sdbox/sdbox.exe`). The shell probes it the same
// way — once, at startup, with a ceiling — and a failure is handled the way
// the macOS one is (owner decision 2026-11-23): nothing is blocked, the
// session runs direct, and the settings status row is the one place it shows.

/** The verdict line a successful launcher probe prints. */
export const APPCONTAINER_PROBE_OK = "appcontainer=ok";
/** The launcher's failure line prefix; the rest is its own reason. */
export const APPCONTAINER_PROBE_FAIL = "appcontainer=fail:";

/** Where the installer puts the launcher, relative to the packaged backend. */
export const BUNDLED_SDBOX_RELATIVE = join("native", "sdbox", "sdbox.exe");

/**
 * Which launcher the desktop probe should run — the same choice the stack
 * launch script makes (`scripts/lib/stack-platform.mjs`), so that the two
 * cannot disagree about whether this machine has a sandbox.
 *
 * An explicit `SCIENCE_AGENT_SDBOX_PATH` always wins, set or not to a file
 * that exists: operators point it at a differently built launcher, and the
 * launch script hands the value to the Runner and the API as it stands. A
 * path that is set but wrong is therefore probed as it is. The probe fails,
 * the settings row says the sandbox is unusable, and the session runs direct
 * for the reason the user can see and fix. Falling back to the bundled
 * launcher here would probe a launcher the run never uses, and report the
 * sandbox fine while the run falls back to direct execution on its own.
 *
 * Without an explicit path, a packaged install uses the launcher the
 * installer carried, when it is there.
 *
 * Pure: the packaged backend, the platform and the file check are all
 * arguments, so the choice is testable off Windows.
 */
export function appContainerLauncherToProbe({
  explicit,
  packagedBackend,
  platform = process.platform,
  exists = existsSync,
}: {
  explicit?: string | undefined;
  packagedBackend?: string | undefined;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
} = {}): string | undefined {
  if (platform !== "win32") return undefined;
  const requested = typeof explicit === "string" ? explicit.trim() : "";
  if (requested) return requested;
  if (!packagedBackend) return undefined;
  const bundled = join(packagedBackend, BUNDLED_SDBOX_RELATIVE);
  return exists(bundled) ? bundled : undefined;
}

/**
 * Pure decision over the Windows launcher's probe. Mirrors the Seatbelt
 * interpreter's verdict shape and fail codes so the settings row needs no
 * platform branch to show a cause; the two Windows-only codes cover what the
 * launcher adds — its own refusal text, and a probe that never answered.
 */
export function interpretAppContainerProbe(
  outcome: AppContainerProbeOutcome,
  platform: NodeJS.Platform,
): SeatbeltVerdict {
  // Only Windows has this probe. Off Windows the answer is "not applicable",
  // never "ok": handing the Seatbelt interpreter a darwin platform here would
  // return a healthy verdict for a probe that never ran.
  if (platform !== "win32") return { kind: "not-applicable", platform };
  const reinstall = "Repair or reinstall ScienceDiscovery to restore the bundled sandbox launcher (native/sdbox/sdbox.exe).";
  if (outcome.spawnError) {
    return {
      kind: "failed",
      platform: "win32",
      reason: "未找到 Windows 沙箱启动器（sdbox.exe）。本次会话将以无沙箱模式运行本地代码。",
      diagnostics: [reinstall],
      detail: { failCode: "spawn-error", spawnError: outcome.spawnError },
    };
  }
  // The verdict line is the authority. A launcher that exits 0 without it
  // has not proved a container started, so that is a refusal, not a pass.
  const line = outcome.stdout.split(/\r?\n/).map((part) => part.trim()).find((part) => part.startsWith("appcontainer="));
  if (line === APPCONTAINER_PROBE_OK && outcome.code === 0) return { kind: "ok", platform: "win32" };
  if (outcome.code === null && outcome.signal === "SIGKILL") {
    return {
      kind: "failed",
      platform: "win32",
      reason: "Windows 沙箱启动器在限定时间内没有返回结果，无法确认沙箱可用。本次会话将以无沙箱模式运行本地代码。",
      diagnostics: [`${outcome.launcherPath ?? "sdbox.exe"} --probe   # 手动复现探测`],
      detail: { failCode: "timeout" },
    };
  }
  const launcherReason = line?.startsWith(APPCONTAINER_PROBE_FAIL)
    ? line.slice(APPCONTAINER_PROBE_FAIL.length).trim()
    : "";
  if (launcherReason) {
    return {
      kind: "failed",
      platform: "win32",
      reason: `Windows 沙箱无法启动（${launcherReason}）。本次会话将以无沙箱模式运行本地代码。`,
      diagnostics: [
        `${outcome.launcherPath ?? "sdbox.exe"} --probe   # 手动复现探测`,
        "Check that the AppContainer service is available and that security software allows the launcher to start.",
      ],
      detail: { failCode: "launcher-refused", launcherReason },
    };
  }
  return {
    kind: "failed",
    platform: "win32",
    reason: "Windows 沙箱探测没有得到明确结果。本次会话将以无沙箱模式运行本地代码。",
    diagnostics: [
      `${outcome.launcherPath ?? "sdbox.exe"} --probe   # 手动复现探测`,
      reinstall,
    ],
    detail: { failCode: "exit-code", exitCode: outcome.code ?? undefined },
  };
}

/** Thin IO for the Windows launcher probe. The spawn function is injectable
 *  so tests never start a real AppContainer. Unlike the Seatbelt probe this
 *  one must READ the child: the launcher's verdict line, not its exit code,
 *  decides, so the spawn contract requires a readable stdout — a spawn that
 *  could not provide it is a type error here rather than a probe that silently
 *  sees no output and reports the sandbox broken on every launch. */
export type AppContainerProbeSpawn = (
  command: string,
  args: string[],
) => Pick<ChildProcessWithoutNullStreams, "on" | "stdout">;
export async function runAppContainerProbe(
  launcherPath: string,
  platform: NodeJS.Platform,
  spawnImpl: AppContainerProbeSpawn,
  timeoutMs: number = SEATBELT_PROBE_TIMEOUT_MS,
  timerSetTimeout: typeof setTimeout = setTimeout,
  timerClearTimeout: typeof clearTimeout = clearTimeout,
): Promise<SeatbeltVerdict> {
  if (platform !== "win32") return interpretAppContainerProbe({ code: 0, signal: null, stdout: "" }, platform);
  return new Promise<SeatbeltVerdict>((resolve) => {
    let settled = false;
    let child: ReturnType<AppContainerProbeSpawn> | null = null;
    let stdout = "";
    const finish = (outcome: Omit<AppContainerProbeOutcome, "stdout" | "launcherPath">) => {
      if (!settled) {
        settled = true;
        if (timer) timerClearTimeout(timer);
        resolve(interpretAppContainerProbe({ ...outcome, stdout, launcherPath }, platform));
      }
    };
    const timer = timeoutMs > 0
      ? timerSetTimeout(() => {
          // A wedged launcher gets the same verdict as a killed one, and the
          // child is killed so it cannot linger.
          const c = child;
          if (c && typeof (c as { kill?: unknown }).kill === "function") {
            try { (c as unknown as { kill: (sig?: NodeJS.Signals) => void }).kill("SIGKILL"); } catch { /* already gone */ }
          }
          finish({ code: null, signal: "SIGKILL" });
        }, timeoutMs)
      : null;
    try {
      child = spawnImpl(launcherPath, ["--probe"]);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => { stdout += chunk; });
      child.on("error", (err: NodeJS.ErrnoException) =>
        finish({ code: null, signal: null, spawnError: err.message }));
      child.on("close", (code: number | null, signal: NodeJS.Signals | null) =>
        finish({ code, signal }));
    } catch (err) {
      finish({ code: null, signal: null, spawnError: String(err) });
    }
  });
}
