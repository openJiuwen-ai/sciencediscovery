import type { Project, Session } from "../../src/api/types.js";

const timestamp = "2026-01-01T00:00:00.000Z";

/** Typed records shared by action-only hook fixtures that do not run boot. */
export function catalogSession(id: string): Session {
  return {
    id, title: `Session ${id}`, projectId: "p", modelId: "m",
    createdAt: timestamp, updatedAt: timestamp,
    approvalMode: "ask_for_dangerous", permissionEpochId: `epoch-${id}`,
    enabledConnectorIds: [], enabledSkillIds: [], settingsOverrides: {},
    reviewCriteria: [], reviewMode: "auto", semanticReviewEnabled: false,
    reviewerAutomaticReviewEnabled: false, reviewerSpecialistLevel: "quick",
  };
}

export function workspaceCatalog(initial: string[] = []) {
  const sessions = new Map(initial.map(id => [id, catalogSession(id)]));
  const project: Project = { id: "p", name: "P", createdAt: timestamp, remoteRunnerHostIds: [], settingsOverrides: {} };
  const inbox: Project = { ...project, id: "inbox", name: "Inbox", kind: "inbox" };
  return {
    sessions,
    setActiveRun(id: string, activeRun: Session["activeRun"]) {
      const session = sessions.get(id) ?? catalogSession(id);
      sessions.set(id, { ...session, activeRun });
    },
    remember(id: string) {
      if (!sessions.has(id)) sessions.set(id, catalogSession(id));
      return sessions.get(id)!;
    },
    reply(path: string, method = "GET") {
      if (path === "/api/inbox" && method === "POST") return inbox;
      if (path === "/api/projects" && method === "GET") return [project];
      if (path === "/api/projects/p/sessions?state=all" && method === "GET") return [...sessions.values()];
      if (path === "/api/projects/inbox/sessions?state=all" && method === "GET") return [];
      return undefined;
    },
  };
}
