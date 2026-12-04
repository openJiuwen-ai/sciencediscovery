// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { setTimeout as delay } from "node:timers/promises";

import { RemoteComputeClient } from "@sciencediscovery/executor";
import type { PermissionRequest, RemoteJob, RunStreamEvent } from "@sciencediscovery/schema";

import { GovernedDownloadManager } from "@sciencediscovery/artifact-manager";
import { ProvenanceRecorder } from "@sciencediscovery/provenance";
import { SessionStore } from "../store.js";

type RunEventSink = (event: RunStreamEvent) => void | Promise<void>;

export { PermissionDecisionQueue } from "@sciencediscovery/governance";

export async function waitForPermissionDecision(
  store: SessionStore,
  request: PermissionRequest,
  timeoutMs: number,
  signal?: AbortSignal,
  runWait?: {
    emit: RunEventSink;
    runId: string;
    sessionId: string;
  },
): Promise<PermissionRequest> {
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : undefined;
  let blocked = false;
  let resolvedEmitted = false;
  /** The wait this run is parked on, remembered so the terminal record can name
   *  it (#1765). `blockedReason` is cleared the moment the run resumes, so
   *  without this the only remaining evidence would be a tool-result string. */
  const endedOn = (outcome: "cancelled" | "expired") => ({
    action: request.action,
    kind: "permission" as const,
    outcome,
    requestId: request.id,
    resource: request.resource,
    ...(request.waitTimeoutMs === undefined ? {} : { waitTimeoutMs: request.waitTimeoutMs }),
  });
  const resumeBlockedRun = async (reason: string, ended?: "cancelled" | "expired") => {
    if (!blocked || !runWait) return;
    const running = await store.updateSessionRunStatusIfCurrent(runWait.sessionId, runWait.runId, "blocked", "running", {
      blockedReason: undefined,
      // Set only by a wait that ended without an answer — that is what makes it
      // the reason the run stops. An answered wait resumes the run, so the field
      // is cleared rather than left over from an earlier wait in the same run.
      endedOn: ended === undefined ? undefined : endedOn(ended),
    });
    if (running) await runWait.emit({ reason, run: running, status: "running", type: "run.status" });
    blocked = false;
  };
  const cancelAbandonedWait = async (reason: string) => {
    const cancelled = await store.cancelPendingPermissionRequest(request.id);
    if (cancelled && runWait) await runWait.emit({ request: cancelled, type: "permission.resolved" });
    await resumeBlockedRun(reason, "cancelled");
  };
  /**
   * The wait ran out with nobody answering (#1765).
   *
   * Retires the request as `expired`, not `cancelled`: the user never decided
   * anything, and `cancelled` already means "the run ended underneath it".
   * The request is kept rather than withdrawn so the card can stay on screen —
   * an authorization question that was asked and never answered is part of the
   * transcript, not a detail to erase.
   */
  const expireAbandonedWait = async (reason: string) => {
    const expired = await store.expirePendingPermissionRequest(request.id);
    if (expired && runWait) await runWait.emit({ request: expired, type: "permission.resolved" });
    await resumeBlockedRun(reason, "expired");
  };
  try {
    while (deadline === undefined || Date.now() < deadline) {
      const current = store.getPermissionRequest(request.id);
      if (!current) throw new Error("Permission request disappeared before it was decided");
      if (current.state !== "pending") {
        if (runWait && !resolvedEmitted) {
          await runWait.emit({ request: current, type: "permission.resolved" });
          resolvedEmitted = true;
        }
        await resumeBlockedRun("Permission decision received");
        // An expired question is a decided-as-unanswered one: it ends the wait
        // here, and the caller turns it into a failure that names the request.
        if (current.state === "cancelled" || current.state === "denied" || current.state === "expired") return current;
        if (current.decisionEpochId && store.getPermissionEpoch(current.decisionEpochId)) return current;
      }
      if (!blocked && runWait) {
        const blockedRun = await store.updateSessionRunStatusIfCurrent(runWait.sessionId, runWait.runId, "running", "blocked", {
          blockedReason: { kind: "permission", requestId: request.id },
        });
        if (blockedRun) {
          blocked = true;
          await runWait.emit({ reason: "Waiting for permission decision", run: blockedRun, status: "blocked", type: "run.status" });
        }
      }
      await delay(100, undefined, signal ? { signal } : undefined);
    }
  } catch (error) {
    // A signal-driven abort or a vanished record is not an expired wait: the
    // request is cancelled, which is what `cancelled` is for.
    await cancelAbandonedWait("Permission wait ended");
    throw error;
  }
  await expireAbandonedWait("Permission wait timed out");
  // Names the request, not just the duration: the run that ends here has to say
  // which question went unanswered — action, resource, and id — because the
  // person who comes back to a failed turn needs to know what was being asked.
  throw new Error(
    `Permission wait timed out after ${timeoutMs} ms: ${request.action} ${request.resource} (request ${request.id}). ${request.summary}`,
  );
}

export async function startApprovedRemoteJob(
  job: RemoteJob,
  store: SessionStore,
  remoteCompute: RemoteComputeClient,
  provenanceRecorder: ProvenanceRecorder,
): Promise<RemoteJob> {
  // Old pending permission cards may survive an upgrade. Resolving one must
  // never revive the removed bare-SSH execution path.
  if (job.state !== "approved") return job;
  return await store.updateRemoteJob({
    ...job,
    state: "failed",
    error: "Independent SSH/SLURM jobs were retired; use a sandboxed Runner.",
    finishedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
}

export async function advanceResolvedPermissionRequests(
  requests: PermissionRequest[],
  store: SessionStore,
  artifactManager: GovernedDownloadManager,
  remoteCompute: RemoteComputeClient,
  provenanceRecorder: ProvenanceRecorder,
): Promise<{
  artifactApprovals: Awaited<ReturnType<GovernedDownloadManager["approveByPermissionRequest"]>>;
  remoteJobs: RemoteJob[];
}> {
  const artifactApprovals: Awaited<ReturnType<GovernedDownloadManager["approveByPermissionRequest"]>> = [];
  const remoteJobs: RemoteJob[] = [];
  for (const permissionRequest of requests) {
    if (permissionRequest.action === "artifact_download" && permissionRequest.state === "allowed") {
      artifactApprovals.push(...await artifactManager.approveByPermissionRequest(permissionRequest.id));
    }
    if (permissionRequest.action === "remote_job") {
      const remoteJob = await store.applyRemoteJobPermissionDecision(permissionRequest.id);
      if (remoteJob) {
        remoteJobs.push(await startApprovedRemoteJob(remoteJob, store, remoteCompute, provenanceRecorder));
      }
    }
  }
  return { artifactApprovals, remoteJobs };
}
