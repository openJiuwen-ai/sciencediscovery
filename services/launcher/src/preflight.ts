// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/**
 * Host checks run before `serve` starts any process.
 *
 * The single-file binary carries its own Node, CPython and micromamba, so the
 * only mandatory host dependency is bubblewrap: sandboxed `run_python` and
 * `run_shell` execute under it and it cannot be vendored, because it needs
 * setuid or unprivileged user namespaces from the host kernel.
 */
import { access, mkdir } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

import {
  detectAppContainerCapability,
  detectSandboxCapability,
  detectSeatbeltCapability,
  disableUsernsOmittedMessage,
  procFallbackMessage,
  SANDBOX_UNUSABLE_HINT,
  type SandboxProcMode,
  type SandboxProvider,
} from "@sciencediscovery/sandbox-capability";

export const BWRAP_INSTALL_HINT = [
  "Install bubblewrap with your system package manager, then run serve again:",
  "  Debian / Ubuntu   sudo apt-get install -y bubblewrap",
  "  Fedora / RHEL     sudo dnf install -y bubblewrap",
  "  openEuler         sudo dnf install -y bubblewrap",
  "  Arch              sudo pacman -S bubblewrap",
  "  Alpine            sudo apk add bubblewrap",
].join("\n");

export function missingBwrapMessage(bwrapPath: string): string {
  return [
    `bubblewrap (${bwrapPath}) was not found on this host.`,
    "",
    "ScienceDiscovery runs every sandboxed Python and shell tool inside bubblewrap,",
    "so it is a required host dependency and is deliberately not bundled: the",
    "sandbox depends on kernel user namespaces that only the host can grant.",
    "",
    BWRAP_INSTALL_HINT,
    "",
    "To start the Desktop client and control API anyway, with sandboxed execution",
    "unavailable, re-run with --skip-sandbox-check.",
  ].join("\n");
}

export function missingSeatbeltMessage(seatbeltPath: string): string {
  return [
    `macOS Seatbelt launcher (${seatbeltPath}) was not found on this host.`,
    "",
    "ScienceDiscovery requires the macOS sandbox-exec compatibility launcher",
    "for local file and network isolation.",
    "",
    "To start the UI without sandboxed execution, use --skip-sandbox-check.",
  ].join("\n");
}

/** Resolve an executable the way execvp would, so errors can name a real path. */
export async function findExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const candidates = isAbsolute(command) || command.includes("/")
    ? [command]
    : (env.PATH ?? "").split(delimiter).filter(Boolean).map((directory) => join(directory, command));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try the next PATH entry.
    }
  }
  return undefined;
}

/**
 * Probe whether bubblewrap can actually build a sandbox here. Presence on PATH
 * is not enough: hardened hosts disable unprivileged user namespaces, and the
 * failure would otherwise only surface on the first tool call.
 *
 * This delegates to the detection the runner uses, so preflight cannot report a
 * sandbox the runner then fails to build. In particular it probes with
 * `--disable-userns` first: reporting success from a launch that omits an
 * option the runner would add is exactly the mismatch that let the service look
 * healthy while every tool call failed.
 */
export async function probeSandbox(bwrapPath: string): Promise<{ ok: boolean; detail?: string }> {
  const capability = await detectSandboxCapability(bwrapPath);
  return capability.sandboxUsable
    ? { ok: true }
    : { detail: capability.detail, ok: false };
}

/** The runner prints the same guidance for this host, so the text lives once. */
export const RESTRICTED_USERNS_HINT = SANDBOX_UNUSABLE_HINT;

export interface PreflightOptions {
  bwrapPath: string;
  sandboxProvider?: "auto" | SandboxProvider | "none";
  seatbeltPath?: string;
  /** Windows AppContainer launcher (`sdbox.exe`); defaults to `sdbox.exe` on PATH. */
  sdboxPath?: string;
  platform?: NodeJS.Platform;
  dataDir: string;
  skipSandboxCheck: boolean;
  env?: NodeJS.ProcessEnv;
  warn?: (message: string) => void;
}

export interface PreflightResult {
  /** Absolute bubblewrap path, or undefined when the check was skipped. */
  bwrapPath?: string;
  seatbeltPath?: string;
  /** Absolute AppContainer launcher path when that provider was selected. */
  sdboxPath?: string;
  // [windows-desktop] F4.3: "none" = Windows direct execution, no sandbox to
  // probe. Launcher-local type; the sandbox-capability package stays frozen.
  sandboxProvider: SandboxProvider | "none";
  sandboxUsable: boolean;
  /**
   * Whether sandboxed executions will carry `--disable-userns`. False is a
   * degraded but working sandbox, not a failure, so it never blocks serve.
   */
  disableUserns: boolean;
  /** How sandboxed executions will provide `/proc`. */
  procMode: SandboxProcMode;
  /** True when `--proc` was refused and launches fell back to binding `/proc`. */
  procFallback: boolean;
}

export async function runPreflight(options: PreflightOptions): Promise<PreflightResult> {
  const warn = options.warn ?? ((message: string) => process.stderr.write(`${message}\n`));

  await mkdir(options.dataDir, { recursive: true });
  try {
    await access(options.dataDir, constants.W_OK);
  } catch {
    throw new Error(`The data directory ${options.dataDir} is not writable by this user.`);
  }

  // `auto` is the platform's own sandbox everywhere, Windows included: the
  // installer carries sdbox.exe and start-stack.mjs points SCIENCE_AGENT_SDBOX_PATH
  // at it, so a Windows install is sandboxed by default like macOS and Linux.
  const provider = options.sandboxProvider === "auto"
    ? ((options.platform ?? process.platform) === "darwin" ? "seatbelt"
      : (options.platform ?? process.platform) === "win32" ? "appcontainer" : "bubblewrap")
    : options.sandboxProvider ?? "bubblewrap";
  if (provider === "none") {
    // Direct execution, chosen explicitly with SCIENCE_AGENT_SANDBOX_PROVIDER=none
    // (or the Runner's own fallback from an unusable sandbox): no sandbox
    // dependency, so preflight is a no-op beyond the data-directory check above.
    return {
      disableUserns: false,
      procFallback: false,
      procMode: "new",
      sandboxProvider: "none",
      sandboxUsable: false,
    };
  }
  if (provider === "appcontainer") {
    // Windows 原生沙箱（issue #1690）：由 sdbox.exe 启动 AppContainer 进程，是
    // Windows 上 `auto` 的默认提供器（层 4，#2887；与 macOS 的 Seatbelt、Linux
    // 的 bubblewrap 对应）。与另外两个平台不同，这里不因探针失败而中止 serve：
    // 管理界面仍要能启动，runner 自己会在启动时复核能力，不可用时诚实回退直跑
    // （F16 会随即锁住 always_allow 等无沙箱审批模式），并把失败的尝试如实报在
    // /health 上。所以 preflight 只负责把可用性如实报给 banner，与 bubblewrap 的
    // `--skip-sandbox-check` 口径一致。
    if ((options.platform ?? process.platform) !== "win32") {
      throw new Error("AppContainer sandbox is available only on Windows");
    }
    const requested = options.sdboxPath ?? "sdbox.exe";
    const resolvedSdbox = await findExecutable(requested, options.env);
    if (!resolvedSdbox) {
      warn(
        "WARNING: Windows AppContainer launcher ("
          + requested
          + ") is missing; the Runner will fall back to unsandboxed direct execution. "
          + "Reinstall to restore the bundled launcher, or set SCIENCE_AGENT_SDBOX_PATH to a sdbox.exe built with `node scripts/build-sdbox.mjs`.",
      );
      return {
        disableUserns: false,
        procFallback: false,
        procMode: "new",
        sandboxProvider: "appcontainer",
        sandboxUsable: false,
      };
    }
    const capability = await detectAppContainerCapability(resolvedSdbox);
    if (!capability.sandboxUsable) {
      const detail = capability.detail ? `: ${capability.detail}` : "";
      warn(`WARNING: Windows AppContainer sandbox cannot start a process${detail}`);
    }
    return {
      disableUserns: false,
      procFallback: false,
      procMode: "new",
      sandboxProvider: "appcontainer",
      sandboxUsable: capability.sandboxUsable,
      sdboxPath: resolvedSdbox,
    };
  }
  if (provider === "seatbelt") {
    if ((options.platform ?? process.platform) !== "darwin") {
      throw new Error("Seatbelt sandbox is available only on macOS");
    }
    const requested = options.seatbeltPath ?? "/usr/bin/sandbox-exec";
    const resolvedSeatbelt = await findExecutable(requested, options.env);
    if (!resolvedSeatbelt) {
      if (!options.skipSandboxCheck) throw new Error(missingSeatbeltMessage(requested));
      warn(`WARNING: macOS Seatbelt (${requested}) is missing; sandboxed execution will fail.`);
      return {
        disableUserns: false,
        procFallback: false,
        procMode: "new",
        sandboxProvider: "seatbelt",
        sandboxUsable: false,
      };
    }
    const capability = await detectSeatbeltCapability(resolvedSeatbelt);
    if (!capability.sandboxUsable) {
      const detail = capability.detail ? `: ${capability.detail}` : "";
      if (!options.skipSandboxCheck) throw new Error(`macOS Seatbelt cannot create a sandbox${detail}`);
      warn(`WARNING: macOS Seatbelt cannot create a sandbox${detail}`);
    }
    return {
      disableUserns: false,
      procFallback: false,
      procMode: "new",
      sandboxProvider: "seatbelt",
      sandboxUsable: capability.sandboxUsable,
      seatbeltPath: resolvedSeatbelt,
    };
  }

  const resolved = await findExecutable(options.bwrapPath, options.env);
  if (!resolved) {
    if (!options.skipSandboxCheck) throw new Error(missingBwrapMessage(options.bwrapPath));
    warn(`WARNING: bubblewrap (${options.bwrapPath}) is missing; sandboxed execution will fail.`);
    return {
      disableUserns: false,
      procFallback: false,
      procMode: "new",
      sandboxProvider: "bubblewrap",
      sandboxUsable: false,
    };
  }

  const capability = await detectSandboxCapability(resolved);
  if (!capability.sandboxUsable) {
    warn(`WARNING: ${RESTRICTED_USERNS_HINT}`);
  } else {
    // The sandbox works but may be degraded on either axis, and both can be
    // degraded at once, so report them independently rather than as a chain.
    if (capability.procFallback) warn(`WARNING: ${procFallbackMessage(resolved, capability)}`);
    if (!capability.disableUserns) warn(`WARNING: ${disableUsernsOmittedMessage(resolved, capability)}`);
  }
  return {
    bwrapPath: resolved,
    disableUserns: capability.disableUserns,
    procFallback: capability.procFallback,
    procMode: capability.procMode,
    sandboxProvider: "bubblewrap",
    sandboxUsable: capability.sandboxUsable,
  };
}
