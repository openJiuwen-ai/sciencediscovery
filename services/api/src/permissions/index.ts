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
import { shortErrorMessage } from "@sciencediscovery/operational-logging";
import { PermissionWaitExpiredError } from "@sciencediscovery/schema";
import type { ExternalPermissionWait, PermissionRequest, RemoteJob, RunStreamEvent } from "@sciencediscovery/schema";

import { GovernedDownloadManager } from "@sciencediscovery/artifact-manager";
import { ProvenanceRecorder } from "@sciencediscovery/provenance";
import { runLog } from "../logging.js";
import { SessionStore } from "../store.js";

type RunEventSink = (event: RunStreamEvent) => void | Promise<void>;

export { PermissionDecisionQueue } from "@sciencediscovery/governance";

export async function waitForPermissionDecision(
  store: SessionStore,
  request: PermissionRequest,
  /** The effective limit: the run-level setting, already narrowed to an
   *  external executor's remaining pause when one bounds it (#2516). */
  timeoutMs: number,
  signal?: AbortSignal,
  runWait?: {
    emit: RunEventSink;
    runId: string;
    sessionId: string;
  },
  externalWait?: ExternalPermissionWait,
): Promise<PermissionRequest> {
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : undefined;
  let blocked = false;
  let resolvedEmitted = false;
  const resumeBlockedRun = async (reason: string) => {
    if (!blocked || !runWait) return;
    const running = await store.updateSessionRunStatusIfCurrent(runWait.sessionId, runWait.runId, "blocked", "running", {
      blockedReason: undefined,
    });
    if (running) await runWait.emit({ reason, run: running, status: "running", type: "run.status" });
    blocked = false;
  };
  /**
   * The cleanup publishes on the same store that just failed, so its own
   * failure is a second, less informative error. Reporting it and carrying on
   * keeps the reason the wait ended: incident B in #2127 was exactly this —
   * the permission wait's real cause replaced by a `Run not found` raised by
   * the publication inside its own `catch`.
   */
  const reportCleanupFailure = (error: unknown) => {
    runLog.warn("permission_wait_cleanup_unpublished", {
      errorMessage: shortErrorMessage(error instanceof Error ? error.message : String(error)),
      requestId: request.id,
    });
  };
  const cancelAbandonedWait = async (reason: string) => {
    const cancelled = await store.cancelPendingPermissionRequest(request.id);
    if (cancelled && runWait) await runWait.emit({ request: cancelled, type: "permission.resolved" });
    await resumeBlockedRun(reason);
  };
  /**
   * The wait ran out with nobody answering (#1765).
   *
   * Retires the request as `expired`, not `cancelled`: the user never decided
   * anything, and `cancelled` already means "the run ended underneath it".
   * The request is kept rather than withdrawn so the card can stay on screen —
   * an authorization question that was asked and never answered is part of the
   * transcript, not a detail to erase.
   *
   * The run is left where it is. Unlike the other two exits this one does not
   * hand the run back to the caller as `running`, because the caller is about to
   * throw: an announcement that the run resumed would be withdrawn one frame
   * later when the run reaches `failed`, and the transcript would flicker
   * through a live state on its way to a terminal one. The run stays `blocked`
   * until `executeAgentRun`'s `finally` writes the status it really ended in.
   */
  const expireAbandonedWait = async () => {
    const expired = await store.expirePendingPermissionRequest(request.id);
    if (expired && runWait) await runWait.emit({ request: expired, type: "permission.resolved" });
  };
  /**
   * The failure that ends the run, naming the request rather than only the
   * duration: the person who comes back to a failed turn needs to know which
   * question went unanswered — action, resource, and id.
   *
   * `fatal` is what makes this end the run instead of becoming an error tool
   * result the model works around. Without it the caller's `requestApproval`
   * returns "deny", the model continues, and the turn can complete while
   * claiming it did what it never did (#1765).
   */
  /**
   * The cause the executor reported. Only its own close — or a pause whose
   * stated deadline has already passed — is attributed to the executor; a
   * run-level limit that ends the wait first keeps the original wording (#2516).
   */
  const pauseExpired = (): boolean => {
    const expiresAt = externalWait?.expiresAt ? Date.parse(externalWait.expiresAt) : Number.NaN;
    return Number.isFinite(expiresAt) && expiresAt <= Date.now();
  };
  const externalClosure = (): string | undefined =>
    externalWait?.closedReason ?? (pauseExpired() ? "action_expired" : undefined);
  /**
   * Re-read the executor before a decision is allowed to run anything.
   *
   * A failed read keeps the wait open (it still ends on its own bounds), but it
   * is recorded: a bridge that keeps failing must not be invisible. The clock is
   * checked after the read because Hyperbot's expire sweep can lag the pause
   * timestamps it issued, so a deadline that has passed is closed even when the
   * executor still reports the wait (#2516 review).
   */
  const recheckExternal = async (): Promise<string | undefined> => {
    if (!externalWait) return undefined;
    if (externalWait.closedReason) return externalWait.closedReason;
    if (externalWait.checkClosed) {
      try {
        const checked = await externalWait.checkClosed();
        if (checked) return checked;
      } catch (error) {
        runLog.warn("permission_wait_recheck_failed", {
          errorMessage: shortErrorMessage(error instanceof Error ? error.message : String(error)),
          requestId: request.id,
        });
      }
    }
    return pauseExpired() ? "action_expired" : undefined;
  };
  const expiredWait = (closedBy = externalClosure()) => new PermissionWaitExpiredError(
    { action: request.action, id: request.id, resource: request.resource, summary: request.summary },
    timeoutMs,
    closedBy,
  );
  let expiredElsewhere = false;
  /** A decision the person made; the external re-check runs before returning it. */
  let decided: PermissionRequest | undefined;
  try {
    while (deadline === undefined || Date.now() < deadline) {
      const current = store.getPermissionRequest(request.id);
      if (!current) throw new Error("Permission request disappeared before it was decided");
      if (current.state !== "pending") {
        if (runWait && !resolvedEmitted) {
          await runWait.emit({ request: current, type: "permission.resolved" });
          resolvedEmitted = true;
        }
        // An expired question is one that was asked and never answered — retired
        // by this wait's own deadline, or by another exit that gave up on it at
        // the same moment. It ends the run on the same terms as the timeout
        // below. Returning it instead would let the caller read "deny" and carry
        // on: the exact shape of the bug this change is about, reachable through
        // a second path. Left as a flag rather than thrown here so the throw
        // does not pass through the abort handler below, which would record the
        // request as `cancelled` on its way out.
        if (current.state === "expired") {
          expiredElsewhere = true;
          break;
        }
        await resumeBlockedRun("Permission decision received");
        if (current.state === "cancelled" || current.state === "denied") {
          decided = current;
          break;
        }
        if (current.decisionEpochId && store.getPermissionEpoch(current.decisionEpochId)) {
          decided = current;
          break;
        }
      }
      // The executor ended its pause before the run-level limit did (or while
      // that limit is unlimited). Its close is the effective end of this wait.
      if (externalWait?.closedReason) break;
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
    // request is cancelled, which is what `cancelled` is for. This cleanup
    // publishes too, so it is allowed to fail without replacing `error`.
    await cancelAbandonedWait("Permission wait ended").catch(reportCleanupFailure);
    throw error;
  }
  // Only when the deadline is what expired it. A request already `expired` by
  // another exit is not touched again — re-retiring it would move `decidedAt`
  // forward and make the record read as if this wait had run out later than it
  // did.
  if (decided) {
    // The person answered, but the executor may have ended its pause while the
    // card was open. Re-read it before returning `allowed`, so nothing runs on a
    // wait that is already closed (#2516).
    const closedBy = decided.state === "allowed" ? await recheckExternal() : undefined;
    if (closedBy) throw expiredWait(closedBy);
    return decided;
  }
  if (!expiredElsewhere) await expireAbandonedWait().catch(reportCleanupFailure);
  throw expiredWait();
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
