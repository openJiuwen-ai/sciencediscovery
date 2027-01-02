import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createLocalContextService,
  MAX_LOCAL_CONTEXT_FOLDER_ENTRIES,
  validateLocalContextPath,
} from "../src/local-context.ts";

function makeRoot(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), "sd-local-context-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function fakeDialog(results: Array<{ canceled: boolean; filePaths: string[] }>) {
  const calls: Array<{ options: { properties: string[] }; window: unknown }> = [];
  return {
    calls,
    dialog: {
      showOpenDialog: async (window: unknown, options: { properties: string[] }) => {
        calls.push({ options, window });
        return results.shift() ?? { canceled: true, filePaths: [] };
      },
    },
  };
}

function serviceFor(registryDir: string, dialog: { showOpenDialog: (window: unknown, options: { properties: string[] }) => Promise<{ canceled: boolean; filePaths: string[] }> }, revealed: string[]) {
  return createLocalContextService({
    dialog,
    getWindow: () => ({}),
    registryDir,
    shell: { showItemInFolder: (path: string) => { revealed.push(path); } },
  });
}

test("local context path validation accepts host absolute paths and refuses malformed input", () => {
  assert.deepEqual(validateLocalContextPath("/tmp/data.csv"), { ok: true, path: "/tmp/data.csv" });
  assert.deepEqual(validateLocalContextPath("C:\\Users\\me\\data.csv"), { ok: true, path: "C:\\Users\\me\\data.csv" });
  assert.deepEqual(validateLocalContextPath("relative/data.csv"), { ok: false, reason: "not-absolute" });
  assert.deepEqual(validateLocalContextPath("file:///tmp/data.csv"), { ok: false, reason: "not-absolute" });
  assert.deepEqual(validateLocalContextPath("/tmp/a\0b"), { ok: false, reason: "nul" });
  assert.deepEqual(validateLocalContextPath(""), { ok: false, reason: "invalid" });
  assert.deepEqual(validateLocalContextPath("   "), { ok: false, reason: "invalid" });
  assert.deepEqual(validateLocalContextPath(42), { ok: false, reason: "invalid" });
  assert.equal(MAX_LOCAL_CONTEXT_FOLDER_ENTRIES, 500);
});

test("picking files uses the native multi-select dialog and returns real paths with sizes", async (t) => {
  const root = makeRoot(t);
  const data = join(root, "data.csv");
  const notes = join(root, "notes.txt");
  writeFileSync(data, "a,b\n1,2\n", "utf8");
  writeFileSync(notes, "hello", "utf8");
  const { dialog, calls } = fakeDialog([{ canceled: false, filePaths: [data, notes] }]);
  const revealed: string[] = [];
  const service = serviceFor(join(root, "userdata"), dialog, revealed);

  const result = await service.pickFiles();
  assert.equal(result.canceled, false);
  assert.deepEqual(calls[0]?.options.properties, ["openFile", "multiSelections"]);
  assert.deepEqual(result.files.map((entry) => [entry.kind, entry.name, entry.path, entry.size]), [
    ["file", "data.csv", realpathSync.native(data), 8],
    ["file", "notes.txt", realpathSync.native(notes), 5],
  ]);
});

test("cancelling file or folder selection adds nothing and registers nothing", async (t) => {
  const root = makeRoot(t);
  const { dialog } = fakeDialog([{ canceled: true, filePaths: [] }, { canceled: true, filePaths: [] }]);
  const service = serviceFor(join(root, "userdata"), dialog, []);
  assert.deepEqual(await service.pickFiles(), { canceled: true, files: [] });
  assert.deepEqual(await service.pickFolder(), { canceled: true });
  const probe = join(root, "probe.txt");
  writeFileSync(probe, "x", "utf8");
  assert.deepEqual(await service.reveal(probe), { missing: false, ok: false, reason: "not-authorized" });
});

test("picking a folder lists direct regular files with sizes and excludes subfolders", async (t) => {
  const root = makeRoot(t);
  const folder = join(root, "folder");
  mkdirSync(join(folder, "nested"), { recursive: true });
  writeFileSync(join(folder, "b.txt"), "12345", "utf8");
  writeFileSync(join(folder, "a.csv"), "1", "utf8");
  writeFileSync(join(folder, "nested", "deep.txt"), "deep", "utf8");
  const { dialog } = fakeDialog([{ canceled: false, filePaths: [folder] }]);
  const revealed: string[] = [];
  const service = serviceFor(join(root, "userdata"), dialog, revealed);

  const picked = await service.pickFolder();
  assert.deepEqual(picked, { canceled: false, folder: { name: "folder", path: realpathSync.native(folder) } });
  const listed = await service.listFolder(realpathSync.native(folder));
  assert.equal(listed.ok, true);
  assert.equal(listed.name, "folder");
  assert.equal(listed.truncated, undefined);
  assert.deepEqual(listed.entries?.map((entry) => [entry.name, entry.size, entry.path]), [
    ["a.csv", 1, join(realpathSync.native(folder), "a.csv")],
    ["b.txt", 5, join(realpathSync.native(folder), "b.txt")],
  ]);
});

test("a folder listing refuses an unselected path, a relative path and a selected file", async (t) => {
  const root = makeRoot(t);
  const folder = join(root, "chosen");
  const other = join(root, "other");
  mkdirSync(folder);
  mkdirSync(other);
  const file = join(folder, "file.txt");
  writeFileSync(file, "x", "utf8");
  const { dialog } = fakeDialog([
    { canceled: false, filePaths: [folder] },
    { canceled: false, filePaths: [file] },
  ]);
  const service = serviceFor(join(root, "userdata"), dialog, []);
  await service.pickFolder();
  await service.pickFiles();

  assert.deepEqual(await service.listFolder(other), { ok: false, reason: "not-authorized" });
  assert.deepEqual(await service.listFolder("relative/path"), { ok: false, reason: "invalid" });
  assert.deepEqual(await service.listFolder(`${folder}\0x`), { ok: false, reason: "invalid" });
  assert.deepEqual(await service.listFolder(file), { ok: false, reason: "not-a-directory" });
});

test("reveal reports a missing selected path explicitly instead of calling the shell", async (t) => {
  const root = makeRoot(t);
  const folder = join(root, "chosen");
  mkdirSync(folder);
  const file = join(folder, "file.txt");
  writeFileSync(file, "x", "utf8");
  const { dialog } = fakeDialog([{ canceled: false, filePaths: [folder] }]);
  const revealed: string[] = [];
  const service = serviceFor(join(root, "userdata"), dialog, revealed);
  await service.pickFolder();

  const ok = await service.reveal(realpathSync.native(file));
  assert.deepEqual(ok, { missing: false, ok: true });
  assert.deepEqual(revealed, [join(realpathSync.native(folder), "file.txt")]);

  rmSync(file);
  const missing = await service.reveal(file);
  assert.deepEqual(missing, { missing: true, ok: false, reason: "missing" });
  assert.equal(revealed.length, 1, "the shell is not called for a gone path");

  assert.deepEqual(await service.reveal("relative/file"), { missing: false, ok: false, reason: "invalid" });
  assert.deepEqual(await service.reveal(join(root, "not-selected.txt")),
    { missing: true, ok: false, reason: "missing" });
  const unselected = join(root, "unselected.txt");
  writeFileSync(unselected, "x", "utf8");
  assert.deepEqual(await service.reveal(unselected), { missing: false, ok: false, reason: "not-authorized" });
});

test("the selection registry survives a restart so stored references can still be revealed", async (t) => {
  const root = makeRoot(t);
  const folder = join(root, "chosen");
  mkdirSync(folder);
  const file = join(folder, "file.txt");
  writeFileSync(file, "x", "utf8");
  const registry = join(root, "userdata");
  const first = serviceFor(registry, fakeDialog([{ canceled: false, filePaths: [folder] }]).dialog, []);
  assert.equal((await first.pickFolder()).canceled, false);

  const revealed: string[] = [];
  const second = serviceFor(registry, fakeDialog([]).dialog, revealed);
  assert.deepEqual(await second.reveal(file), { missing: false, ok: true });
  assert.deepEqual(revealed, [realpathSync.native(file)]);
});

test("main registers the narrowed local-context channels and preload exposes them without fs", () => {
  const main = readFileSync(resolve("src/main.ts"), "utf8");
  for (const channel of [
    "sd-shell:local-context-pick-files",
    "sd-shell:local-context-pick-folder",
    "sd-shell:local-context-list-folder",
    "sd-shell:local-context-reveal",
  ]) {
    assert.match(main, new RegExp(`ipcMain\\.handle\\("${channel}"`), `${channel} is registered in main`);
  }
  assert.match(main, /dialog\.showOpenDialog/);
  const preload = readFileSync(resolve("src/preload.ts"), "utf8");
  assert.match(preload, /const localContext = \{/);
  for (const method of ["pickFiles", "pickFolder", "listFolder", "reveal"]) {
    assert.match(preload, new RegExp(`${method}:`), `${method} is exposed by preload`);
  }
  assert.match(preload.replace(/\r\n/g, "\n"), /localContext,\n/);
  assert.doesNotMatch(preload, /node:fs|from "fs"/);
});

test("a folder with more than 500 files lists the first 500 and marks the result truncated", async (t) => {
  const root = makeRoot(t);
  const folder = join(root, "large");
  mkdirSync(folder);
  for (let index = 0; index < MAX_LOCAL_CONTEXT_FOLDER_ENTRIES + 2; index += 1) {
    writeFileSync(join(folder, `file-${String(index).padStart(4, "0")}.txt`), "x", "utf8");
  }
  const { dialog } = fakeDialog([{ canceled: false, filePaths: [folder] }]);
  const service = serviceFor(join(root, "userdata"), dialog, []);
  await service.pickFolder();
  const listed = await service.listFolder(realpathSync.native(folder));
  assert.equal(listed.ok, true);
  assert.equal(listed.truncated, true);
  assert.equal(listed.entries?.length, MAX_LOCAL_CONTEXT_FOLDER_ENTRIES);
  assert.equal(listed.entries?.[0]?.name, "file-0000.txt");
  assert.equal(listed.entries?.at(-1)?.name, "file-0499.txt");
});

test("a selected folder keeps ..data.csv inside, while a symlink escaping the folder is refused", async (t) => {
  const root = makeRoot(t);
  const folder = join(root, "chosen");
  const outside = join(root, "outside");
  mkdirSync(folder);
  mkdirSync(outside);
  const siblingish = join(folder, "..data.csv");
  const secret = join(outside, "secret.txt");
  writeFileSync(siblingish, "inside", "utf8");
  writeFileSync(secret, "outside", "utf8");
  let symlinkCreated = true;
  try {
    symlinkSync(secret, join(folder, "escape.txt"), "file");
  } catch (error) {
    if (process.platform !== "win32") throw error;
    symlinkCreated = false;
  }
  const { dialog } = fakeDialog([{ canceled: false, filePaths: [folder] }]);
  const revealed: string[] = [];
  const service = serviceFor(join(root, "userdata"), dialog, revealed);
  await service.pickFolder();

  const listed = await service.listFolder(realpathSync.native(folder));
  assert.equal(listed.ok, true);
  const names = listed.entries?.map((entry) => entry.name) ?? [];
  assert.ok(names.includes("..data.csv"), "a file whose name starts with .. is still inside the selected folder");
  assert.equal(names.includes("escape.txt"), false, "a symlink is not listed or followed out of the folder");
  assert.deepEqual(await service.reveal(siblingish), { missing: false, ok: true });
  assert.deepEqual(revealed, [realpathSync.native(siblingish)]);
  if (symlinkCreated) {
    assert.deepEqual(await service.reveal(join(folder, "escape.txt")),
      { missing: false, ok: false, reason: "not-authorized" });
    assert.equal(revealed.length, 1, "the escaping symlink never reaches the file manager");
  }
});
