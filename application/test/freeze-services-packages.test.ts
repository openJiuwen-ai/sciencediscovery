// #2209: the sd-services freeze package list must be derived from the staged
// venv, not from a second hand-written list.
//
// assemble-backend.mjs prunes packages a backend does not ship from
// envs-template/sd-services, the PyInstaller spec freezes what is left, and the
// PYZ probe checks the same modules. These tests run on Linux without
// PyInstaller/Windows: they exercise the shared manifest and the prune/match
// logic, plus the Python-side guard the spec uses.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  editablePthFor, freezeServicesPackagesMismatch, isDistInfoFor, loadServicesPackagesManifest,
  normalizeDistName, packagesForBackend, presentServicesPackages, prunePlanForBackend,
  serviceNamesForBackend, validateServicesPackagesManifest,
} from "../scripts/lib/freeze-services-packages.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const FREEZE_DIR = join(HERE, "..", "scripts", "freeze");
const MANIFEST = join(FREEZE_DIR, "services-packages.json");
const manifest = loadServicesPackagesManifest(MANIFEST);
const byModule = Object.fromEntries(manifest.packages.map((pkg) => [pkg.module, pkg]));

// One table, both validators: JS (assemble) and Python (spec) must reject the
// same malformed manifests, or the two implementations can drift apart.
const gateway = byModule.sciencediscovery_gateway;
const INVALID_MANIFESTS = [
  { label: "empty package list", packages: [] },
  { label: "unknown backend", packages: [{ ...gateway, backends: ["other"] }] },
  { label: "duplicate service", packages: [gateway, {
    ...gateway, module: "sciencediscovery_gateway_alt", dist: "sciencediscovery-gateway-alt",
  }] },
  { label: "duplicate module", packages: [gateway, {
    ...gateway, service: "gateway-alt", dist: "sciencediscovery-gateway-alt",
  }] },
  { label: "duplicate dist with hyphen/underscore spelling", packages: [gateway, {
    ...gateway, service: "gateway-alt", module: "sciencediscovery_gateway_alt", dist: "sciencediscovery_gateway",
  }] },
];

const modulesOf = (packages) => packages.map((pkg) => pkg.module);
const distInfo = (pkg) => `${normalizeDistName(pkg.dist)}-0.4.0.dist-info`;
/** What a provisioned source venv looks like: every manifest package installed editable. */
const sourceVenvEntries = () => manifest.packages
  .flatMap((pkg) => [editablePthFor(pkg), distInfo(pkg)])
  .concat(["__pycache__", "six-1.16.0.dist-info"]);
const applyPrune = (entries, plan) => entries.filter((entry) => !plan.some((item) => item.entry === entry));
const withoutMeta = (entries, pkg) => entries.filter((entry) => !isDistInfoFor(pkg, entry) && entry !== editablePthFor(pkg));

test("manifest covers both backends and keeps the sidecar order", () => {
  assert.deepEqual(serviceNamesForBackend(manifest, "hyperbot"), ["gateway", "memory-graph", "evolve"]);
  assert.deepEqual(serviceNamesForBackend(manifest, "jiuwenswarm"),
    ["gateway", "memory-graph", "evolve", "adapter"]);
  assert.deepEqual(modulesOf(packagesForBackend(manifest, "hyperbot")),
    ["sciencediscovery_gateway", "sciencediscovery_memory_graph", "sciencediscovery_evolve"]);
});

test("manifest entries point at the real services packages", () => {
  for (const pkg of manifest.packages) {
    const pyproject = readFileSync(join(REPO, "services", pkg.service, "pyproject.toml"), "utf8");
    assert.match(pyproject, new RegExp(`^name = "${pkg.dist}"$`, "m"),
      `${pkg.service}/pyproject.toml must declare ${pkg.dist}`);
    assert.ok(existsSync(join(REPO, "services", pkg.service, "src", pkg.module)),
      `${pkg.service}/src/${pkg.module} must exist`);
  }
});

test("hyperbot prunes adapter metadata and the staged set then equals the freeze list", () => {
  // The source venv has all four packages (uv workspace editable installs).
  const source = sourceVenvEntries();
  const plan = prunePlanForBackend(manifest, "hyperbot", source);
  assert.deepEqual(plan.map((item) => item.entry).sort(),
    [editablePthFor(byModule.sciencediscovery_adapter), distInfo(byModule.sciencediscovery_adapter)].sort());

  const staged = applyPrune(source, plan);
  assert.equal(freezeServicesPackagesMismatch(manifest, "hyperbot", staged), null,
    "the post-prune venv must satisfy the hyperbot freeze list");
  assert.deepEqual(modulesOf(presentServicesPackages(manifest, staged)),
    modulesOf(packagesForBackend(manifest, "hyperbot")));
  assert.ok(!staged.some((entry) => entry.includes("adapter")), "no adapter metadata or editable marker survives");
});

test("jiuwenswarm keeps all four packages and prunes nothing", () => {
  const source = sourceVenvEntries();
  assert.deepEqual(prunePlanForBackend(manifest, "jiuwenswarm", source), []);
  assert.equal(freezeServicesPackagesMismatch(manifest, "jiuwenswarm", source), null);
  assert.deepEqual(modulesOf(presentServicesPackages(manifest, source)),
    ["sciencediscovery_gateway", "sciencediscovery_memory_graph", "sciencediscovery_evolve",
      "sciencediscovery_adapter"]);
});

test("the guard fails when the staged set and the freeze list differ", () => {
  const all = sourceVenvEntries();

  const unpruned = freezeServicesPackagesMismatch(manifest, "hyperbot", all);
  assert.ok(unpruned, "hyperbot with adapter metadata still present must fail");
  assert.deepEqual(unpruned.unexpected, ["sciencediscovery_adapter"]);
  assert.match(unpruned.message, /unexpected installed dist metadata for sciencediscovery_adapter/);

  const missingEvolve = freezeServicesPackagesMismatch(manifest, "hyperbot",
    withoutMeta(all, byModule.sciencediscovery_evolve));
  assert.ok(missingEvolve);
  assert.deepEqual(missingEvolve.missing, ["sciencediscovery_evolve"]);

  const missingAdapter = freezeServicesPackagesMismatch(manifest, "jiuwenswarm",
    withoutMeta(all, byModule.sciencediscovery_adapter));
  assert.ok(missingAdapter, "jiuwenswarm without adapter metadata must fail");
  assert.deepEqual(missingAdapter.missing, ["sciencediscovery_adapter"]);
  assert.match(missingAdapter.message, /no installed dist metadata for sciencediscovery_adapter/);

  const empty = freezeServicesPackagesMismatch(manifest, "hyperbot", []);
  assert.deepEqual(empty.missing, modulesOf(packagesForBackend(manifest, "hyperbot")));
});

test("manifest validation rejects an empty, unknown or duplicated list", () => {
  assert.throws(() => validateServicesPackagesManifest({ packages: [] }), /non-empty/);
  assert.throws(() => validateServicesPackagesManifest({ packages: [{ ...byModule.sciencediscovery_gateway, backends: ["other"] }] }),
    /backends/);
  assert.throws(() => validateServicesPackagesManifest({
    packages: [byModule.sciencediscovery_gateway, { ...byModule.sciencediscovery_gateway }],
  }), /duplicates/);
});

test("assemble, spec and PYZ probe consume the shared list, not a second hardcoded one", () => {
  const assemble = readFileSync(join(HERE, "..", "scripts", "assemble-backend.mjs"), "utf8");
  assert.match(assemble, /loadServicesPackagesManifest\(servicesManifestPath\)/);
  assert.match(assemble, /const sidecars = servicesPackages\.map\(\(pkg\) => pkg\.service\)/);
  assert.match(assemble, /prunePlanForBackend\(servicesManifest, agentBackend/);
  assert.match(assemble, /freezeServicesPackagesMismatch\(servicesManifest, agentBackend/);
  assert.doesNotMatch(assemble, /const sidecars = \["gateway"/,
    "the sidecar list must come from the manifest");
  assert.match(assemble, /for \(const pkg of servicesModules\)/);
  assert.match(assemble, /SD_FREEZE_SERVICES_PACKAGES: JSON\.stringify\(servicesModules\)/);
  assert.doesNotMatch(assemble, /_editable_impl_sciencediscovery_adapter\.pth/);
  assert.doesNotMatch(assemble, /const frozenFirstParty =/,
    "the PYZ probe must not grow a second backend-gated package list");
  assert.doesNotMatch(assemble, /if \(existsSync\(site\)\)/,
    "a missing staged site-packages must fail instead of skipping the guard");
  assert.match(assemble, /staged site-packages missing for \$\{name\}/);

  const spec = readFileSync(join(FREEZE_DIR, "sd-services.spec"), "utf8");
  assert.match(spec, /SD_FREEZE_SERVICES_PACKAGES/);
  assert.match(spec, /load_manifest\(_manifest_path\)/);
  assert.match(spec, /select_services_packages\(/);
  assert.match(spec, /SD_PACKAGE_BACKEND/);
  assert.match(spec, /backend=_package_backend/);
  assert.doesNotMatch(spec, /_include_adapter/,
    "the spec must not gate a second hardcoded package list on the backend");
  assert.doesNotMatch(spec, /_first_party_service_names|_first_party_pkgs/);
  assert.doesNotMatch(spec, /copy_metadata\(pkg\.replace/,
    "the spec must not sweep a hardcoded package tuple");
});

// The handwriting reader's worker loads its library by name at run time, so
// PyInstaller's analysis never sees it: only an explicit collection carries it
// into the frozen runtime, and without one a packaged build reports reading as
// not installed.
test("sd-services.spec collects the handwriting reader's library and what it imports", () => {
  const spec = readFileSync(join(FREEZE_DIR, "sd-services.spec"), "utf8");
  const sweep = /for pkg in \(([^)]*)\):\s*\n\s*d, b, h = collect_all\(pkg\)/g;
  const collected = [...spec.matchAll(sweep)].flatMap((match) => [...match[1]!.matchAll(/"([^"]+)"/g)].map((name) => name[1]));
  for (const name of ["stevin_ink", "aiohttp", "PIL"]) {
    assert.ok(collected.includes(name), `${name} must be collected with collect_all`);
  }
  assert.match(spec, /copy_metadata\("stevin-ink", recursive=True\)/);
  const worker = readFileSync(join(REPO, "services", "gateway", "src", "sciencediscovery_gateway", "ink_read.py"), "utf8");
  assert.match(worker, /importlib\.import_module\("stevin_ink"\)/,
    "the worker still loads the library by name; if it imports it statically, this collection can go");
  const plan = readFileSync(join(HERE, "..", "scripts", "verify", "run_verify.py"), "utf8");
  assert.match(plan, /"verify_gateway_ink_reader": "services"/, "the probe that imports the library runs with the services tree");
});

// The spec's selection guard is pure Python (stdlib only), so exercise it with
// the interpreter available here; no PyInstaller or Windows build is involved.
const PYTHON = ["python3", "python"].find((candidate) => {
  const probe = spawnSync(candidate, ["-c", "import sys; print(sys.version_info[0])"], { encoding: "utf8" });
  return probe.status === 0 && probe.stdout.trim() === "3";
}) ?? null;

test("the Python spec guard matches the manifest and fails fast on mismatch", {
  skip: PYTHON ? false : "python3/python is not available in this environment",
}, () => {
  const script = [
    "import sys",
    "sys.path.insert(0, sys.argv[2])",
    "from services_packages import ServicesPackagesError, load_manifest, select_services_packages",
    "manifest = load_manifest(sys.argv[1])",
    "hyperbot = [p[\"module\"] for p in manifest if \"hyperbot\" in p[\"backends\"]]",
    "swarm = [p[\"module\"] for p in manifest]",
    "def dists(mods):",
    "    return [p[\"dist\"] for p in manifest if p[\"module\"] in mods]",
    "def expect_error(fn, needle):",
    "    try:",
    "        fn()",
    "    except ServicesPackagesError as exc:",
    "        assert needle in str(exc), str(exc)",
    "    else:",
    "        raise AssertionError(\"expected ServicesPackagesError: \" + needle)",
    "assert [p[\"module\"] for p in select_services_packages(manifest, requested=hyperbot, present=dists(hyperbot))] == hyperbot",
    "assert [p[\"module\"] for p in select_services_packages(manifest, requested=swarm, present=dists(swarm))] == swarm",
    "# No env list: the backend selects the manifest packages, not every installed package.",
    "assert [p[\"module\"] for p in select_services_packages(manifest, present=dists(swarm))] == hyperbot",
    "assert [p[\"module\"] for p in select_services_packages(manifest, present=dists(swarm), backend=\"jiuwenswarm\")] == swarm",
    "expect_error(lambda: select_services_packages(manifest, present=dists(swarm), backend=\"other\"), \"unknown SD_PACKAGE_BACKEND\")",
    "expect_error(lambda: select_services_packages(manifest, present=dists(hyperbot), backend=\"jiuwenswarm\"), \"requires dist metadata\")",
    "expect_error(lambda: select_services_packages(manifest, requested=hyperbot, present=dists(swarm)), \"still has dist metadata\")",
    "expect_error(lambda: select_services_packages(manifest, requested=swarm, present=dists(hyperbot)), \"no installed dist metadata\")",
    "expect_error(lambda: select_services_packages(manifest, requested=[], present=dists(hyperbot)), \"non-empty\")",
    "expect_error(lambda: select_services_packages(manifest, requested=[\"sciencediscovery_missing\"], present=dists(hyperbot)), \"unknown package\")",
    "expect_error(lambda: select_services_packages(manifest, present=[]), \"requires dist metadata\")",
    "print(\"ok\")",
  ].join("\n");
  const result = spawnSync(PYTHON, ["-c", script, MANIFEST, FREEZE_DIR], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ok/);
});

test("JS and Python validators reject the same invalid manifests", {
  skip: PYTHON ? false : "python3/python is not available in this environment",
}, () => {
  for (const { label, packages } of INVALID_MANIFESTS) {
    assert.throws(() => validateServicesPackagesManifest({ packages }), label);
  }
  const script = [
    "import json, sys",
    "sys.path.insert(0, sys.argv[2])",
    "from services_packages import ServicesPackagesError, validate_manifest",
    "cases = json.load(sys.stdin)",
    "for case in cases:",
    "    try:",
    "        validate_manifest({\"packages\": case[\"packages\"]})",
    "    except ServicesPackagesError:",
    "        continue",
    "    raise AssertionError(\"accepted invalid manifest: \" + case[\"label\"])",
    "print(\"ok\")",
  ].join("\n");
  const result = spawnSync(PYTHON, ["-c", script, MANIFEST, FREEZE_DIR], {
    input: JSON.stringify(INVALID_MANIFESTS),
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ok/);
});
