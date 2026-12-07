// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";

const HYPERBOT_REVISION = "ba34d59801ce5c474f0e6cbb667858730c948768";
const NODE_VERSION = "24.22.0";
const NODE_ARM64_SHA256 = "75ddfb875bbd868ebe57536f4442225f54dd10f6d2178dd439de869a5c648dc3";

function run(command, args, options = {}) {
  execFileSync(command, args, { stdio: "inherit", ...options });
}

async function prepareRuntime(stage, python) {
  const bundle = join(stage, "bundle");
  const bin = join(bundle, "bin");
  const worker = join(bundle, "worker");
  await mkdir(bin, { recursive: true });
  await mkdir(worker, { recursive: true });

  const release = `node-v${NODE_VERSION}-darwin-arm64`;
  const archive = join(stage, `${release}.tar.xz`);
  run("curl", ["-fsSL", "--retry", "2", "-o", archive, `https://nodejs.org/dist/v${NODE_VERSION}/${release}.tar.xz`]);
  const digest = createHash("sha256").update(await readFile(archive)).digest("hex");
  if (digest !== NODE_ARM64_SHA256) throw new Error("Bundled Hyperbot Node checksum mismatch");
  run("tar", ["-xJf", archive, "-C", stage, `${release}/bin/node`, `${release}/LICENSE`]);
  await rename(join(stage, release, "bin", "node"), join(bin, "node"));
  await rename(join(stage, release, "LICENSE"), join(bundle, "NODE-LICENSE"));

  const source = join(stage, "source");
  await mkdir(source);
  run("git", ["init", "--quiet", source]);
  run("git", ["-C", source, "fetch", "--quiet", "--depth", "1",
    "https://github.com/ThinkFlowLab/hyperbot.git", HYPERBOT_REVISION]);
  run("git", ["-C", source, "checkout", "--quiet", "--detach", HYPERBOT_REVISION]);
  const env = { ...process.env, CI: "true", PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` };
  run("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"], { cwd: source, env });
  run("pnpm", ["build"], { cwd: source, env });
  run("pnpm", ["--filter", "@hyperbot/server", "deploy", "--prod", "--no-optional", "--legacy", join(bundle, "server")],
    { cwd: source, env });

  const workerSource = join(source, "packages", "agent-core", "worker");
  for (const name of await readdir(workerSource)) {
    if (name.endsWith(".py") || name === "requirements.txt") await copyFile(join(workerSource, name), join(worker, name));
  }
  const packages = join(worker, "site-packages");
  run("uv", ["pip", "install", "--python", python, "--target", packages, "-r", join(worker, "requirements.txt")]);
  // The headless launcher imports Python modules directly. Console wrappers
  // would retain the build interpreter's absolute path in their shebang.
  await rm(join(packages, "bin"), { recursive: true, force: true });
  run(python, ["-c", "import openjiuwen, mcp, pydantic, importlib.util; assert importlib.util.find_spec('jiuwenswarm') is None"], {
    env: { ...process.env, PYTHONPATH: packages, PYTHONDONTWRITEBYTECODE: "1", PYTHONNOUSERSITE: "1" },
  });
  await writeFile(join(bundle, "revision"), `${HYPERBOT_REVISION}\n`);
  return bundle;
}

export async function bundleMacHyperbot({ destination, cache, python }) {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("The bundled macOS Hyperbot runtime must be built on Apple Silicon");
  }
  const pythonMinor = execFileSync(python, ["-c", "import sys; print(sys.version_info.minor)"], { encoding: "utf8" }).trim();
  const cached = join(cache, `darwin-arm64-node${NODE_VERSION}-py3.${pythonMinor}-${HYPERBOT_REVISION}`);
  if (!existsSync(join(cached, "revision"))) {
    await mkdir(cache, { recursive: true });
    const stage = await mkdtemp(join(cache, "build-"));
    try {
      const prepared = await prepareRuntime(stage, python);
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
  // Legacy deploy keeps a self-link to the source checkout. The deployed
  // server is the entry point here, so drop that dangling workspace alias.
  await rm(join(destination, "server", "node_modules", ".pnpm", "node_modules", "@hyperbot", "server"), { force: true });
}