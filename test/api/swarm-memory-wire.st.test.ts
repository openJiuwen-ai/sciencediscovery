// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import type { TestContext } from "node:test";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { MemoryGraphHit, ScientificArtifact, ScientificArtifactVersion, SessionRun } from "../../packages/schema/src/index.js";
import { runnerProcess, runnerToken } from "../helpers/runner-process.js";
import { createTest } from "../support/tagged/compat.mjs";
import { waitFor } from "../../services/api/src/native-artifact.fixture.js";
import { cleanupTempDir } from "../../services/api/src/testing/temp-dir.js";
import { modelToolText } from "../helpers/swarm-model-result.fixture.js";
import { swarmArtifactFixture, verifySwarmRuntime } from "./swarm-runtime.fixture.js";

const { test, before } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "swarm:required", "status:external", "fixture:sdk"],
});
before(verifySwarmRuntime);

const repo = fileURLToPath(new URL("../../", import.meta.url));
const execute = promisify(execFile);
const token = "owned-memory-swarm-token";
type Node = { id: string; labels: string[]; properties: Record<string, unknown> };
type Edge = { source: string; target: string; type: string };
type Snapshot = { nodes: Node[]; edges: Edge[] };

async function memoryFixture(t: TestContext) {
  const python = process.env.SCIENCE_ST_MEMORY_PYTHON ?? resolve(repo, "services/memory-graph/.venv/bin/python");
  if (!process.env.SCIENCE_ST_MEMORY_PYTHON) {
    await execute("uv", ["sync", "--project", "services/memory-graph", "--locked"], {
      cwd: repo, env: { ...process.env, UV_PROJECT_ENVIRONMENT: resolve(repo, "services/memory-graph/.venv") }, timeout: 180_000,
    });
  }
  const directory = await mkdtemp(resolve(tmpdir(), "owned-swarm-memory-"));
  const processLogs: string[] = [];
  const child = spawn(python, ["-m", "uvicorn", "sciencediscovery_memory_graph.server:app", "--host", "127.0.0.1", "--port", "0"], {
    cwd: repo, env: { ...process.env, PYTHONPATH: resolve(repo, "services/memory-graph/src"),
      SCIENCE_AGENT_MEMORY_GRAPH_DATA_DIR: directory, SCIENCE_AGENT_MEMORY_GRAPH_BACKEND: "local",
      SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN: token }, stdio: ["ignore", "pipe", "pipe"],
  });
  let failure: Error | undefined;
  child.on("error", error => { failure = error; });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => processLogs.push(String(chunk)));
  t.after(async () => {
    try {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const closed = new Promise<void>(done => child.once("exit", () => done()));
        child.kill("SIGTERM");
        const force = setTimeout(() => child.kill("SIGKILL"), 5_000);
        try { await closed; } finally { clearTimeout(force); }
      }
    } finally {
      await cleanupTempDir(directory, { label: "swarm-memory-wire dataDir" });
    }
  });
  const url = await waitFor(async () => {
    if (failure) throw failure;
    const log = processLogs.join("");
    assert.equal(child.exitCode, null, log);
    return /Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/u.exec(log)?.[1];
  }, Boolean, 30_000);
  assert.ok(url);
  const snapshot = async (...sessions: string[]) => {
    const response = await fetch(`${url}/internal/research-package/export`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ session_ids: sessions }), signal: AbortSignal.timeout(15_000),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as Snapshot;
  };
  return { url, snapshot };
}

async function setup(t: TestContext, generateReport = false) {
  const memory = await memoryFixture(t);
  const runner = generateReport ? await runnerProcess(t) : undefined;
  const f = await swarmArtifactFixture(t, { memoryGraph: { url: memory.url, internalToken: token, available: true },
    ...(runner ? { dataDir: runner.root, runnerUrl: runner.origin, runnerToken } : {}) });
  // The Runner owns the shared data directory. Stop the API before it removes it.
  runner?.beforeStop.push(f.api.stop);
  const settings = await f.api.json("/api/memory/settings", { enabled: true, backend: "local" });
  assert.equal(settings.status, 200, await settings.clone().text());
  if (runner) {
    const approval = await f.api.json(`/api/sessions/${f.sessionId}`, { approvalMode: "always_allow" }, "PATCH");
    assert.equal(approval.status, 200, await approval.clone().text());
  }
  const snapshot = (...sessions: string[]) => memory.snapshot(...(sessions.length ? sessions : [f.sessionId]));
  const source = async (name: string, text: string, session = f.sessionId) => {
    const body = new FormData();
    body.append("files", new Blob([text], { type: name.endsWith(".pdf") ? "application/pdf" : "text/csv" }), name);
    const uploaded = await f.api.request(`/api/sessions/${session}/workspace/upload`, { method: "POST", body });
    assert.equal(uploaded.status, 201, await uploaded.clone().text());
    const node = await waitFor(async () => (await snapshot(session)).nodes.find(row => row.labels.includes("SourceFile")
      && String(row.properties.file_id).endsWith(`:${name}`)), Boolean);
    assert.ok(node && typeof node.properties.file_id === "string", name);
    return node.properties.file_id;
  };
  const invoke = async (prompt: string, tools: Array<{ name: string; args: Record<string, unknown> }>, session = f.sessionId) => {
    const root = `/api/sessions/${session}/runs`;
    const serial = f.modelRequests.length;
    const calls = tools.map((tool, index) => ({ name: tool.name, arguments: tool.args, id: `graph-${serial}-${index}` }));
    f.planned.push(...calls);
    const enqueued = await f.api.json(root, { content: prompt }, "POST");
    assert.equal(enqueued.status, 201, await enqueued.clone().text());
    const { id } = await enqueued.json() as SessionRun;
    const settled = await waitFor(async () => await (await f.api.request(`${root}/${id}`)).json() as SessionRun,
      run => !["queued", "running", "blocked"].includes(run.status));
    assert.equal(settled.status, "completed", JSON.stringify(settled));
    assert.equal(f.planned.length, 0);
    const messages = f.modelRequests.at(-1)?.messages as Array<{ role: string; tool_call_id?: string; content: string }>;
    const results = await Promise.all(calls.map(async tool => {
      const result = messages.find(row => row.role === "tool" && row.tool_call_id === tool.id);
      assert.ok(result, `Missing returned tool receipt ${tool.id}`);
      return modelToolText(result.content);
    }));
    return { id, results: results.map((value, index) =>
      JSON.parse(calls[index]!.name === "run_shell" ? value.split("\n")[0]! : value) as Record<string, unknown>) };
  };
  return { ...f, source, invoke, snapshot, memoryUrl: memory.url };
}

const claim = (content: string, aliases: Record<string, string>) => ({ name: "declare_claim", args: {
  content, claim_type: "observation", confidence: "high", locator: "Owned calibration section",
  cites_evidence_aliases: {}, cites_artifact_aliases: {}, cites_source_file_aliases: aliases,
} });

const evidence = (content: string, sourceFile?: string, options: Record<string, unknown> = {}) => ({ name: "declare_evidence", args: {
  content, ...(sourceFile ? { source_file_id: sourceFile } : {}), locator: "Page 1, calibration reading",
  evidence_type: "measurement", confidence: "high", strength: "direct", ...options,
} });

function ownedPdf() {
  const contents = "BT /F1 12 Tf 20 80 Td (Instrument recorded 3.21 units.) Tj ET\n";
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 220 120] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${contents.length} >>\nstream\n${contents}endstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset.toString().padStart(10, "0") + " 00000 n \n";
  });
  return `${pdf}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

test("the actual Agent declares a dataset-backed claim and its support remains in the live graph after Control restart", async t => {
  const f = await setup(t);
  const source = await f.source("paired-values.csv", "reading,value\nleft,11\nright,11\n");
  const { results: [reply] } = await f.invoke("Declare the supported paired reading observation.",
    [claim("The two paired readings both measured 11.", { sourcefile1: source })]);
  assert.equal(reply?.status, "ok", JSON.stringify(reply));
  assert.match(String(reply?.instruction), /\[sourcefile1\]/u);
  await f.api.stop(); await f.api.start();
  const graph = await f.snapshot();
  const statement = graph.nodes.find(row => row.labels.includes("Claim") && row.properties.content === "The two paired readings both measured 11.");
  const supporting = graph.nodes.find(row => row.properties.file_id === source);
  assert.ok(statement && supporting);
  assert.ok(graph.edges.some(edge => edge.type === "supports" && edge.source === supporting.id && edge.target === statement.id), JSON.stringify(graph.edges));
});

test("a mixed claim with a missing source returns a useful model error and leaves no partial durable claim", async t => {
  const f = await setup(t);
  const source = await f.source("spectrometer.csv", "line,power\n7,18\n");
  const { results: [bad] } = await f.invoke("Check the two proposed evidence links.", [claim("Tentative result", { sourcefile1: source, sourcefile2: "owned-missing" })]);
  assert.equal(bad?.status, "error", JSON.stringify(bad));
  assert.equal(bad?.code, "source_file_not_found");
  assert.ok((await f.snapshot()).nodes.every(row => !row.labels.includes("Claim")));
  const { results: [corrected] } = await f.invoke("Cite only the present source.", [claim("Only a verified source is cited.", { sourcefile1: source })]);
  assert.equal(corrected?.status, "ok", JSON.stringify(corrected));
  assert.deepEqual((await f.snapshot()).nodes.filter(row => row.labels.includes("Claim")).map(row => row.properties.content), ["Only a verified source is cited."]);
});

test("same-session tool search can match one present term without matching a sibling workspace's filename", async t => {
  const f = await setup(t);
  await f.source("owned-rubidium-spectrum.csv", "spectrum,value\n1,12\n");
  const sibling = await f.api.json(`/api/projects/${f.project.id}/sessions`, { title: "Independent spectrum" }, "POST");
  assert.equal(sibling.status, 201);
  const other = await sibling.json() as { id: string };
  const body = new FormData(); body.append("files", new Blob(["unshared dataset\n"], { type: "text/csv" }), "sibling-only-caesium.csv");
  assert.equal((await f.api.request(`/api/sessions/${other.id}/workspace/upload`, { method: "POST", body })).status, 201);
  await waitFor(async () => (await f.snapshot(other.id)).nodes.some(row => JSON.stringify(row.properties).includes("sibling-only-caesium")), Boolean);
  const { results: [model] } = await f.invoke("Check which measurements belong to this session.",
    [{ name: "query_graph", args: { query: "rubidium caesium" } }]);
  assert.match(JSON.stringify(model), /owned-rubidium-spectrum\.csv/u);
  assert.doesNotMatch(JSON.stringify(model), /sibling-only-caesium/u);
});

test("the actual PDF upload and Agent evidence tool produce one durable extraction linked to the source", async t => {
  const f = await setup(t);
  const source = await f.source("instrument.pdf", ownedPdf());
  const { results: [reply] } = await f.invoke("Record the reading from the uploaded instrument document.",
    [evidence("The instrument recorded 3.21 units.", source)]);
  assert.equal(reply?.status, "ok", JSON.stringify(reply));
  const graph = await f.snapshot();
  const row = graph.nodes.find(node => node.labels.includes("Evidence"));
  const paper = graph.nodes.find(node => node.properties.file_id === source);
  assert.ok(row && paper);
  assert.equal(row.properties.content, "The instrument recorded 3.21 units.");
  assert.ok(graph.edges.some(edge => edge.type === "extracts" && edge.source === paper.id && edge.target === row.id));
});

test("a CSV upload receives the explicit evidence-format refusal and the existing data remains queryable", async t => {
  const f = await setup(t);
  const source = await f.source("owned-flowmeter.csv", "flow,units\n3,liters\n");
  const { results: [reply] } = await f.invoke("Check if this record is a supported Evidence source.",
    [evidence("Owned data record", source)]);
  assert.equal(reply?.code, "source_file_not_pdf");
  assert.ok((await f.snapshot()).nodes.every(row => !row.labels.includes("Evidence")));
  const correct = await f.invoke("Cite the measurements as an uploaded dataset.", [claim("Owned measurements remain available after the refusal.", { sourcefile1: source })]);
  assert.equal(correct.results[0]?.status, "ok");
});

test("the Agent receives an ambiguous-source error before writing any Evidence with competing locators", async t => {
  const f = await setup(t);
  const source = await f.source("two-sources.pdf", ownedPdf());
  const { results: [reply] } = await f.invoke("Check an evidence request with competing source references.",
    [evidence("One measurement, two requested sources", source, { source_paper_link: "https://example.test/calibration/one" })]);
  assert.equal(reply?.code, "ambiguous_source");
  assert.ok((await f.snapshot()).nodes.every(row => !row.labels.includes("Evidence")));
});

test("a Runner-generated report keeps its graph citation and links the matching Claim to the published version", async t => {
  const f = await setup(t, true);
  const source = await f.source("owned-calibration-table.csv", "mass,name\n17,unit\n");
  const document = "completed-report.md";
  const result = await f.invoke("Link the calibrated table to the report generated by the sandbox and publish its version.", [
    { name: "run_shell", args: { command: "printf '# Calibration\\nThe reference mass is 17 [sourcefile1].\\n' > completed-report.md" } },
    claim("The reference mass is 17.", { sourcefile1: source }),
    { name: "declare_artifact", args: { path: document, name: "owned-provenance-report.md", force_new_version: true } },
  ]);
  assert.equal(result.results[0]?.state, "completed");
  assert.equal(result.results[1]?.status, "ok");
  const artifactResponse = await f.api.request(`/api/sessions/${f.sessionId}/artifacts`);
  const artifact = (await artifactResponse.json() as ScientificArtifact[]).find(row => row.logicalName === "owned-provenance-report.md");
  assert.ok(artifact);
  const versionResponse = await f.api.request(`/api/sessions/${f.sessionId}/artifacts/${artifact.id}/versions`);
  const version = (await versionResponse.json() as ScientificArtifactVersion[]).at(-1);
  assert.ok(version);
  assert.ok(version.references?.some(row => row.label === "sourcefile1" && row.id === source), JSON.stringify(version));
  const graph = await waitFor(() => f.snapshot(), current => current.edges.some(edge => edge.type === "stated_in"));
  const statement = graph.nodes.find(row => row.labels.includes("Claim") && row.properties.content === "The reference mass is 17.");
  const published = graph.nodes.find(row => row.labels.includes("Artifact") && row.properties.artifact_id === artifact.id
    && row.properties.version === version.version);
  assert.ok(statement && published);
  assert.ok(graph.edges.some(edge => edge.type === "stated_in" && edge.source === statement.id && edge.target === published.id), JSON.stringify(graph.edges));
});

test("a PDF can support an Agent claim only through its extracted Evidence and the complete graph chain survives restart", async t => {
  const f = await setup(t);
  const file = await f.source("calibration-report.pdf", ownedPdf());
  const text = "The instrument recorded 3.21 units.";
  const wrong = await f.invoke("Check whether a document can directly back this calibration.", [claim(text, { sourcefile1: file })]);
  assert.equal(wrong.results[0]?.code, "source_file_is_pdf");
  assert.ok((await f.snapshot()).nodes.every(node => !node.labels.includes("Claim")));
  const extracted = await f.invoke("Extract the reading from the specific document page.", [evidence(text, file)]);
  const evidenceId = extracted.results[0]?.evidenceId;
  assert.equal(typeof evidenceId, "string", JSON.stringify(extracted.results));
  const wanted = claim(text, {});
  const linked = await f.invoke("Cite the extracted reading rather than the entire document.", [{
    ...wanted, args: { ...wanted.args, cites_evidence_aliases: { evidence1: evidenceId } },
  }]);
  assert.equal(linked.results[0]?.status, "ok", JSON.stringify(linked.results));
  assert.match(String(linked.results[0]?.instruction), /\[evidence1\]/u);
  await f.api.stop();
  await f.api.start();
  const graph = await f.snapshot();
  const pdf = graph.nodes.find(node => node.properties.file_id === file);
  const fact = graph.nodes.find(node => node.properties.evidence_id === evidenceId);
  const statement = graph.nodes.find(node => node.labels.includes("Claim") && node.properties.content === text);
  assert.ok(pdf && fact && statement);
  assert.ok(graph.edges.some(edge => edge.type === "extracts" && edge.source === pdf.id && edge.target === fact.id));
  assert.ok(graph.edges.some(edge => edge.type === "supports" && edge.source === fact.id && edge.target === statement.id));
  assert.ok(graph.edges.every(edge => edge.type !== "supports" || edge.source !== pdf.id || edge.target !== statement.id));
});

test("two reference aliases for one evidence in an Agent claim preserve both chips and a single durable support edge", async t => {
  const f = await setup(t);
  const source = await f.source("paired-source.pdf", ownedPdf());
  const extracted = await f.invoke("Record the source evidence for the paired cross-reference.",
    [evidence("The paired calibration reading is 3.21 units.", source)]);
  const evidenceId = extracted.results[0]?.evidenceId;
  assert.equal(typeof evidenceId, "string");
  const text = "Both report references refer to the same test result.";
  const wanted = claim(text, {});
  const linked = await f.invoke("Bind two report labels to the same supporting measurement.", [{
    ...wanted, args: { ...wanted.args, cites_evidence_aliases: { evidence1: evidenceId, evidence2: evidenceId } },
  }]);
  assert.equal(linked.results[0]?.status, "ok", JSON.stringify(linked.results));
  const chips = linked.results[0]?.chipMap as Record<string, unknown>;
  assert.deepEqual(chips, {
    evidence1: { id: evidenceId, kind: "evidence", label: "evidence1", sessionId: f.sessionId },
    evidence2: { id: evidenceId, kind: "evidence", label: "evidence2", sessionId: f.sessionId },
  });
  const graph = await f.snapshot();
  const evidenceNode = graph.nodes.find(node => node.properties.evidence_id === evidenceId);
  const claimNode = graph.nodes.find(node => node.labels.includes("Claim") && node.properties.content === text);
  assert.ok(evidenceNode && claimNode);
  assert.equal(graph.edges.filter(edge => edge.type === "supports" && edge.source === evidenceNode.id && edge.target === claimNode.id).length, 1);
});

test("a claim without any citation gives the actual Agent a correction and leaves its existing source intact", async t => {
  const f = await setup(t);
  const source = await f.source("owned-comparison.csv", "sample,weight\nA,12\n");
  const check = await f.invoke("Validate whether a claim without references can be saved.", [claim("Unsupported measurement.", {})]);
  assert.equal(check.results[0]?.code, "no_cites_target", JSON.stringify(check.results));
  assert.match(String(check.results[0]?.instruction), /cites_source_file_aliases/u);
  const graph = await f.snapshot();
  assert.ok(graph.nodes.some(node => node.properties.file_id === source));
  assert.ok(graph.nodes.every(node => !node.labels.includes("Claim")));
  assert.ok(graph.edges.every(edge => edge.type !== "supports"));
});

test("evidence with no source reaches the model as an explicit refusal and the corrected extraction uses the same uploaded PDF", async t => {
  const f = await setup(t);
  const source = await f.source("owned-instrument-note.pdf", ownedPdf());
  const text = "The instrument measured 3.21 units.";
  const missing = await f.invoke("Test the extraction without identifying the document.", [evidence(text)]);
  assert.equal(missing.results[0]?.code, "no_source", JSON.stringify(missing.results));
  assert.match(String(missing.results[0]?.instruction), /source_file_id/u);
  assert.ok((await f.snapshot()).nodes.every(node => !node.labels.includes("Evidence")));
  const recovered = await f.invoke("Run the extraction with the actual PDF identifier.", [evidence(text, source)]);
  assert.equal(recovered.results[0]?.status, "ok", JSON.stringify(recovered.results));
  assert.deepEqual((await f.snapshot()).nodes.filter(node => node.labels.includes("Evidence")).map(node => node.properties.content), [text]);
});

test("the actual Agent graph search ranks a later record matching two terms above an earlier single-term file", async t => {
  const f = await setup(t);
  const singleTerm = await f.source("rubidium-reading.csv", "row,reading\n1,8\n");
  const twoTerms = await f.source("rubidium-neon-reading.csv", "row,reading\n1,9\n");
  const result = await f.invoke("Rank the indexed readings using the proposed two material terms.",
    [{ name: "query_graph", args: { query: "rubidium neon" } }]);
  const hits = result.results[0]?.hits as MemoryGraphHit[];
  assert.ok(Array.isArray(hits));
  // Each upload is mirrored as a SourceFile and as its Artifact version, so the
  // graph returns both; count the input files this case is about.
  assert.deepEqual(hits.filter(hit => hit.label === "SourceFile").map(hit => hit.id), [twoTerms, singleTerm]);
});

type MemoryFixture = Awaited<ReturnType<typeof setup>>;

async function publishVersion(f: MemoryFixture, name: string, text: string, previous?: { id: string; version: string }) {
  const path = `${name}.md`;
  const quoted = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const called = await f.invoke("Generate and publish the separately recorded instrument evidence.", [
    { name: "run_shell", args: { command: `printf '%s' ${quoted(text)} > ${quoted(path)}` } },
    { name: "declare_artifact", args: {
      path, ...(previous ? { artifact_id: previous.id, base_version_id: previous.version } : { name }),
    } },
  ]);
  assert.equal(called.results[0]?.state, "completed");
  const receipt = called.results[1];
  const { artifact_id: id, version_id: version, version: number } = receipt ?? {};
  assert.ok(typeof id === "string" && typeof version === "string" && typeof number === "number", JSON.stringify(receipt));
  await waitFor(async () => getArtifactNode(await f.snapshot(), id, number), Boolean);
  return { id, version, number };
}

function getArtifactNode(graph: Snapshot, id: string, version: number) {
  return graph.nodes.find(node => node.labels.includes("Artifact") && node.properties.artifact_id === id && node.properties.version === version);
}

const citeArtifact = (text: string, artifact: string) => {
  const request = claim(text, {});
  return { ...request, args: { ...request.args, cites_artifact_aliases: { artifact1: artifact } } };
};

async function supportVersions(f: MemoryFixture, content: string) {
  const graph = await f.snapshot();
  const statement = graph.nodes.find(node => node.labels.includes("Claim") && node.properties.content === content);
  assert.ok(statement, content);
  const targets = graph.edges.filter(edge => edge.type === "supports" && edge.target === statement.id).map(edge => edge.source);
  return graph.nodes.filter(node => node.labels.includes("Artifact") && targets.includes(node.id)).map(node => node.properties.version);
}

test("a Swarm claim cites an explicit older Artifact version even after a newer graph node has landed", async t => {
  const f = await setup(t, true);
  const first = await publishVersion(f, "bench-record", "# Bench record\nOriginal observed value: 17.\n");
  const second = await publishVersion(f, "updated-bench-record", "# Bench record\nCorrected observed value: 23.\n", first);
  const content = "The original laboratory record reported 17.";
  const { results: [receipt] } = await f.invoke("Cite the first artifact version as the historical record.", [citeArtifact(content, `${first.id}#v1`)]);
  assert.equal(second.id, first.id);
  assert.equal(second.number, 2);
  assert.equal(receipt?.status, "ok", JSON.stringify(receipt));
  assert.deepEqual(receipt?.chipMap, { artifact1: { kind: "artifact", id: first.id, label: "artifact1", version: 1 } });
  assert.deepEqual(await supportVersions(f, content), [1]);
});

test("a bare Artifact citation pins the latest version at Swarm claim time and remains there after a third publication", async t => {
  const f = await setup(t, true);
  const first = await publishVersion(f, "equipment-log", "# Check\nReference 17.\n");
  const second = await publishVersion(f, "equipment-log-update", "# Check\nReference 23.\n", first);
  const content = "The reference at review time was 23.";
  const { results: [receipt] } = await f.invoke("Cite the current version of the equipment record.", [citeArtifact(content, first.id)]);
  assert.equal(receipt?.status, "ok", JSON.stringify(receipt));
  assert.deepEqual(receipt?.chipMap, { artifact1: { kind: "artifact", id: first.id, label: "artifact1", version: 2 } });
  const third = await publishVersion(f, "equipment-log-final", "# Check\nReference 28.\n", second);
  assert.equal(third.number, 3);
  await f.api.stop();
  await f.api.start();
  assert.deepEqual(await supportVersions(f, content), [2]);
});

test("an out-of-range Artifact revision cited by the Swarm model resolves to a real current revision", async t => {
  const f = await setup(t, true);
  const first = await publishVersion(f, "owned-calibration-sheet", "# Check\nReference 0.18.\n");
  const content = "The document current at review gave the reference 0.18.";
  const { results: [receipt] } = await f.invoke("Resolve the superseded artifact reference to the published calibration.", [citeArtifact(content, `${first.id}#v10`)]);
  assert.equal(receipt?.status, "ok", JSON.stringify(receipt));
  assert.deepEqual(receipt?.chipMap, { artifact1: { kind: "artifact", id: first.id, label: "artifact1", version: 1 } });
  assert.deepEqual(await supportVersions(f, content), [1]);
});

test("a sibling Swarm session can cite a shared project source and the graph chip records the owning session", async t => {
  const f = await setup(t);
  const source = await f.source("project-reference.csv", "sample,reference\npaired,12\n");
  const sibling = await f.api.json(`/api/projects/${f.project.id}/sessions`, { title: "Review shared calibration" }, "POST");
  assert.equal(sibling.status, 201, await sibling.clone().text());
  const other = await sibling.json() as { id: string };
  const text = "The project calibration reference is 12.";
  const { results: [receipt] } = await f.invoke("Support the review with the existing project dataset.", [claim(text, { sourcefile1: source })], other.id);
  assert.equal(receipt?.status, "ok", JSON.stringify(receipt));
  assert.deepEqual(receipt?.chipMap, { sourcefile1: { kind: "sourcefile", id: source, label: "sourcefile1", sessionId: f.sessionId } });
  const graph = await f.snapshot(f.sessionId, other.id);
  const sourceNode = graph.nodes.find(node => node.properties.file_id === source);
  const statement = graph.nodes.find(node => node.labels.includes("Claim") && node.properties.content === text);
  assert.ok(sourceNode && statement);
  assert.equal(statement.properties.session_id, other.id);
  assert.ok(graph.edges.some(edge => edge.type === "supports" && edge.source === sourceNode.id && edge.target === statement.id));
});

test("deleting one Swarm conversation purges its private graph records while leaving the sibling's source and claim intact", async t => {
  const f = await setup(t);
  const left = await f.source("removed-reading.csv", "sample,value\nformer,3\n");
  const sibling = await f.api.json(`/api/projects/${f.project.id}/sessions`, { title: "Keep this calibration" }, "POST");
  assert.equal(sibling.status, 201, await sibling.clone().text());
  const other = await sibling.json() as { id: string };
  const right = await f.source("retained-reading.csv", "sample,value\nretained,9\n", other.id);
  const firstContent = "The removed session used the value 3.";
  const secondContent = "The retained session uses the value 9.";
  const removed = await f.invoke("Record the old instrument reading.", [claim(firstContent, { sourcefile1: left })]);
  const retained = await f.invoke("Record the independently retained reading.", [claim(secondContent, { sourcefile1: right })], other.id);
  assert.equal(removed.results[0]?.status, "ok", JSON.stringify(removed.results));
  assert.equal(retained.results[0]?.status, "ok", JSON.stringify(retained.results));
  const deletion = await f.api.json(`/api/sessions/${f.sessionId}`, { confirmationId: f.sessionId }, "DELETE");
  assert.equal(deletion.status, 200, await deletion.clone().text());
  const after = await waitFor(() => f.snapshot(f.sessionId, other.id), graph => !graph.nodes.some(node => node.properties.file_id === left));
  assert.ok(after.nodes.every(node => node.properties.content !== firstContent));
  const sourceNode = after.nodes.find(node => node.properties.file_id === right);
  const statement = after.nodes.find(node => node.properties.content === secondContent);
  assert.ok(sourceNode && statement);
  assert.ok(after.edges.some(edge => edge.type === "supports" && edge.source === sourceNode.id && edge.target === statement.id));
});

test("disabling Science Memory withdraws its Swarm tools after restart and re-enabling exposes the existing source again", async t => {
  const f = await setup(t);
  const source = await f.source("retained-inductance.csv", "coil,inductance\nA,7\n");
  const setEnabled = async (enabled: boolean) => {
    const response = await f.api.json("/api/memory/settings", { enabled, backend: "local" });
    assert.equal(response.status, 200, await response.clone().text());
  };
  await setEnabled(false);
  await f.api.stop();
  await f.api.start();
  const start = f.modelRequests.length;
  const run = await f.start("Summarize the existing measurements without consulting Science Memory.");
  assert.equal((await f.settle(run)).status, "completed");
  const modelTools = f.modelRequests[start]?.tools as Array<{ function: { name: string } }>;
  assert.ok(modelTools.some(tool => /list_files$/u.test(tool.function.name)));
  assert.ok(modelTools.every(tool => !/(query_graph|declare_claim|declare_evidence)$/u.test(tool.function.name)));
  await setEnabled(true);
  const { results: [query] } = await f.invoke("Look up the retained inductance measurements in Science Memory.", [
    { name: "query_graph", args: { query: "retained-inductance" } },
  ]);
  assert.match(JSON.stringify(query), /retained-inductance\.csv/u);
  assert.equal((await f.snapshot()).nodes.filter(node => node.properties.file_id === source).length, 1);
});

test("an unrecorded paper link returns the paper-specific Swarm evidence refusal even with a valid uploaded PDF present", async t => {
  const f = await setup(t);
  const source = await f.source("measurements.pdf", ownedPdf());
  const { results: [refusal] } = await f.invoke("Check whether the referenced paper has been recorded.", [
    evidence("Unconfirmed paper reading", undefined, { source_paper_link: "https://example.invalid/unrecorded-paper" }),
  ]);
  assert.equal(refusal?.status, "error", JSON.stringify(refusal));
  assert.equal(refusal?.code, "source_paper_not_found");
  const graph = await f.snapshot();
  assert.ok(graph.nodes.some(node => node.properties.file_id === source));
  assert.ok(!graph.nodes.some(node => node.labels.includes("Evidence")));
  assert.ok(!graph.edges.some(edge => edge.type === "extracts"));
});

test("a missing WebPage reference keeps the Swarm evidence diagnostic distinct from a page whose body was not fetched", async t => {
  const f = await setup(t);
  const url = "https://example.invalid/calibration-notes";
  const request = evidence("Unconfirmed equipment description", undefined, { source_webpage_link: url });
  const { results: [refusal] } = await f.invoke("Check whether this web reference belongs to the current study.", [
    request,
  ]);
  assert.equal(refusal?.status, "error", JSON.stringify(refusal));
  assert.equal(refusal?.code, "source_webpage_not_found");
  assert.match(String(refusal?.message), /calibration-notes/u);
  const graph = await f.snapshot();
  assert.ok(!graph.nodes.some(node => node.labels.includes("WebPage") || node.labels.includes("Evidence")));

  const observed = await fetch(`${f.memoryUrl}/observe/tool-call`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ task_id: "calibration-search", session_id: f.sessionId, turn_id: "search-turn",
      tool_name: "web_search", tool_type: "web_search",
      products: [{ product_type: "web_page", url, snippet: "Calibration notes overview" }] }),
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(observed.status, 200, await observed.clone().text());
  const { results: [unfetched] } = await f.invoke("Check whether the stored search result has a usable body.", [request]);
  assert.equal(unfetched?.status, "error", JSON.stringify(unfetched));
  assert.equal(unfetched?.code, "source_webpage_content_unavailable");
  const after = await f.snapshot();
  assert.ok(after.nodes.some(node => node.labels.includes("WebPage") && node.properties.url === url));
  assert.ok(after.nodes.every(node => !node.labels.includes("Evidence")));
  assert.ok(after.edges.every(edge => edge.type !== "extracts"));
});

test("a mixed Swarm claim rejects a missing Evidence alias atomically and accepts both support kinds after the cited extraction exists", async t => {
  const f = await setup(t);
  const pdf = await f.source("instrument-manual.pdf", ownedPdf());
  const csv = await f.source("instrument-measurements.csv", "sample,units\ncheck,3.21\n");
  const content = "The manual and the acquired measurements report 3.21 units.";
  const request = claim(content, { sourcefile1: csv });
  const withEvidence = (id: string) => ({ ...request, args: { ...request.args, cites_evidence_aliases: { evidence2: id } } });
  const { results: [refusal] } = await f.invoke("Check the dataset and its still unresolved supporting extraction.", [withEvidence("owned-undeclared-extraction")]);
  assert.equal(refusal?.code, "evidence_not_found", JSON.stringify(refusal));
  assert.ok(!(await f.snapshot()).nodes.some(node => node.labels.includes("Claim")));
  const { results: [extracted] } = await f.invoke("Declare the PDF observation used by the claim.", [evidence("The manual records 3.21 units.", pdf)]);
  const id = extracted?.evidenceId;
  assert.equal(extracted?.status, "ok", JSON.stringify(extracted));
  assert.equal(typeof id, "string");
  const { results: [accepted] } = await f.invoke("Record the joint dataset and PDF finding.", [withEvidence(String(id))]);
  assert.equal(accepted?.status, "ok", JSON.stringify(accepted));
  assert.deepEqual(Object.keys(accepted?.chipMap as Record<string, unknown>).sort(), ["evidence2", "sourcefile1"]);
  const graph = await f.snapshot();
  const entry = graph.nodes.filter(node => node.labels.includes("Claim") && node.properties.content === content);
  assert.equal(entry.length, 1);
  const support = graph.edges.filter(edge => edge.type === "supports" && edge.target === entry[0]!.id).map(edge => edge.source);
  assert.deepEqual(graph.nodes.filter(node => support.includes(node.id)).map(node => node.properties.evidence_id ?? node.properties.file_id).sort(), [id, csv].sort());
});

test("a report absent from the Project returns the Swarm artifact-specific diagnosis without publishing a claim", async t => {
  const f = await setup(t);
  const content = "The unpublished report supports this value.";
  const { results: [refusal] } = await f.invoke("Check whether the unpublished report revision is available.", [
    citeArtifact(content, "owned-unpublished-report#v6"),
  ]);
  assert.equal(refusal?.status, "error", JSON.stringify(refusal));
  assert.equal(refusal?.code, "artifact_version_not_found");
  assert.match(String(refusal?.message), /artifact owned-unpublished-report is not in this Project/u);
  assert.match(String(refusal?.instruction), /list_artifacts/u);
  const graph = await f.snapshot();
  assert.ok(graph.nodes.every(node => !node.labels.includes("Claim")));
  assert.ok(graph.edges.every(edge => edge.type !== "supports"));
});
