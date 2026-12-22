// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import type { SkillReviewDraft, SkillDescriptor, SkillDetail, SkillLibrary, SkillLibraryVersion, ConfirmSkillReviewDraftResult } from "@sciencediscovery/schema";
import { SkillCatalog } from "@sciencediscovery/specialist";
import { repositoryRoot } from "./bootstrap/config.js";
import { agentApiFixture } from "../../../test/helpers/agent-api-fixture.js";
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "model:mock", "os:linux", "arch:amd64", "arch:arm64", "status:external", "fixture:privileged"] });

async function denyManagedIndex(context: { after(callback: () => Promise<unknown>): void }, directory: string) {
  const source = `import ctypes,os,struct,sys
c=ctypes.CDLL(None,use_errno=True);fd=c.fanotify_init(5,os.O_RDONLY)
if fd<0: raise OSError(ctypes.get_errno(),'fanotify_init')
if c.fanotify_mark(fd,1,ctypes.c_uint64(0x08010000),-100,sys.argv[1].encode())<0: raise OSError(ctypes.get_errno(),'fanotify_mark')
print('OWNED_MANAGED_INDEX_READY',flush=True)
denied=False
while not denied:
 data=os.read(fd,4096);offset=0
 while offset+24<=len(data):
  length,version,reserved,metadata,mask,event,pid=struct.unpack_from('IBBHQii',data,offset);offset+=length
  if event<0: raise RuntimeError('fanotify queue overflow')
  path=os.readlink('/proc/self/fd/'+str(event));reject=os.path.basename(path).startswith('.catalog-')
  os.write(fd,struct.pack('iI',event,2 if reject else 1));os.close(event)
  if reject: print('OWNED_MANAGED_INDEX_DENIED',flush=True);denied=True
os.close(fd)
`;
  const child = spawn("python3", ["-c", source, directory], { stdio: ["ignore", "pipe", "pipe"] });
  let output = ""; child.stdout.on("data", bytes => { output += bytes; }); child.stderr.on("data", bytes => { output += bytes; });
  const completed = once(child, "exit");
  context.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await completed; } });
  const deadline = Date.now() + 10_000;
  while (!output.includes("OWNED_MANAGED_INDEX_READY")) { assert.equal(child.exitCode, null, output); assert.ok(Date.now() < deadline, output); await new Promise(done => setTimeout(done, 20)); }
  return { completed, output: () => output };
}

test("R2-PKG-002 a durable reviewed Library publication reconciles after real managed index denial and API restart without duplicate versions", { timeout: 180_000 }, async context => {
  assert.equal(process.getuid?.(), 0, "owned fanotify permission denial requires root");
  const api = await agentApiFixture(context, { model: "owned-draft-model", token: "owned-draft-token" }), skillId = "owned-reviewed-install", libraryId = "owned-reviewed-recovery";
  await api.stop();
  const seed = new SkillCatalog(api.root, repositoryRoot); await seed.load();
  const created = await seed.createReviewDraft({ name: skillId, description: "Owned publication followed by managed installation recovery.", instructions: "# Owned workflow\n\nUse the reviewed checklist.",
    resources: [{ path: "references/checklist.md", content: "UNREVIEWED_OWNED_PROPOSAL" }] }, { source: "agent", sessionId: "owned-source-session" });
  await api.start();
  const detailResponse = await api.request(`/api/skill-review-drafts/${created.draftId}`); assert.equal(detailResponse.status, 200);
  const draft = await detailResponse.json() as SkillReviewDraft;
  const files = draft.files.map(file => { assert.equal(typeof file.content, "string"); return { path: file.path, content: file.path === "references/checklist.md" ? "EXACT_USER_REVIEWED_OWNED_BYTES" : file.content! }; });
  const request = { libraryId, expectedUpdatedAt: draft.updatedAt, sourceVersionId: `draft:${draft.draftId}`, files };
  assert.equal((await api.json("/api/skill-libraries", { id: libraryId, name: "Owned reviewed recovery" }, "POST")).status, 201);
  const versions = async () => await (await api.request(`/api/skill-libraries/${libraryId}/versions`)).json() as SkillLibraryVersion[];
  const skills = async () => await (await api.request("/api/skills")).json() as SkillDescriptor[];
  const fault = await denyManagedIndex(context, resolve(api.root, "skills"));
  const failed = await api.json(`/api/skill-review-drafts/${draft.draftId}/confirm`, request, "POST");
  assert.equal(failed.status, 500, await failed.clone().text()); assert.equal((await fault.completed)[0], 0, fault.output()); assert.match(fault.output(), /OWNED_MANAGED_INDEX_DENIED/u);
  const published = await versions(); assert.equal(published.length, 1); const first = published[0]!;
  assert.equal((first.evaluation?.review as { draftId: string }).draftId, draft.draftId);
  const reviewedHash = first.skills.find(skill => skill.id === skillId)!.hash;
  assert.ok(!(await skills()).some(skill => skill.id === skillId), "a published Library is not an installed managed Skill");
  const pending = await (await api.request(`/api/skill-review-drafts/${draft.draftId}`)).json() as SkillReviewDraft;
  assert.equal(pending.updatedAt, request.expectedUpdatedAt);
  await api.stop(); await api.start();
  assert.ok(!(await skills()).some(skill => skill.id === skillId)); assert.equal((await versions()).length, 1);
  assert.equal((await (await api.request(`/api/skill-review-drafts/${draft.draftId}`)).json() as SkillReviewDraft).updatedAt, request.expectedUpdatedAt);
  // An unrelated publication advances the Library head. Recovery must find
  // the original reviewed receipt in its ancestry, without undoing this head.
  const unrelated = await api.json(`/api/skill-libraries/${libraryId}/versions`, { author: { kind: "user" }, baseVersionId: first.id, operations: [{ type: "upsert", package: { files: [{ path: "SKILL.md", content: "---\nname: owned-unrelated-package\ndescription: Independent owned publication.\n---\n\nKeep this package unchanged.\n" }] } }] }, "POST");
  assert.equal(unrelated.status, 201); const beforeRetry = await versions(); assert.equal(beforeRetry.length, 2);
  const headBeforeRetry = beforeRetry.find(version => version.id !== first.id)!;
  const assertUnrelatedHeadPreserved = async () => {
    const current = await (await api.request(`/api/skill-libraries/${libraryId}`)).json() as SkillLibrary;
    assert.equal(current.headVersionId, headBeforeRetry.id, "recovery must preserve the unrelated current head");
    const head = await (await api.request(`/api/skill-libraries/${libraryId}/versions/${current.headVersionId}`)).json() as SkillLibraryVersion;
    assert.deepEqual(head.skills, headBeforeRetry.skills);
    assert.ok(head.skills.some(skill => skill.id === "owned-unrelated-package"));
  };
  const retry = await api.json(`/api/skill-review-drafts/${draft.draftId}/confirm`, request, "POST"); assert.equal(retry.status, 201, await retry.clone().text());
  const result = await retry.json() as ConfirmSkillReviewDraftResult;
  assert.equal((await versions()).length, 2, "retrying the same reviewed draft must not publish a third meaningless Library version");
  assert.equal(result.versionId, first.id); assert.equal(result.skillId, skillId);
  await assertUnrelatedHeadPreserved();
  const installed = await (await api.request(`/api/skills/${skillId}`)).json() as SkillDetail;
  assert.equal(installed.hash, reviewedHash); assert.equal(installed.currentRevision, 1);
  assert.equal((await api.request(`/api/skill-review-drafts/${draft.draftId}`)).status, 404);
  assert.deepEqual(await (await api.request("/api/skill-review-drafts")).json(), []);
  await api.stop();
  const reloaded = new SkillCatalog(api.root, repositoryRoot); await reloaded.load();
  const resolved = reloaded.resolve([skillId]); assert.equal(resolved.length, 1); assert.equal(resolved[0]!.hash, reviewedHash);
  assert.equal(reloaded.get(skillId)?.currentRevision, 1); assert.equal(reloaded.readCurrentResource(skillId, "references/checklist.md").content, "EXACT_USER_REVIEWED_OWNED_BYTES");
  await api.start(); assert.equal((await versions()).length, 2); assert.ok((await versions()).some(version => version.id === headBeforeRetry.id));
  await assertUnrelatedHeadPreserved();
  assert.equal((await (await api.request(`/api/skills/${skillId}`)).json() as SkillDetail).hash, reviewedHash);

  // Same bytes under a different draft are a new reviewed publication. Hold
  // its managed install too, then change the audited bytes on its retry: that
  // same-draft, different-hash request must publish a distinct version.
  await api.stop();
  const nextCatalog = new SkillCatalog(api.root, repositoryRoot); await nextCatalog.load();
  const nextDraft = await nextCatalog.createReviewDraft({ name: skillId, description: "Owned publication followed by managed installation recovery.", instructions: "# Owned workflow\n\nUse the reviewed checklist.",
    resources: [{ path: "references/checklist.md", content: "EXACT_USER_REVIEWED_OWNED_BYTES" }] }, { source: "agent", sessionId: "owned-source-session" });
  assert.notEqual(nextDraft.draftId, draft.draftId); await api.start();
  const secondRequest = { ...request, expectedUpdatedAt: nextDraft.updatedAt, sourceVersionId: `draft:${nextDraft.draftId}` };
  const secondFault = await denyManagedIndex(context, resolve(api.root, "skills"));
  assert.equal((await api.json(`/api/skill-review-drafts/${nextDraft.draftId}/confirm`, secondRequest, "POST")).status, 500);
  assert.equal((await secondFault.completed)[0], 0, secondFault.output());
  const differentDraftVersions = await versions(); assert.equal(differentDraftVersions.length, 3, "a new draft identity must not reuse the old publication");
  const secondPublication = differentDraftVersions.find(version => (version.evaluation?.review as { draftId?: string } | undefined)?.draftId === nextDraft.draftId)!;
  assert.ok(secondPublication); assert.notEqual(secondPublication.id, first.id); assert.equal(secondPublication.skills.find(skill => skill.id === skillId)!.hash, reviewedHash);
  assert.equal((await (await api.request(`/api/skills/${skillId}`)).json() as SkillDetail).currentRevision, 1, "failed new install keeps the earlier managed revision");
  await api.stop(); await api.start();
  const changedRequest = { ...secondRequest, files: files.map(file => ({ ...file, content: file.path === "references/checklist.md" ? "CHANGED_USER_REVIEWED_OWNED_BYTES" : file.content })) };
  const changed = await api.json(`/api/skill-review-drafts/${nextDraft.draftId}/confirm`, changedRequest, "POST"); assert.equal(changed.status, 201, await changed.clone().text());
  const changedResult = await changed.json() as ConfirmSkillReviewDraftResult;
  const finalVersions = await versions(); assert.equal(finalVersions.length, 4, "different reviewed bytes are a new publication even for the same pending draft");
  assert.notEqual(changedResult.versionId, secondPublication.id);
  const changedHash = finalVersions.find(version => version.id === changedResult.versionId)!.skills.find(skill => skill.id === skillId)!.hash; assert.notEqual(changedHash, reviewedHash);
  assert.equal((await api.request(`/api/skill-review-drafts/${nextDraft.draftId}`)).status, 404);
  assert.equal((await skills()).filter(skill => skill.id === skillId).length, 1);
  await api.stop(); const finalCatalog = new SkillCatalog(api.root, repositoryRoot); await finalCatalog.load();
  assert.equal(finalCatalog.resolve([skillId])[0]!.hash, changedHash); assert.equal(finalCatalog.get(skillId)?.currentRevision, 2);
  assert.equal(finalCatalog.readCurrentResource(skillId, "references/checklist.md").content, "CHANGED_USER_REVIEWED_OWNED_BYTES");
  await api.start(); assert.equal((await versions()).length, 4);
});
