// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import { requireValue, responseJson } from "../../../test/helpers/st-assertions.js";
import assert from "node:assert/strict";
import { readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Session, SessionRun } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { waitFor } from "./native-artifact.fixture.js";
import { modelToolText } from "../../../test/helpers/swarm-model-result.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "agent:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

type Agent = Awaited<ReturnType<typeof agentArtifactFixture>>;
type Tool = { name: string; arguments: Record<string, unknown> };
type WireMessage = { role: string; tool_call_id?: string; content: string };

const prefix = "SCIENCE_AGENT_TOOL_OUTPUT_";
const filenames = [
  "01-reference.txt", "02-calibration.txt", "03-Alpha.txt", "04-alpha.txt", "05-体积🧪值.txt", "06-notes.txt",
  "07-alpha.txt", "08-mixture.txt", "09-findings.txt", "10-interval.txt", "11-accuracy.txt", "12-conclusion.txt",
];

async function setup(t: Parameters<typeof agentArtifactFixture>[0], overrides: Record<string, string> = {}) {
  const original = Object.entries(process.env).filter(([key]) => key.startsWith(prefix));
  for (const [key] of original) delete process.env[key];
  for (const [key, value] of Object.entries({ MAX_LINES: "4", ...overrides })) process.env[prefix + key] = value;
  t.after(async () => {
    for (const key of Object.keys(process.env)) if (key.startsWith(prefix)) delete process.env[key];
    for (const [key, value] of original) process.env[key] = value;
  });
  const f = await agentArtifactFixture(t);
  const body = new FormData();
  for (const filename of filenames) body.append("files", new Blob([`Owned input for ${filename}`]), filename);
  const uploaded = await f.api.request(`/api/sessions/${f.sessionId}/workspace/upload`, { method: "POST", body });
  assert.equal(uploaded.status, 201, await uploaded.clone().text());
  return f;
}

const list: Tool = { name: "list_files", arguments: {} };
const read = (ref: string, args: Record<string, unknown> = {}): Tool => ({ name: "read_tool_output", arguments: { ref, ...args } });
const stored = (f: Agent, ref: string) => join(f.api.root, "tool-outputs", f.sessionId, `${ref}.txt`);

async function execute(f: Agent, calls: readonly Tool[], sessionId = f.sessionId) {
  const cue = f.modelRequests.length;
  const items = calls.map((call, index) => ({ ...call, id: `retained-tool-${cue}-${index}` }));
  f.planned.push(...items);
  const endpoint = `/api/sessions/${sessionId}/runs`;
  const created = await f.api.json(endpoint, { content: "Inspect the owned retained measurement results." }, "POST");
  assert.equal(created.status, 201, await created.clone().text());
  const run = await responseJson<SessionRun>(created);
  const final = await waitFor(async () => await responseJson<SessionRun>((await f.api.request(`${endpoint}/${run.id}`))),
    answer => !["queued", "running"].includes(answer.status));
  assert.equal(final.status, "completed", final.error ?? "The retained-output run did not complete");
  assert.equal(f.planned.length, 0);
  const messages = f.modelRequests.at(-1)?.messages as WireMessage[];
  return Promise.all(items.map(({ id }) => {
    const result = messages.find(message => message.role === "tool" && message.tool_call_id === id);
    assert.ok(result, `No model-visible result for ${id}`);
    return modelToolText(result.content);
  }));
}

async function retain(f: Agent) {
  const [preview] = await execute(f, [list]);
  assert.ok(preview !== undefined);
  const ref = /tool-output-[0-9a-f]{16}/.exec(preview)?.[0];
  assert.ok(ref, preview ?? "The listing did not reach the model");
  return { ref, preview: preview, full: await readFile(stored(f, ref), "utf8") };
}

test("a shortened workspace listing gives the model a recoverable reference while storing the omitted filenames exactly", async t => {
  const f = await setup(t);
  const { ref, preview, full } = await retain(f);
  assert.match(preview, /\[bounded tool output] list_files produced \d+ lines/);
  assert.match(preview, /read_tool_output\(ref=/);
  assert.doesNotMatch(preview, /05-体积🧪值\.txt/);
  assert.ok(filenames.every(filename => full.split("\n").includes(filename)));
  assert.deepEqual((await readdir(join(f.api.root, "tool-outputs", f.sessionId))).sort(), [`${ref}.json`, `${ref}.txt`]);
});

test("a line read retrieves the omitted middle with a next offset and the terminal line removes the continuation", async t => {
  const f = await setup(t);
  const { ref, full } = await retain(f);
  const lines = full.split("\n");
  const row = lines.indexOf("05-体积🧪值.txt") + 1;
  const [middle, end] = await execute(f, [read(ref, { offset: row, limit: 2 }), read(ref, { offset: lines.length })]);
  assert.ok(middle !== undefined && end !== undefined);
  assert.match(middle, new RegExp(`available at offset=${row + 2}\\.`));
  assert.ok(middle.endsWith(lines.slice(row - 1, row + 1).join("\n") + "\n"));
  assert.match(end, /This is the end of the stored output/);
  assert.doesNotMatch(end, /available at offset=/);
  assert.ok(end.endsWith(requireValue(lines.at(-1), "lines.at(-1)")));
});

test("character recovery uses zero-based Unicode positions and can return a whole supplementary character", async t => {
  const f = await setup(t);
  const { ref, full } = await retain(f);
  const charOffset = [...full.slice(0, full.indexOf("🧪"))].length;
  const [middle, later] = await execute(f, [read(ref, { charOffset, charLimit: 1 }), read(ref, { charOffset: charOffset + 1, charLimit: 1 })]);
  assert.ok(middle !== undefined && later !== undefined);
  assert.match(middle, new RegExp(`chars ${charOffset}-${charOffset + 1} of`));
  assert.match(middle, new RegExp(`charOffset=${charOffset + 1}\\.`));
  assert.ok(middle.endsWith("\n🧪"));
  assert.ok(later.endsWith("\n值"));
});

test("a character offset beyond the retained text clamps to its end without exposing an earlier filename", async t => {
  const f = await setup(t);
  const { ref, full } = await retain(f);
  const total = [...full].length;
  const [page] = await execute(f, [read(ref, { charOffset: total + 1000, charLimit: 3 })]);
  assert.ok(page !== undefined);
  assert.match(page, new RegExp(`chars ${total}-${total} of ${total}`));
  assert.match(page, /This is the end of the stored output/);
  assert.doesNotMatch(page, /conclusion\.txt|charOffset=/);
});

test("literal search reports total matching names even when the result limit allows only the first matching range", async t => {
  const f = await setup(t);
  const { ref } = await retain(f);
  const [result] = await execute(f, [read(ref, { query: "alpha", contextChars: 0, maxMatches: 1 })]);
  assert.ok(result !== undefined);
  assert.match(result, /3 literal match\(es\)/);
  assert.match(result, /Showing 1 bounded match\(es\)/);
  assert.equal((result.match(/\[match \d+:/g) ?? []).length, 1);
  assert.ok(result.endsWith("\nAlpha"));
});

test("a case-sensitive literal read distinguishes the retained case and keeps a miss separate from a missing reference", async t => {
  const f = await setup(t);
  const { ref } = await retain(f);
  const [positive, negative] = await execute(f, [read(ref, { query: "Alpha", caseSensitive: true, contextChars: 0 }),
    read(ref, { query: "ALPHA", caseSensitive: true })]);
  assert.ok(positive !== undefined && negative !== undefined);
  assert.match(positive, /1 literal match\(es\)/);
  assert.ok(positive.endsWith("\nAlpha"));
  assert.match(negative, /0 literal match\(es\)/);
  assert.match(negative, /No matches found/);
});

test("conflicting read modes send corrective tool feedback and a subsequent query reads the same stored bytes", async t => {
  const f = await setup(t);
  const { ref, full } = await retain(f);
  const filename = "10-interval.txt";
  const [invalid, recovered] = await execute(f, [read(ref, { query: filename, offset: 1 }),
    read(ref, { query: filename, contextChars: 0 })]);
  assert.ok(invalid !== undefined && recovered !== undefined);
  assert.match(invalid, /accepts exactly one mode/);
  assert.match(recovered, /1 literal match\(es\)/);
  assert.ok(recovered.endsWith(`\n${filename}`));
  assert.equal(await readFile(stored(f, ref), "utf8"), full);
});

test("a repeated range advises reuse during one run and a later run starts a fresh advisory count", async t => {
  const f = await setup(t);
  const { ref } = await retain(f);
  const request = read(ref, { charOffset: 0, charLimit: 5 });
  const [first, repeat] = await execute(f, [request, request]);
  assert.ok(first !== undefined && repeat !== undefined);
  assert.doesNotMatch(first, /duplicate_read/);
  assert.match(repeat, /reads=2; cumulative_bytes=10; duplicate_read=true/);
  assert.match(repeat, /exact range or query was already read/);
  const [next] = await execute(f, [request]);
  assert.equal(next, first);
});

test("a persisted tool reference remains readable after archiving the session, restarting the API and restoring the session", async t => {
  const f = await setup(t);
  const { ref, full } = await retain(f);
  assert.equal((await f.api.json(`/api/sessions/${f.sessionId}/archive`, {}, "POST")).status, 200);
  await f.api.stop();
  await f.api.start();
  assert.equal((await f.api.json(`/api/sessions/${f.sessionId}/restore`, {}, "POST")).status, 200);
  const [result] = await execute(f, [read(ref, { query: "conclusion", contextChars: 0 })]);
  assert.ok(result !== undefined);
  assert.match(result, /1 literal match\(es\)/);
  assert.equal(await readFile(stored(f, ref), "utf8"), full);
});

test("a sibling session cannot read another session's retained listing while the owner still can", async t => {
  const f = await setup(t);
  const { ref } = await retain(f);
  const response = await f.api.json(`/api/projects/${f.project.id}/sessions`, { title: "Owned sibling retention session" }, "POST");
  assert.equal(response.status, 201);
  const sibling = await response.json() as Session;
  const [separate] = await execute(f, [read(ref, { query: "calibration" })], sibling.id);
  assert.ok(separate !== undefined);
  assert.match(separate, /Tool output ref is no longer available/);
  assert.doesNotMatch(separate, /02-calibration\.txt/);
  const [owner] = await execute(f, [read(ref, { query: "calibration", contextChars: 0 })]);
  assert.ok(owner !== undefined);
  assert.ok(owner.endsWith("\ncalibration"));
});

test("deleting a completed session removes the retained full text and metadata after the API restarts", async t => {
  const f = await setup(t);
  const { ref } = await retain(f);
  assert.ok((await stat(stored(f, ref))).isFile());
  const response = await f.api.json(`/api/sessions/${f.sessionId}`, { confirmationId: f.sessionId }, "DELETE");
  assert.equal(response.status, 200, await response.clone().text());
  await f.api.stop();
  await f.api.start();
  await assert.rejects(stat(join(f.api.root, "tool-outputs", f.sessionId)), { code: "ENOENT" });
  assert.equal((await f.api.request(`/api/sessions/${f.sessionId}`)).status, 404);
});

test("an occupied retention directory leaves a bounded result visible and the next run can persist a fresh reference after repair", async t => {
  const f = await setup(t);
  const blocked = join(f.api.root, "tool-outputs");
  await writeFile(blocked, "Owned retention obstruction");
  const [fallback] = await execute(f, [list]);
  assert.ok(fallback !== undefined);
  assert.match(fallback, /The full output could not be stored/);
  assert.doesNotMatch(fallback, /tool-output-[0-9a-f]{16}/);
  assert.equal(await readFile(blocked, "utf8"), "Owned retention obstruction");
  await unlink(blocked);
  const { full } = await retain(f);
  assert.match(full, /05-体积🧪值\.txt/);
});

test("a reference with damaged metadata is unavailable until the metadata is restored and the original text is unchanged", async t => {
  const f = await setup(t);
  const { ref, full } = await retain(f);
  const metadata = join(f.api.root, "tool-outputs", f.sessionId, `${ref}.json`);
  const original = await readFile(metadata);
  await writeFile(metadata, "{broken");
  const [unavailable] = await execute(f, [read(ref, { query: "05-体积🧪值.txt" })]);
  assert.ok(unavailable !== undefined);
  assert.match(unavailable, /Tool output ref is no longer available/);
  assert.equal(await readFile(stored(f, ref), "utf8"), full);
  await writeFile(metadata, original);
  const [restored] = await execute(f, [read(ref, { query: "05-体积🧪值.txt", contextChars: 0 })]);
  assert.ok(restored !== undefined);
  assert.ok(restored.endsWith("\n05-体积🧪值.txt"));
});

test("a missing retained body gives the model an unavailable result and the next producing call gets a fresh readable reference", async t => {
  const f = await setup(t);
  const lost = await retain(f);
  await unlink(stored(f, lost.ref));
  const [unavailable] = await execute(f, [read(lost.ref)]);
  assert.ok(unavailable !== undefined);
  assert.match(unavailable, /Tool output ref is no longer available/);
  const replacement = await retain(f);
  assert.notEqual(replacement.ref, lost.ref);
  assert.equal(replacement.full, lost.full);
  const [recovered] = await execute(f, [read(replacement.ref, { query: "08-mixture.txt", contextChars: 0 })]);
  assert.ok(recovered !== undefined);
  assert.ok(recovered.endsWith("\n08-mixture.txt"));
});

test("the configured advisory byte threshold is applied to distinct ranges without dropping usable model output", async t => {
  const f = await setup(t, { READ_ADVISORY_BYTES: "6", READ_STRONG_ADVISORY_BYTES: "9" });
  const { ref, full } = await retain(f);
  const [first, second, third] = await execute(f, [0, 3, 6].map(charOffset => read(ref, { charOffset, charLimit: 3 })));
  assert.ok(first !== undefined && second !== undefined && third !== undefined);
  assert.doesNotMatch(first, /read advisory/);
  assert.match(second, /reads=2; cumulative_bytes=6; duplicate_read=false/);
  assert.match(third, /reads=3; cumulative_bytes=9; duplicate_read=false/);
  const characters = [...full];
  assert.deepEqual([first, second, third].map((page, index) => requireValue(page, "page").endsWith(`\n${characters.slice(index * 3, index * 3 + 3).join("")}`)), [true, true, true]);
});

test("the advisory byte budget follows a retained reference independently of other retained outputs in the same model run", async t => {
  const f = await setup(t, { READ_ADVISORY_BYTES: "6", READ_STRONG_ADVISORY_BYTES: "9" });
  const first = await retain(f);
  const second = await retain(f);
  assert.notEqual(first.ref, second.ref);
  const [firstPage, otherPage, firstContinuation] = await execute(f, [read(first.ref, { charOffset: 0, charLimit: 3 }),
    read(second.ref, { charOffset: 0, charLimit: 3 }), read(first.ref, { charOffset: 3, charLimit: 3 })]);
  assert.ok(firstPage !== undefined && otherPage !== undefined && firstContinuation !== undefined);
  assert.doesNotMatch(firstPage, /read advisory/);
  assert.doesNotMatch(otherPage, /read advisory/);
  assert.match(firstContinuation, /reads=2; cumulative_bytes=6; duplicate_read=false/);
});

test("search options without a query receive corrective feedback while a default line read starts at the first line", async t => {
  const f = await setup(t);
  const { ref, full } = await retain(f);
  const [invalid, recovered] = await execute(f, [read(ref, { maxMatches: 2 }), read(ref)]);
  assert.ok(invalid !== undefined && recovered !== undefined);
  assert.match(invalid, /search options require query/);
  assert.match(recovered, /lines 1-\d+ of/);
  assert.ok(recovered.includes(`\n${full.split("\n")[0]}\n`));
});

test("a byte cap alone retains a listing that is within its line allowance and provides a working exact read", async t => {
  const f = await setup(t, { MAX_BYTES: "128", MAX_LINES: "10000" });
  const { ref, preview, full } = await retain(f);
  assert.ok(Buffer.byteLength(full) > 128);
  assert.ok(full.split("\n").length < 10000);
  assert.match(preview, /\[bounded tool output]/);
  const [recovered] = await execute(f, [read(ref, { query: "11-accuracy.txt", contextChars: 0 })]);
  assert.ok(recovered !== undefined);
  assert.ok(recovered.endsWith("\n11-accuracy.txt"));
});
