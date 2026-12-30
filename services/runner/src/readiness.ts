// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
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
 * The AppContainer shell wrapper (W15, D3 F-B): m2-bash cannot start inside
 * the container (MSYS2 shared objects and the signal pipe both hit
 * access-denied), but the environment's python.exe runs fine. This script is
 * handed to `python -I -S -c` with the agent's shell code on stdin; it runs
 * the code through cmd.exe (`subprocess.run(..., shell=True)`), writes the
 * child's stdout/stderr back through the wrapper's own descriptors (the
 * sdbox pipes to the runner), then prints a sentinel line with the child's
 * exit code that the runner parses below.
 *
 * Lives here (not only in executor.ts) so the utility probe below can run the
 * exact command shape a real shell execution launches — the capability report
 * then cannot diverge from the dispatch path (W21).
 *
 * W20-cmd (user decision 2026-12-28): the child's output is transcoded
 * GBK->UTF-8 instead of streaming straight through, and the wrapper reads its
 * stdin as raw bytes. Three layers produce the mojibake the user saw
 * (`echo 你好` → garbage):
 *
 * 1. The wrapper's own stdin: `-I` implies `-E`, so PYTHONIOENCODING/
 *    PYTHONUTF8 are ignored — sys.stdin decodes the runner's UTF-8 code
 *    bytes with the host's ANSI code page (cp936), mojibake-ing the command
 *    before cmd ever sees it. Fixed by reading sys.stdin.buffer and decoding
 *    UTF-8 explicitly.
 * 2. cmd's own error wording and commands that read console-encoding data
 *    (e.g. `dir` dates in a zh-CN locale, a `type` of a GBK file) emit
 *    OEM-codepage (cp936) bytes.
 * 3. `subprocess.run` with a str command on Windows goes through the wide
 *    CreateProcessW channel; cmd internally converts the wide command to
 *    OEM codepage. UTF-8 characters that map into cp936 survive (and come
 *    back as valid cp936), ones that don't turn into `?` before running —
 *    a pre-existing input-side limit, unchanged by this fix.
 *
 * The transcode therefore tries UTF-8 FIRST (strict): a stream that is
 * valid UTF-8 is passed through untouched — this covers python children
 * under the W20 pins and `type` on UTF-8 files. Only a stream that is NOT
 * valid UTF-8 gets the GBK->UTF-8 lift (cmd error wording, GBK file
 * content, cp936 echo echoes). The order matters: most UTF-8 byte sequences
 * also decode "successfully" as GBK into garbage, so trying GBK first
 * would corrupt UTF-8 output; UTF-8's structural constraints make the
 * reverse (a GBK stream that is valid UTF-8) rare, and such a stream
 * renders identically enough either way. Nothing is ever a hard error:
 * undecodable-as-both streams pass through unchanged.
 *
 * stderr gets the same treatment (cmd's error wording is cp936).
 *
 * The whole output is buffered by subprocess.run before it is written
 * back. No consumer passes `onOutput` through the shell route today (the
 * stream callback exists in runSandboxed but no caller wires it), so
 * nothing loses liveness it had. The sentinel line stays pure ASCII and is
 * written after the transcoded child output, so the F34 exit-code contract
 * and the lastIndexOf sentinel split are unchanged.
 */
export const APP_CONTAINER_SHELL_WRAPPER = [
  // W20-cmd (user decision 2026-12-28): captured and transcoded instead of
  // streamed. The `-c` argv cannot carry real newlines (the launcher command
  // line turns them into literal backslash-n), so the transcoder runs inside
  // exec() with escaped newlines in the string literal. The transcode tries
  // strict UTF-8 first (python children under the W20 pins, `type` of UTF-8
  // files pass untouched); a stream that is not valid UTF-8 gets the
  // GBK->UTF-8 lift (cmd error wording, `type` of a GBK file, cp936 echo
  // echoes); bytes that are neither stay unchanged. UTF-8 first matters:
  // most UTF-8 byte sequences also decode "successfully" as GBK into
  // garbage, so a GBK-first order would corrupt UTF-8 output, while a GBK
  // stream that is valid UTF-8 is rare and renders acceptably either way.
  "import subprocess, sys",
  // W20-cmd layer 3 (the input side): `-I` implies `-E`, so PYTHONIOENCODING
  // and PYTHONUTF8 are IGNORED for the wrapper — sys.stdin then decodes with
  // the host's ANSI code page (cp936 on zh-CN), silently misreading the
  // runner's UTF-8 code bytes into mojibake before cmd ever sees them
  // (diagnosed live: STDIN_ENC=gbk, and a correct UTF-8 decode makes cmd echo
  // perfect cp936 back). The runner's contract is UTF-8 on stdin, so read the
  // raw bytes and decode explicitly.
  "code = sys.stdin.buffer.read().decode('utf-8')",
  "completed = subprocess.run(code, shell=True, capture_output=True)",
  "exec(\"def _t(b):\\n try:\\n  b.decode('utf-8')\\n except UnicodeDecodeError:\\n  try:\\n   return b.decode('gbk').encode('utf-8')\\n  except UnicodeDecodeError:\\n   pass\\n return b\")",
  "sys.stdout.buffer.write(_t(completed.stdout))",
  "sys.stdout.flush()",
  "sys.stderr.buffer.write(_t(completed.stderr))",
  "sys.stderr.flush()",
  "sys.stdout.write('\\n__SD_EXIT__:%d\\n' % completed.returncode)",
  "sys.stdout.flush()",
  // Exit with the child's code, not 0 (review F34): the runner's stdout
  // budget can truncate the sentinel line away (a starved stream keeps only
  // what it captured, never the wrapper's last write). The process-level
  // exit code survives truncation, so a real nonzero failure can never be
  // reported as exit 0; the sentinel stays as the primary path because it
  // also delimits the child's stdout in the parsed result.
  "sys.exit(completed.returncode)",
].join("; ");

/** Sentinel the AppContainer shell wrapper prints with the child's exit code. */
export const APP_CONTAINER_SHELL_EXIT_SENTINEL = "__SD_EXIT__:";

/**
 * Split a wrapper output stream into the child's real output and the exit
 * code carried by the sentinel line. The sentinel is the last line the
 * wrapper writes; the child's own trailing newline (if any) precedes it.
 */
export function parseAppContainerShellOutput(
  stdout: string,
): { stdout: string; exitCode: number | undefined } {
  const marker = `\n${APP_CONTAINER_SHELL_EXIT_SENTINEL}`;
  const index = stdout.lastIndexOf(marker);
  if (index === -1) {
    // No sentinel: the wrapper died before finishing (interpreter crash,
    // hard kill). The runner's own exit code path reports that failure.
    return { stdout, exitCode: undefined };
  }
  const tail = stdout.slice(index + marker.length).trim();
  const exitCode = Number.parseInt(tail, 10);
  return {
    stdout: stdout.slice(0, index + 1),
    exitCode: Number.isNaN(exitCode) ? undefined : exitCode,
  };
}

/** Utilities the AppContainer shell capability probes inside the container. */
export const APP_CONTAINER_SHELL_UTILITIES = ["echo", "type", "findstr", "where", "sort", "more", "dir"] as const;

/**
 * One probe line per utility: a minimal command whose OUTPUT proves the tool
 * executed (echo the marker, produce it through the tool). Not `/?` with an
 * `&&` on the exit code — cmd's internal commands (`echo /?`, `type /?`,
 * `sort /?`) print help and exit 1, so an exit-code gate would drop them all
 * while external ones (findstr/where/more) pass; output evidence is the only
 * signal that works for both kinds.
 */
export const APP_CONTAINER_UTILITY_PROBE: Record<(typeof APP_CONTAINER_SHELL_UTILITIES)[number], string> = {
  // echo: prints the marker itself.
  echo: "echo __SD_UTIL__echo",
  // type: echo writes the marker to a temp file, type must print it back. The
  // probe's cwd is the interpreter's directory (read-only), so the file goes
  // to %TEMP% — the private writable temp the probe grants, exactly like a
  // dispatched shell's TEMP. The path is quoted: %TEMP% on standard Windows
  // profiles contains spaces, and an unquoted `type C:\Documents and
  // Settings\...\sd-shell-probe.tmp` breaks into arguments the tool reads as
  // multiple files (review finding 2).
  type: "echo __SD_UTIL__type > \"%TEMP%\\sd-shell-probe.tmp\" & type \"%TEMP%\\sd-shell-probe.tmp\"",
  // findstr: the marker line must survive the filter. A bare search string,
  // not /c:"..." — the quoted /c form trips findstr's argument parser inside
  // the combined script (exit 2, no output), while the bare substring form
  // reliably passes the line through.
  findstr: "echo __SD_UTIL__findstr | findstr __SD_UTIL__findstr",
  // where: an external command, so its exit code is meaningful; gate the
  // marker on finding a real binary.
  where: "where findstr > NUL 2>&1 && echo __SD_UTIL__where",
  // sort: the marker line must come back sorted (single line: passthrough).
  sort: "echo __SD_UTIL__sort | sort",
  // more: the marker line must come back through the pager.
  more: "echo __SD_UTIL__more | more",
  // dir: cmd internal command whose exit code is real evidence here — a bare
  // `dir` on the probe's cwd needs GetVolumeInformationW on the volume root,
  // which the container's directory ACLs do not grant (W24: volume-root
  // metadata query → access denied, dir exits 1). The trailing `|| ver`
  // (always succeeds) keeps the batch's exit code at 0 when dir is refused —
  // dir is the last line, and the wrapper propagates the last exit code, so
  // without it every probe would fail closed on an ungranted volume root.
  // Where the container does grant the volume root the probe lights up
  // automatically; where it does not, dir is honestly reported as
  // unavailable, exactly like where/sort. 2>&1 + NUL keeps the error text
  // out of the transcript.
  dir: "dir > NUL 2>&1 && echo __SD_UTIL__dir || ver",
};

/**
 * W21: probe the AppContainer shell utilities **through the real container
 * launch path** — the same sdbox.exe call, the same `python -I -S -c
 * APP_CONTAINER_SHELL_WRAPPER` command shape, the same code-on-stdin contract
 * a dispatched run_shell uses. One container launch probes every utility: the
 * probe script is one cmd.exe batch whose per-utility line prints
 * `__SD_UTIL__<name>` only when the utility actually executed, and the
 * reported list is parsed out of the wrapper's stdout — a utility the
 * container could not execute simply never prints its marker.
 *
 * Two details mirror the real dispatch exactly (they are the difference
 * between a probe that proves the dispatch and one that only proves itself):
 * - the environment block carries a PATH built like a shell execution's
 *   (`condaActivationPaths(prefix)` then the host PATH; sdbox's default block
 *   keeps Windows variables but not PATH, and cmd.exe without PATH can find
 *   neither external utilities nor the interpreter's neighbours);
 * - the read grants are the runtime roots a real launch grants (review F32).
 *
 * The probe profile is throwaway (the launcher deletes it at exit). Returns
 * the list of utilities that executed inside the container; an empty list
 * means the container path itself failed (the caller reports the shell
 * unavailable rather than falling back to a host-side probe — W19's lesson:
 * a host success is not container evidence).
 */
export async function appContainerShellUtilitiesProbe(
  sdboxExecutable: string,
  interpreterPath: string,
  runtimeRoots: readonly string[] = [dirname(interpreterPath)],
  pathEnvironment?: string,
): Promise<{ utilities: string[]; detail: string }> {
  const profile = `sciencediscovery-shell-probe-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  // Same read-grant shape as appContainerLiveProbe: the interpreter's
  // directory plus any venv/external roots a real launch grants (F32).
  const readRoots = [...new Set([...runtimeRoots, dirname(interpreterPath)])];
  const code = APP_CONTAINER_SHELL_UTILITIES.map((utility) => APP_CONTAINER_UTILITY_PROBE[utility]).join(" & ");
  // The container's PATH, exactly as a shell dispatch builds it. The default
  // environment block keeps COMSPEC (cmd.exe itself starts) but no PATH, and
  // without one cmd cannot resolve `where`, `findstr` or the interpreter's
  // directory neighbours — the probe would report nothing while a real
  // execution works.
  const path = pathEnvironment ?? process.env.PATH ?? "";
  // A private writable temp, like a dispatched shell's privateTemp: the
  // probe's cwd is the interpreter directory (read-only), and the type probe
  // line (plus any tool needing a scratch file) writes to %TEMP% — a real
  // execution grants its own private temp, so the probe must too or the
  // probe would under-report tools a dispatched run can actually use.
  const privateTemp = await mkdtemp(join(tmpdir(), "sd-shell-probe-"));
  try {
    // Not the promisified form: this call passes the wrapper's stdin (the
    // probe script), which the promisify overload drops from its option type.
    // The callback resolves WITH the error (when one occurred) instead of
    // rejecting: a nonzero execFile exit code carries no verdict about the
    // container — the wrapper's sentinel line does. A refused final line
    // (dir) or an appended future line that fails leaves the wrapper's own
    // exit code nonzero while every earlier marker was still printed, and
    // rejecting here would discard that stdout and fail the whole probe
    // closed (review finding 2). Only spawn/timeout errors without a
    // sentinel are total failures, and the parse below decides that.
    const { stdout, error: failure } = await new Promise<{ stdout: string; stderr: string; error?: Error }>((resolve) => {
      execFile(sdboxExecutable, [
        "--profile", profile,
        ...readRoots.flatMap((root) => ["--ro", root]),
        "--rw", privateTemp,
        "--cwd", dirname(interpreterPath),
        "--network", "none",
        "--timeout-ms", "15000",
        ...(path ? ["--env", `PATH=${path}`] : []),
        "--env", `TEMP=${privateTemp}`,
        "--env", `TMP=${privateTemp}`,
        "--",
        interpreterPath, "-I", "-S",
        "-c", APP_CONTAINER_SHELL_WRAPPER,
      ], { timeout: 20_000, maxBuffer: 1024 * 64, windowsHide: true }, (error, stdout, stderr) => {
        resolve({ stdout, stderr, error: error ?? undefined });
      }).stdin?.end(code);
    });
    return interpretAppContainerUtilityProbe(stdout, failure);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { utilities: [], detail: `in-container utility probe failed: ${message.slice(0, 400)}` };
  } finally {
    await rm(privateTemp, { force: true, recursive: true }).catch(() => undefined);
  }
}

/**
 * Decide the utility probe's verdict from the wrapper's raw stdout and the
 * execFile error (when one occurred). A nonzero execFile exit carries no
 * verdict about the container — the wrapper's sentinel line does (review
 * finding 2: parse markers before deciding failure). Markers printed before
 * a refused last line are still evidence; only a missing sentinel (with the
 * spawn/timeout error named when there is one) is a total failure.
 */
export function interpretAppContainerUtilityProbe(
  stdout: string,
  failure?: Error,
): { utilities: string[]; detail: string } {
  const parsed = parseAppContainerShellOutput(stdout);
  if (parsed.exitCode === undefined) {
    const message = failure ? ` (${failure.message})` : "";
    return { utilities: [], detail: `in-container utility probe produced no wrapper sentinel (exit output: ${stdout.trim().slice(0, 200) || "none"})${message}` };
  }
  const utilities = APP_CONTAINER_SHELL_UTILITIES.filter((utility) => parsed.stdout.includes(`__SD_UTIL__${utility}`));
  return { utilities, detail: `in-container utility probe: ${utilities.length}/${APP_CONTAINER_SHELL_UTILITIES.length} executed (wrapper exit ${parsed.exitCode})` };
}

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
