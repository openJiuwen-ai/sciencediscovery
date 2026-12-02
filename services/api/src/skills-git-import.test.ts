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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  BUNDLED_SKILL_IDS,
  type GitSkillCheckout,
  SkillCatalog,
  SkillCatalogError,
  validateGitSkillImportRequest,
} from "@sciencediscovery/specialist";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const exec = promisify(execFile);

async function git(directory: string, arguments_: string[]): Promise<string> {
  const { stdout } = await exec("git", arguments_, {
    cwd: directory,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout;
}

function markdown(name = "git-skill", body = "# Instructions\n\nFrom Git."): string {
  return `---\nname: ${name}\ndescription: A Git-imported test skill.\n---\n\n${body}\n`;
}

async function temporaryDataDir(): Promise<string> {
  const root = resolve(repositoryRoot, ".tmp");
  await mkdir(root, { recursive: true });
  return await mkdtemp(resolve(root, "skill-git-import-test-"));
}

/**
 * A checkout without a network. The real transport refuses `file://` on
 * purpose, so the import branches are exercised by writing the package the
 * way a clone would have left it and returning the commit inspection saw.
 */
function fakeGitCheckout(options: {
  body?: string;
  commit: string;
  files?: Record<string, string>;
  name?: string;
  subdirectory?: string;
}): GitSkillCheckout {
  return async (importRoot, input) => {
    const checkout = resolve(importRoot, `fake-${Math.random().toString(36).slice(2)}`);
    const root = options.subdirectory ? resolve(checkout, ...options.subdirectory.split("/")) : checkout;
    await mkdir(root, { recursive: true });
    await writeFile(
      resolve(root, "SKILL.md"),
      options.files?.["SKILL.md"] ?? markdown(options.name ?? "git-skill", options.body),
    );
    for (const [path, content] of Object.entries(options.files ?? {})) {
      if (path === "SKILL.md") continue;
      const target = resolve(root, ...path.split("/"));
      await mkdir(resolve(target, ".."), { recursive: true });
      await writeFile(target, content);
    }
    return { checkout, commit: options.commit, normalized: validateGitSkillImportRequest(input) };
  };
}

test("imports a Git package with the commit inspection saw and its provenance", async () => {
  const dataDir = await temporaryDataDir();
  const commit = "a".repeat(40);
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot, {
      checkoutGit: fakeGitCheckout({ commit, subdirectory: "skills/git-skill" }),
    });
    await catalog.load();
    const detail = await catalog.importFromGit({
      commit,
      repositoryUrl: "https://example.com/skills.git",
      subdirectory: "skills/git-skill",
    });
    assert.equal(detail.id, "git-skill");
    assert.equal(detail.currentRevision, 1);
    const versions = await catalog.listSkillVersions("git-skill");
    assert.equal(versions[0]?.provenance?.source, "git");
    assert.equal(versions[0]?.provenance?.git?.commit, commit);
    assert.equal(versions[0]?.provenance?.git?.subdirectory, "skills/git-skill");
    // This checkout only looks like a clone. It is not a repository of its own,
    // so the repository around it must not be taken as the source of its tree.
    assert.equal(versions[0]?.provenance?.git?.tree, undefined);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("importing after an inspection reuses the checkout it left behind", async () => {
  const dataDir = await temporaryDataDir();
  const commit = "f".repeat(40);
  const repositoryUrl = "https://example.com/skills.git";
  let clones = 0;
  const clone: GitSkillCheckout = async (importRoot, input) => {
    clones += 1;
    return await fakeGitCheckout({ commit, subdirectory: "skills/git-skill" })(importRoot, input);
  };
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot, { checkoutGit: clone });
    await catalog.load();
    const inspection = await catalog.inspectGitRepository({ repositoryUrl });
    assert.equal(clones, 1);
    assert.equal(inspection.commit, commit);

    // One package per request is the client's contract; the second one must
    // not pay for the same clone again.
    await catalog.importFromGit({ commit, repositoryUrl, subdirectory: "skills/git-skill" });
    assert.equal(clones, 1, "the import read the checkout inspection made");

    // A package pinned to another commit is a different question, so it is
    // answered by a fresh clone (and then refused, because the ref moved).
    await assert.rejects(
      catalog.importFromGit({ commit: "0".repeat(40), repositoryUrl, subdirectory: "skills/git-skill" }),
      /moved after inspection/,
    );
    assert.equal(clones, 2);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a scan lists a repository with more than a hundred packages", async () => {
  const dataDir = await temporaryDataDir();
  const commit = "9".repeat(40);
  const count = 120;
  const checkout: GitSkillCheckout = async (importRoot, input) => {
    const root = resolve(importRoot, `fake-${Math.random().toString(36).slice(2)}`);
    for (let index = 0; index < count; index += 1) {
      const name = `skill-${String(index).padStart(3, "0")}`;
      await mkdir(resolve(root, "skills", name), { recursive: true });
      await writeFile(resolve(root, "skills", name, "SKILL.md"), markdown(name));
    }
    return { checkout: root, commit, normalized: validateGitSkillImportRequest(input) };
  };
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot, { checkoutGit: checkout });
    await catalog.load();
    const inspection = await catalog.inspectGitRepository({ repositoryUrl: "https://example.com/skills.git" });
    assert.equal(inspection.candidates.length, count);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("an inspection pages a repository larger than one response", async () => {
  const dataDir = await temporaryDataDir();
  const commit = "9".repeat(40);
  const count = 520;
  const repositoryUrl = "https://example.com/skills.git";
  let clones = 0;
  const checkout: GitSkillCheckout = async (importRoot, input) => {
    clones += 1;
    const root = resolve(importRoot, `fake-${Math.random().toString(36).slice(2)}`);
    for (let index = 0; index < count; index += 1) {
      const name = `skill-${String(index).padStart(3, "0")}`;
      await mkdir(resolve(root, "skills", name), { recursive: true });
      await writeFile(resolve(root, "skills", name, "SKILL.md"), markdown(name));
    }
    return { checkout: root, commit, normalized: validateGitSkillImportRequest(input) };
  };
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot, { checkoutGit: checkout });
    await catalog.load();
    const first = await catalog.inspectGitRepository({ repositoryUrl });
    assert.equal(first.candidates.length, 500);
    assert.equal(first.total, count);
    assert.equal(first.nextCursor, first.candidates.at(-1)?.subdirectory);

    // Reading on names the commit the first page saw: the second page is the
    // same tree, served from the checkout the first page left behind.
    const second = await catalog.inspectGitRepository({
      commit: first.commit,
      cursor: first.nextCursor,
      repositoryUrl,
    });
    assert.equal(clones, 1, "the second page reused the first page's checkout");
    assert.equal(second.candidates.length, count - 500);
    assert.equal(second.total, count);
    assert.equal(second.nextCursor, undefined);

    // The two pages meet without a gap, an overlap, or a reordering.
    const seen = [...first.candidates, ...second.candidates].map((row) => row.subdirectory);
    assert.equal(seen.length, count);
    assert.equal(new Set(seen).size, count);
    assert.deepEqual(seen, [...seen].sort());
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a page after the first needs the commit it was read at", async () => {
  const dataDir = await temporaryDataDir();
  const commit = "8".repeat(40);
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot, {
      checkoutGit: fakeGitCheckout({ commit }),
    });
    await catalog.load();
    await assert.rejects(
      catalog.inspectGitRepository({ cursor: "skills/git-skill", repositoryUrl: "https://example.com/skills.git" }),
      /requires the commit/,
    );
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a partial checkout keeps resources on the server until a package needs them", async () => {
  const dataDir = await temporaryDataDir();
  const source = resolve(dataDir, "source");
  await mkdir(resolve(source, "skills/git-skill/references"), { recursive: true });
  await writeFile(resolve(source, "skills/git-skill/SKILL.md"), markdown());
  await writeFile(resolve(source, "skills/git-skill/references/guide.md"), "guide");
  await git(source, ["init", "-b", "main"]);
  await git(source, ["-c", "protocol.file.allow=always", "add", "."]);
  await git(source, [
    "-c", "user.email=test@example.com", "-c", "user.name=Test",
    "commit", "-m", "initial", "--no-gpg-sign",
  ]);
  const commit = (await git(source, ["rev-parse", "HEAD"])).trim().toLowerCase();

  // A clone that is handed back exactly the way the real transport leaves it:
  // metadata plus SKILL.md, with every other blob still on the "server".
  const checkout: GitSkillCheckout = async (importRoot, input) => {
    await mkdir(importRoot, { recursive: true });
    const target = resolve(importRoot, `partial-${Math.random().toString(36).slice(2)}`);
    await git(importRoot, [
      "-c", "protocol.file.allow=always",
      "clone", "--depth=1", "--filter=blob:none", "--no-checkout", "--no-tags", "--single-branch",
      "--", `file://${source}`, target,
    ]);
    await git(target, ["sparse-checkout", "set", "--no-cone", "**/SKILL.md"]);
    await git(target, ["checkout"]);
    return { checkout: target, commit, normalized: validateGitSkillImportRequest(input), partial: true };
  };
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot, { checkoutGit: checkout });
    await catalog.load();
    const inspection = await catalog.inspectGitRepository({ repositoryUrl: "https://example.com/skills.git" });
    assert.deepEqual(inspection.candidates.map((row) => [row.name, row.status]), [["git-skill", "new"]]);

    // Importing reads the package, so the resource has to be fetched first.
    const detail = await catalog.importFromGit({
      commit,
      repositoryUrl: "https://example.com/skills.git",
      subdirectory: "skills/git-skill",
    });
    assert.deepEqual(detail.resources.map((resource) => resource.path), ["references/guide.md"]);

    // The import recorded the tree the package came from, so the scan tells it
    // is unchanged from that tree and leaves the resources on the server.
    const again = await catalog.inspectGitRepository({ repositoryUrl: "https://example.com/skills.git" });
    assert.deepEqual(again.candidates.map((row) => [row.name, row.status]), [["git-skill", "unchanged"]]);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

/** A repository whose packages each carry a file beyond `SKILL.md`, so that
 *  reading one in a partial checkout means fetching that file. */
async function packageRepository(count: number) {
  const source = resolve(await temporaryDataDir(), "source");
  const packages: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const name = `package-${index}`;
    packages.push(name);
    await mkdir(resolve(source, "skills", name, "references"), { recursive: true });
    await writeFile(resolve(source, "skills", name, "SKILL.md"), markdown(name));
    await writeFile(resolve(source, "skills", name, "references", "guide.md"), `guide ${index}`);
  }
  await git(source, ["init", "-b", "main"]);
  await git(source, ["-c", "protocol.file.allow=always", "add", "."]);
  await git(source, [
    "-c", "user.email=test@example.com", "-c", "user.name=Test",
    "commit", "-m", "initial", "--no-gpg-sign",
  ]);
  return {
    source,
    packages,
    commit: async () => (await git(source, ["rev-parse", "HEAD"])).trim().toLowerCase(),
  };
}

/** A checkout handed back the way the real transport leaves a partial one:
 *  every tree and `SKILL.md`, with each package's other files still in the source. */
function partialCheckout(source: string): GitSkillCheckout {
  return async (importRoot, input) => {
    await mkdir(importRoot, { recursive: true });
    const target = resolve(importRoot, `partial-${Math.random().toString(36).slice(2)}`);
    await git(importRoot, [
      "-c", "protocol.file.allow=always",
      "clone", "--depth=1", "--filter=blob:none", "--no-checkout", "--no-tags", "--single-branch",
      "--", `file://${source}`, target,
    ]);
    await git(target, ["sparse-checkout", "set", "--no-cone", "**/SKILL.md"]);
    await git(target, ["checkout"]);
    const commit = (await git(target, ["rev-parse", "HEAD"])).trim().toLowerCase();
    return { checkout: target, commit, normalized: validateGitSkillImportRequest(input), partial: true };
  };
}

/** The real `git`, asked through a script that records every command. Each
 *  pattern Git is asked to add costs a round trip to the repository, and how
 *  many the catalog asked for cannot be read from the files a checkout leaves. */
async function recordingGit() {
  const directory = await mkdtemp(resolve(tmpdir(), "skill-git-recorder-"));
  const log = resolve(directory, "commands.log");
  const { stdout } = await exec("sh", ["-c", "command -v git"]);
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  await writeFile(resolve(directory, "git"), `#!/bin/sh
printf '%s\\n' "$*" >> ${quote(log)}
exec ${quote(stdout.trim())} "$@"
`, { mode: 0o755 });
  const previous = process.env.PATH;
  process.env.PATH = `${directory}${delimiter}${previous ?? ""}`;
  return {
    /** Every command run since the recorder was installed, one line each. */
    commands: async () => (await readFile(log, "utf8").catch((): string => "")).split("\n").filter(Boolean),
    restore: async () => {
      process.env.PATH = previous;
      await rm(directory, { force: true, recursive: true });
    },
  };
}

test("an inspection fetches the files of every installed package in one expansion", async () => {
  const recorder = await recordingGit();
  const dataDir = await temporaryDataDir();
  const repositoryUrl = "https://example.com/skills.git";
  try {
    const { commit, packages, source } = await packageRepository(4);
    const installed = new SkillCatalog(dataDir, repositoryRoot, { checkoutGit: partialCheckout(source) });
    await installed.load();
    await installed.inspectGitRepository({ repositoryUrl });
    for (const name of packages) {
      await installed.importFromGit({ commit: await commit(), repositoryUrl, subdirectory: `skills/${name}` });
    }
    // Versions installed before trees were recorded. Nothing names their bytes
    // but the bytes, so an inspection has to read each package before calling
    // it unchanged.
    for (const name of packages) {
      const path = resolve(dataDir, "skills", name, "revisions", "1", "revision.json");
      const record = JSON.parse(await readFile(path, "utf8")) as { provenance: { git: { tree?: string } } };
      delete record.provenance.git.tree;
      await writeFile(path, JSON.stringify(record));
    }
    const catalog = new SkillCatalog(dataDir, repositoryRoot, { checkoutGit: partialCheckout(source) });
    await catalog.load();

    const before = (await recorder.commands()).length;
    const inspection = await catalog.inspectGitRepository({ repositoryUrl });
    // The clone's own pattern, for `SKILL.md` alone, and one for the four packages.
    const sets = (await recorder.commands()).slice(before).filter((line) => line.includes("sparse-checkout set"));
    assert.equal(sets.length, 2);
    assert.deepEqual(inspection.candidates.map((row) => row.status), packages.map(() => "unchanged"));
  } finally {
    await rm(dataDir, { force: true, recursive: true });
    await recorder.restore();
  }
});

test("a package installed from the tree still at HEAD is unchanged without a fetch", async () => {
  const recorder = await recordingGit();
  const dataDir = await temporaryDataDir();
  const repositoryUrl = "https://example.com/skills.git";
  try {
    const { commit, packages, source } = await packageRepository(4);
    const catalog = new SkillCatalog(dataDir, repositoryRoot, { checkoutGit: partialCheckout(source) });
    await catalog.load();
    const first = await catalog.inspectGitRepository({ repositoryUrl });
    assert.deepEqual(first.candidates.map((row) => row.status), packages.map(() => "new"));
    for (const name of packages) {
      await catalog.importFromGit({ commit: first.commit, repositoryUrl, subdirectory: `skills/${name}` });
    }
    for (const name of packages) {
      const [version] = await catalog.listSkillVersions(name);
      assert.equal(version?.provenance?.git?.tree, (await git(source, ["rev-parse", `HEAD:skills/${name}`])).trim());
    }

    const before = (await recorder.commands()).length;
    const same = await catalog.inspectGitRepository({ repositoryUrl });
    const sets = (await recorder.commands()).slice(before).filter((line) => line.includes("sparse-checkout set"));
    assert.equal(sets.length, 1, "the clone sets a pattern for SKILL.md alone");
    assert.deepEqual(same.candidates.map((row) => row.status), packages.map(() => "unchanged"));

    // Upstream moves one package. That one is fetched and offered as an update;
    // the other three are recognised from their trees and stay on the server.
    await writeFile(resolve(source, "skills", packages[2]!, "references", "guide.md"), "guide, revised");
    await git(source, [
      "-c", "user.email=test@example.com", "-c", "user.name=Test",
      "commit", "-am", "revise one package", "--no-gpg-sign",
    ]);
    const fromMoved = (await recorder.commands()).length;
    const revised = await catalog.inspectGitRepository({ repositoryUrl });
    assert.equal(revised.commit, await commit());
    const moved = (await recorder.commands()).slice(fromMoved).filter((line) => line.includes("sparse-checkout set"));
    assert.equal(moved.length, 2, "the clone's pattern and one expansion");
    assert.deepEqual(
      Object.fromEntries(revised.candidates.map((row) => [row.name, row.status])),
      { "package-0": "unchanged", "package-1": "unchanged", "package-2": "update", "package-3": "unchanged" },
    );
  } finally {
    await rm(dataDir, { force: true, recursive: true });
    await recorder.restore();
  }
});

test("a prepared import asks Git for the trees once and nothing for each package", async () => {
  const recorder = await recordingGit();
  const dataDir = await temporaryDataDir();
  const repositoryUrl = "https://example.com/skills.git";
  try {
    const { packages, source } = await packageRepository(4);
    const catalog = new SkillCatalog(dataDir, repositoryRoot, { checkoutGit: partialCheckout(source) });
    await catalog.load();
    const first = await catalog.inspectGitRepository({ repositoryUrl });
    const items = packages.map((name) => ({ subdirectory: `skills/${name}` }));

    const before = (await recorder.commands()).length;
    await catalog.prepareGitImport({ commit: first.commit, items, repositoryUrl });
    const prepared = (await recorder.commands()).length;
    // The patterns held, one expansion, and one command naming all four trees.
    assert.equal(prepared - before, 4);
    for (const item of items) {
      await catalog.importFromGit({ commit: first.commit, repositoryUrl, subdirectory: item.subdirectory });
    }
    assert.equal((await recorder.commands()).length, prepared, "every package was already on disk and its tree already named");
    assert.deepEqual(packages.map((name) => catalog.get(name)?.currentRevision), [1, 1, 1, 1]);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
    await recorder.restore();
  }
});

test("an inspection a reader cancels stops before cloning", async () => {
  const dataDir = await temporaryDataDir();
  const repositoryUrl = "https://example.com/skills.git";
  let cloned = false;
  const checkout: GitSkillCheckout = async (importRoot, input) => {
    cloned = true;
    return await fakeGitCheckout({ commit: "a".repeat(40) })(importRoot, input);
  };
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot, { checkoutGit: checkout });
    await catalog.load();
    const stop = new AbortController();
    stop.abort();
    await assert.rejects(
      catalog.inspectGitRepository({ repositoryUrl }, { signal: stop.signal }),
      (error: unknown) => (error as { name?: string }).name === "AbortError",
    );
    assert.equal(cloned, false, "nothing is cloned for a reader who has already left");
    assert.deepEqual(await readdir(resolve(dataDir, "skills", ".imports")).catch(() => []), []);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("an inspection cancelled after its clone removes the checkout", async () => {
  const dataDir = await temporaryDataDir();
  const repositoryUrl = "https://example.com/skills.git";
  const stop = new AbortController();
  let checkout: string | undefined;
  const fetch: GitSkillCheckout = async (importRoot, input) => {
    const result = await fakeGitCheckout({ commit: "b".repeat(40) })(importRoot, input);
    checkout = result.checkout;
    // The reader closes the dialog while the inspection is still reading.
    stop.abort();
    return { ...result, partial: true };
  };
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot, { checkoutGit: fetch });
    await catalog.load();
    await assert.rejects(
      catalog.inspectGitRepository({ repositoryUrl }, { signal: stop.signal }),
      (error: unknown) => (error as { name?: string }).name === "AbortError",
    );
    assert.ok(checkout !== undefined);
    await assert.rejects(lstat(checkout!), "the abandoned checkout is removed");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a Git update needs the revision the user saw and preserves earlier revisions", async () => {
  const dataDir = await temporaryDataDir();
  const firstCommit = "b".repeat(40);
  const secondCommit = "c".repeat(40);
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot, {
      checkoutGit: fakeGitCheckout({ commit: firstCommit }),
    });
    await catalog.load();
    await catalog.importFromGit({ repositoryUrl: "https://example.com/skills.git" });
    const firstHash = catalog.get("git-skill")!.hash;

    const moved = new SkillCatalog(dataDir, repositoryRoot, {
      checkoutGit: fakeGitCheckout({ body: "# Instructions\n\nSecond version.", commit: secondCommit }),
    });
    await moved.load();
    await assert.rejects(
      moved.importFromGit({ overwrite: true, repositoryUrl: "https://example.com/skills.git" }),
      /requires expectedRevision/,
    );
    await assert.rejects(
      moved.importFromGit({
        expectedRevision: 99,
        overwrite: true,
        repositoryUrl: "https://example.com/skills.git",
      }),
      /Skill revision conflict/,
    );
    const updated = await moved.importFromGit({
      commit: secondCommit,
      expectedRevision: 1,
      overwrite: true,
      repositoryUrl: "https://example.com/skills.git",
    });
    assert.equal(updated.currentRevision, 2);
    assert.notEqual(updated.hash, firstHash);
    const versions = await moved.listSkillVersions("git-skill");
    assert.equal(versions.length, 2);
    assert.equal(versions[0]?.provenance?.git?.commit, secondCommit);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a Git import rejects a moved ref before touching the installed Skill", async () => {
  const dataDir = await temporaryDataDir();
  const inspected = "d".repeat(40);
  const found = "e".repeat(40);
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot, {
      checkoutGit: fakeGitCheckout({ commit: found }),
    });
    await catalog.load();
    await assert.rejects(
      catalog.importFromGit({ commit: inspected, repositoryUrl: "https://example.com/skills.git" }),
      /Git ref moved after inspection/,
    );
    assert.equal(catalog.get("git-skill"), undefined);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a Git import refuses a built-in name and an unrequested overwrite", async () => {
  const dataDir = await temporaryDataDir();
  const commit = "f".repeat(40);
  try {
    const builtIn = new SkillCatalog(dataDir, repositoryRoot, {
      checkoutGit: fakeGitCheckout({ commit, name: BUNDLED_SKILL_IDS[0]! }),
    });
    await builtIn.load();
    await assert.rejects(
      builtIn.importFromGit({ repositoryUrl: "https://example.com/skills.git" }),
      (error: unknown) => error instanceof SkillCatalogError && error.code === "SKILL_READ_ONLY",
    );

    const catalog = new SkillCatalog(dataDir, repositoryRoot, {
      checkoutGit: fakeGitCheckout({ commit }),
    });
    await catalog.load();
    await catalog.importFromGit({ repositoryUrl: "https://example.com/skills.git" });
    await assert.rejects(
      catalog.importFromGit({ repositoryUrl: "https://example.com/skills.git" }),
      (error: unknown) => error instanceof SkillCatalogError && error.code === "SKILL_CONFLICT",
    );
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("re-importing identical bytes creates no revision", async () => {
  const dataDir = await temporaryDataDir();
  const commit = "1".repeat(40);
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot, {
      checkoutGit: fakeGitCheckout({ commit }),
    });
    await catalog.load();
    await catalog.importFromGit({ repositoryUrl: "https://example.com/skills.git" });
    const same = await catalog.importFromGit({
      commit,
      expectedRevision: 1,
      overwrite: true,
      repositoryUrl: "https://example.com/skills.git",
    });
    assert.equal(same.currentRevision, 1);
    assert.equal((await catalog.listSkillVersions("git-skill")).length, 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});
