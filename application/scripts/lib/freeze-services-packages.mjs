// One source of truth for the first-party packages installed into the shared
// sd-services venv (#2209).
//
// The packages staged into envs-template/sd-services, the list frozen into the
// PyInstaller sd-services exe (freeze/sd-services.spec), and the hollow-exe PYZ
// probe in assemble-backend.mjs must always agree. Keeping three hand-written
// lists is how hyperbot builds started demanding sciencediscovery-adapter
// metadata after assemble had already pruned it, which failed the dist step
// with PackageNotFoundError: sciencediscovery-adapter.
//
// freeze/services-packages.json is the manifest; this module validates it and
// turns a staged site-packages listing into the prune plan + the consistency
// check that assemble fails on. Backend selection is data, never a second list:
// a package is part of a backend when its `backends` array names that backend.
import { readFileSync } from "node:fs";

export const SERVICES_BACKENDS = ["hyperbot", "jiuwenswarm"];

const SERVICE_RE = /^[a-z0-9][a-z0-9-]*$/;
const MODULE_RE = /^[a-z][a-z0-9_]*$/;

/** PEP 503/427 normalisation: the dist-info directory of `foo-bar` is `foo_bar-<version>.dist-info`. */
export function normalizeDistName(name) {
  return String(name).toLowerCase().replace(/[-_.]+/g, "_");
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Validate an already-parsed manifest object. Throws on the first structural problem. */
export function validateServicesPackagesManifest(raw) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.packages) || raw.packages.length === 0) {
    throw new Error("manifest must be an object with a non-empty 'packages' array");
  }
  const seen = { service: new Map(), module: new Map(), dist: new Map() };
  const packages = raw.packages.map((entry, index) => {
    const where = `packages[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`${where} must be an object`);
    }
    const { service, module, dist, backends } = entry;
    if (typeof service !== "string" || !SERVICE_RE.test(service)) {
      throw new Error(`${where}.service must be a lowercase directory name such as "memory-graph"`);
    }
    if (typeof module !== "string" || !MODULE_RE.test(module)) {
      throw new Error(`${where}.module must be a Python module name such as "sciencediscovery_memory_graph"`);
    }
    if (typeof dist !== "string" || dist.length === 0) {
      throw new Error(`${where}.dist must be the installed distribution name such as "sciencediscovery-memory-graph"`);
    }
    if (!Array.isArray(backends) || backends.length === 0
      || backends.some((backend) => !SERVICES_BACKENDS.includes(backend))) {
      throw new Error(`${where}.backends must list one or more of ${SERVICES_BACKENDS.join(", ")}`);
    }
    const uniqueBackends = [...new Set(backends)];
    for (const key of ["service", "module", "dist"]) {
      const value = key === "dist" ? normalizeDistName(entry[key]) : entry[key];
      if (seen[key].has(value)) {
        throw new Error(`${where}.${key} duplicates packages[${seen[key].get(value)}].${key} (${entry[key]})`);
      }
      seen[key].set(value, index);
    }
    return { service, module, dist, backends: uniqueBackends };
  });
  for (const backend of SERVICES_BACKENDS) {
    if (!packages.some((pkg) => pkg.backends.includes(backend))) {
      throw new Error(`manifest selects no package for backend ${backend}`);
    }
  }
  return { packages };
}

/** Load + validate freeze/services-packages.json. */
export function loadServicesPackagesManifest(manifestPath) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(`cannot read services package manifest ${manifestPath}: ${error.message}`);
  }
  return validateServicesPackagesManifest(raw);
}

/** The manifest packages a backend stages and freezes, in manifest (sidecar) order. */
export function packagesForBackend(manifest, backend) {
  if (!SERVICES_BACKENDS.includes(backend)) {
    throw new Error(`unknown services backend ${backend} (expected ${SERVICES_BACKENDS.join(" or ")})`);
  }
  return manifest.packages.filter((pkg) => pkg.backends.includes(backend));
}

/** The `services/<dir>` sidecar directories a backend ships. */
export function serviceNamesForBackend(manifest, backend) {
  return packagesForBackend(manifest, backend).map((pkg) => pkg.service);
}

/** The editable install marker assemble §6 prunes with the package. */
export function editablePthFor(pkg) {
  return `_editable_impl_${pkg.module}.pth`;
}

/** True when a site-packages entry is the installed metadata of this manifest package. */
export function isDistInfoFor(pkg, entry) {
  const prefix = normalizeDistName(pkg.dist);
  return new RegExp(`^${escapeRegex(prefix)}-.*\\.dist-info$`, "i").test(entry);
}

/** Manifest packages whose dist-info is present in a site-packages listing. */
export function presentServicesPackages(manifest, entries) {
  return manifest.packages.filter((pkg) => entries.some((entry) => isDistInfoFor(pkg, entry)));
}

/**
 * Entries to delete from a staged site-packages listing: the editable marker and
 * all installed metadata of manifest packages the backend does not include.
 * For jiuwenswarm (and any future backend selecting every package) this is empty.
 */
export function prunePlanForBackend(manifest, backend, entries) {
  const included = new Set(packagesForBackend(manifest, backend).map((pkg) => pkg.module));
  const plan = [];
  for (const pkg of manifest.packages) {
    if (included.has(pkg.module)) continue;
    for (const entry of entries) {
      if (entry === editablePthFor(pkg) || isDistInfoFor(pkg, entry)) {
        plan.push({ entry, module: pkg.module });
      }
    }
  }
  return plan;
}

/**
 * Compare the freeze list for a backend with what the staged venv actually has.
 * Returns null when they match, otherwise a report whose `message` is suitable
 * for a fail-fast build error. This is the guard that turns the old
 * PackageNotFoundError inside PyInstaller into one actionable line before the
 * freeze starts.
 */
export function freezeServicesPackagesMismatch(manifest, backend, entries) {
  const expectedPackages = packagesForBackend(manifest, backend);
  const expected = expectedPackages.map((pkg) => pkg.module);
  const present = presentServicesPackages(manifest, entries).map((pkg) => pkg.module);
  const missing = expected.filter((module) => !present.includes(module));
  const unexpected = present.filter((module) => !expected.includes(module));
  if (missing.length === 0 && unexpected.length === 0) return null;
  const problems = [];
  if (missing.length > 0) {
    problems.push(`no installed dist metadata for ${missing.join(", ")}`);
  }
  if (unexpected.length > 0) {
    problems.push(`unexpected installed dist metadata for ${unexpected.join(", ")} (not part of backend ${backend})`);
  }
  return {
    backend,
    expected,
    present,
    missing,
    unexpected,
    message: `sd-services freeze package list does not match its staged venv: ${problems.join("; ")}. `
      + `Expected packages for ${backend}: ${expected.join(", ")}. `
      + "Fix freeze/services-packages.json or re-provision .sciencediscovery-data/envs/sd-services; "
      + "assemble prunes excluded packages before this check runs.",
  };
}
