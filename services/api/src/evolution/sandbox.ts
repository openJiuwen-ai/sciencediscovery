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
 * Which isolation the sidecar will get, decided here and sent down with the run.
 *
 * The probe lives on this side because this repository has already paid for the
 * knowledge it encodes: inside a container bubblewrap may need
 * `--disable-userns`, and a fresh procfs mount can be refused so launches have
 * to fall back to a bind. The sidecar asking `which bwrap` a second time, in
 * another language, is how two answers start to disagree — so it does not ask;
 * it is told.
 *
 * The refusal matters more than the detection. A candidate is model-written
 * Python that gets executed, so a run whose isolation is unavailable is refused
 * **at creation**, with a message naming the fix — not at the first expansion,
 * after the user has watched a progress bar for a minute.
 *
 * Windows is confined through AppContainer, the platform's own application
 * isolation, driven by the `sdbox.exe` launcher the desktop ships. The
 * launcher is probed here for the same reason bwrap is: the answer names the
 * binary that was tested. When the probe fails there is no backend, and a
 * deployment may then opt into `direct` execution (the same semantics the
 * Windows Runner gives shell commands). That is not a sandbox — the candidate
 * runs with the user's own file, network and environment access — so the
 * backend is handed down *only* when the deployment opted in, and pre-flight
 * still requires the user's per-run confirmation before it accepts a goal.
 *
 * macOS carries the same opt-in behind the same two doors (installation-level
 * switch + per-run confirmation), so an installation that turned it on runs
 * candidates with `direct` too — while every other macOS install keeps the
 * unchanged contract: Seatbelt, no escape hatch, and the shell's fail-closed
 * gate for a probe that cannot pass.
 */

import { access, constants } from "node:fs/promises";
import { platform } from "node:process";

import { detectAppContainerCapability, detectSandboxCapability } from "@sciencediscovery/sandbox-capability";

import { apiLog } from "../logging.js";

/** What the sidecar needs to build its command line. Mirrors the Python
 *  `SandboxCapability`; the wire form is snake_case. */
export interface EvolveSandboxCapability {
  /** `direct` means the candidate runs unconfined, with the user's own access.
   *  It only ever comes from an installation that opted in (Windows or macOS),
   *  and a run still needs the user's confirmation in its goal. */
  backend: "bwrap" | "seatbelt" | "appcontainer" | "direct" | null;
  bwrapPath: string;
  disableUserns: boolean;
  procMode: "bind" | "proc";
  /** The Windows AppContainer launcher, when `backend` is `appcontainer`.
   *  Absolute: the one that was probed, not a name to look up again. */
  sdboxPath?: string;
  /** Why there is no backend, for the message the user sees. */
  reason?: string;
}

export const SANDBOX_MISSING_HINT = [
  "A candidate program is model-written, unreviewed code and will not be executed without isolation.",
  "Linux: install bubblewrap (bwrap).",
  "macOS: sandbox-exec ships with the system; nothing to install (an installation that opted into direct execution confirms per run instead).",
  "Windows: the desktop confines candidates with AppContainer; if its launcher (sdbox.exe) cannot be verified, an installation may run candidates without isolation, but only after you confirm it in the run dialog.",
].join(" ");

const WINDOWS_NO_SANDBOX = "Windows could not verify its AppContainer sandbox launcher (sdbox.exe), and this "
  + "installation has not enabled direct execution";

/**
 * The platforms whose answer needs no probing, and Windows' decision once its
 * launcher has been probed.
 *
 * Split out from the probe so the decisions — opt in, AppContainer, or refuse —
 * can be exercised on a machine that is not Windows. Linux answers `undefined`
 * and is probed for a bwrap that can actually start a namespace. macOS answers
 * Seatbelt without probing; an installation that opted into direct execution
 * answers `direct` on the same per-run-confirmation contract as Windows.
 *
 * On Windows the opt-in wins over a working launcher, so an installation that
 * turned direct execution on gets it. Otherwise a launcher that was verified
 * confines the candidate. Otherwise there is no backend, and the reason says
 * that neither door is open.
 */
export function sandboxForPlatform(
  platformName: NodeJS.Platform,
  options: { bwrapPath?: string; unisolated?: boolean; sdboxPath?: string; appContainerUsable?: boolean } = {},
): EvolveSandboxCapability | undefined {
  const bwrapPath = options.bwrapPath ?? "bwrap";
  if (platformName === "darwin") {
    // [mac-direct] The opt-in mirrors the Windows contract one-for-one: the
    // desktop sets `unisolated` only after the user turned the installation-
    // level switch on, and pre-flight still requires the per-run confirmation
    // (`--allow-direct`) before any goal is accepted. Without the opt-in the
    // answer is unchanged: Seatbelt, always, and a probe failure still
    // fail-closes at the shell gate.
    if (options.unisolated === true) {
      return { backend: "direct", bwrapPath, disableUserns: false, procMode: "proc" };
    }
    return { backend: "seatbelt", bwrapPath, disableUserns: false, procMode: "proc" };
  }
  if (platformName !== "win32") return undefined;
  if (options.unisolated === true) {
    return { backend: "direct", bwrapPath, disableUserns: false, procMode: "proc" };
  }
  if (options.appContainerUsable === true && options.sdboxPath) {
    // The launcher that was probed, by absolute path: a name would be resolved
    // again on the other side, against a different PATH.
    return { backend: "appcontainer", bwrapPath, disableUserns: false, procMode: "proc", sdboxPath: options.sdboxPath };
  }
  return {
    backend: null,
    bwrapPath,
    disableUserns: false,
    procMode: "proc",
    reason: WINDOWS_NO_SANDBOX,
  };
}

/** The name of the Windows AppContainer launcher when no path is configured. */
const DEFAULT_SDBOX_PATH = "sdbox.exe";

/**
 * Probe once and describe what the sidecar should use.
 *
 * On macOS the answer is Seatbelt without probing: `sandbox-exec` ships with
 * the system, and there is nothing container-specific to discover — unless the
 * installation opted into direct execution, which answers `direct` on the
 * same contract as Windows.
 *
 * On Windows the bundled launcher is probed: `sdbox.exe --probe` creates a
 * container, starts a process in it and has that process confirm it is
 * confined. A launcher that cannot show that is not handed down, and the run
 * falls back to the opt-in or is refused.
 *
 * On Linux bwrap is probed for a namespace it can actually start.
 */
export async function probeEvolveSandbox(
  configured: string,
  options: { unisolated?: boolean; sdboxPath?: string } = {},
): Promise<EvolveSandboxCapability> {
  if (platform === "win32") {
    const sdboxPath = options.sdboxPath?.trim() || DEFAULT_SDBOX_PATH;
    const capability = await detectAppContainerCapability(sdboxPath);
    if (!capability.sandboxUsable) {
      apiLog.warn("evolve_sandbox_unusable", { backend: "appcontainer", detail: capability.detail ?? "", reason: capability.reason });
    }
    const decided = sandboxForPlatform(platform, {
      unisolated: options.unisolated,
      sdboxPath,
      appContainerUsable: capability.sandboxUsable,
    });
    if (decided) return decided;
  }
  const fixed = sandboxForPlatform(platform, { bwrapPath: configured, unisolated: options.unisolated });
  if (fixed) return fixed;
  // Absolute, so what is handed down names the binary that was actually
  // probed. A bare name is resolved again on the other side, against a
  // different PATH, and a host with two bubblewraps then probes one and
  // confines candidates with the other.
  const bwrapPath = await resolveExecutable(configured);
  const capability = await detectSandboxCapability(bwrapPath);
  if (!capability.sandboxUsable) {
    apiLog.warn("evolve_sandbox_unusable", { detail: capability.detail ?? "", reason: capability.reason });
    return {
      backend: null,
      bwrapPath,
      disableUserns: false,
      procMode: "proc",
      reason: capability.detail || capability.reason,
    };
  }
  return {
    backend: "bwrap",
    bwrapPath,
    disableUserns: capability.disableUserns,
    // The probe's vocabulary is "new"/"bind"; the sidecar's is "proc"/"bind".
    // Translating here keeps the wire shape describing what the sidecar does
    // rather than what the probe found.
    procMode: capability.procFallback ? "bind" : "proc",
  };
}

/**
 * Find `name` on this process's PATH, as `which` would.
 *
 * Node has no built-in for this, and shelling out to `which` would be one more
 * PATH lookup to get wrong. A name that already contains a separator is a path
 * and is returned as given.
 */
async function resolveExecutable(name: string): Promise<string> {
  if (name.includes("/")) return name;
  for (const directory of (process.env.PATH ?? "").split(":")) {
    if (!directory) continue;
    const candidate = `${directory}/${name}`;
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here, or not executable. Keep looking — this is what PATH means.
    }
  }
  // Nothing found: hand back the name so the probe fails with the real error
  // rather than this function inventing one.
  return name;
}

/** The wire form the sidecar's `RunSpec` expects. */
export function toSidecarCapability(capability: EvolveSandboxCapability): Record<string, unknown> {
  return {
    backend: capability.backend,
    bwrap_path: capability.bwrapPath,
    disable_userns: capability.disableUserns,
    proc_mode: capability.procMode,
    // Only the `appcontainer` backend reads this; left out otherwise so the
    // wire shape of every other backend is unchanged.
    ...(capability.sdboxPath ? { sdbox_path: capability.sdboxPath } : {}),
  };
}
