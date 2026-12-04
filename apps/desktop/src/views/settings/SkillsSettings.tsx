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

import { useEffect, useRef, useState, type ReactNode } from "react";

import { ApiRequestError, type ApiClient } from "../../api/client.js";
import {
  deleteSkill,
  exportSkillPackage,
  getJiuwenSwarmSkills,
  getSkillDeletionImpact,
  getSkillMarketplaceCatalog,
  installSkillMarketplaceEntry,
  listSkills,
  setJiuwenSwarmSkillEnabled,
  setJiuwenSwarmSkillEnabledById,
  setJiuwenSwarmSkillsEnabled,
} from "../../api/settings.js";
import type {
  GitSkillImportJob,
  JiuwenSwarmSkill,
  JiuwenSwarmSkillSwitchResult,
  JiuwenSwarmSkillSwitchTarget,
  SkillDescriptor,
  SkillDetail,
  SkillMarketplaceCatalog,
  SkillMarketplaceEntry,
  SkillMarketplaceInstallation,
  StartGitSkillImportJobRequest,
} from "../../api/types.js";
import type { ConfirmRequest } from "../../app/use-workspace.js";
import {
  dismissGitSkillImportJob,
  enableCreatedSkills,
  resumeGitSkillImport,
  retryEnableCreatedSkills,
  startGitSkillImportInBackground,
  subscribeGitSkillImportEnableFailure,
  subscribeGitSkillImportJob,
  type GitSkillImportEnableFailure,
} from "../../app/git-skill-import-job.js";
import { saveSkillPackage } from "../../app/skill-export.js";
import { skillMark } from "../../app/slash.js";
import { useLoaded } from "../../app/use-loaded.js";
import { TEXT } from "../../text.js";
import { SkillAddMenu } from "./SkillAddMenu.js";
import { SkillDialog } from "./SkillDialog.js";
import { SkillToasts, type SkillToastItem } from "./SkillToasts.js";
import { SkillDetailView } from "./SkillDetailView.js";
import { SkillFileEditorView } from "./SkillFileEditorView.js";
import { SkillForm } from "./SkillForm.js";
import { SkillGitImportView } from "./SkillGitImportView.js";
import { SkillMarketplaceDetailView } from "./SkillMarketplaceDetailView.js";
import { SkillMarketplaceView } from "./SkillMarketplaceView.js";
import { SkillRowMenu, type SkillRowAction } from "./SkillRowMenu.js";
import {
  isSkillHubDisabled,
  marketplaceRemedy,
  withInstallation,
  type MarketplaceInstallFailure,
} from "./skill-marketplace.js";
import { markTone } from "./skill-tone.js";
import { SkillUploadView } from "./SkillUploadView.js";
import { BulkToggles, CatalogSearch, LoadGate, Switch } from "./rows.js";

interface Props {
  client: ApiClient;
  /** The workspace's one confirmation dialog. A package is deleted only
   *  through it; without it the pane does not offer a deletion at all. */
  onConfirm?: (request: ConfirmRequest) => void;
}

/**
 * Which page of 技能 is showing.
 *
 * Adding and editing used to be modal forms over the list. A Skill is a small
 * document with files, though, and a modal put the list one layer away from
 * the thing the user was comparing it with; the pane now swaps instead, and
 * the header's back control is the only way out of any page below `list`.
 */
type SkillView =
  | { kind: "list" }
  | { kind: "create" }
  | { description: string; id: string; kind: "detail"; name: string; tab?: "basic" | "files" }
  | { id: string; kind: "edit"; name: string }
  | { kind: "marketplace" }
  | { assetId: string; kind: "marketplace-detail"; name: string };

/** The two ways in that stay on the list: both are dialogs over it, as the
 *  handoff draws them, so the page behind them keeps its scroll and its rows. */
type SkillDialogKind = "git" | "upload";

interface SkillPage {
  switchesAvailable: boolean;
  switchError?: string;
  native: boolean;
  enabled: string[];
  /** JiuwenSwarm's own name for each installed ScienceDiscovery skill. It can
   *  differ from the id: a name JiuwenSwarm already uses renames the import. */
  installedNames: Record<string, string>;
  jiuwenSwarmSkills: JiuwenSwarmSkill[];
  skills: SkillDescriptor[];
}

/** One row a bulk switch covers: its stable key, the target to send, and the
 *  value the page currently shows. */
interface SkillRow {
  key: string;
  name: string;
  skillId?: string;
  target: JiuwenSwarmSkillSwitchTarget;
}

/** The key a row's optimistic intent is kept under. Ids and JiuwenSwarm names
 *  are separate namespaces: a catalog skill and a JiuwenSwarm skill can share a name. */
function catalogKey(skillId: string): string {
  return `id:${skillId}`;
}

function jiuwenKey(name: string): string {
  return `name:${name}`;
}

function withoutKey(intent: Record<string, boolean>, key: string): Record<string, boolean> {
  const next = { ...intent };
  delete next[key];
  return next;
}

/** What the last server answer says about a row, or undefined if the row is gone. */
function serverValue(page: SkillPage, key: string): boolean | undefined {
  if (key.startsWith("id:")) return page.enabled.includes(key.slice(3));
  return page.jiuwenSwarmSkills.find((skill) => skill.name === key.slice(5))?.enabled;
}

/**
 * One row a bulk action covers, with the target to send for it.
 *
 * A catalog skill brings the JiuwenSwarm name it is installed as when the page
 * knows it, which is what keeps the bulk write free of a lookup per skill. A
 * skill JiuwenSwarm does not have yet goes by id, and the server imports it
 * only if the action needs it there. A bundled package that failed to load has
 * no package to switch, so it is not a bulk target.
 */
function skillRow(skill: SkillDescriptor | JiuwenSwarmSkill, installedNames: Record<string, string>): SkillRow | undefined {
  if ("id" in skill && skill.loadFailure !== undefined) return undefined;
  return "id" in skill
    ? {
      key: catalogKey(skill.id),
      name: skill.name,
      skillId: skill.id,
      target: {
        skillId: skill.id,
        ...(installedNames[skill.id] === undefined ? {} : { name: installedNames[skill.id] }),
      },
    }
    : { key: jiuwenKey(skill.name), name: skill.name, target: { name: skill.name } };
}

/** The rows a bulk action may write: the visible ones, minus any bundled
 *  package the loader skipped. Its card says it failed; it has no package to
 *  import into JiuwenSwarm, so it is never part of "enable everything". */
function bulkTargets(page: SkillPage, scope: SkillScope, term: string): SkillRow[] {
  return visibleRows(page, scope, term).flatMap((row) => {
    const target = skillRow(row.skill, page.installedNames ?? {});
    return target === undefined ? [] : [target];
  });
}

/** The result that belongs to a row: by id when its target had one, else by name. */
function resultFor(row: SkillRow, results: readonly JiuwenSwarmSkillSwitchResult[]): JiuwenSwarmSkillSwitchResult | undefined {
  return row.skillId === undefined
    ? results.find((result) => result.skillId === undefined && result.name === row.name)
    : results.find((result) => result.skillId === row.skillId);
}

function setSkillEnabled(client: ApiClient, skill: SkillDescriptor | JiuwenSwarmSkill, enabled: boolean): Promise<void> {
  return "id" in skill
    ? setJiuwenSwarmSkillEnabledById(client, skill.id, enabled)
    : setJiuwenSwarmSkillEnabled(client, skill.name, enabled);
}

/** Which tab holds a row: 官方 for a package that ships with the app, 我的 for
 *  one the user brought in.
 *
 *  A catalog row says `built-in` or `managed`; a row only JiuwenSwarm knows
 *  says `builtin` for its own bundled skills and anything else for the ones
 *  installed beside them. The two vocabularies name the same split. */
type SkillScope = "all" | "mine" | "official";

function rowScope(skill: SkillDescriptor | JiuwenSwarmSkill): Exclude<SkillScope, "all"> {
  return skill.source === "built-in" || skill.source === "builtin" ? "official" : "mine";
}

/** The rows the list is showing: the search narrows by name, the tab by scope.
 *  The toolbar's bulk pair sits outside the list but writes to these same
 *  rows, so both read them through this one function. */
function visibleRows(page: SkillPage, scope: SkillScope, term: string) {
  // The search matches names only: descriptions are long prose, and a word
  // that happens to appear in one is a poor reason to keep a package while
  // the user is hunting for a name they remember.
  const matches = (name: string) => term === "" || name.toLowerCase().includes(term);
  return [
    ...page.skills.filter((skill) => matches(skill.name)).map((skill) => ({ kind: "catalog" as const, skill })),
    ...page.jiuwenSwarmSkills.filter((skill) => matches(skill.name)).map((skill) => ({ kind: "jiuwenswarm" as const, skill })),
  ].filter((row) => scope === "all" || rowScope(row.skill) === scope);
}

/** The card's name with the searched-for text marked.
 *
 *  The search is literal, so a name holding `(` or `.` is not a pattern. Every
 *  occurrence is marked, in the name's own case; the term arrives lowercased.
 */
function markedName(name: string, term: string): ReactNode[] {
  if (term === "") return [name];
  const literal = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = name.split(new RegExp(`(${literal})`, "iu"));
  return parts.map((part, index) => (
    part.toLowerCase() === term
      ? <mark className="skill-card-hit" key={index}>{part}</mark>
      : part
  ));
}

/** The title and one-line description of a page below the list. Read through
 *  TEXT at render time so a language change renames the page it is showing. */
function subviewCopy(view: Exclude<SkillView, { kind: "list" }>): { description: string; title: string } {
  switch (view.kind) {
    case "create":
      return TEXT.settings.skills.createView;
    case "detail":
      return { description: view.description, title: view.name };
    case "edit":
      return {
        description: TEXT.settings.skills.editor.hint,
        title: TEXT.settings.skills.editor.title(view.name),
      };
    case "marketplace":
      return {
        description: "",
        title: TEXT.settings.skills.marketplace.title,
      };
    case "marketplace-detail":
      return { description: "", title: view.name };
  }
}

/**
 * 设置 › 技能.
 *
 * The enabled set is read from JiuwenSwarm's own skill store: it is the global
 * authority for whether a skill is available, and it applies to every project.
 * ScienceDiscovery only installs or removes the skill package; the switch lives
 * in JiuwenSwarm.
 *
 * The pane draws its own header because 添加技能 changes what is below it: the
 * title row travels with the page it names, so a sub-page never sits under a
 * header that still says the list is open.
 */
export function SkillsSettings({ client, onConfirm }: Props) {
  const [busy, setBusy] = useState(false);
  const [bulkPending, setBulkPending] = useState(false);
  const [failure, setFailure] = useState<string>();
  // A switch moves the moment it is pressed, on the intent the user expressed;
  // the server's answer replaces that intent, and a refusal puts the row back.
  const [intent, setIntent] = useState<Record<string, boolean>>({});
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const [notice, setNotice] = useState<string>();
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<SkillScope>("all");
  const [exportStatus, setExportStatus] = useState<{
    error?: boolean;
    id: string;
    message: string;
  }>();
  const [backgroundImport, setBackgroundImport] = useState<GitSkillImportJob>();
  const [enableFailure, setEnableFailure] = useState<GitSkillImportEnableFailure>();
  const [uploadToast, setUploadToast] = useState<{
    detail?: string;
    id: number;
    kind: "error" | "success";
    message: string;
  }>();
  /** A running job's progress toast can be hidden without cancelling the job;
   *  its result still arrives when the job ends. */
  const [dismissedProgress, setDismissedProgress] = useState<string>();
  /** The last Git import request, so a failed result can be retried in place. */
  const [lastGitRequest, setLastGitRequest] = useState<StartGitSkillImportJobRequest>();
  const handledImportJob = useRef<string | undefined>(undefined);

  /** 技能广场's entry point exists only when a hub is configured. The probe is
   *  one read per client: the server caches the hub's catalog, and a deployment
   *  without a hub answers 404 for good. */
  const [hubAvailable, setHubAvailable] = useState(false);
  const [marketplace, setMarketplace] = useState<SkillMarketplaceCatalog>();
  const [marketplaceError, setMarketplaceError] = useState<string>();
  const [marketplaceLoading, setMarketplaceLoading] = useState(false);
  const [marketplaceRefreshing, setMarketplaceRefreshing] = useState(false);
  const [installing, setInstalling] = useState<ReadonlySet<string>>(() => new Set());
  const [installFailures, setInstallFailures] = useState<Record<string, MarketplaceInstallFailure>>({});
  const [marketplaceToast, setMarketplaceToast] = useState<{ detail?: string; id: number; kind: "error" | "success"; message: string }>();
  const probedClient = useRef<ApiClient | undefined>(undefined);

  useEffect(() => {
    if (probedClient.current === client) return;
    probedClient.current = client;
    let cancelled = false;
    setHubAvailable(false);
    setMarketplace(undefined);
    setMarketplaceError(undefined);
    getSkillMarketplaceCatalog(client).then(
      (catalog) => {
        if (cancelled) return;
        setHubAvailable(true);
        setMarketplace(catalog);
      },
      (reason: unknown) => {
        if (cancelled) return;
        // 404 `SKILL_HUB_DISABLED` is the one answer that means there is no
        // marketplace here; every other failure leaves the page reachable so
        // it can report the problem itself.
        setHubAvailable(!isSkillHubDisabled(reason));
      },
    );
    return () => { cancelled = true; };
  }, [client]);

  // A passing install is news about a card that just changed, so it leaves by
  // itself; a failed one stays under its card until the next attempt.
  useEffect(() => {
    if (!marketplaceToast) return;
    const timer = setTimeout(() => setMarketplaceToast(undefined), 4_000);
    return () => clearTimeout(timer);
  }, [marketplaceToast]);

  // An export's outcome is a passing confirmation, not a property of the row:
  // it says what just happened, then leaves. A failure stays long enough to be
  // read, and disappears the same way; the failed export itself changed
  // nothing.
  useEffect(() => {
    if (!exportStatus) return;
    const timer = setTimeout(() => setExportStatus(undefined), 4_000);
    return () => clearTimeout(timer);
  }, [exportStatus]);

  // The Git import keeps running in the API while the reader is elsewhere;
  // this pane only watches it. Once it ends, new packages are switched on in
  // JiuwenSwarm (as a foreground import did) and the catalog is re-read once.
  useEffect(() => subscribeGitSkillImportJob(setBackgroundImport), []);
  // The switch-on step belongs to the import, not to this pane: when it could
  // not finish, the notice says so here even if the pane was closed then.
  useEffect(() => subscribeGitSkillImportEnableFailure(setEnableFailure), []);
  // The app tries to pick a reloaded import back up at startup; if the API was
  // not reachable yet, opening 设置 is the next chance to finish that work.
  useEffect(() => {
    void resumeGitSkillImport(client);
  }, [client]);
  const [view, setView] = useState<SkillView>({ kind: "list" });
  // A message belongs to the page that produced it. Moving on starts clean,
  // so a refusal from one page does not follow the reader into the next; the
  // next page's own actions set their own message afterwards.
  const goTo = (next: SkillView) => {
    setFailure(undefined);
    setNotice(undefined);
    setView(next);
  };
  const [dialog, setDialog] = useState<SkillDialogKind>();

  const loaded = useLoaded<SkillPage>(async () => {
    const [catalog, state] = await Promise.allSettled([
      listSkills(client),
      getJiuwenSwarmSkills(client),
    ]);
    if (catalog.status === "rejected") throw catalog.reason;
    const jiuwenSwarm = state.status === "fulfilled" ? state.value : undefined;
    return {
      enabled: catalog.value.flatMap((skill) => {
        const installed = jiuwenSwarm?.skills.find((entry) => entry.skillId === skill.id);
        return (installed ? installed.enabled : skill.source === "built-in") ? [skill.id] : [];
      }),
      installedNames: Object.fromEntries((jiuwenSwarm?.skills ?? []).flatMap((skill) => (
        skill.skillId === undefined ? [] : [[skill.skillId, skill.name]]
      ))),
      jiuwenSwarmSkills: jiuwenSwarm?.skills.filter((skill) => skill.source !== "sciencediscovery") ?? [],
      native: jiuwenSwarm?.backend === "native",
      skills: catalog.value,
      switchesAvailable: jiuwenSwarm?.backend === "jiuwenswarm",
      ...(state.status === "rejected" ? {
        switchError: state.reason instanceof Error ? state.reason.message : TEXT.settings.saveFailed,
      } : {}),
    };
  }, {
    client,
    key: "skills:jiuwenswarm",
  });

  useEffect(() => {
    if (!backgroundImport) return;
    const terminal = backgroundImport.status === "done"
      || backgroundImport.status === "cancelled"
      || backgroundImport.status === "failed";
    if (!terminal || handledImportJob.current === backgroundImport.id) return;
    handledImportJob.current = backgroundImport.id;
    // The dialog's progress is done; the list's banner carries the outcome.
    setDialog((current) => (current === "git" ? undefined : current));
    // Enabling newly created packages is the job store's work: the pane may
    // be closed when the import ends. When the pane is open, wait for that
    // same run before re-reading the switch list; otherwise the reload can
    // paint the new rows as off while the PUTs are still in flight.
    void (async () => {
      await enableCreatedSkills(client, backgroundImport);
      loaded.reload();
    })();
  }, [backgroundImport, client, loaded]);

  // A fresh server answer is the truth: an intent it already agrees with is
  // spent, and one it still disagrees with belongs to a write in flight (or to
  // a row whose write failed, which was put back explicitly).
  const page = loaded.value;
  useEffect(() => {
    if (!page) return;
    setIntent((current) => Object.fromEntries(
      Object.entries(current).filter(([key, value]) => serverValue(page, key) !== value),
    ));
  }, [page]);

  const toggle = async (key: string, skill: SkillDescriptor | JiuwenSwarmSkill, next: boolean) => {
    const page = loaded.value;
    if (!page?.switchesAvailable) return;
    setFailure(undefined);
    setIntent((current) => ({ ...current, [key]: next }));
    setPending((current) => new Set(current).add(key));
    try {
      await setSkillEnabled(client, skill, next);
    } catch (reason) {
      // Back to the value the server last confirmed: a refused switch must not
      // leave the row showing a state JiuwenSwarm does not have.
      setIntent((current) => withoutKey(current, key));
      setFailure(reason instanceof Error ? reason.message : TEXT.settings.saveFailed);
    } finally {
      setPending((current) => {
        const remaining = new Set(current);
        remaining.delete(key);
        return remaining;
      });
      loaded.reload();
    }
  };

  /**
   * Enable or disable the skills the page is showing, in one request.
   *
   * "All" means the current tab (and the current search): 我的技能 with two
   * cards is two writes, not every package on the machine. The rows move
   * first, on the intent, and the single write follows; its per-target answer
   * puts back exactly the rows JiuwenSwarm refused, and one list read
   * afterwards reconciles the page. The row switches stay disabled while
   * `bulkPending` is set, that is until the batch write settles: a switch
   * pressed in that window would race the batch. Once it settles a switch is
   * an ordinary single write, and the reload started below reconciles the page.
   * A page of 31 skills used to be 31 awaited requests plus its own reload,
   * which is what froze it for seconds.
   */
  const setAll = async (next: boolean, rows: SkillRow[]) => {
    const page = loaded.value;
    if (!page?.switchesAvailable) return;
    if (!rows.length) return;
    setFailure(undefined);
    setBulkPending(true);
    setIntent(Object.fromEntries(rows.map((row) => [row.key, next])));
    try {
      const answer = await setJiuwenSwarmSkillsEnabled(client, rows.map((row) => row.target), next);
      const refused = rows.flatMap((row) => {
        const result = resultFor(row, answer.results);
        return result?.ok === false ? [{ key: row.key, name: row.name, reason: result.error }] : [];
      });
      if (refused.length) {
        const refusedKeys = new Set(refused.map((entry) => entry.key));
        setIntent((current) => Object.fromEntries(
          Object.entries(current).filter(([key]) => !refusedKeys.has(key)),
        ));
        setFailure(refused
          .map((entry) => `${entry.name}: ${entry.reason ?? TEXT.settings.saveFailed}`)
          .join("\n"));
      }
    } catch (reason) {
      // The write did not land as a whole: every row goes back to the server's
      // value, and the reload below paints what the server actually holds.
      setIntent({});
      setFailure(reason instanceof Error ? reason.message : TEXT.settings.saveFailed);
    } finally {
      setBulkPending(false);
      loaded.reload();
    }
  };

  /** Save the package as a ZIP under a name the user picks. A cancelled save
   *  is not a failure, and the pane says nothing about it. */
  const exportSkill = async (skill: SkillDescriptor) => {
    setBusy(true);
    setFailure(undefined);
    setNotice(undefined);
    setExportStatus(undefined);
    try {
      const bytes = await exportSkillPackage(client, skill.id);
      if (await saveSkillPackage(skill.name, bytes)) {
        setExportStatus({ id: skill.id, message: TEXT.settings.skills.rowMenu.exported(skill.name) });
      }
    } catch (reason) {
      // The row says what went wrong: the page's own notice sits above the
      // list, and a reader who scrolled to a row would not see it.
      const message = reason instanceof ApiRequestError && reason.status === 404
        ? TEXT.settings.skills.rowMenu.exportUnsupported
        : reason instanceof Error ? reason.message : TEXT.settings.skills.rowMenu.exportFailed;
      setExportStatus({ error: true, id: skill.id, message });
    } finally {
      setBusy(false);
    }
  };

  /**
   * Delete an installed package, after the server confirms nothing still
   * selects it.
   *
   * The reference check happens first: a package named by a Project or Session
   * selection would leave that document pointing at something gone, so the
   * route refuses it, and asking first turns that refusal into a sentence
   * naming the count instead of a failed request.
   */
  const removeSkill = async (skill: SkillDescriptor) => {
    setBusy(true);
    setFailure(undefined);
    setNotice(undefined);
    try {
      const impact = await getSkillDeletionImpact(client, skill.id);
      if (impact.references.length > 0) {
        setFailure(TEXT.settings.skills.rowMenu.deleteBlocked(skill.name, impact.references.length));
        return;
      }
      if (!onConfirm) return;
      onConfirm({
        accept: TEXT.menu.delete,
        body: TEXT.settings.skills.rowMenu.deleteBody(skill.name),
        eyebrow: TEXT.settings.skills.heading,
        onAccept: async () => {
          setBusy(true);
          try {
            await deleteSkill(client, skill.id);
            goTo({ kind: "list" });
            setNotice(TEXT.settings.skills.rowMenu.deleted(skill.name));
          } catch (reason) {
            setFailure(reason instanceof Error ? reason.message : TEXT.settings.skills.rowMenu.deleteFailed);
          } finally {
            setBusy(false);
            loaded.reload();
          }
        },
        title: TEXT.settings.skills.rowMenu.deleteTitle(skill.name),
      });
    } catch (reason) {
      setFailure(reason instanceof Error ? reason.message : TEXT.settings.skills.rowMenu.deleteFailed);
    } finally {
      setBusy(false);
    }
  };

  const chooseRowAction = (skill: SkillDescriptor, action: SkillRowAction) => {
    if (action === "export") void exportSkill(skill);
    else if (action === "edit") goTo({ id: skill.id, kind: "edit", name: skill.name });
    else void removeSkill(skill);
  };

  /**
   * Enable a skill that was just installed, when JiuwenSwarm is available —
   * a new package is useless to a session until it is switched on.
   *
   * An *update* of a skill that was already installed is left alone: the user
   * may have switched it off on purpose, and re-enabling it would undo that
   * while replacing its files, which is not what they asked for.
   *
   * Returns why the package could not be enabled, so the caller that reports a
   * passing install can say this instead of claiming it is ready to use.
   */
  const afterInstall = async (skill: SkillDetail): Promise<string | undefined> => {
    setBusy(true);
    setFailure(undefined);
    let problem: string | undefined;
    try {
      const page = loaded.value;
      const wasInstalled = page?.skills.some((entry) => entry.id === skill.id) ?? false;
      if (page?.switchesAvailable) {
        if (!wasInstalled) await setJiuwenSwarmSkillEnabledById(client, skill.id, true);
      } else if (!page?.native && !wasInstalled) {
        problem = page?.switchError ?? TEXT.settings.saveFailed;
        setFailure(problem);
      }
    } catch (reason) {
      problem = reason instanceof Error ? reason.message : TEXT.settings.saveFailed;
      setFailure(problem);
    } finally {
      setBusy(false);
      loaded.reload();
    }
    return problem;
  };

  /** Enable a new skill when JiuwenSwarm is available; native creation needs no import. */
  const afterCreate = async (skill: SkillDetail) => {
    // A created package is a list item from now on, and the list is where the
    // user would go to look at it, so the form does not linger.
    goTo({ kind: "list" });
    await afterInstall(skill);
  };

  /**
   * Read the hub's catalog again.
   *
   * `refresh` makes the server wait for the hub instead of answering from its
   * ten-minute cache. With a catalog on screen the cards stay where they are;
   * the page says it is refreshing above them.
   */
  const loadMarketplace = async (refresh: boolean) => {
    setMarketplaceError(undefined);
    if (marketplace === undefined) setMarketplaceLoading(true);
    else setMarketplaceRefreshing(true);
    try {
      const next = await getSkillMarketplaceCatalog(client, { refresh });
      setMarketplace(next);
      // Failures named a listing that is no longer on screen; the cards (and
      // the detail, which reloads on the new snapshot) now describe the new one.
      setInstallFailures({});
      setHubAvailable(true);
    } catch (reason) {
      if (isSkillHubDisabled(reason)) setHubAvailable(false);
      setMarketplaceError(reason instanceof Error ? reason.message : TEXT.settings.skills.marketplace.installFailed);
    } finally {
      setMarketplaceLoading(false);
      setMarketplaceRefreshing(false);
    }
  };

  const openMarketplace = () => {
    goTo({ kind: "marketplace" });
    if (marketplace === undefined && !marketplaceLoading) void loadMarketplace(false);
  };

  const openInstalledSkill = (skillId: string, name: string) => {
    const descriptor = loaded.value?.skills.find((skill) => skill.id === skillId);
    goTo({
      description: descriptor?.description ?? "",
      id: skillId,
      kind: "detail",
      name: descriptor?.name ?? name,
    });
  };

  /** The card's 已安装 / detail's 卸载 both refer to the installed package by
   *  its catalog id; a conflict names the package that owns the name. */
  const conflictSkill = (entry: SkillMarketplaceEntry): { skillId?: string; skillName?: string } => (
    entry.installation.kind === "name-taken"
      ? { skillId: entry.installation.skillId, skillName: entry.name }
      : {}
  );

  /**
   * Install or update one entry, after the confirmation the reader agreed to.
   *
   * The install names the listing the reader was looking at when the action
   * was offered, not the one in memory when the confirmation is accepted: a
   * refresh between the two must not install a release nobody reviewed. A new
   * package is then switched on exactly as an upload is; an update never
   * touches the switch.
   */
  const installEntry = async (
    entry: SkillMarketplaceEntry,
    update: boolean,
    replaceLocalChanges: boolean,
    snapshotId: string,
  ) => {
    if (snapshotId === "") return;
    setInstallFailures((current) => {
      const next = { ...current };
      delete next[entry.assetId];
      return next;
    });
    setInstalling((current) => new Set(current).add(entry.assetId));
    try {
      const result = await installSkillMarketplaceEntry(client, {
        assetId: entry.assetId,
        snapshotId,
        ...(update && replaceLocalChanges && entry.installation.kind === "installed"
          ? { expectedRevision: entry.installation.revision }
          : {}),
      });
      const installed: SkillMarketplaceInstallation = {
        kind: "installed",
        locallyModified: false,
        revision: result.skill.currentRevision,
        skillId: result.skill.id,
        updateAvailable: false,
      };
      setMarketplace((current) => current === undefined
        ? current
        : withInstallation(current, entry.assetId, installed));
      const problem = await afterInstall(result.skill);
      setMarketplaceToast(problem === undefined
        ? {
          id: Date.now(),
          kind: "success",
          message: TEXT.settings.skills.marketplace.installedToast(entry.name),
        }
        : {
          detail: problem,
          id: Date.now(),
          kind: "error",
          message: TEXT.settings.skills.toastUploadNotEnabled(entry.name),
        });
    } catch (reason) {
      const remedy = marketplaceRemedy(reason, entry.installation);
      setInstallFailures((current) => ({
        ...current,
        [entry.assetId]: {
          message: reason instanceof Error ? reason.message : TEXT.settings.skills.marketplace.installFailed,
          remedy,
          ...(remedy === "installed" ? conflictSkill(entry) : {}),
        },
      }));
    } finally {
      setInstalling((current) => {
        const next = new Set(current);
        next.delete(entry.assetId);
        return next;
      });
    }
  };

  /** Ask before writing; a locally edited install says what the update costs.
   *  The snapshot travels with the confirmation, so what is installed is the
   *  listing whose digest the reader saw. */
  const requestInstall = (entry: SkillMarketplaceEntry, snapshotId: string) => {
    const installation = entry.installation;
    const update = installation.kind === "installed" && installation.updateAvailable;
    const replaceLocalChanges = update && installation.kind === "installed" && installation.locallyModified;
    if (!onConfirm) return;
    const copy = TEXT.settings.skills.marketplace;
    const body = update ? copy.confirmUpdateBody : copy.confirmInstallBody;
    onConfirm({
      accept: update ? copy.update : copy.install,
      body: replaceLocalChanges ? `${body} ${copy.locallyModified}` : body,
      eyebrow: copy.title,
      onAccept: () => installEntry(entry, update, replaceLocalChanges, snapshotId),
      title: update ? copy.confirmUpdateTitle(entry.name) : copy.confirmInstallTitle(entry.name),
    });
  };

  /**
   * Remove a Skill installed from the hub.
   *
   * The reference check comes first, as it does in the installed list: a
   * package named by a Project or Session selection is not deleted behind that
   * document's back. A successful delete returns to the marketplace list,
   * where the card now reads as not installed.
   */
  const uninstallEntry = async (entry: SkillMarketplaceEntry, skillId: string) => {
    setBusy(true);
    setFailure(undefined);
    setNotice(undefined);
    try {
      const impact = await getSkillDeletionImpact(client, skillId);
      if (impact.references.length > 0) {
        setFailure(TEXT.settings.skills.marketplace.detail.uninstallReferenced(entry.name, impact.references.length));
        return;
      }
      if (!onConfirm) return;
      onConfirm({
        accept: TEXT.settings.skills.marketplace.detail.uninstall,
        body: TEXT.settings.skills.marketplace.detail.uninstallBody(entry.name),
        eyebrow: TEXT.settings.skills.heading,
        onAccept: async () => {
          setBusy(true);
          try {
            await deleteSkill(client, skillId);
            setMarketplace((current) => current === undefined
              ? current
              : withInstallation(current, entry.assetId, { kind: "not-installed" }));
            goTo({ kind: "marketplace" });
            setNotice(TEXT.settings.skills.rowMenu.deleted(entry.name));
          } catch (reason) {
            setFailure(reason instanceof Error
              ? reason.message
              : TEXT.settings.skills.marketplace.detail.uninstallFailed);
          } finally {
            setBusy(false);
            loaded.reload();
          }
        },
        title: TEXT.settings.skills.marketplace.detail.uninstallTitle(entry.name),
      });
    } catch (reason) {
      setFailure(reason instanceof Error
        ? reason.message
        : TEXT.settings.skills.marketplace.detail.uninstallFailed);
    } finally {
      setBusy(false);
    }
  };

  // A passing upload is news about a dialog that just closed, so it leaves by
  // itself; a failed Git import stays until it is dismissed or retried. An
  // upload that arrived but stayed switched off is a failure, too.
  useEffect(() => {
    if (!uploadToast || uploadToast.kind === "error") return;
    const timer = setTimeout(() => setUploadToast(undefined), 4_000);
    return () => clearTimeout(timer);
  }, [uploadToast]);

  const toasts: SkillToastItem[] = [];
  if (marketplaceToast) {
    const toast = marketplaceToast;
    toasts.push({
      id: `marketplace-${toast.id}`,
      kind: toast.kind,
      message: toast.message,
      ...(toast.detail === undefined ? {} : { detail: toast.detail }),
      onClose: () => setMarketplaceToast(undefined),
    });
  }
  if (uploadToast) {
    toasts.push({
      id: `upload-${uploadToast.id}`,
      kind: uploadToast.kind,
      message: uploadToast.message,
      ...(uploadToast.detail ? { detail: uploadToast.detail } : {}),
      onClose: () => setUploadToast(undefined),
    });
  }
  // The Git dialog carries its own progress; the toast takes over once it is
  // closed, which is how a background import stays visible on the list.
  if (backgroundImport && dialog !== "git") {
    const job = backgroundImport;
    const enableProblem = enableFailure?.jobId === job.id ? enableFailure : undefined;
    // A failed switch-on is its own problem with its own remedy: the import
    // retry re-runs subdirectories, and only the enable retry switches on the
    // packages that arrived. When a job has both, both are offered — the
    // import retry cannot do the enable run's work.
    const pushEnableRetry = (target: typeof job, problem: GitSkillImportEnableFailure) => {
      toasts.push({
        id: `git-enable-${target.id}`,
        kind: "error",
        message: TEXT.settings.skills.backgroundImportEnableFailed(target.imported.length, problem.count),
        detail: problem.message,
        onClose: () => dismissGitSkillImportJob(),
        onRetry: () => {
          void retryEnableCreatedSkills(client, target).then(() => loaded.reload());
        },
      });
    };
    if (job.status === "queued" || job.status === "running") {
      if (dismissedProgress !== job.id) {
        toasts.push({
          id: `git-progress-${job.id}`,
          kind: "progress",
          message: TEXT.settings.skills.toastProgress(job.done, job.total),
          onClose: () => setDismissedProgress(job.id),
        });
      }
    } else if (job.status === "failed" || job.failures.length > 0) {
      toasts.push({
        id: `git-result-${job.id}`,
        kind: "error",
        message: job.status === "failed"
          ? TEXT.settings.skills.toastGitFailed
          : TEXT.settings.skills.backgroundImportPartial(job.imported.length, job.failures.length),
        detail: job.failures.length
          ? TEXT.settings.skills.backgroundImportFailures(
            job.failures.slice(0, 3).map((failure) => failure.subdirectory).join("、"),
            job.failures.length,
          )
          : undefined,
        onClose: () => dismissGitSkillImportJob(),
        ...(lastGitRequest
          ? {
            onRetry: () => {
              void startGitSkillImportInBackground(client, lastGitRequest).catch((reason: unknown) => {
                setFailure(reason instanceof Error ? reason.message : TEXT.settings.skills.importFailed);
              });
            },
          }
          : {}),
      });
      if (enableProblem !== undefined) pushEnableRetry(job, enableProblem);
    } else if (enableProblem !== undefined) {
      // The packages are installed, but a new one that stays switched off is
      // not the success the reader asked for; say what is still off and let
      // the switch-on step run again.
      pushEnableRetry(job, enableProblem);
    } else {
      toasts.push({
        id: `git-result-${job.id}`,
        kind: "success",
        message: TEXT.settings.skills.toastGitDone,
        detail: TEXT.settings.skills.backgroundImportDone(job.imported.length),
        onClose: () => dismissGitSkillImportJob(),
      });
    }
  }

  const copy = view.kind === "list" ? undefined : subviewCopy(view);
  const back = () => goTo({ kind: "list" });
  const marketplaceEntry = view.kind === "marketplace-detail"
    ? marketplace?.entries.find((entry) => entry.assetId === view.assetId)
    : undefined;
  const marketplaceSkillId = marketplaceEntry?.installation.kind === "installed"
    || marketplaceEntry?.installation.kind === "name-taken"
    ? marketplaceEntry.installation.skillId
    : undefined;

  // The list's title is one block: the filters and the add control sit on the
  // tab row below it, where the handoff puts them.
  const header = view.kind === "list" ? (
    <header className="settings-detail-header skill-list-head">
      <div>
        <h3>{TEXT.settings.system.groups.skills.label}</h3>
        <p>{TEXT.settings.skills.listDescription}</p>
      </div>
    </header>
  ) : view.kind === "detail" || view.kind === "edit" || view.kind === "marketplace-detail" ? null : (() => {
    const pageCopy = subviewCopy(view);
    return (
      <header className={`settings-detail-header skill-subview-head${view.kind === "marketplace" ? " skill-marketplace-head" : ""}`}>
        <div className="skill-subview-copy">
          <h3>{pageCopy.title}</h3>
          {pageCopy.description === "" ? null : <p>{pageCopy.description}</p>}
        </div>
      </header>
    );
  })();

  // The way out sits in a bar across the pane's top, as it does in the settings
  // shell this pane imitates: outside the scrolling content, so a long SKILL.md
  // cannot carry the trail away, and out of the page's own column, so the name
  // and description start where 文件 does.
  // A package's own page draws its own 返回 link at the top of its column,
  // as the handoff does; the other sub-pages keep the trail bar.
  const trail = copy === undefined || view.kind === "detail" || view.kind === "edit" ? null : (() => {
    // 技能广场's detail page is a trail below the marketplace, not the list:
    // 返回 goes one level up, to the cards the reader came from.
    const inMarketplaceDetail = view.kind === "marketplace-detail";
    const leave = () => (inMarketplaceDetail ? goTo({ kind: "marketplace" }) : back());
    return (
      <div className="skill-pane-bar">
        <button
          aria-label={inMarketplaceDetail
            ? TEXT.settings.skills.marketplace.backToMarketplace
            : TEXT.settings.skills.backToList}
          className="skill-pane-back"
          onClick={leave}
          type="button"
        >
          <svg fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.9" viewBox="0 0 24 24" width="15">
            <path d="M15 5l-7 7 7 7" />
          </svg>
        </button>
        <span aria-hidden="true" className="skill-pane-divider" />
        <nav aria-label={TEXT.settings.system.groups.skills.label} className="skill-breadcrumb">
          <button onClick={back} type="button">{TEXT.settings.system.groups.skills.label}</button>
          <span aria-hidden="true">›</span>
          {inMarketplaceDetail ? (
            <>
              <button onClick={() => goTo({ kind: "marketplace" })} type="button">
                {TEXT.settings.skills.marketplace.title}
              </button>
              <span aria-hidden="true">›</span>
              <span className="skill-breadcrumb-current">{view.name}</span>
            </>
          ) : (
            <span className="skill-breadcrumb-current">{copy.title}</span>
          )}
        </nav>
      </div>
    );
  })();

  return (
    <div className="skill-pane">
      {trail}
      <div className={`settings-group-detail${view.kind === "list" ? " is-skill-list" : ""}${view.kind === "detail" ? " is-skill-detail" : ""}${view.kind === "edit" ? " is-skill-file-editor" : ""}${view.kind === "marketplace" || view.kind === "marketplace-detail" ? " is-skill-marketplace" : ""}`}>
      {header}
      {view.kind !== "list" && (failure !== undefined || notice !== undefined || exportStatus !== undefined) ? (
        <div className="skill-subpage-notices">
          {failure === undefined ? null : <small className="row-note is-error" role="alert">{failure}</small>}
          {notice === undefined ? null : <small className="row-note" role="status">{notice}</small>}
          {exportStatus === undefined ? null : (
            <span
              className={`skill-export-status${exportStatus.error ? " is-error" : ""}`}
              role={exportStatus.error ? "alert" : "status"}
            >
              {exportStatus.message}
            </span>
          )}
        </div>
      ) : null}
      {view.kind === "list" ? (() => {
        // The tabs and the add control stay on screen while the first read is
        // in flight: 添加技能 is a way in, not a property of the list below it.
        // The counts wait for the answer, because a number guessed from no
        // data would have to change under the reader's eyes.
        const page = loaded.value;
        const allRows = page ? [...page.skills, ...page.jiuwenSwarmSkills] : [];
        const officialCount = allRows.filter((skill) => rowScope(skill) === "official").length;
        const counts: Record<SkillScope, number> = {
          all: allRows.length,
          mine: allRows.length - officialCount,
          official: officialCount,
        };
        const bulkRows = page ? bulkTargets(page, scope, query.trim().toLowerCase()) : [];
        return (
          <div className="settings-catalog-toolbar skill-toolbar">
            {page ? (
              <div
                aria-label={TEXT.settings.skills.tabs.label}
                id="skill-tabs"
                role="tablist"
              >
                {(["all", "mine", "official"] as const).map((tab) => (
                  <button
                    aria-controls="skill-list-panel"
                    aria-selected={scope === tab}
                    key={tab}
                    onClick={() => setScope(tab)}
                    role="tab"
                    type="button"
                  >
                    {TEXT.settings.skills.tabs[tab](counts[tab])}
                  </button>
                ))}
              </div>
            ) : null}
            <div className="settings-catalog-actions">
              {page?.switchesAvailable && bulkRows.length > 0
                ? <BulkToggles
                  busy={busy || bulkPending}
                  onAll={(next) => void setAll(next, bulkRows)}
                  variant="toolbar"
                />
                : null}
              <CatalogSearch label={TEXT.settings.skills.search} placeholder={TEXT.settings.skills.searchPlaceholder} value={query} onChange={setQuery} />
              <div className="skill-marketplace-entry-group">
                {hubAvailable ? (
                  <button className="pill-button is-dark skill-marketplace-entry" onClick={openMarketplace} type="button">
                    {TEXT.settings.skills.marketplace.entry}
                  </button>
                ) : null}
                <SkillAddMenu
                  onChoose={(choice) => {
                    if (choice === "create") goTo({ kind: "create" });
                    else setDialog(choice);
                  }}
                />
              </div>
            </div>
          </div>
        );
      })() : null}
      {view.kind === "list" ? (
        <LoadGate loaded={loaded}>
          {(page) => {
            const term = query.trim().toLowerCase();
            const allRows = [...page.skills, ...page.jiuwenSwarmSkills];
            const rows = visibleRows(page, scope, term);
            const emptyMessage = allRows.length === 0
              ? TEXT.settings.skills.empty
              : rows.length > 0
                ? undefined
                : term !== ""
                  ? TEXT.settings.skills.noMatches
                  : TEXT.settings.skills.emptyScope;
            const tagFor = (skill: SkillDescriptor | JiuwenSwarmSkill) =>
              rowScope(skill) === "official"
                ? TEXT.settings.skills.cardTag.builtIn
                : "skillHub" in skill && skill.skillHub !== undefined
                  ? TEXT.settings.skills.cardTag.marketplace
                  : TEXT.settings.skills.cardTag.external;
            const markFor = (skill: { name: string }) => (
              <span
                aria-hidden="true"
                className={`settings-card-mark skill-card-mark is-${markTone(skill.name)}`}
              >
                {skillMark(skill)}
              </span>
            );
            /** A package the catalog owns: its title opens the package's page,
             *  and its actions are export, edit and delete. */
            const renderCatalog = (skill: SkillDescriptor) => {
              const key = catalogKey(skill.id);
              const on = intent[key] ?? page.enabled.includes(skill.id);
              // A bundled package the loader skipped has no package behind it:
              // switching, opening or exporting it would only reach a route that
              // answers 404. Show why the row is there instead.
              if (skill.loadFailure) {
                return (
                  <article className="settings-card skill-card" key={skill.id}>
                    <div className="skill-card-head">
                      {markFor(skill)}
                      <div className="settings-card-main is-failed">
                        <strong>{markedName(skill.name, term)}</strong>
                        <span className="skill-card-tag">{tagFor(skill)}</span>
                      </div>
                    </div>
                    <p className="row-note is-error">{TEXT.settings.skills.loadFailure}</p>
                    <p className="skill-card-desc">{skill.loadFailure.message}</p>
                  </article>
                );
              }
              return (
                <article className="settings-card skill-card" key={skill.id}>
                  <div className="skill-card-head">
                    {markFor(skill)}
                    <button
                      className="settings-card-main"
                      onClick={() => goTo({
                        description: skill.description,
                        id: skill.id,
                        kind: "detail",
                        name: skill.name,
                      })}
                      type="button"
                    >
                      <strong>{markedName(skill.name, term)}</strong>
                      <span className="skill-card-tag">{tagFor(skill)}</span>
                    </button>
                    <div className="settings-card-actions">
                      <Switch
                        disabled={busy || !page.switchesAvailable || bulkPending || pending.has(key)}
                        label={TEXT.settings.skills.toggle(skill.name)}
                        onChange={(next) => void toggle(key, skill, next)}
                        value={on}
                      />
                      <SkillRowMenu
                        canDelete={skill.source === "managed"}
                        canEdit={skill.source === "managed" && !skill.readOnly}
                        disabled={busy}
                        name={skill.name}
                        onAction={(action) => chooseRowAction(skill, action)}
                      />
                    </div>
                  </div>
                  <p className="skill-card-desc">{skill.description}</p>
                  {exportStatus?.id === skill.id ? (
                    <span
                      className={`skill-export-status${exportStatus.error ? " is-error" : ""}`}
                      role={exportStatus.error ? "alert" : "status"}
                    >
                      {exportStatus.message}
                    </span>
                  ) : null}
                </article>
              );
            };
            /** A skill only JiuwenSwarm knows. It has no page of its own here,
             *  so its title is text and its one action is the switch. */
            const renderSwarm = (skill: JiuwenSwarmSkill) => {
              const key = jiuwenKey(skill.name);
              const on = intent[key] ?? skill.enabled;
              return (
                <article className="settings-card skill-card" key={`jiuwenswarm:${skill.name}`}>
                  <div className="skill-card-head">
                    {markFor(skill)}
                    <div className="settings-card-main is-static">
                      <strong>{markedName(skill.name, term)}</strong>
                      <span className="skill-card-tag">{tagFor(skill)}</span>
                    </div>
                    <div className="settings-card-actions">
                      <Switch
                        disabled={busy || !page.switchesAvailable || bulkPending || pending.has(key)}
                        label={TEXT.settings.skills.toggle(skill.name)}
                        onChange={(next) => void toggle(key, skill, next)}
                        value={on}
                      />
                    </div>
                  </div>
                  <p className="skill-card-desc">{skill.description}</p>
                </article>
              );
            };
            return (
              <>
                {page.native ? <p className="row-note">{TEXT.settings.skills.jiuwenSwarmOnly}</p> : null}
                {page.switchError ? <div className="row-note is-error" role="alert">
                  {page.switchError}
                  <button className="bulk-button" disabled={loaded.loading} onClick={() => { setFailure(undefined); loaded.reload(); }} type="button">
                    {TEXT.settings.retry}
                  </button>
                </div> : null}
                {failure ? <small className="row-note is-error" role="alert">{failure}</small> : null}
                {notice ? <small className="row-note" role="status">{notice}</small> : null}
                <div aria-labelledby="skill-tabs" id="skill-list-panel" role="tabpanel">
                  {emptyMessage === undefined ? (
                    <div className="settings-list skill-grid">
                      {rows.map((row) => (
                        row.kind === "catalog" ? renderCatalog(row.skill) : renderSwarm(row.skill)
                      ))}
                    </div>
                  ) : (
                    <div className="skill-marketplace-empty">
                      <p className="settings-empty">{emptyMessage}</p>
                      {scope === "mine" && hubAvailable ? (
                        <button className="secondary-button skill-marketplace-empty-cta" onClick={openMarketplace} type="button">
                          {TEXT.settings.skills.marketplace.emptyCta}
                        </button>
                      ) : null}
                    </div>
                  )}
                </div>
              </>
            );
          }}
        </LoadGate>
      ) : null}

      {view.kind === "marketplace" ? (
        <SkillMarketplaceView
          catalog={marketplace}
          error={marketplaceError}
          installFailures={installFailures}
          installing={installing}
          loading={marketplaceLoading}
          onInstall={requestInstall}
          onOpenDetail={(entry) => goTo({ assetId: entry.assetId, kind: "marketplace-detail", name: entry.name })}
          onOpenInstalled={openInstalledSkill}
          onRefresh={() => void loadMarketplace(true)}
          onUninstall={(entry) => {
            if (entry.installation.kind === "installed") void uninstallEntry(entry, entry.installation.skillId);
          }}
          refreshing={marketplaceRefreshing}
        />
      ) : null}

      {view.kind === "marketplace-detail" ? (
        <SkillMarketplaceDetailView
          assetId={view.assetId}
          client={client}
          enabled={marketplaceSkillId === undefined
            ? false
            : intent[catalogKey(marketplaceSkillId)] ?? loaded.value?.enabled.includes(marketplaceSkillId) ?? false}
          error={marketplaceError}
          installFailure={installFailures[view.assetId]}
          installation={marketplaceEntry?.installation}
          installing={installing.has(view.assetId)}
          name={view.name}
          onInstall={requestInstall}
          onOpenInstalled={openInstalledSkill}
          onRefreshCatalog={() => void loadMarketplace(true)}
          onToggle={(skillId, next) => {
            const descriptor = loaded.value?.skills.find((skill) => skill.id === skillId);
            if (descriptor !== undefined) void toggle(catalogKey(skillId), descriptor, next);
          }}
          onUninstall={(entry, skillId) => void uninstallEntry(entry, skillId)}
          pending={busy || bulkPending
            || (marketplaceSkillId !== undefined && pending.has(catalogKey(marketplaceSkillId)))}
          snapshotId={marketplace?.snapshotId}
          switchesAvailable={loaded.value?.switchesAvailable ?? false}
        />
      ) : null}

      {view.kind === "create" ? (
        <div className="skill-create">
          <SkillForm client={client} onSaved={(skill) => void afterCreate(skill)} />
        </div>
      ) : null}

      {dialog === "upload" ? (
        <SkillDialog
          onClose={() => setDialog(undefined)}
          title={TEXT.settings.skills.addMenu.upload}
        >
          <SkillUploadView
            client={client}
            onCancel={() => setDialog(undefined)}
            onImported={async (skill) => {
              setDialog(undefined);
              // Say what actually happened: a package that arrived but could
              // not be switched on is not "uploaded" in the sense the reader
              // needs, and the success notice would talk them out of looking.
              const problem = await afterInstall(skill);
              setUploadToast(problem === undefined
                ? {
                  id: Date.now(),
                  kind: "success",
                  message: TEXT.settings.skills.toastUploadDone(skill.name),
                }
                : {
                  id: Date.now(),
                  kind: "error",
                  message: TEXT.settings.skills.toastUploadNotEnabled(skill.name),
                  detail: problem,
                });
            }}
          />
        </SkillDialog>
      ) : null}

      {dialog === "git" ? (
        <SkillDialog
          onClose={() => setDialog(undefined)}
          title={TEXT.settings.skills.git.title}
        >
          <SkillGitImportView
            client={client}
            job={backgroundImport}
            onCancel={() => setDialog(undefined)}
            onStart={async (request) => {
              setLastGitRequest(request);
              await startGitSkillImportInBackground(client, request);
            }}
          />
        </SkillDialog>
      ) : null}

      {view.kind === "detail" ? (
        <SkillDetailView
          client={client}
          enabled={intent[catalogKey(view.id)] ?? loaded.value?.enabled.includes(view.id) ?? false}
          initialTab={view.tab}
          onBack={back}
          onDelete={(skill) => void removeSkill(skill)}
          onEdit={(skill) => goTo({ id: skill.id, kind: "edit", name: skill.name })}
          onToggle={(skill, next) => void toggle(catalogKey(skill.id), skill, next)}
          pending={busy || bulkPending || pending.has(catalogKey(view.id))}
          skillId={view.id}
          switchesAvailable={loaded.value?.switchesAvailable ?? false}
        />
      ) : null}

      {view.kind === "edit" ? (
        <SkillFileEditorView
          client={client}
          onCancel={() => goTo({
            description: "",
            id: view.id,
            kind: "detail",
            name: view.name,
            tab: "files",
          })}
          onSaved={(skill) => {
            loaded.reload();
            goTo({
              description: skill.description,
              id: skill.id,
              kind: "detail",
              name: skill.name,
              tab: "files",
            });
          }}
          skillId={view.id}
        />
      ) : null}
      </div>
      <SkillToasts items={toasts} />
    </div>
  );
}
