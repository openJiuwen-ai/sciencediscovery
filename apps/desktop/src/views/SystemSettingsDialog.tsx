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

import { createSession, ensureInbox } from "../api/sessions.js";
import type { ApiClient } from "../api/client.js";
import type { Specialist } from "../api/types.js";
import type { WorkspaceActions, WorkspaceState } from "../app/use-workspace.js";
import { commitsOnEnter } from "../app/ime-enter.js";
import { TEXT } from "../text.js";
import { claimsEscape } from "./dialog-escape.js";
import { useDialogFocusTrap } from "./use-dialog-focus-trap.js";
import { NavigationGlyph } from "./NavigationGlyph.js";
import { SidebarToggle } from "./SidebarToggle.js";
import { AboutSettings } from "./settings/AboutSettings.js";
import { GeneralSettings } from "./settings/GeneralSettings.js";
import { filterSettingsGroups, filteredSettingsGroups } from "./settings/nav-filter.js";
import { ModelSettings } from "./settings/ModelSettings.js";
import { ModelUsageSettings } from "./settings/ModelUsageSettings.js";
import { GithubAccessSettings } from "./settings/GithubAccessSettings.js";
import { NetworkSettings } from "./settings/NetworkSettings.js";
import { RuntimeSettings } from "./settings/RuntimeSettings.js";
import { QuotaSettings } from "./settings/QuotaSettings.js";
import { WebSearchSettings } from "./settings/WebSearchSettings.js";
import { HyperbotSettings } from "./settings/HyperbotSettings.js";
import { ProxySettings } from "./settings/ProxySettings.js";
import { SkillsSettings } from "./settings/SkillsSettings.js";
import { McpServers } from "./settings/system/McpServers.js";
import { MemorySettings } from "./settings/system/MemorySettings.js";
import { SpecialistsSettings } from "./settings/system/Specialists.js";
import { TimeoutSettings } from "./settings/system/Timeouts.js";
import { ExportHistorySettings } from "./settings/system/ExportHistory.js";
import { SessionManagementSettings } from "./settings/system/Sessions.js";
import { IdeaTreeSettings } from "./settings/IdeaTreeSettings.js";

/** The original desktop nav, extended with MCP, 专家, 科学记忆 and 超时. */
export type SettingsGroup =
  | "general"
  | "about"
  | "memory"
  | "models"
  | "usage"
  | "skills"
  | "mcp"
  | "specialists"
  | "idea-tree"
  | "sandbox-network"
  | "github-access"
  | "remote"
  | "quotas"
  | "web"
  | "hyperbot"
  | "proxies"
  | "timeouts"
  | "session-management"
  | "export-history";

type CategoryId = "system" | "intelligence" | "connection" | "workspace" | "about";

const CATEGORIES: { groups: SettingsGroup[]; id: CategoryId }[] = [
  { groups: ["general"], id: "system" },
  { groups: ["models", "usage", "idea-tree", "memory", "web"], id: "intelligence" },
  { groups: ["sandbox-network", "github-access", "hyperbot", "proxies", "remote"], id: "connection" },
  { groups: ["timeouts", "quotas", "session-management", "export-history"], id: "workspace" },
  // 关于 is a page the reader opens once, not one they work in, so it stands
  // alone at the bottom of the menu. Its category has no name of its own: the
  // page already is called 关于, and a heading saying the same word above it
  // would write it twice (design D4). The menu draws the page's line alone.
  { groups: ["about"], id: "about" },
];

/** The name of a category, or undefined for one that is drawn without a
 *  heading — a category whose single page already carries the word. */
function categoryName(id: CategoryId): string | undefined {
  return (TEXT.settings.system.categories as Partial<Record<CategoryId, string>>)[id];
}

function categoryOf(group: SettingsGroup): CategoryId {
  return CATEGORIES.find((category) => category.groups.includes(group))?.id ?? "system";
}

function SettingsMain({ standalonePage, children: [navigation, detail] }: {
  standalonePage?: ReactNode;
  children: [ReactNode, ReactNode];
}) {
  return <div className="settings-main">{navigation}{standalonePage ?? detail}</div>;
}

interface Props {
  onTrySpecialist?: (specialist: Specialist, prompt?: string) => Promise<void>;
  actions: WorkspaceActions;
  client: ApiClient;
  group: SettingsGroup;
  onClose: () => void;
  onGroupChange: (group: SettingsGroup) => void;
  /** Plays the first-run guide again. 通用 owns the row that asks for it, and
   *  the surface closes before the cards appear over the page. */
  onShowGuide: () => void;
  /** See `ModelSettings.signedIn`: the credits model is unavailable without it. */
  signedIn: boolean;
  /** The credits models the gateway has retired; see `ModelSettings.staleModelIds`. */
  staleModelIds?: ReadonlySet<string>;
  /** Bumped when an outside entry (the rail's 设置) asks the directory to be
   *  on screen again after it was folded away (#2188). */
  directoryEpoch?: number;
  /** A one-shot request from another surface to run About's update check. */
  aboutAutoCheck?: boolean;
  /** Clears that request once About has handled it. */
  onAboutAutoCheck?: () => void;
  state: WorkspaceState;
}

/**
 * 设置, in the original desktop app's shape: 系统 › 通用, 智能 › 模型/技能 plus
 * MCP 服务器, 专家 and 科学记忆, 连接 › 网络/远程, and the new 工作区 › 超时.
 *
 * There is no footer and no save button: every pane writes on the press — a
 * language, a model, a switch, a card's own 保存 — so a shared commit would
 * only ever be disabled. 超时, the last page that staged a draft, now commits
 * its own fields as they are left.
 */
export function SystemSettingsDialog({
  directoryEpoch,
  aboutAutoCheck,
  onAboutAutoCheck,
  onTrySpecialist,
  actions,
  client,
  group,
  onClose,
  onGroupChange,
  onShowGuide,
  signedIn,
  staleModelIds,
  state,
}: Props) {
  const capabilityPage = group === "skills" || group === "mcp" || group === "specialists";
  const [collapsed, setCollapsed] = useState<Partial<Record<CategoryId, boolean>>>({});
  /** The directory folds away like the session sidebar it sits where of; the
   *  pane keeps the width rather than reflowing around a zero column. */
  const [navOpen, setNavOpen] = useState(true);
  const [addingModel, setAddingModel] = useState(false);
  /** The query in the directory's own search box (#1814). The tree is 16 pages
   *  deep; a reader who knows the page's name should not have to walk it. */
  const [navQuery, setNavQuery] = useState("");
  /** The page the arrow keys are on while the query is being typed. */
  const [navActive, setNavActive] = useState(-1);
  const navSearch = useRef<HTMLInputElement>(null);
  const [specialistSubpage, setSpecialistSubpage] = useState(false);
  /** The panel the keyboard is kept inside; see the effect below. */
  const panel = useRef<HTMLElement>(null);

  // A group picked from the directory opens its category, so a collapsed one
  // never hides the choice the user just made.
  useEffect(() => {
    setCollapsed((current) => ({ ...current, [categoryOf(group)]: false }));
  }, [group]);

  // Selecting the rail's 设置 entry while the directory is folded away is the
  // settings counterpart of selecting 会话 with the session column folded:
  // the entry named after the surface brings its column back (#2188).
  useEffect(() => {
    if (directoryEpoch === undefined) return;
    setNavOpen(true);
  }, [directoryEpoch]);

  // Switching panes closes whatever form the previous one had open; the form
  // state lives in the pane and unmounts here.
  useEffect(() => {
    setAddingModel(false);
    setSpecialistSubpage(false);
  }, [group]);

  // Entering a capability page from the rail keeps this panel mounted, so the
  // trap's mount-time focus does not run again and the keyboard stays on the
  // rail button (then walks the page behind the backdrop). Pull focus back into
  // the panel when a capability page replaces another group (#2404 review F2).
  useEffect(() => {
    if (capabilityPage) panel.current?.focus();
  }, [group]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // A modal form over this surface claims Escape first; the settings
      // surface closes only when nothing above it wanted the key. The window
      // listener is kept rather than a dialog-stack token because the forms
      // this surface opens (a model form, an MCP details drawer, a skill
      // dialog) keep their own listeners and do not take tokens; the reading
      // mode behind it stands back for this surface instead.
      if (!claimsEscape(event)) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  // `/` is the shortcut the search boxes of every editor share. It focuses the
  // directory's box, and only when the reader is not already typing somewhere:
  // a slash inside a text field belongs to the text.
  /** Set when `/` opened a folded directory: the box does not exist until the
   *  nav renders, so the focus has to wait for that commit. */
  const focusAfterOpen = useRef(false);
  useEffect(() => {
    if (!navOpen || !focusAfterOpen.current) return;
    focusAfterOpen.current = false;
    navSearch.current?.focus();
  }, [navOpen, capabilityPage]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (capabilityPage || event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      // A handler that already took the key owns it (#1814 review F3).
      if (event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable === true) return;
      // A surface stacked over this one owns its keys; pulling the focus into
      // the directory behind a dialog would take the reader out of the modal
      // they are in.
      const owner = target?.closest?.('[role="dialog"]') ?? null;
      if (owner !== null && owner !== panel.current) return;
      event.preventDefault();
      if (!navOpen) {
        // Folded, the box is display:none and focus() would do nothing: open
        // the directory first and focus once it is on screen.
        focusAfterOpen.current = true;
        setNavOpen(true);
        return;
      }
      navSearch.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navOpen, capabilityPage]);

  // The backdrop makes this surface modal for the pointer; until #1485 it was
  // modal for the pointer only. The focus stayed on the rail's 设置, #1485
  // measured 23 Tabs through the page the scrim was hiding and the 47th to
  // `BODY` and round again. This is the rule 导入会话 and 我要反馈 already use:
  // the panel takes the focus on open, Tab wraps at its two ends, and closing
  // gives the focus back to the control that opened it — so a reader who opens
  // 设置 with the keyboard stays inside it until Escape.
  // The panel holds the keyboard while it is open, and the shared trap hands the
  // focus back to whatever opened it (#1745). Its listener sits on the panel so a
  // drawer that traps first can call preventDefault and this one stands down.
  useDialogFocusTrap(panel, { initial: "panel" });

  // The Hyperbot page is only useful on a build whose executor is Hyperbot;
  // `/api/health` reports `hyperbotConfigured` only on those builds, which
  // `state.hyperbot` mirrors. Listing it on every other build opens a page
  // that can only say its settings do not apply here (#2580).
  const categories = state.hyperbot === undefined
    ? CATEGORIES.map((category) => ({
      ...category,
      groups: category.groups.filter((item) => item !== "hyperbot"),
    }))
    : CATEGORIES;
  const navCategories = filterSettingsGroups(navQuery, TEXT.settings.system.groups, categories);
  const navMatches = filteredSettingsGroups(navQuery, TEXT.settings.system.groups, categories);
  const filtering = navQuery.trim() !== "";
  const meta = TEXT.settings.system.groups[group];

  const pane = (() => {
    switch (group) {
      case "general":
        return <GeneralSettings onShowGuide={onShowGuide} />;
      case "about":
        return <AboutSettings autoCheck={aboutAutoCheck} client={client} onAutoCheck={onAboutAutoCheck} />;
      case "memory":
        return <MemorySettings client={client} />;
      case "models":
        return (
          <ModelSettings
            actions={actions}
            adding={addingModel}
            client={client}
            onAddingChange={setAddingModel}
            signedIn={signedIn}
            staleModelIds={staleModelIds}
            state={state}
          />
        );
      case "usage":
        return <ModelUsageSettings client={client} />;
      case "skills":
        return <SkillsSettings client={client} onConfirm={actions.confirmAction} />;
      case "mcp":
        return (
          <McpServers
            client={client}
            onConfirm={actions.confirmAction}
            onTry={async (id) => {
              const inbox = state.inboxProject ?? await ensureInbox(client);
              const modelId = state.detail?.modelId ?? state.defaultModelId;
              const session = await createSession(client, inbox.id, { settingsOverrides: {
                enabledConnectorIds: [id], ...(modelId ? { modelId } : {}),
              } });
              await actions.refreshSessions();
              await actions.openSession(session.id, inbox.id);
              onClose();
            }}
            onToast={actions.toast}
          />
        );
      case "specialists":
        return (
          <SpecialistsSettings
            client={client}
            onSubpageChange={setSpecialistSubpage}
            onTry={onTrySpecialist}
            onConfirm={actions.confirmAction}
          />
        );
      case "idea-tree":
        return <IdeaTreeSettings client={client} />;
      case "sandbox-network":
        return (
          <NetworkSettings
            client={client}
            onConfirm={actions.confirmAction}
            toast={(message, tone) => actions.toast(message, tone)}
          />
        );
      case "github-access":
        return (
          <GithubAccessSettings
            client={client}
            onConfirm={actions.confirmAction}
            onOpenSandboxNetwork={() => onGroupChange("sandbox-network")}
            toast={(message, tone) => actions.toast(message, tone)}
          />
        );
      case "remote":
        return (
          <RuntimeSettings
            client={client}
            onConfirm={actions.confirmAction}
          />
        );
      case "quotas":
        return <QuotaSettings client={client} onSaved={actions.applyQuotaSettings} />;
      case "web":
        return <WebSearchSettings client={client} onConfirm={actions.confirmAction} />;
      case "hyperbot":
        return <HyperbotSettings client={client} />;
      case "proxies":
        return <ProxySettings client={client} onConfirm={actions.confirmAction} />;
      case "timeouts":
        return <TimeoutSettings client={client} />;
      case "session-management":
        return (
          <SessionManagementSettings
            actions={actions}
            client={client}
            inbox={state.inboxProject}
            onClose={onClose}
            projects={state.projects}
          />
        );
      case "export-history":
        return <ExportHistorySettings projects={state.projects} />;
    }
  })();

  return (
    <div
      className="config-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        aria-label={TEXT.settings.system.title}
        aria-modal="true"
        className={`config-panel${navOpen && !capabilityPage ? "" : " is-nav-collapsed"}${group === "specialists" && specialistSubpage ? " is-specialist-subpage" : ""}`}
        ref={panel}
        role="dialog"
        tabIndex={-1}
      >
        <nav aria-label={TEXT.settings.system.navLabel} className="settings-group-nav">
          <div className="settings-nav-head">
            <h2>{TEXT.settings.system.title}</h2>
            <SidebarToggle onClick={() => setNavOpen(false)} open />
          </div>
          <div className="settings-nav-search">
            <input
              aria-activedescendant={filtering && navMatches[navActive] !== undefined ? `settings-nav-option-${navMatches[navActive]}` : undefined}
              aria-autocomplete={filtering ? "list" : undefined}
              aria-controls={filtering ? "settings-nav-results" : undefined}
              aria-expanded={filtering ? navMatches.length > 0 : undefined}
              aria-label={TEXT.settings.system.navSearch}
              role={filtering ? "combobox" : undefined}
              onChange={(event) => {
                setNavQuery(event.target.value);
                setNavActive(-1);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  // Escape empties the box before it closes the surface: the
                  // dialog's own Escape listener is on `window`, so the key has
                  // to stop here when there is a query to clear.
                  if (navQuery !== "") {
                    event.stopPropagation();
                    setNavQuery("");
                    setNavActive(-1);
                  }
                  return;
                }
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  if (!filtering || event.nativeEvent?.isComposing === true || navMatches.length === 0) return;
                  event.preventDefault();
                  const delta = event.key === "ArrowDown" ? 1 : -1;
                  // Starting at -1, `(current + delta + len) % len` lands on
                  // len-2 for ArrowUp: the reverse walk has to begin at the
                  // last match, not one short of it (#1814 review F2).
                  setNavActive((current) =>
                    current < 0
                      ? (delta > 0 ? 0 : navMatches.length - 1)
                      : (current + delta + navMatches.length) % navMatches.length,
                  );
                  return;
                }
                if (filtering && commitsOnEnter(event)) {
                  const target = navMatches[navActive];
                  if (target !== undefined) {
                    event.preventDefault();
                    onGroupChange(target);
                  }
                }
              }}
              placeholder={TEXT.settings.system.navSearchPlaceholder}
              ref={navSearch}
              type="search"
              value={navQuery}
            />
            {filtering ? (
              <button
                aria-label={TEXT.settings.system.navSearchClear}
                className="settings-nav-search-clear"
                onClick={() => {
                  setNavQuery("");
                  setNavActive(-1);
                }}
                title={TEXT.settings.system.navSearchClear}
                type="button"
              >
                ×
              </button>
            ) : null}
          </div>
          <div className="settings-nav-scroll" id="settings-nav-results" role={filtering ? "listbox" : undefined} aria-label={filtering ? TEXT.settings.system.navSearch : undefined}>
            {filtering && navMatches.length > 0 ? (
              <p className="sr-only" role="status">{TEXT.settings.system.navSearchCount(navMatches.length)}</p>
            ) : null}
            {filtering && navMatches.length === 0 ? (
              <p className="settings-nav-empty" role="status">{TEXT.settings.system.navSearchEmpty(navQuery.trim())}</p>
            ) : null}
            {navCategories.map((entry) => {
              // A hit opens its own category: a collapsed one would hide the
              // page the query just found.
              const open = filtering ? true : collapsed[entry.id] !== true;
              // A category without a name has nothing to fold around, so it
              // gets neither the heading nor the fold button: only its pages.
              const name = categoryName(entry.id);
              return (
                <section className="settings-tree-category" key={entry.id}>
                  {name === undefined ? null : (
                    <div className="settings-tree-heading">
                      <button
                        aria-controls={`settings-category-${entry.id}`}
                        aria-expanded={open}
                        onClick={() => {
                          // While filtering, `open` is forced true for the
                          // category's matches: writing it back would fold a
                          // category the reader never saw unfold (#1814 review F1).
                          if (filtering) return;
                          setCollapsed((current) => ({ ...current, [entry.id]: open }));
                        }}
                        type="button"
                      >
                        <span aria-hidden="true">{open ? "▾" : "▸"}</span>
                        <strong>{name}</strong>
                      </button>
                    </div>
                  )}
                  <ul hidden={!open} id={`settings-category-${entry.id}`}>
                    {entry.groups.map((item) => {
                      // The entry's sentence is its tooltip. An entry without
                      // one has nothing to say on hover, and no empty tooltip.
                      const description = TEXT.settings.system.groups[item].description;
                      return (
                        <li key={item}>
                          <button
                            aria-current={group === item ? "page" : undefined}
                            aria-selected={filtering ? navMatches[navActive] === item : undefined}
                            className={[group === item ? "active" : "", navMatches[navActive] === item ? "is-nav-active" : ""].filter(Boolean).join(" ") || undefined}
                            id={`settings-nav-option-${item}`}
                            onClick={() => onGroupChange(item)}
                            role={filtering ? "option" : undefined}
                            title={description === "" ? undefined : description}
                            type="button"
                          >
                            <NavigationGlyph group={item} /><strong>{TEXT.settings.system.groups[item].label}</strong>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              );
            })}
          </div>
        </nav>

        <SettingsMain standalonePage={group === "specialists" ? pane : undefined}>
          {/* Folded, the directory's folder moves to the pane's top-left,
              where the session bar keeps its own: outside the scrolling
              detail, so a long page cannot carry it away. */}
          {navOpen || capabilityPage ? null : (
            <div className="settings-main-fold">
              <SidebarToggle onClick={() => setNavOpen(true)} open={false} />
            </div>
          )}
          {group === "skills" || group === "mcp" ? pane : (
            <div className={`settings-group-detail${group === "proxies" ? " is-proxy-page" : ""}`} key={group}>
              <header className="settings-detail-header">
                <div>
                  <h3>{meta.label}</h3>
                  {/* A page whose entry has no sentence (关于, design D4) has
                      nothing to write under its title, and draws no empty
                      line there. */}
                  {meta.description === "" ? null : <p>{meta.description}</p>}
                </div>
                {group === "models" ? (
                  <button className="pill-button is-dark" onClick={() => setAddingModel(true)} type="button">
                    {TEXT.settings.model.add}
                  </button>
                ) : null}
              </header>

              {pane}
            </div>
          )}
        </SettingsMain>
      </section>
    </div>
  );
}
