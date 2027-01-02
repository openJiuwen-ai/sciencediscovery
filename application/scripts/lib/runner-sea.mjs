// Runner SEA staging decision and required-files manifest (#2940).
//
// Rationale: the Linux remote-Runner binaries (x64 + arm64) are produced
// ONLY on Linux (`pnpm runner:binary`, scripts/binary-release/build-runner.mjs
// resolveSeaRuntimePlan throws off-Linux) and are consumed at runtime by
// packages/executor/src/runner-executable.ts, which resolves
// `@sciencediscovery/runner` → `dist/sea/linux-<arch>/sciencediscovery-runner`
// (+ `.json` metadata). Every desktop payload — win32 and darwin alike — can
// deploy a remote Linux host over SSH, so every desktop payload must ship
// the same Linux Runner SEA assets. macOS cannot build them locally; the
// Mac packager requires them pre-staged under services/runner/dist/sea
// (built on Linux or fetched from the CI `runner-sea-*` artifacts).
import { join } from "node:path";

/**
 * Architectures shipped in the desktop payload. Each architecture has a
 * binary AND a sibling `.json` metadata file; loadRunnerExecutable reads the
 * metadata first, so both must be required.
 */
export const RUNNER_SEA_ARCHITECTURES = ["linux-x64", "linux-arm64"];

/**
 * Decide what assemble-backend does with the Linux Runner SEA directory.
 * Pure — the caller passes the observed filesystem facts.
 *
 * Returns { action: "copy" | "fail" | "skip", message }:
 *   - hasSeaDir  → "copy"  (stage regardless of payload platform)
 *   - expectRunnerSea && !hasSeaDir → "fail" (installer gate)
 *   - else → "skip" (unflagged local shell-only staging build)
 */
export function runnerSeaPlan({ expectRunnerSea, hasSeaDir, platform }) {
  if (hasSeaDir) {
    return {
      action: "copy",
      message: `Linux Runner SEA assets staged for ${platform} payload (remote Linux Runner deployment)`,
    };
  }
  if (expectRunnerSea) {
    return {
      action: "fail",
      message: "Linux Runner SEA assets are required for this package but services/runner/dist/sea is absent; "
        + "build them on Linux with pnpm runner:binary (or download the CI runner-sea-* artifacts) "
        + "and stage them under services/runner/dist/sea",
    };
  }
  return {
    action: "skip",
    message: `Linux Runner SEA assets not present; the ${platform} package will use its local Node Runner`,
  };
}

/**
 * Required payload files for the Runner SEA inside an assembled `<out>` tree.
 * Family-independent (win32 and darwin payloads both carry the assets).
 */
export function runnerSeaRequiredFiles(out) {
  return RUNNER_SEA_ARCHITECTURES.flatMap((arch) => {
    const base = join(out, "backend", "node_modules", "@sciencediscovery", "runner", "dist", "sea", arch);
    return [join(base, "sciencediscovery-runner"), join(base, "sciencediscovery-runner.json")];
  });
}
