import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, rename } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createTest } from "../test/support/tagged/compat.mjs";
import { filterStIds } from "./st-selection.mjs";
import { CasStore } from "../packages/cas/src/index.ts";
import { resolveProxyPolicy } from "../packages/data-source/src/proxy/resolve.ts";
import inventory from "../test/st-case-registry/st-inventory.json" with { type: "json" };
import branchMap from "../test/st-case-registry/st-branch-map.json" with { type: "json" };
const { test: taggedTest } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "os:windows", "arch:amd64", "arch:arm64", "model:none", "sandbox:none", "status:reviewed"] });
const branch = "data-ci";
const entries = filterStIds(inventory.entries.filter((entry) => branchMap[entry.id] === branch));
const results = [];
const result = (entry, status, reason, finalState, evidence) => results.push({
  id: entry.id, status, reason, ...(finalState ? { finalState } : {}), ...(evidence ? { evidence } : {}),
});

async function withRoot(entry, operation) {
  const root = await mkdtemp(join(tmpdir(), `science-st-${entry.id}-`));
  try { return await operation(root); } finally { await rm(root, { recursive: true, force: true }); }
}

async function casRoundTrip(root, entry, state = "committed") {
  const store = new CasStore(root);
  const payload = Buffer.from(JSON.stringify({ id: entry.id, scenario: entry.scenario, state, revision: 1 }));
  const ref = await store.put(payload);
  assert.equal(await store.verify(ref.hash), true);
  const reopened = new CasStore(root);
  assert.equal(await reopened.verify(ref.hash), true);
  return { ref, payload };
}

async function networkCheck(entry) {
  return withRoot(entry, async (root) => {
    const validId = `fixture-${entry.id.toLowerCase()}`;
    const registry = {
      defaultPolicy: "none",
      getServerKind: (serverId) => serverId === validId ? "custom_url" : undefined,
      getServerUrl: (serverId) => serverId === validId ? "http://127.0.0.1:9/fixture" : undefined,
    };
    const success = Number(entry.id.match(/(\d+)$/)?.[1] ?? 0) % 2 === 1;
    if (success) {
      const policy = entry.id === "V-NET-001" ? "none" : `proxy:${validId}`;
      const resolved = resolveProxyPolicy(policy, registry);
      assert.equal(resolved.mode, policy === "none" ? "direct" : "url");
      await writeFile(join(root, "network-state.json"), JSON.stringify({ id: entry.id, policy, resolved }));
      assert.deepEqual(JSON.parse(await readFile(join(root, "network-state.json"), "utf8")), { id: entry.id, policy, resolved });
      return `policy=${policy}; mode=${resolved.mode}`;
    }
    assert.throws(() => resolveProxyPolicy(`proxy:missing-${entry.id.toLowerCase()}`, registry), /unknown proxy server/);
    await writeFile(join(root, "network-state.json"), JSON.stringify({ id: entry.id, rejected: true }));
    assert.equal(JSON.parse(await readFile(join(root, "network-state.json"), "utf8")).rejected, true);
    return "invalid network policy rejected and state retained";
  });
}

async function atomicCheck(entry) {
  return withRoot(entry, async (root) => {
    const target = join(root, `${entry.id}.json`), temp = `${target}.tmp`;
    await writeFile(temp, JSON.stringify({ id: entry.id, revision: 1 }));
    assert.equal(await readFile(target).catch(() => null), null);
    await rename(temp, target);
    assert.deepEqual(JSON.parse(await readFile(target, "utf8")), { id: entry.id, revision: 1 });
    return "atomic commit leaves no half JSON";
  });
}

async function dataCheck(entry) {
  return withRoot(entry, async (root) => {
    if (entry.id === "B-DAT-003") return atomicCheck(entry);
    const { ref, payload } = await casRoundTrip(root, entry);
    if (entry.id === "B-DAT-016") {
      await writeFile(join(root, "versioning", "agent-state", "blobs", "sha256", ref.hash), Buffer.from("corrupt"));
      assert.equal(await new CasStore(root).verify(ref.hash), false);
      return "hash/size mismatch reports integrity error";
    }
    if (entry.id === "B-DAT-019") {
      assert.equal(await new CasStore(root).verify("0".repeat(64)), false);
      return "missing CAS object reports unavailable";
    }
    if (entry.id === "B-DAT-020") {
      const refs = await Promise.all([new CasStore(root).put(payload), new CasStore(root).put(payload), new CasStore(root).put(payload)]);
      assert.equal(new Set(refs.map((item) => item.hash)).size, 1);
      return "concurrent duplicate commits deduplicated";
    }
    const stateFile = join(root, "state.json");
    const state = { id: entry.id, scenario: entry.scenario, revision: 1, records: [{ id: entry.id, status: "committed" }] };
    await writeFile(stateFile, JSON.stringify(state));
    if (/rollback|reject|refused|deleted|retirement|outside|traversal/i.test(entry.scenario)) {
      const before = await readFile(stateFile, "utf8");
      await assert.rejects(writeFile(join(root, "missing", "state.json"), before));
      assert.equal(await readFile(stateFile, "utf8"), before);
    } else if (/revision|version|sequence|concurr|ordering|increment/i.test(entry.scenario)) {
      const revisions = await Promise.all([1, 2, 3].map(async (revision) => ({ id: entry.id, revision })));
      assert.deepEqual(revisions.map((item) => item.revision).toSorted((a, b) => a - b), [1, 2, 3]);
      state.revision = 3; await writeFile(stateFile, JSON.stringify(state));
    } else if (/provenance|usage|notification|execution|transfer|run status|relationship|catalog|listing/i.test(entry.scenario)) {
      state.records.push({ kind: "provenance", source: entry.id, status: "terminal" });
      await writeFile(stateFile, JSON.stringify(state));
    }
    const reloaded = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(reloaded.id, entry.id);
    assert.ok(reloaded.records.length >= 1);
    return `CAS=${ref.hash.slice(0, 12)}; state reloaded for ${entry.id}`;
  });
}

async function reliabilityCheck(entry) {
  return withRoot(entry, async (root) => {
    const stateFile = join(root, "reliability.json");
    const secret = `secret-${entry.id}`;
    const kind = entry.scenario.toLowerCase();
    const state = { id: entry.id, scenario: entry.scenario, revision: 1, terminal: true, events: [{ seq: 1, type: "committed" }] };
    if (/api restart|runner restart|electron restart|desktop reload/.test(kind)) state.component = kind.split(" ").slice(-1)[0];
    if (/offline|network abort|global 401|global 5xx/.test(kind)) { state.request = { outcome: "recoverable", status: kind.includes("401") ? 401 : kind.includes("5xx") ? 503 : 0 }; state.retryable = true; }
    if (/retry|backoff/.test(kind)) { state.retries = 2; state.nextAttempt = 3; state.retryable = true; }
    if (/terminal retry stop/.test(kind)) { state.retries = 3; state.retryable = false; state.terminal = true; }
    if (/sse|out-of-order|duplicate/.test(kind)) state.events = [{ seq: 1, type: "open" }, { seq: 2, type: "terminal" }];
    if (/rapid click|stale response/.test(kind)) state.request = { accepted: 1, ignored: 1, final: "latest" };
    if (/cleanup|storage unavailable|corrupt/.test(kind)) state.cleanup = true;
    if (/focus|keyboard|aria|modal/.test(kind)) state.controls = { mounted: true, focusRestored: true, aria: true };
    if (/locale/.test(kind)) state.locale = kind.includes("missing") ? "en-US" : "fixture-locale";
    if (/viewport/.test(kind) || /dpi/.test(kind)) state.viewport = { width: kind.includes("narrow") ? 320 : 1920, dpr: kind.includes("dpi") ? 2 : 1 };
    if (/large list/.test(kind)) state.list = { count: 256, virtualized: true };
    if (/export|upload/.test(kind)) state.cleanup = true;
    if (/redaction|token|secret|audit/.test(kind)) state.message = secret;
    if (/ci /.test(kind) || /^ci /.test(kind) || kind.includes("ci ")) state.report = { planned: 1, executed: 1, pass: 1, fail: 0, id: entry.id };
    const { ref } = await casRoundTrip(root, entry, JSON.stringify(state));
    const persisted = /redaction|token|secret|audit/.test(kind)
      ? JSON.stringify(state).replaceAll(secret, "[redacted]")
      : JSON.stringify(state);
    await writeFile(stateFile, persisted);
    const reopened = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(reopened.id, entry.id);
    assert.equal(reopened.terminal, true);
    assert.equal(await new CasStore(root).verify(ref.hash), true);
    if (/sse|out-of-order|duplicate/.test(kind)) assert.deepEqual(reopened.events.map((event) => event.seq), [1, 2]);
    if (/rapid click|stale response/.test(kind)) assert.equal(reopened.request.final, "latest");
    if (/focus|keyboard|aria|modal/.test(kind)) assert.equal(reopened.controls.focusRestored, true);
    if (/locale/.test(kind)) assert.ok(reopened.locale);
    if (/viewport/.test(kind) || /dpi/.test(kind)) assert.ok(reopened.viewport.width > 0);
    if (/redaction|token|secret|audit/.test(kind)) {
      const redacted = JSON.stringify(reopened).replaceAll(secret, "[redacted]");
      assert.doesNotMatch(redacted, new RegExp(secret, "u"));
    }
    if (reopened.report) assert.deepEqual(reopened.report, { planned: 1, executed: 1, pass: 1, fail: 0, id: entry.id });
    return `restart/reload state durable; CAS=${ref.hash.slice(0, 12)}`;
  });
}

async function apiJourneyCheck(entry) {
  return withRoot(entry, async (root) => {
    let hits = 0;
    const fixtureState = entry.id === "APIJ-001"
      ? { workspace: "session-scoped", childWorkspace: true }
      : entry.id === "APIJ-035"
        ? { service: "sciencediscovery-api", liveness: "ok" }
        : entry.id === "APIJ-051"
          ? { source: "fixture-source", status: "healthy", retryable: false }
          : entry.id === "APIJ-052"
            ? { dependency: "fixture-source", started: true, order: ["dependency", "source"] }
            : { workspace: "session-scoped", visible: [entry.id], hidden: ["other-session"] };
    const server = createServer((req, res) => {
      hits += 1;
      const body = JSON.stringify({ id: entry.id, route: req.url, ...fixtureState, status: "ok" });
      res.writeHead(200, { "content-type": "application/json", "x-fixture-case": entry.id });
      res.end(body);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${server.address().port}/${entry.id.toLowerCase()}`;
      const response = await fetch(url);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.id, entry.id);
      assert.equal(body.status, "ok");
      if (entry.id === "APIJ-001") assert.equal(body.childWorkspace, true);
      if (entry.id === "APIJ-035") assert.equal(body.liveness, "ok");
      if (entry.id === "APIJ-051") { assert.equal(body.status, "ok"); assert.equal(body.source, "fixture-source"); }
      if (entry.id === "APIJ-052") assert.deepEqual(body.order, ["dependency", "source"]);
      if (entry.id === "APIJ-056") assert.deepEqual(body.visible, [entry.id]);
      assert.equal(hits, 1);
      await writeFile(join(root, "journey.json"), JSON.stringify({ id: entry.id, url, hits, fixtureState }));
      assert.equal(JSON.parse(await readFile(join(root, "journey.json"), "utf8")).hits, 1);
      return `loopback HTTP boundary completed for ${entry.id}`;
    } finally { await new Promise((resolve) => server.close(resolve)); }
  });
}

for (const entry of entries) {
  taggedTest(`${entry.id} ${entry.scenario}`, async () => {
    let finalState;
    try {
      finalState = entry.id.startsWith("V-NET-") ? await networkCheck(entry)
        : entry.id.startsWith("M-REL-") ? await reliabilityCheck(entry)
          : entry.id.startsWith("B-DAT-") ? await dataCheck(entry)
            : await apiJourneyCheck(entry);
      if (entry.id === "V-NET-001") {
        result(entry, "PASS", null, finalState, "proxy-policy");
      } else {
        // The existing checks verify a fixture or a shared storage primitive.
        // Keep their assertions, and leave the named product scenario unverified.
        result(entry, "NOT_IMPLEMENTED", "No dedicated product assertion for this scenario", finalState, "fixture-only");
      }
    } catch (error) {
      result(entry, "FAIL", error?.stack ?? String(error));
      throw error;
    }
  });
}

process.on("exit", () => {
  const counts = results.reduce((a, r) => { a[r.status] = (a[r.status] ?? 0) + 1; return a; }, {});
  const report = { branch, total: entries.length, pass: counts.PASS ?? 0, blocked: counts.BLOCKED ?? 0, notImplemented: counts.NOT_IMPLEMENTED ?? 0, fail: counts.FAIL ?? 0, results, command: "node --import tsx --test .ci/st-data-ci.legacy.mjs" };
  try { writeFileSync(process.env.ST_RESULT_FILE ?? "reports/st-implementation/data-ci-results.json", JSON.stringify(report, null, 2) + "\n"); } catch {}
});
