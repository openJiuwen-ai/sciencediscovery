// This opaque, short-lived namespace is metadata for an authenticated detail
// response only. It is neither an access grant nor part of an exported session.
import { createHash, randomUUID } from "node:crypto";
import type { SessionDetail } from "@sciencediscovery/schema";

export function createCopyRetryScope() {
  const instance = randomUUID();
  return (session: Pick<SessionDetail, "id" | "projectId" | "researchSnapshot">): string | undefined => {
    const source = session.researchSnapshot;
    if (source?.role !== "imported_snapshot" || source.state !== "ready"
      || source.continuationAvailable !== true || !source.operationId || !session.id || !session.projectId) return;
    // A package may supply several sessions. Each has its own POST and retry.
    return createHash("sha256")
      .update(JSON.stringify([instance, session.projectId, session.id, source.operationId]))
      .digest("hex");
  };
}
