// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnService } from "../../../scripts/lib/stack-platform.mjs";
import { precompileWorkerBytecode, removeExcludedWorkerBytecode } from "./hyperbot-pyc.mjs";

const HYPERBOT_REVISION = "5aef38978702cf4734ef9796348bede68d79457d";
const SERVER_SKILLS_PATCH = fileURLToPath(new URL("../../../vendor/hyperbot/server-skills.patch", import.meta.url));
const WORKER_TIMING_PATCH = fileURLToPath(new URL("../../../vendor/hyperbot/worker-timing.patch", import.meta.url));
const HYPERBOT_PYC_HELPER = fileURLToPath(new URL("./hyperbot-pyc.mjs", import.meta.url));
const PYC_BUDGET_HELPER = fileURLToPath(new URL("./pyc-budget.mjs", import.meta.url));
const NODE_VERSION = "24.22.0";
const NODE_DISTRIBUTIONS = new Map([
  ["darwin-arm64", {
    target: "darwin-arm64", archiveExtension: "tar.xz", executable: "bin/node",
    sha256: "75ddfb875bbd868ebe57536f4442225f54dd10f6d2178dd439de869a5c648dc3",
  }],
  ["win32-x64", {
    target: "win-x64", archiveExtension: "zip", executable: "node.exe",
    sha256: "f9683a19877e12a9b167305c8db71040d812876359de21f0d2e97c3f321f80c3",
  }],
  ["linux-x64", {
    target: "linux-x64", archiveExtension: "tar.xz", executable: "bin/node",
    sha256: "cc2f601cee82d9a5a233302fe307abc600727035fd7d2c3a3571755989e95008",
  }],
  ["linux-arm64", {
    target: "linux-arm64", archiveExtension: "tar.xz", executable: "bin/node",
    sha256: "fef00bb4d36e1c50104a9775a10359beee98f162b4104dd12472c75065c6a143",
  }],
]);

/** Map a Linux binary-release arch label onto the Node distribution key. */
export function linuxHyperbotPlatform(architecture) {
  if (architecture === "x86_64" || architecture === "amd64" || architecture === "x64") return "linux-x64";
  if (architecture === "aarch64" || architecture === "arm64") return "linux-arm64";
  throw new Error(`Unsupported Linux Hyperbot architecture: ${architecture}`);
}

/**
 * Map a Node distribution target onto the wheel platform for the Hyperbot
 * worker. Linux payloads must resolve wheels against the documented glibc 2.28
 * baseline rather than the build host's glibc; Windows and macOS keep uv's
 * native resolution.
 */
export function hyperbotWorkerWheelPlatform(target) {
  if (target === "linux-x64") return "x86_64-manylinux_2_28";
  if (target === "linux-arm64") return "aarch64-manylinux_2_28";
  if (target === "darwin-arm64" || target === "win-x64") return undefined;
  throw new Error(`Unsupported Hyperbot distribution target: ${target}`);
}

/**
 * Build the uv pip install argv for one Hyperbot worker dependency install.
 * Linux installs also forbid source builds: a fresh sdist compiled on the
 * build host can link symbols newer than the glibc 2.28 baseline even when the
 * wheel platform is pinned (caio 1.0.1 is one such sdist).
 */
export function hyperbotPipInstallArgs({ python, packages, target, specs }) {
  const args = ["pip", "install", "--python", python, "--target", packages];
  const pythonPlatform = hyperbotWorkerWheelPlatform(target);
  if (pythonPlatform) args.push("--python-platform", pythonPlatform, "--only-binary", ":all:");
  args.push(...specs);
  return args;
}

export function patchWindowsWorkerShutdown(source) {
  const before = /    loop = asyncio\.get_running_loop\(\)\r?\n    parent_pipe = sys\.stdin\.fileno\(\)/;
  if (!before.test(source)) throw new Error("Hyperbot Worker parent-shutdown hook changed");
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  return source.replace(before, `    if os.name == "nt":
        # ProactorEventLoop cannot register a reader for stdin on Windows.
        await asyncio.to_thread(sys.stdin.buffer.read, 1)
        return
    loop = asyncio.get_running_loop()
    parent_pipe = sys.stdin.fileno()`.replaceAll("\n", newline));
}

function run(command, args, options = {}) {
  execFileSync(command, args, { stdio: "inherit", ...options });
}

async function runPnpm(args, cwd, env) {
  const [code, signal] = await once(spawnService("pnpm", args, { cwd, env }), "exit");
  if (code !== 0) throw new Error(`Hyperbot pnpm ${args.join(" ")} exited (${signal ?? code})`);
}

/** Absolute file: dependency specs left by pnpm deploy (Unix or Windows). */
export function isAbsoluteFileDependency(value) {
  if (typeof value !== "string") return false;
  // pnpm inject form: "@scope/pkg@file:///abs" or plain "file:///abs" / "file://C:/abs".
  return /file:\/\/(?:\/|[A-Za-z]:)/i.test(value);
}

async function installedPackageVersion(serverRoot, name) {
  try {
    const manifest = JSON.parse(await readFile(join(serverRoot, "node_modules", ...name.split("/"), "package.json"), "utf8"));
    if (typeof manifest.version === "string" && manifest.version) return manifest.version;
  } catch {
    // Fall through: the physical package is already under node_modules.
  }
  return "0.0.0";
}

async function deleteDirectUrlJson(root) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let names;
    try {
      names = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of names) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
        continue;
      }
      if (entry.isFile() && entry.name === "direct_url.json" && dir.endsWith(".dist-info")) {
        await rm(path, { force: true });
      }
    }
  }
}

// These wheel directories contain upstream regression tests and fixtures.
// Keep the importable scientific libraries, their native extensions, runtime
// data (e.g. matplotlib/mpl-data) and public testing helpers.
export async function removeWorkerTestFiles(sitePackages) {
  let files = 0;
  let bytes = 0;
  for (const name of ["numpy", "pandas", "matplotlib"]) {
    const packageDir = join(sitePackages, name);
    if (!existsSync(packageDir)) continue;
    const dirs = [packageDir];
    while (dirs.length) {
      const dir = dirs.pop();
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const path = join(dir, entry.name);
        if (entry.name !== "tests") {
          dirs.push(path);
          continue;
        }
        for (const file of await readdir(path, { recursive: true, withFileTypes: true })) {
          if (!file.isFile()) continue;
          bytes += (await stat(join(file.parentPath, file.name))).size;
          files++;
        }
        await rm(path, { recursive: true });
      }
    }
  }
  console.log(`[hyperbot-bundle] removed ${files} upstream test files (${(bytes / 1024 / 1024).toFixed(1)} MiB)`);
}

/**
 * Drop relocatable-hostile build metadata from a prepared Hyperbot bundle.
 * pnpm deploy records absolute file: URLs in server/package.json; uv may leave
 * direct_url.json under the worker tree. Neither is read at runtime.
 */
export async function scrubHyperbotBuildMetadata(bundleRoot) {
  const server = join(bundleRoot, "server");
  const packageJson = join(server, "package.json");
  if (existsSync(packageJson)) {
    const data = JSON.parse(await readFile(packageJson, "utf8"));
    let changed = false;
    for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      const deps = data[field];
      if (!deps || typeof deps !== "object") continue;
      for (const [name, value] of Object.entries(deps)) {
        if (!isAbsoluteFileDependency(value)) continue;
        deps[name] = await installedPackageVersion(server, name);
        changed = true;
      }
    }
    if (changed) await writeFile(packageJson, `${JSON.stringify(data, null, 2)}\n`);
  }
  for (const rel of ["worker/site-packages", "worker/lib"]) {
    const target = join(bundleRoot, rel);
    if (existsSync(target)) await deleteDirectUrlJson(target);
  }
}

/**
 * uv installs for the Worker must not compile bytecode during extraction.
 * Dockerfile sets UV_COMPILE_BYTECODE=1 globally for other Python tools; the
 * Worker's normalized `compileall` pass is the only producer of shipped
 * Worker `.pyc` files (and optional packages are intentionally left out).
 */
export function workerUvInstallEnv(baseEnv = process.env) {
  return { ...baseEnv, UV_COMPILE_BYTECODE: "0" };
}

async function prepareRuntime(stage, python, distribution, { precompileWorker = false } = {}) {
  const bundle = join(stage, "bundle");
  const bin = join(bundle, "bin");
  const worker = join(bundle, "worker");
  await mkdir(bin, { recursive: true });
  await mkdir(worker, { recursive: true });

  const release = `node-v${NODE_VERSION}-${distribution.target}`;
  const archiveName = `${release}.${distribution.archiveExtension}`;
  const archive = join(stage, archiveName);
  run("curl", ["-fsSL", "--retry", "2", "-o", archive, `https://nodejs.org/dist/v${NODE_VERSION}/${archiveName}`]);
  const digest = createHash("sha256").update(await readFile(archive)).digest("hex");
  if (digest !== distribution.sha256) throw new Error(`Bundled Hyperbot Node checksum mismatch (${distribution.target})`);
  // Use Windows' bsdtar for ZIP support, even when building from Git Bash.
  const windows = distribution.target === "win-x64";
  const tar = windows ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  run(tar, ["-xf", archive, "-C", stage, `${release}/${distribution.executable}`, `${release}/LICENSE`]);
  await rename(join(stage, release, distribution.executable), join(bin, windows ? "node.exe" : "node"));
  await rename(join(stage, release, "LICENSE"), join(bundle, "NODE-LICENSE"));

  const source = join(stage, "source");
  await mkdir(source);
  run("git", ["init", "--quiet", source]);
  run("git", ["-C", source, "fetch", "--quiet", "--depth", "1",
    "https://github.com/ThinkFlowLab/hyperbot.git", HYPERBOT_REVISION]);
  run("git", ["-C", source, "-c", "core.autocrlf=false", "checkout", "--quiet", "--detach", HYPERBOT_REVISION]);
  const env = { CI: "true", PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` };
  // SD's Hyperbot profile loads nativeSkillsPlugin; ship @hyperbot/skills with the server deploy.
  // Apply the manifest and lockfile delta together so installation cannot re-resolve it.
  run("git", ["-C", source, "apply", "--whitespace=error", SERVER_SKILLS_PATCH]);
  run("git", ["-C", source, "apply", "--whitespace=error", WORKER_TIMING_PATCH]);
  const workspaceLockSha256 = createHash("sha256").update(await readFile(join(source, "pnpm-lock.yaml"))).digest("hex");
  await runPnpm(["install", "--frozen-lockfile", "--ignore-scripts"], source, env);
  await runPnpm(["build"], source, env);
  const server = join(bundle, "server");
  // A locked, hoisted deploy uses physical package directories. Windows
  // junctions with build-machine targets cannot survive installer relocation.
  await runPnpm(["--config.inject-workspace-packages=true", "--config.node-linker=hoisted",
    "--filter", "@hyperbot/server", "deploy", "--prod", "--no-optional", "--ignore-scripts", server], source, env);
  const deployedLock = join(server, "pnpm-lock.yaml");
  // pnpm deploy injects file URLs and paths pointing to the temporary checkout.
  const deployLockForDigest = (await readFile(deployedLock, "utf8"))
    .replaceAll(pathToFileURL(source).href, "file:hyperbot-source")
    .replaceAll(source.replaceAll("\\", "/"), "hyperbot-source")
    .replaceAll(source, "hyperbot-source")
    .replaceAll("\r\n", "\n");
  const deployLockSha256 = createHash("sha256").update(deployLockForDigest).digest("hex");
  for (const name of [".bin", ".pnpm", ".modules.yaml", ".package-map.json", ".pnpm-workspace-state-v1.json"]) {
    await rm(join(server, "node_modules", name), { recursive: true, force: true });
  }
  await rm(deployedLock);

  const workerSource = join(source, "packages", "agent-core", "worker");
  for (const name of await readdir(workerSource)) {
    if (name.endsWith(".py") || name === "requirements.txt") await copyFile(join(workerSource, name), join(worker, name));
  }
  if (windows) {
    const workerFile = join(worker, "worker.py");
    await writeFile(workerFile, patchWindowsWorkerShutdown(await readFile(workerFile, "utf8")));
  }
  // Leave room for __pycache__ paths under the Windows installer root.
  const packages = join(worker, windows ? "lib" : "site-packages");
  const workerInstallEnv = workerUvInstallEnv(process.env);
  run("uv", hyperbotPipInstallArgs({
    python, packages, target: distribution.target, specs: ["-r", join(worker, "requirements.txt")],
  }), { env: workerInstallEnv });
  // The upstream requirements pin openjiuwen, whose model clients speak through
  // httpx. httpx only grows SOCKS support when `socksio` is installed beside it,
  // and upstream's pin does not ask for the `httpx[socks]` extra — so a reader
  // who reaches the model through a SOCKS proxy gets an ImportError from inside
  // the first request instead of an answer. Installing it here rather than
  // patching the upstream requirements keeps the checkout pristine: the file is
  // copied from the pinned revision above and is not ours to edit.
  run("uv", hyperbotPipInstallArgs({
    python, packages, target: distribution.target, specs: ["socksio==1.0.0"],
  }), { env: workerInstallEnv });
  await removeWorkerTestFiles(packages);
  const removedExcluded = removeExcludedWorkerBytecode(worker);
  if (removedExcluded.files > 0) {
    console.log(`[hyperbot-bundle] removed ${removedExcluded.files} excluded optional .pyc files (${(removedExcluded.bytes / 1024 / 1024).toFixed(1)} MiB) from the Worker tree`);
  }
  // The headless launcher imports Python modules directly. Console wrappers
  // would retain the build interpreter's absolute path in their shebang.
  for (const name of ["bin", "Scripts"]) {
    await rm(join(packages, name), { recursive: true, force: true });
  }
  if (windows) {
    // PYTHONPATH alone does not process pywin32.pth or register its DLL path.
    await writeFile(join(packages, "sitecustomize.py"),
      "import os, site\nsite.addsitedir(os.path.dirname(__file__))\n");
  }
  const imports = windows ? "openjiuwen, mcp, pydantic, win32api" : "openjiuwen, mcp, pydantic";
  run(python, ["-c", `import ${imports}, importlib.util; assert importlib.util.find_spec('jiuwenswarm') is None`], {
    env: { ...process.env, PYTHONPATH: packages, PYTHONDONTWRITEBYTECODE: "1", PYTHONNOUSERSITE: "1" },
  });
  // Deployed package.json keeps absolute file: URLs into the build cache, and
  // wheel direct_url.json can name the same machine. Scrub before the bundle
  // is cached or copied into a payload / installer.
  await scrubHyperbotBuildMetadata(bundle);
  if (precompileWorker) {
    // Linux binary and container payloads do not go through assemble-backend's
    // compileall step, so precompile the Worker here before caching the bundle.
    precompileWorkerBytecode({
      workerRoot: worker,
      python,
      platform: distribution.target,
      warn: (line) => console.warn(line),
    });
  }
  const pythonInventory = execFileSync(python, ["-c", `
import json, platform, sys
from importlib.metadata import distributions
packages = sorted((d.metadata["Name"], d.version) for d in distributions(path=[sys.argv[1]]))
print(json.dumps({"version": platform.python_version(), "packages": [
    {"name": name, "version": version} for name, version in packages
]}))
`, packages], { encoding: "utf8" });
  await writeFile(join(bundle, "dependencies.json"), `${JSON.stringify({
    revision: HYPERBOT_REVISION,
    node: { version: NODE_VERSION, workspaceLockSha256, deployLockSha256 },
    python: JSON.parse(pythonInventory),
  }, null, 2)}\n`);
  await writeFile(join(bundle, "revision"), `${HYPERBOT_REVISION}\n`);
  return bundle;
}

export async function bundleDesktopHyperbot({ platform, destination, cache, python, precompileWorker }) {
  const distribution = NODE_DISTRIBUTIONS.get(platform);
  if (!distribution || platform !== `${process.platform}-${process.arch}`) {
    throw new Error(
      `The bundled Hyperbot runtime requires a native Windows x64, macOS ARM64, or Linux (x64/arm64) build (target: ${platform})`,
    );
  }
  const pythonVersion = execFileSync(python, ["-c", "import platform; print(platform.python_version())"], { encoding: "utf8" }).trim();
  // Linux binary/container payloads have no later compileall step; desktop
  // macOS/Windows installers keep their existing assemble-backend compile gate
  // (including the Windows optional-package exclusions).
  const compileWorker = precompileWorker ?? platform.startsWith("linux-");
  // The integration can change the deployed dependencies while keeping the same Hyperbot revision.
  // Include the compile helper and its env filter so a compile-plan change
  // cannot reuse cached bytecode produced by an older plan.
  const recipe = createHash("sha256").update(await readFile(new URL(import.meta.url)))
    .update(await readFile(SERVER_SKILLS_PATCH))
    .update(await readFile(WORKER_TIMING_PATCH))
    .update(await readFile(HYPERBOT_PYC_HELPER))
    .update(await readFile(PYC_BUDGET_HELPER))
    .update(compileWorker ? "worker-pyc" : "worker-source").digest("hex").slice(0, 12);
  const cached = join(cache, `${platform}-node${NODE_VERSION}-py${pythonVersion}-${HYPERBOT_REVISION}-${recipe}`);
  if (!existsSync(join(cached, "revision"))) {
    await mkdir(cache, { recursive: true });
    const stage = await mkdtemp(join(cache, "build-"));
    try {
      const prepared = await prepareRuntime(stage, python, distribution, { precompileWorker: compileWorker });
      try {
        await rename(prepared, cached);
      } catch (error) {
        if (!existsSync(join(cached, "revision"))) throw error;
      }
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  await cp(cached, destination, { recursive: true, verbatimSymlinks: true });
}
