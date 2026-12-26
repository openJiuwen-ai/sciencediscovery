// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { CommitSkillLibraryVersionResult, SkillLibrary, SkillLibraryUpdateProposal, PublishSkillLibraryUpdateProposalResult, PublishSkillLibraryUpdateProposalsResult } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentApiFixture } from "../../../test/helpers/agent-api-fixture.js";
import { ownedHttp } from "./http.fixture.js";

const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "os:linux", "arch:amd64", "arch:arm64", "status:external", "model:mock", "fixture:privileged"] });
async function until<T>(read: () => Promise<T>, accepts: (value: T) => boolean, description: string) {
  const deadline = Date.now() + 30_000;
  do { const value = await read(); if (accepts(value)) { return value; } await new Promise(done => setTimeout(done, 20)); } while (Date.now() < deadline);
  throw new Error(description);
}
/** Kernel permission denial on the Nth real temporary-index open. No fs/business mock. */
async function denyIndexWrite(context: { after(callback: () => Promise<void>): void }, directory: string, ordinal: number) {
  const source = `import ctypes,os,struct,sys
c=ctypes.CDLL(None,use_errno=True)
fd=c.fanotify_init(5,os.O_RDONLY)
if fd<0: raise OSError(ctypes.get_errno(),'fanotify_init')
if c.fanotify_mark(fd,1,ctypes.c_uint64(0x08010000),-100,sys.argv[1].encode())<0: raise OSError(ctypes.get_errno(),'fanotify_mark')
print('FANOTIFY_READY',flush=True)
count=0;denied=False
while not denied:
 data=os.read(fd,4096);offset=0
 while offset+24<=len(data):
  length,version,reserved,metadata,mask,event,pid=struct.unpack_from('IBBHQii',data,offset);offset+=length
  if event<0: raise RuntimeError('fanotify queue overflow')
  path=os.readlink('/proc/self/fd/'+str(event))
  if os.path.basename(path).startswith('.catalog-'): count+=1
  reject=os.path.basename(path).startswith('.catalog-') and count==int(sys.argv[2])
  os.write(fd,struct.pack('iI',event,2 if reject else 1));os.close(event)
  if reject:
   print('KERNEL_DENIED_INDEX_WRITE='+str(count),flush=True);denied=True
os.close(fd)
`;
  const child = spawn("python3", ["-c", source, directory, String(ordinal)], { stdio: ["ignore", "pipe", "pipe"] });
  let output = ""; child.stdout.on("data", bytes => { output += bytes; }); child.stderr.on("data", bytes => { output += bytes; });
  const completed = once(child, "exit");
  context.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await completed; } });
  await until(async () => output, value => value.includes("FANOTIFY_READY") || child.exitCode !== null, "actual kernel permission fixture starts");
  assert.equal(child.exitCode, null, output);
  return { completed, output: () => output };
}

test("R2-SVC-025 actual public proposal publish recovers committed head after kernel-denied receipt write without duplicate versions", { timeout: 180_000 }, async context => {
  assert.equal(process.getuid?.(), 0, "real fanotify permission events require root CAP_SYS_ADMIN");
  const api = await agentApiFixture(context, { model: "owned-library-model", token: "owned-library-token" });
  const packageBody = (id: string) => ({ files: [{ path: "SKILL.md", content: `---\nname: ${id}\ndescription: Owned proposal publication recovery fixture.\n---\n\nUse the owned ${id} workflow.\n` }] });
  const create = async (id: string) => {
    assert.equal((await api.json("/api/skill-libraries", { id, name: id }, "POST")).status, 201);
    const committed = await api.json(`/api/skill-libraries/${id}/versions`, { author: { kind: "user" }, operations: [{ type: "upsert", package: packageBody(`${id}-base`) }] }, "POST");
    assert.equal(committed.status, 201); const result = await committed.json() as CommitSkillLibraryVersionResult; assert.ok(result.version); return result.version.id;
  };
  const proposal = async (libraryId: string, skill: string) => {
    const response = await api.json(`/api/skill-libraries/${libraryId}/proposals`, { libraryId, author: { kind: "self-evolution" },
      rationale: "Owned recovery evidence", sourceRefs: [{ kind: "run", id: "owned-run" }], operations: [{ type: "upsert", package: packageBody(skill) }] }, "POST");
    assert.equal(response.status, 201, await response.clone().text()); return await response.json() as SkillLibraryUpdateProposal;
  };
  const versions = async (id: string) => await (await api.request(`/api/skill-libraries/${id}/versions`)).json() as Array<{ id: string; evaluation?: { proposalIds?: string[] } }>;
  const publish = (ids: string[], batch: boolean) => batch ? api.json("/api/skill-library-proposals/publish", { proposalIds: ids }, "POST")
    : api.json(`/api/skill-library-proposals/${ids[0]}/publish`, {}, "POST");
  for (const batch of [false, true]) {
    const id = batch ? "owned-recover-batch" : "owned-recover-single", oldHead = await create(id);
    const proposals = [await proposal(id, `${id}-beta`), ...(batch ? [await proposal(id, `${id}-gamma`)] : [])];
    const fault = await denyIndexWrite(context, resolve(api.root, "skill-libraries"), 2);
    const failed = await publish(proposals.map(value => value.id), batch);
    assert.equal(failed.status, 500, await failed.clone().text()); assert.equal((await fault.completed)[0], 0, fault.output());
    assert.match(fault.output(), /KERNEL_DENIED_INDEX_WRITE=2/u);
    const durable = JSON.parse(await readFile(resolve(api.root, "skill-libraries", "catalog.json"), "utf8")) as { libraries: Record<string, SkillLibrary>; proposals: Record<string, SkillLibraryUpdateProposal> };
    const committedHead = durable.libraries[id]!.headVersionId; assert.notEqual(committedHead, oldHead);
    for (const item of proposals) assert.equal(durable.proposals[item.id]!.status, "pending", "head committed before receipt was denied by kernel");
    assert.equal((await versions(id)).length, 2);
    await api.stop(); await api.start();
    const retry = await publish(proposals.map(value => value.id), batch); assert.ok([200, 201].includes(retry.status), await retry.clone().text());
    const published = batch ? (await retry.json() as PublishSkillLibraryUpdateProposalsResult).proposals : [(await retry.json() as PublishSkillLibraryUpdateProposalResult).proposal];
    assert.equal((await versions(id)).length, 2, "reopening and retrying cannot publish the same logical proposal twice");
    assert.ok(published.every(item => item.status === "published" && item.publishedVersionId === committedHead));
    await api.stop(); await api.start();
    const reopened = await (await api.request(`/api/skill-library-proposals?libraryId=${id}`)).json() as SkillLibraryUpdateProposal[];
    assert.ok(reopened.every(item => item.status === "published" && item.publishedVersionId === committedHead));
  }
  const beforeId = "owned-before-head", beforeHead = await create(beforeId), before = await proposal(beforeId, "owned-before-beta");
  const fault = await denyIndexWrite(context, resolve(api.root, "skill-libraries"), 1);
  assert.equal((await publish([before.id], false)).status, 500); assert.equal((await fault.completed)[0], 0);
  assert.equal((await (await api.request(`/api/skill-libraries/${beforeId}`)).json() as SkillLibrary).headVersionId, beforeHead);
  assert.equal((await versions(beforeId)).length, 1); await api.stop(); await api.start();
  assert.equal((await publish([before.id], false)).status, 201); assert.equal((await versions(beforeId)).length, 2);
  const lostId = "owned-lost-response"; await create(lostId); const lost = await proposal(lostId, "owned-lost-beta");
  const proxy = await ownedHttp(async (_request, response) => { const actual = await publish([lost.id], false); await actual.arrayBuffer(); response.destroy(); });
  context.after(() => proxy.close());
  await assert.rejects(fetch(proxy.url, { method: "POST" }), /fetch failed|socket/iu);
  const head = (await (await api.request(`/api/skill-libraries/${lostId}`)).json() as SkillLibrary).headVersionId;
  const noOp = await publish([lost.id], false); assert.equal(noOp.status, 200); assert.equal((await noOp.json() as PublishSkillLibraryUpdateProposalResult).proposal.publishedVersionId, head); assert.equal((await versions(lostId)).length, 2);
  const pending = await proposal(lostId, "owned-mixed-pending");
  const mixed = await publish([lost.id, pending.id], true); assert.equal(mixed.status, 201);
  const body = await mixed.json() as PublishSkillLibraryUpdateProposalsResult; assert.equal(body.proposals.length, 2); assert.equal(body.proposals[0]!.publishedVersionId, head); assert.notEqual(body.proposals[1]!.publishedVersionId, head);
  assert.equal((await versions(lostId)).length, 3);
});
