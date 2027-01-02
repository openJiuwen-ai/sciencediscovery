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
 * Shape of `manifest.json` at the payload root. The packaging script writes it
 * and the launcher reads it, so the two stay in step through this one type.
 */
export const PAYLOAD_MANIFEST_FILE = "manifest.json";
/**
 * Version 1 payloads embed the gateway dependency tree in the bundled
 * interpreter's site-packages. Version 2 payloads ship a `bootstrap` section
 * instead and restore those dependencies on the user's machine at first
 * launch. Both remain loadable so `SCIENCE_DISCOVERY_PAYLOAD_DIR` can keep
 * pointing at an already-extracted older payload.
 */
export const PAYLOAD_MANIFEST_FORMAT_VERSIONS = [1, 2] as const;

/** First-launch bootstrap inputs recorded by the packaging script. */
export interface PayloadBootstrap {
  /** uv is fetched as this pinned PyPI wheel and verified before use. */
  uv: { version: string; project: string; wheelFilename: string; wheelSha256: string };
  /** Payload-relative path of the hash-pinned gateway requirements export. */
  requirementsPath: string;
  /** Payload-relative path of the prebuilt sciencediscovery-gateway wheel. */
  gatewayWheelPath: string;
}

export interface PayloadManifest {
  formatVersion: number;
  product: string;
  /** Release version stamped by the packaging script. */
  version: string;
  /**
   * The application release version (`application/package.json`), which is
   * what the release channel's `latest_version` is compared against. Kept
   * separate from `version`: that field is the packaging label and may carry
   * a git description, while this one is the semver the updater understands.
   */
  appVersion?: string;
  /** UTC ISO timestamp of the payload build, used by the daily channel. */
  builtAt?: string;
  /**
   * `builtAt` in Asia/Shanghai as `YYYYMMDD`. Storing the date directly keeps
   * daily-channel comparisons independent of the build host's timezone.
   */
  buildDate?: string;
  /** Package architecture label: `x86_64` or `aarch64`. */
  architecture: string;
  /** `process.arch` value the payload runs on: `x64` or `arm64`. */
  runtimeArchitecture: string;
  node: { version: string; path: string };
  /**
   * `sitePackages` is descriptive only. The gateway's dependencies live inside
   * the bundled interpreter's own site directory, so nothing has to point at
   * them at run time; the field records where the packaging script put them
   * for anyone inspecting an extracted payload.
   */
  python: { version: string; path: string; sitePackages: string };
  micromamba?: { version: string; path: string };
  app: {
    root: string;
    apiEntry: string;
    runnerEntry: string;
    webDir: string;
  };
  /** Present from format version 2 on; absent in embedded-dependency payloads. */
  bootstrap?: PayloadBootstrap;
  /** Omitted by older payloads, which default to JiuwenSwarm. */
  agentBackend?: "jiuwenswarm" | "hyperbot";
  /**
   * Present when the packaging script embedded JiuwenSwarm and its adapter
   * (see scripts/binary-release/build-payload.sh). Both are flat, PYTHONPATH
   * -addressable installs rather than a venv — see serve.ts for why — so
   * these are directories to put on PYTHONPATH, not executables.
   */
  jiuwenswarm?: { tag: string; sitePackages: string; adapterSitePackages: string };
  /**
   * Present when the packaging script embedded a full Hyperbot headless runtime
   * (Linux binary Hyperbot builds; mirrors Windows/macOS desktop installers).
   */
  hyperbot?: { home: string; profile?: string; identityScript?: string };
  /** Optional for compatibility with older payloads; embedded sidecar dependencies. */
  memoryGraph?: { sitePackages: string };
}

export function parsePayloadManifest(raw: string, source: string): PayloadManifest {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${source} is not valid JSON: ${error instanceof Error ? error.message : error}`);
  }
  const manifest = value as Partial<PayloadManifest>;
  if (!PAYLOAD_MANIFEST_FORMAT_VERSIONS.includes(manifest?.formatVersion as 1 | 2)) {
    throw new Error(
      `${source} has payload format version ${String(manifest?.formatVersion)}; `
      + `this launcher understands versions ${PAYLOAD_MANIFEST_FORMAT_VERSIONS.join(", ")}.`,
    );
  }
  for (const field of ["version", "architecture", "runtimeArchitecture"] as const) {
    if (typeof manifest[field] !== "string" || !manifest[field]) {
      throw new Error(`${source} is missing the ${field} field.`);
    }
  }
  // Optional so payloads built before the Linux self-updater existed remain
  // loadable; the updater falls back to `version`/`builtAt` when absent.
  for (const field of ["appVersion", "builtAt", "buildDate"] as const) {
    if (manifest[field] !== undefined && (typeof manifest[field] !== "string" || !manifest[field].trim())) {
      throw new Error(`${source} has an invalid ${field} field.`);
    }
  }
  if (!manifest.node?.path || !manifest.python?.path || !manifest.app?.apiEntry) {
    throw new Error(`${source} is missing a runtime path entry.`);
  }
  if (manifest.formatVersion === 2) {
    const bootstrap = manifest.bootstrap;
    if (!bootstrap?.uv?.wheelFilename || !bootstrap.uv.wheelSha256 || !bootstrap.uv.version || !bootstrap.uv.project) {
      throw new Error(`${source} is missing the bootstrap uv wheel pin.`);
    }
    if (!bootstrap.requirementsPath || !bootstrap.gatewayWheelPath) {
      throw new Error(`${source} is missing a bootstrap artifact path entry.`);
    }
  }
  if (manifest.agentBackend !== undefined && manifest.agentBackend !== "hyperbot"
    && manifest.agentBackend !== "jiuwenswarm") {
    throw new Error(`${source} has an unsupported agent backend.`);
  }
  if (manifest.agentBackend === "hyperbot" && manifest.jiuwenswarm) {
    throw new Error(`${source} includes JiuwenSwarm in a Hyperbot payload.`);
  }
  if (manifest.hyperbot) {
    if (typeof manifest.hyperbot.home !== "string" || !manifest.hyperbot.home) {
      throw new Error(`${source} is missing the hyperbot home path.`);
    }
    if (manifest.agentBackend !== "hyperbot") {
      throw new Error(`${source} embeds Hyperbot without agentBackend=hyperbot.`);
    }
  }
  if (manifest.memoryGraph && (typeof manifest.memoryGraph.sitePackages !== "string" || !manifest.memoryGraph.sitePackages)) {
    throw new Error(`${source} is missing the memoryGraph sitePackages path.`);
  }
  return manifest as PayloadManifest;
}
