// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import { requireValue } from "../../../test/helpers/st-assertions.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { CasStore } from "@sciencediscovery/cas";
import type { ArtifactReviewRun, ChatMessage, ComposerReference, Project, ReviewerAuditTask, Session } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { waitFor } from "./native-artifact.fixture.js";
import { apiFixture, ownedHttp } from "./http.fixture.js";
import { SessionStore } from "./store.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"],
});

type Payload = Record<string, unknown>;

async function body<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

type Options = {
  reports: Array<{ text: string; name?: string; mediaType?: string; references?: ComposerReference[] }>;
  enabled?: boolean;
};

async function setup(t: Parameters<typeof apiFixture>[0], options: Options) {
  const requests: { path: string; body: Payload; auth: string | undefined }[] = [];
  const graph: {
    trace?: (payload: Payload) => Payload;
    extracts: Payload;
  } = { extracts: { nodes: [], edges: [], total: 0, truncated: false } };
  const endpoint = await ownedHttp(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) as Payload : {};
    const path = request.url!;
    requests.push({ path, body, auth: request.headers.authorization });
    const result = path === "/trace/provenance"
      ? graph.trace?.(body) ?? {
          start_node: {
            label: "Artifact",
            id: typeof body.version === "number" ? `${body.node_id}#v${body.version}` : body.node_id,
          },
          chain: [], broken: false, truncated: false,
        }
      : path === "/query/by-edge-type" ? graph.extracts : { status: "healthy", backend: "local" };
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
  });
  t.after(endpoint.close);
  const api = await apiFixture(t, { memoryGraph: { url: endpoint.url, internalToken: "owned-review-memory", available: true } });
  const project = await body<Project & { firstSession: Session }>(await api.json("/api/projects", { name: "Owned Quick Evidence" }, "POST"), 201);
  const path = "/api/sessions/" + project.firstSession.id;
  await api.stop();
  const store = new SessionStore(api.root);
  const cas = new CasStore(api.root);
  const published = [];
  try {
    await store.load();
    for (const [index, input] of options.reports.entries()) {
      published.push(await store.createArtifactVersion({
        sessionId: project.firstSession.id,
        logicalName: input.name ?? `owned-evidence-${index + 1}.md`,
        kind: input.mediaType === "application/pdf" ? "other" : "markdown",
        origin: "llm_declared",
        mediaType: input.mediaType ?? "text/markdown",
        content: await cas.put(input.text),
        references: input.references,
      }));
    }
  } finally {
    store.close();
  }
  await api.start();
  await body(await api.json("/api/memory/settings", { enabled: options.enabled ?? true }));
  await body(await api.json(path + "/reviewer-specialist/settings", { level: "quick", automaticReviewEnabled: false }));
  const reviews = async () => body<ArtifactReviewRun[]>(await api.request(path + "/artifact-reviews"));
  const ask = async (messageId = randomUUID()) => {
    const admission = await body<{ task: ReviewerAuditTask }>(
      await api.json(path + "/reviewer-specialist/review", { messageId }, "POST"), 202,
    );
    const task = await waitFor(
      async () => (await body<ReviewerAuditTask[]>(await api.request(path + "/reviewer-audit-tasks"))).find(task => task.id === admission.task.id),
      value => Boolean(value && !["queued", "running"].includes(value.status)),
    );
    assert.equal(task?.status, "completed", JSON.stringify(task));
    const all = (await reviews()).filter(review => task?.reviewIds?.includes(review.id));
    assert.ok(all.length, JSON.stringify(task));
    return { task, all, review: all[0]! };
  };
  const probes = (path: string) => requests.filter(request => request.path === path);
  return { api, project, path, published, ask, reviews, graph, probes };
}

const evidence = (label: string, id = "owned-evidence"): ComposerReference => ({ kind: "evidence", label, id });
const measured = "The mean response was 0.22 [evidence1].";
const measuredReport = { text: measured, references: [evidence("evidence1")] };
const disclosure = (review: ArtifactReviewRun, check: string) => review.notChecked?.find(row => row.check === check)?.reason ?? "";
const finding = (review: ArtifactReviewRun, code: string) => review.findings.find(row => row.code === code);

test("a Quick review of an uncited report exposes the claim-support gap in persisted checkpoint feedback", async t => {
  const f = await setup(t, { reports: [{ text: "# Study\nThe outcome is a preliminary observation." }], enabled: false });
  const { task, review } = await f.ask();
  assert.equal(review.decision, "SKIPPED");
  assert.match(disclosure(review, "claim_support"), /no citation .* could parse/);
  assert.match(disclosure(review, "computation"), /memory graph is disabled/);
  assert.equal(f.probes("/trace/provenance").length, 0);
  const transcript = await body<{ messages: ChatMessage[] }>(await f.api.request(f.path));
  assert.equal(transcript.messages.find(row => row.id === task?.checkpointMessageId)?.reviewerCheckpoint?.status, "completed");
  await f.api.stop();
  await f.api.start();
  assert.deepEqual(await f.reviews(), [review]);
});

test("a formatted citation passes citation syntax while still declaring that no source content was read", async t => {
  const f = await setup(t, { reports: [{ text: "# Notes\nThe methods follow the published protocol [1].\n\n[1] Controlled synthetic reference." }], enabled: false });
  const { review } = await f.ask();
  assert.equal(review.decision, "ACCEPT_AND_PROCEED");
  assert.deepEqual(review.checks, ["citation"]);
  assert.match(disclosure(review, "claim_support"), /no source was read/);
  assert.deepEqual(review.findings, []);
});

test("a citation failure keeps the report version address and actionable code in the real audit record", async t => {
  const f = await setup(t, { reports: [{ text: "The result was measured with the referenced instrument [^instrument]." }], enabled: false });
  const { review } = await f.ask();
  const diagnostic = finding(review, "CITATION_REFERENCE_MISSING");
  assert.equal(review.decision, "REVISE_AND_RETRY");
  assert.match(diagnostic?.message ?? "", /instrument/);
  assert.deepEqual(diagnostic?.evidenceRefs, ["artifact:" + f.published[0]!.version.id]);
  assert.equal(diagnostic?.severity, "warning");
});

test("turning on the actual graph setting reruns an unchanged report under the additional computation check", async t => {
  const f = await setup(t, { reports: [{ text: "The mean response was 0.22." }], enabled: false });
  const before = (await f.ask()).review;
  assert.ok(!before.checks?.includes("computation"));
  assert.deepEqual(f.probes("/trace/provenance"), []);
  await body(await f.api.json("/api/memory/settings", { enabled: true }));
  const after = (await f.ask()).review;
  assert.equal(after.artifactVersionId, before.artifactVersionId);
  assert.ok(after.checks?.includes("computation"));
  assert.equal(after.reusedFromReviewId, undefined);
  assert.ok(finding(after, "COMPUTATION_NUMERIC_CLAIM_UNSUPPORTED"));
  assert.deepEqual(f.probes("/trace/provenance").map(probe => probe.body.session_id), [f.project.firstSession.id]);
  assert.deepEqual(f.probes("/trace/provenance").map(probe => probe.body.version), [1]);
});

test("two evidence aliases sharing one verified source use one graph query and persist one provenance link", async t => {
  const f = await setup(t, { reports: [{ text: "The mean response was 0.22 [evidence1]. The median was 0.23 [evidence2].",
    references: [evidence("evidence1"), evidence("evidence2")] }] });
  f.graph.extracts = {
    nodes: [{ id: "owned-evidence", label: "Evidence", extra: { content: "Controlled instrument summary" } },
      { id: "owned-source", label: "SourceFile", extra: { title: "Instrument results" } }],
    edges: [{ source: "owned-source", target: "owned-evidence", type: "extracts" }],
    total: 1, truncated: false,
  };
  const { review } = await f.ask();
  assert.equal(review.decision, "ACCEPT_AND_PROCEED");
  assert.deepEqual(review.provenanceRefs?.filter(ref => ref.startsWith("evidence:")), ["evidence:owned-evidence"]);
  assert.deepEqual(f.probes("/query/by-edge-type"), [{
    path: "/query/by-edge-type", body: { edge_types: ["extracts"], session_id: f.project.firstSession.id }, auth: "Bearer owned-review-memory",
  }]);
});

test("an existing evidence node without its document link asks for a provenance repair", async t => {
  const f = await setup(t, { reports: [measuredReport] });
  f.graph.extracts = { nodes: [{ id: "owned-evidence", label: "Evidence" }], edges: [], total: 1, truncated: false };
  const { review } = await f.ask();
  assert.equal(review.decision, "REVISE_AND_RETRY");
  assert.ok(finding(review, "CITATION_EVIDENCE_CHAIN_BROKEN")?.evidenceRefs.includes("evidence:owned-evidence"));
  assert.equal(finding(review, "CITATION_EVIDENCE_NODE_MISSING"), undefined);
});

test("a missing graph evidence node is reported separately from a missing version alias", async t => {
  const f = await setup(t, { reports: [{ text: measured + " The rate was 20% [evidence2].", references: measuredReport.references }] });
  const { review } = await f.ask();
  assert.ok(finding(review, "CITATION_EVIDENCE_NODE_MISSING"));
  assert.match(finding(review, "CITATION_EVIDENCE_ALIAS_UNRESOLVED")?.message ?? "", /\[evidence2\]/);
  assert.equal(f.probes("/query/by-edge-type").length, 1);
});

test("a truncated evidence query keeps provenance uncertain even when its partial result contains the requested node", async t => {
  const f = await setup(t, { reports: [measuredReport] });
  f.graph.extracts = { nodes: [{ id: "owned-evidence", label: "Evidence" }], edges: [], total: 501, truncated: true };
  const { review } = await f.ask();
  assert.match(finding(review, "CITATION_EVIDENCE_QUERY_FAILED")?.message ?? "", /result was truncated/);
  assert.equal(finding(review, "CITATION_EVIDENCE_NODE_MISSING"), undefined);
  assert.ok(review.provenanceRefs?.includes("evidence:owned-evidence"));
});

test("locked report bytes with an exact graph version mismatch record a critical computation finding", async t => {
  const f = await setup(t, { reports: [{ text: "A preliminary instrument observation." }] });
  f.graph.trace = ({ node_id, version }) => ({ start_node: { label: "Artifact", id: `${node_id}#v${version}`, content_hash: "different-content" },
    chain: [], broken: false, truncated: false });
  const { review } = await f.ask();
  assert.equal(review.artifactContentHash, f.published[0]!.version.content.hash);
  const mismatch = finding(review, "COMPUTATION_RESULT_VERSION_MISMATCH");
  assert.equal(mismatch?.severity, "critical");
  assert.ok(mismatch?.evidenceRefs.includes("artifact:" + review.artifactVersionId));
  assert.equal(f.probes("/trace/provenance")[0]?.body.node_id, f.published[0]!.artifact.id);
  assert.equal(f.probes("/trace/provenance")[0]?.body.version, f.published[0]!.version.version);
});

test("a graph node for an older version of the same report is a version mismatch for the latest audit", async t => {
  const name = "analytical-report.md";
  const f = await setup(t, { reports: [{ text: "Original preliminary observation.", name }, { text: "Revised observation.", name }] });
  const [first, latest] = f.published;
  assert.equal(latest?.version.version, 2);
  f.graph.trace = ({ node_id }) => ({ start_node: { label: "Artifact", id: `${node_id}#v1`, content_hash: requireValue(first, "first").version.content.hash },
    chain: [], broken: true, truncated: false, reason: "no upstream of Artifact" });
  const { all, review } = await f.ask();
  assert.equal(all.length, 1);
  assert.equal(review.artifactVersionId, latest?.version.id);
  assert.equal(f.probes("/trace/provenance")[0]?.body.version, 2);
  const mismatch = finding(review, "COMPUTATION_RESULT_VERSION_MISMATCH");
  assert.equal(mismatch?.severity, "critical");
  assert.equal(finding(review, "COMPUTATION_PROVENANCE_CHAIN_INCOMPLETE"), undefined);
});

test("truncated and explicitly broken graph chains produce different severity for their own report versions", async t => {
  const f = await setup(t, { reports: [{ text: "First study observation." }, { text: "Second study observation." }] });
  const first = f.published[0]!;
  f.graph.trace = ({ node_id, version }) => {
    const truncated = node_id === first.artifact.id;
    return { start_node: { label: "Artifact", id: `${node_id}#v${version}` }, chain: [], broken: !truncated, truncated };
  };
  const { all } = await f.ask();
  assert.equal(all.length, 2);
  assert.deepEqual(Object.fromEntries(all.map(review => [
    review.artifactVersionId, finding(review, "COMPUTATION_PROVENANCE_CHAIN_INCOMPLETE")?.severity,
  ])), { [first.version.id]: "warning", [f.published[1]!.version.id]: "critical" });
});

test("an audit admits a compatible report media type with parameters and leaves a binary paper outside review", async t => {
  const f = await setup(t, { reports: [
    { text: "The methods follow [1].\n\n[1] Controlled synthetic study.", name: "study.qmd", mediaType: "text/markdown; charset=utf-8" },
    { text: "%PDF-1.7\nSynthetic placeholder document", name: "attachment.pdf", mediaType: "application/pdf" },
  ], enabled: false });
  const { all, task, review } = await f.ask();
  assert.equal(all.length, 1);
  assert.equal(review.artifactLogicalName, "study.qmd");
  assert.deepEqual(task?.artifactVersionIds, [f.published[0]!.version.id]);
  assert.equal(review.decision, "ACCEPT_AND_PROCEED");
});
