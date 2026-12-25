// Isolated synthetic catalog and empty workspace. No server or live session.
import { createTest } from "../../../test/support/tagged/compat.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { sha256 } from "@sciencediscovery/research-package";
import { createContinuationOperations } from "./research-continuations.js";
import type { SessionStore } from "./store.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
type Kind = "copy" | "branch";
type Scenario = "warm" | "cold" | "incomplete" | "catalog-error";

async function exercise(kind: Kind, scenario: Scenario) {
  const root = await fs.mkdtemp(resolve(tmpdir(), "missing-receipt-"));
  try {
    const workspace = resolve(root, "empty");
    await fs.mkdir(workspace);
    const bytes = Buffer.from("empty fixture");
    await fs.writeFile(resolve(root, "empty.archive"), bytes);
    const source = { projectId: "p", id: "source", ...(kind === "copy" ? { researchSnapshot: {
      role: "imported_snapshot", operationId: "import", state: "ready", continuationAvailable: true,
      storagePath: "empty.archive", snapshotChecksum: sha256(bytes),
    } } : {}) };
    const request = "missing-receipt-0001";
    const catalog = resolve(root, "catalog.json");
    type Row = { projectId: string; id: string; researchSnapshot: { role: string; operationId: string; state: string; sessionIds: string[] } };
    await fs.writeFile(catalog, "[]");
    let restores = 0, prepares = 0, catalogError = false;
    const notices: string[] = [];
    async function open() {
      const rows = JSON.parse(await fs.readFile(catalog, "utf8")) as Row[];
      const store = {
        dataDir: root, listProjects: () => [{ id: "p" }], researchSessions: () => [source, ...rows],
        getSession: (key: string) => key === source.id ? source : rows.find(r => r.id === key),
        researchOperationSessions: (key: string) => {
          if (catalogError) throw Object.assign(new Error("private synthetic path"), { code: "ENOENT" });
          return rows.filter(row => row.researchSnapshot.operationId === key);
        },
        listSessionRuns: () => [], listSubagents: () => [], listRemoteJobs: () => [],
        shellExecutions: { snapshot: () => [] }, workspacePath: () => workspace,
        snapshotWorkspaceFileRevisions: () => new Map(), reconcileWorkspaceFiles: () => new Map(),
        readMessages: () => [{ id: "msg", role: "assistant", content: "hello" }],
      } as unknown as SessionStore;
      return createContinuationOperations({
        store, memoryGraphClient: {} as never, onRestored: id => { notices.push(id); },
      }, async (_project, _session, _bytes, options) => {
        const entry = "created-" + ++restores;
        rows.push({ projectId: "p", id: entry, researchSnapshot: {
          role: "research_copy", operationId: options.operationId, state: "ready", sessionIds: [entry],
        } });
        await fs.writeFile(catalog, JSON.stringify(rows));
        return { importedSessionIds: [entry], sessionMapping: { source: entry } };
      }, async () => { prepares++; return bytes; });
    }
    let ops = await open();
    const start = (key = request) => kind === "copy"
      ? ops.startContinuation(source.id, key) : ops.startConversationBranch(source.id, "msg", key);
    const first = await start();
    const file = resolve(root, "research-continuations", first.id + ".json");
    async function waitTerminal(path: string) {
      for (let i = 0; i < 300; i++) {
        const data = await fs.readFile(path, "utf8");
        if (JSON.parse(data).state === "ready") { await delay(1); return data; }
        await delay(5);
      }
      throw new Error("Terminal receipt not committed");
    }
    const original = await waitTerminal(file);
    assert.equal(JSON.parse(original).entrySessionId, "created-1");
    assert.deepEqual(notices, ["created-1"]);
    await fs.rename(file, file + ".offline");
    if (scenario === "incomplete") {
      const rows = JSON.parse(await fs.readFile(catalog, "utf8")) as Row[];
      rows[0]!.researchSnapshot.state = "failed";
      await fs.writeFile(catalog, JSON.stringify(rows));
    }
    if (scenario !== "warm") {
      ops = await open();
      await ops.recoverContinuations();
    }
    const before = await fs.readFile(catalog, "utf8");
    const beforePrepare = prepares;
    await assert.rejects(ops.getContinuation("different-source", first.id), { statusCode: 404 });
    catalogError = scenario === "catalog-error";
    const replay = await Promise.allSettled([start(), start(), start()]);
    if (replay.some(r => r.status === "fulfilled")) await waitTerminal(file);
    const observed = {
      restores, prepares: prepares - beforePrepare, notices, catalogUnchanged: await fs.readFile(catalog, "utf8") === before,
      receiptExists: await fs.stat(file).then(() => true, (e: NodeJS.ErrnoException) => e.code !== "ENOENT"),
      results: replay.map(r => r.status === "fulfilled" ? r.value.state : [r.reason.statusCode, r.reason.code, r.reason.message]),
    };
    assert.deepEqual(observed, { restores: 1, prepares: 0, notices: ["created-1"], catalogUnchanged: true,
      receiptExists: false, results: Array(3).fill([503, undefined, "Continuation receipt could not be read"]) });
    catalogError = false;
    if (scenario === "incomplete") return;
    await fs.rename(file + ".offline", file);
    assert.deepEqual(await start(), JSON.parse(original));
    assert.equal(restores, 1);
    const newRequest = await start("different-request-0002");
    assert.notEqual(newRequest.id, first.id);
    await waitTerminal(resolve(root, "research-continuations", newRequest.id + ".json"));
    assert.equal(restores, 2);
    assert.deepEqual(notices, ["created-1", "created-2"]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}

for (const kind of ["copy", "branch"] as const) {
  for (const scenario of ["warm", "cold", "incomplete", "catalog-error"] as const) {
    test(kind + " protects a missing operation receipt (" + scenario + ")", () => exercise(kind, scenario));
  }
}
