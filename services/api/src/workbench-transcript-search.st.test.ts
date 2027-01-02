// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { Session, SessionDetail, SessionRun, WorkbenchSearchResponse } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { waitFor } from "./native-artifact.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "agent:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

async function setup(t: TestContext) {
  const fixture = await agentArtifactFixture(t);
  const session = `/api/sessions/${fixture.sessionId}`;
  const title = async (value: string) => {
    const response = await fixture.api.json(session, { title: value }, "PATCH");
    assert.equal(response.status, 200, await response.text());
  };
  await title("Owned laboratory notebook");
  const publish = async (prompt: string, answer?: string) => {
    if (answer !== undefined) fixture.wireReplies.set(fixture.modelRequests.length, { text: answer });
    const run = await fixture.start(prompt);
    const outcome = await fixture.settle(run);
    assert.equal(outcome.status, "completed", outcome.error ?? "Transcript run did not complete");
    const response = await fixture.api.request(session);
    assert.equal(response.status, 200);
    const { messages } = await response.json() as SessionDetail;
    assert.equal(messages.at(-2)?.content, prompt);
    if (answer !== undefined) assert.equal(messages.at(-1)?.content, answer);
    return messages;
  };
  const search = async (q: string) => {
    const response = await fixture.api.request("/api/search?" + new URLSearchParams({ q }));
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as WorkbenchSearchResponse;
  };
  const ownHit = async (q: string) => (await search(q)).results.find(row => row.sessionId === fixture.sessionId);
  const restart = async () => { await fixture.api.stop(); await fixture.api.start(); };
  return { ...fixture, title, publish, ownHit, search, restart };
}

test("the workbench chooses the later saved assistant match after a second actual model turn", async t => {
  const f = await setup(t);
  await f.publish("Record the first measurement.", "Early: CAL-602 is provisional.");
  assert.equal((await f.ownHit("cal-602"))?.snippet, "Early: CAL-602 is provisional.");
  await f.publish("Record the corrected measurement.", "Late: CAL-602 is confirmed.");
  await f.restart();
  assert.equal((await f.ownHit("CAL-602"))?.snippet, "Late: CAL-602 is confirmed.");
  assert.equal((await f.search("cal-602")).total, 1);
});

test("the last matching line of a multiline scientific answer becomes the persisted search snippet", async t => {
  const f = await setup(t);
  await f.publish("Report both concentration estimates.", "DYE-14 first estimate\nLine without an estimate\nDYE-14 final estimate");
  const result = await f.ownHit("DYE-14");
  assert.equal(result?.snippet, "DYE-14 final estimate");
  assert.equal(result?.id, `session:${f.sessionId}`);
});

test("search treats punctuation in a model-generated formula as literal text", async t => {
  const f = await setup(t);
  // The control query must not match a generated hexadecimal session ID.
  await f.publish("Report the chosen formula encoding.", "Use x+y[2] to compute the exported curve.");
  await f.publish("Record the manually entered control code.", "Use xy2 to compute the control curve.");
  assert.equal((await f.ownHit("x+y[2]"))?.snippet, "Use x+y[2] to compute the exported curve.");
  assert.equal((await f.search("x+y[1]")).total, 0);
  assert.equal((await f.ownHit("xy2"))?.snippet, "Use xy2 to compute the control curve.");
});

test("a case-folded query with a dotted capital I preserves its match after clipping a long assistant line", async t => {
  const f = await setup(t);
  await f.publish("State the sample's recorded location.", `${"İ".repeat(44)} Observation at İSTANBUL station.`);
  const hit = await f.ownHit("  İstanbul  ");
  assert.ok(hit?.snippet, JSON.stringify(hit));
  assert.ok(hit.snippet.startsWith("…"), hit.snippet);
  assert.ok(hit.snippet.endsWith("Observation at İSTANBUL station."), hit.snippet);
});

test("a Greek sigma query finds an original word-final sigma in the saved answer", async t => {
  const f = await setup(t);
  await f.publish("Record the Greek sample label exactly.", "Chosen sample: ΚΟΣ.");
  const hit = await f.ownHit("σ");
  assert.equal(hit?.snippet, "Chosen sample: ΚΟΣ.");
  assert.equal(hit?.label, "Owned laboratory notebook");
});

test("a trimmed query returns a single readable line while the durable answer retains its original spacing", async t => {
  const f = await setup(t);
  const answer = "First calculation.\nMass\t   RHE-561     at 7 grams.\nUnrelated remarks.";
  const messages = await f.publish("Record a mass from the instrument export.", answer);
  assert.equal((await f.ownHit("  rhe-561  "))?.snippet, "Mass RHE-561 at 7 grams.");
  assert.equal(messages.at(-1)?.content, answer);
  assert.equal((await f.search("RHE-561 Unrelated")).total, 0);
});

test("long transcript results retain complete supplementary characters on the clipping edges", async t => {
  const f = await setup(t);
  const before = " sample following first wash ";
  const after = Array.from({ length: 16 }, (_, index) => ` vial ${index + 1} 🔬 concentration recorded`).join("");
  await f.publish("Return the Unicode instrument footer.", `Calibration notes. 🧪${before}ZIN-763${after}`);
  const hit = await f.ownHit("zin-763");
  assert.ok(hit?.snippet);
  assert.match(hit.snippet, /^…🧪 sample following first wash ZIN-763 vial 1 🔬 .+…$/u);
  assert.ok([...hit.snippet].length <= 200);
  assert.ok([...hit.snippet].every(character => character.length === 2 || !/[\uD800-\uDFFF]/u.test(character)));
});

test("renaming a transcript to the matching title replaces the snippet with the same workbench row identity", async t => {
  const f = await setup(t);
  await f.publish("Summarize the reference test.", "Instrument: Indigo Ammeter.");
  const before = await f.ownHit("indigo ammeter");
  assert.equal(before?.snippet, "Instrument: Indigo Ammeter.");
  await f.title("Indigo Ammeter notebook");
  await f.restart();
  const after = await f.ownHit("indigo ammeter");
  assert.equal(after?.id, before.id);
  assert.equal(after?.label, "Indigo Ammeter notebook");
  assert.equal(after?.snippet, undefined);
});

test("a real tool read stores its evidence with the turn without making the tool-only text a transcript match", async t => {
  const f = await setup(t);
  const marker = "CASSOWARY-818-TOOL-BODY";
  const path = await f.upload("measurement.txt", marker);
  f.planned.push({ name: "read_file", arguments: { path } });
  const messages = await f.publish("Read the local measurement, then report that it was checked.");
  assert.ok(f.modelRequests.some(request => JSON.stringify(request.messages).includes(marker)));
  assert.ok(messages.some(message => JSON.stringify(message.modelContext ?? []).includes(marker)));
  assert.ok(messages.every(message => typeof message.content !== "string" || !message.content.includes(marker)));
  const results = await f.search(marker);
  assert.deepEqual(results.results.map(row => [row.kind, row.path, row.snippet]), [
    ["artifact", path, marker],
  ]);
  assert.ok((await f.ownHit("local measurement"))?.snippet);
});

test("standalone conversations return transcript matches with their public identity and no internal project label", async t => {
  const f = await setup(t);
  const bucket = await f.api.request("/api/inbox", { method: "POST" });
  assert.equal(bucket.status, 200, await bucket.clone().text());
  const inbox = await bucket.json() as { id: string; kind: string };
  assert.equal(inbox.kind, "inbox");
  const created = await f.api.json(`/api/projects/${inbox.id}/sessions`, { title: "Owned standalone calculation" }, "POST");
  assert.equal(created.status, 201, await created.clone().text());
  const owning = await created.json() as Session;
  const root = `/api/sessions/${owning.id}/runs`;
  const reply = await f.api.json(root, { content: "Record standalone sample LAPIS-398." }, "POST");
  assert.equal(reply.status, 201, await reply.clone().text());
  const { id } = await reply.json() as SessionRun;
  const done = await waitFor(async () => await (await f.api.request(`${root}/${id}`)).json() as SessionRun,
    run => !["queued", "running", "blocked"].includes(run.status));
  assert.equal(done.status, "completed", done.error ?? "Standalone run did not complete");
  const { results } = await f.search("lapis-398");
  assert.equal(results.length, 1);
  assert.equal(results[0]?.id, `session:${owning.id}`);
  assert.equal(results[0]?.detail, "Standalone conversation");
  assert.equal(results[0]?.projectName, undefined);
  assert.equal(results[0]?.snippet, "Record standalone sample LAPIS-398.");
});
