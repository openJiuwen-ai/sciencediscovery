import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ArtifactCandidate, ArtifactJob, ArtifactPlan } from "@sciencediscovery/schema";
import { SessionStore } from "./store.js";

export async function seedInterruptedDownload(root: string, bytes: Buffer, state: "running" | "verifying", prefixBytes: number,
  candidateOverrides: Partial<ArtifactCandidate> = {}) {
  const store = new SessionStore(root); await store.load();
  try {
    const project = await store.createProject(`owned download recovery ${randomUUID()}`);
    const session = await store.createSession(project.id, "owned interrupted download", {}, {}, { allowUnconfiguredModel: true });
    const id = randomUUID(), candidateId = `owned-${id}`, path = `downloads/${id}.pdf`;
    const permission = await store.requestPermission(session.id, "artifact_download", `artifact:pubmed:${candidateId}:workspace:${path}`, "Download the owned PDF");
    assert.equal(permission.allowed, false); if (permission.allowed) throw new Error("Expected a real permission request");
    await store.decidePermissionRequest(permission.request.id, "allow_once");
    const authorizationId = store.getPermissionRequest(permission.request.id)!.permissionAuthorizationId!; assert.ok(authorizationId);
    const timestamp = new Date().toISOString();
    const candidate: ArtifactCandidate = {
      id: candidateId, sourceId: "pubmed", sourceRecordId: "12345678", logicalName: `${id}.pdf`,
      attribution: "owned fixture", license: "owned fixture", format: "pdf", kind: "paper", mimeType: "application/pdf",
      expectedBytes: bytes.length, checksum: { algorithm: "sha256", value: createHash("sha256").update(bytes).digest("hex") },
      sourceUrl: "https://eutils.ncbi.nlm.nih.gov/owned-recovery.pdf", ...candidateOverrides,
    };
    const plan: ArtifactPlan = { id: `plan-${id}`, sessionId: session.id, sourceId: "pubmed", sourceRecordId: "12345678", mcpInvocationId: `historical-${id}`, toolId: "search", candidates: [candidate], selectedCandidateId: candidateId, destination: { type: "workspace", path }, state: "approved", permissionRequestId: permission.request.id, permissionAuthorizationId: authorizationId, createdAt: timestamp };
    const job: ArtifactJob = { id: `job-${id}`, projectId: project.id, sessionId: session.id, planId: plan.id, sourceId: plan.sourceId, sourceRecordId: plan.sourceRecordId, permissionAuthorizationId: authorizationId, state, attempts: 1, maxAttempts: 3, createdAt: timestamp, updatedAt: timestamp, stagingPath: `.sciencediscovery/staging/job-${id}.part`, progress: { bytesDownloaded: prefixBytes, filesCompleted: 0, filesTotal: 1, totalBytes: bytes.length } };
    await store.appendArtifactPlan(plan); await store.appendArtifactJob(job);
    const staging = join(store.workspacePath(session.id), job.stagingPath!); const final = join(store.workspacePath(session.id), path);
    await mkdir(dirname(staging), { recursive: true }); await writeFile(staging, bytes.subarray(0, prefixBytes));
    return { project, session, plan, job, staging, final };
  } finally { store.close(); }
}
