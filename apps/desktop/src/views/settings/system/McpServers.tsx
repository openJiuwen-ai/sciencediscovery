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

import { useEffect, useId, useRef, useState } from "react";

import type { ConnectorId } from "@sciencediscovery/schema";
import { useMcpDiscoveryRefresh } from "@sciencediscovery/configuration-ui";

import type { ApiClient } from "../../../api/client.js";
import {
  cancelMcpAuthorization,
  clearMcpAuthorization,
  deleteMcpServer,
  getGlobalSettings,
  listMcpServers,
  listMcpSources,
  putGlobalSettings,
  saveMcpServer,
  startMcpAuthorization,
  testMcpServer,
} from "../../../api/settings.js";
import type {
  CustomMcpServerDetails,
  McpSource,
  RuntimeSettingsOverrides,
} from "../../../api/types.js";
import type { ConfirmRequest, Toast } from "../../../app/use-workspace.js";
import { canOpenExternalInShell, delegateExternalToShell } from "../../../app/shell-bridge.js";
import { useLoaded } from "../../../app/use-loaded.js";
import { writeSettingsCache } from "../../../app/settings-cache.js";
import { TEXT } from "../../../text.js";
import { useTabs } from "../../use-tabs.js";
import { McpModal } from "../McpModal.js";
import { McpAddMenu } from "../McpAddMenu.js";
import { draftOf, emptyDraft, inputOf, parseMcpDrafts, draftProblem, secretProblem, type Draft, type SecretRow } from "../mcp-config.js";
import { McpServerCard } from "../McpServerCard.js";
import { McpServerDetails } from "../McpServerDetails.js";
import { BulkToggles, CatalogSearch, Group, LoadGate, Row, Select, Switch } from "../rows.js";

interface Props {
  client: ApiClient;
  onTry?: (id: string) => Promise<void>;
  onConfirm: (request: ConfirmRequest) => void;
  onToast: (message: string, tone?: Toast["tone"]) => void;
}

/** How often a waiting source is re-read while this page is open. The API
 *  re-probes waiting sources on each read, so a local service started later
 *  turns the card connected without leaving the page. */
const WAITING_SOURCE_POLL_MS = 5_000;

interface Page {
  /** Built-in data sources from the server catalog. */
  builtins: McpSource[];
  /** Custom MCP servers registered on this machine. */
  custom: CustomMcpServerDetails[];
  /** Current global overrides so we can write a field-sparing update. */
  overrides: RuntimeSettingsOverrides;
  /** The effective default selection at this layer. */
  enabledConnectorIds: ConnectorId[];
}

const STATUS_TONE: Record<CustomMcpServerDetails["status"], string> = {
  disabled: "off",
  error: "warn",
  ready: "ok",
  untested: "off",
};

function withKey(current: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(current);
  next.add(key);
  return next;
}

function withoutKey(current: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(current);
  next.delete(key);
  return next;
}

function withoutIntent(intent: Record<string, boolean>, key: string): Record<string, boolean> {
  const next = { ...intent };
  delete next[key];
  return next;
}

interface ImportEntry { draft: Draft; saved?: boolean; error?: string; }

/** Both the custom-server statuses and the catalog statuses are fixed
 *  vocabularies; only the ones this screen can show are translated, and an
 *  unknown value is printed rather than silently hidden. */
function statusLabel(status: string): string {
  const text = TEXT.settings.system.mcp;
  switch (status) {
    case "ready": return text.statusReady;
    case "error": return text.statusError;
    case "disabled": return text.statusDisabled;
    case "untested": return text.statusUntested;
    case "degraded": return text.statusDegraded;
    case "misconfigured": return text.statusMisconfigured;
    case "unavailable": return text.statusUnavailable;
    case "waiting": return text.statusWaiting;
    default: return status;
  }
}

function catalogTone(status: string): string {
  if (status === "ready") return "ok";
  // A source waiting for its local service is a hint, not a fault: draw the
  // neutral dot rather than the warning colour.
  if (status === "disabled" || status === "waiting") return "off";
  return "warn";
}

/** A custom server with OAuth shows its authorization state on the card.
 *  Pending consent is a neutral waiting state, not a missing authorization,
 *  matching the details dialog; authorized servers keep their connection
 *  status. */
function catalogServerStatus(server: CustomMcpServerDetails): { status: string; tone: string } {
  const state = server.authorization?.state;
  if (!state || state === "authorized") {
    return { status: statusLabel(server.status), tone: STATUS_TONE[server.status] };
  }
  if (state === "authorizing") {
    return { status: TEXT.settings.system.mcp.authorizing, tone: "off" };
  }
  return {
    status: state === "expired" ? TEXT.settings.system.mcp.authorizationExpired : TEXT.settings.system.mcp.unauthorized,
    tone: "warn",
  };
}

function testProblem(server: CustomMcpServerDetails): string | undefined {
  if (server.error) return server.error;
  if (server.authorization && server.authorization.state !== "authorized") {
    return server.authorization.state === "expired"
      ? TEXT.settings.system.mcp.authorizationExpired : TEXT.settings.system.mcp.unauthorized;
  }
  return server.status === "ready" || server.status === "disabled" ? undefined : statusLabel(server.status);
}

/**
 * 数据源设置：选择会话默认使用的数据源。
 *
 * 内置来源和自定义 MCP 都通过全局 `enabledConnectorIds` 管理是否默认选用；
 * 自定义服务的连接状态仍由各自的 `enabled` 字段控制，二者相互独立。
 */
export function McpServers({ client, onConfirm, onToast, onTry }: Props) {
  const loaded = useLoaded<Page>(async () => {
    const [servers, sources, settings] = await Promise.all([
      listMcpServers(client),
      listMcpSources(client),
      getGlobalSettings(client),
    ]);
    const effective = settings.effective as { enabledConnectorIds?: ConnectorId[] } | undefined;
    return {
      builtins: sources.filter((source) => !source.manifest.id.startsWith("custom-")),
      custom: servers,
      overrides: settings.overrides,
      enabledConnectorIds: effective?.enabledConnectorIds ?? ["web"],
    };
  }, { client, key: "mcp-servers" });
  const errorId = useId();
  const [draft, setDraft] = useState<Draft>();
  const [detailId, setDetailId] = useState<string>();
  const detailFocus = useRef<HTMLElement | null>(null);
  const openDetails = (id: string) => {
    detailFocus.current = document.activeElement as HTMLElement | null;
    setFailure(undefined);
    setDetailId(id);
  };
  /** Track consent started here even when its callback wins the first catalog read. */
  const [authorizingUrls, setAuthorizingUrls] = useState<Record<string, string>>({});
  const authorizationTests = useRef(new Set<string>());
  /** Blocking page-level work only: a form submit, an import read, a bulk run.
   *  A row write never sets this; it marks the row it belongs to. */
  const [busy, setBusy] = useState(false);
  /** A bulk run disables the bulk pair while it walks the rows. It is not
   *  `busy`: every other control on the page stays exactly as it was. */
  const [batchPending, setBatchPending] = useState(false);
  /** The selection the user has asked for, including writes still queued.
   *  `putGlobalSettings` replaces the whole array, so every queued body has to
   *  be built from this rather than from the last server snapshot. */
  const selectionRef = useRef<ConnectorId[] | undefined>(undefined);
  /** Settings writes in flight or queued; while non-zero, a late page read must
   *  not overwrite the selection the user already asked for. */
  const settingsWrites = useRef(0);
  const settingsQueue = useRef<Promise<void>>(Promise.resolve());
  /** A switch moves the moment it is pressed, on the intent the user expressed;
   *  the server's answer replaces that intent, and a refusal puts the row back. */
  const [selectionIntent, setSelectionIntent] = useState<Record<string, boolean>>({});
  const [enabledIntent, setEnabledIntent] = useState<Record<string, boolean>>({});
  /** Rows with a non-toggle write in flight (test, authorize, delete, try). */
  const [rowPending, setRowPending] = useState<ReadonlySet<string>>(() => new Set());
  /** Rows whose own switch is being saved; this is what the card draws inline. */
  const [saving, setSaving] = useState<ReadonlySet<string>>(() => new Set());
  const [failure, setFailure] = useState<string>();
  const [discovery, setDiscovery] = useState<{ base: Page; servers: CustomMcpServerDetails[] }>();
  const servers = discovery?.base === loaded.value ? discovery?.servers : loaded.value?.custom;

  const [category, setCategory] = useState<"all" | "mine" | "official">("all");
  const categoryTabs = useTabs({
    idBase: "mcp-source",
    onChange: setCategory,
    sharedPanelId: "mcp-server-list",
    value: category,
    values: ["all", "mine", "official"] as const,
  });
  const [query, setQuery] = useState("");
  const matches = (name: string, description: string) => `${name} ${description}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
  const visibleServers = (servers ?? []).filter((server) => category !== "official" && matches(server.name, server.description));
  const visibleBuiltins = (loaded.value?.builtins ?? []).filter((source) => category !== "mine"
    && matches(source.manifest.displayName || source.manifest.id, source.manifest.description || ""));

  // A fresh server answer is the truth: an intent it already agrees with is
  // spent, and one it still disagrees with belongs to a write in flight (or to
  // a row whose write failed, which was put back explicitly).
  const pageValue = loaded.value;
  useEffect(() => {
    if (!pageValue) return;
    if (settingsWrites.current === 0) selectionRef.current = pageValue.enabledConnectorIds;
    setSelectionIntent((current) => Object.fromEntries(
      Object.entries(current).filter(([id, value]) => pageValue.enabledConnectorIds.includes(id) !== value),
    ));
  }, [pageValue]);
  useEffect(() => {
    if (!servers) return;
    setEnabledIntent((current) => Object.fromEntries(Object.entries(current).filter(([id, value]) => {
      const row = servers.find((server) => server.id === id);
      return row !== undefined && row.enabled !== value;
    })));
  }, [servers]);

  // A source waiting for its local service is re-probed whenever the list is
  // read; poll while one is waiting so starting that service turns the card
  // connected on its own, and stop as soon as none is waiting.
  const waitingSource = (loaded.value?.builtins ?? []).some((source) => source.status.status === "waiting");
  useEffect(() => {
    if (!waitingSource) return;
    const timer = setInterval(() => loaded.reload(), WAITING_SOURCE_POLL_MS);
    return () => clearInterval(timer);
  }, [waitingSource, loaded.reload]);

  useMcpDiscoveryRefresh(client, servers, async (isCurrent) => {
    const base = loaded.value;
    try {
      const items = await listMcpServers(client);
      if (!isCurrent() || !base) return;
      setDiscovery({ base, servers: items });
      writeSettingsCache(client, "mcp-servers", { ...base, custom: items });
    } catch (reason) {
      if (isCurrent()) setFailure(reason instanceof Error ? reason.message : TEXT.settings.saveFailed);
      throw reason;
    }
  });

  const [importOpen, setImportOpen] = useState(false);
  const importFileInput = useRef<HTMLInputElement>(null);
  const importedName = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const [importFileName, setImportFileName] = useState<string>();
  const [importText, setImportText] = useState("");
  const [importEntries, setImportEntries] = useState<ImportEntry[]>();
  const [importError, setImportError] = useState<string>();
  const [importIndex, setImportIndex] = useState(0);
  const [sourceOpen, setSourceOpen] = useState(true);
  const [populated, setPopulated] = useState(0);
  useEffect(() => { if (populated > 0) importedName.current?.focus(); }, [populated]);

  const resetImport = () => {
    setImportEntries(undefined); setImportError(undefined); setImportText("");
    setImportFileName(undefined); setImportIndex(0); setSourceOpen(true);
  };
  const openCreate = () => {
    resetImport(); setImportOpen(false); setFailure(undefined);
    detailFocus.current = document.activeElement as HTMLElement | null;
    setDraft(emptyDraft());
  };
  const openEdit = (server: CustomMcpServerDetails) => {
    resetImport(); setImportOpen(false); setFailure(undefined);
    if (!detailId) detailFocus.current = document.activeElement as HTMLElement | null;
    setDetailId(undefined); setDraft(draftOf(server));
  };
  const openImport = () => {
    resetImport(); setDraft(undefined); setFailure(undefined); setImportOpen(true);
    detailFocus.current = document.activeElement as HTMLElement | null;
  };
  const populateImport = (text: string, collapse = false) => {
    const parsed = parseMcpDrafts(text);
    setImportText(text); setImportIndex(0); setFailure(undefined);
    setImportError(text.trim() === "" ? undefined : parsed.error);
    setImportEntries(parsed.error ? undefined : parsed.drafts.map((draft) => ({ draft })));
    // A file upload hands editing to the filled form. Text entry keeps its
    // caret even when an intermediate document happens to parse successfully.
    if (!parsed.error && parsed.drafts.length && collapse) {
      setSourceOpen(false);
      setPopulated((version) => version + 1);
    }
  };
  const loadImportFile = async (file: File) => {
    if (busy || importEntries?.some((entry) => entry.saved)) return;
    setBusy(true); setImportEntries(undefined); setImportError(undefined);
    setImportText(""); setImportFileName(undefined); setSourceOpen(true);
    try {
      if (file.size > 1_500_000) setImportError(TEXT.settings.system.mcp.importFileTooLarge);
      else {
        const text = (await file.text()).replace(/^\uFEFF/, "");
        populateImport(text, true); setImportFileName(file.name);
      }
    } catch { setImportError(TEXT.settings.system.mcp.importFileReadFailed); }
    finally { setBusy(false); }
  };

  /** Open the provider's page and hand it the URL the route minted.
   *
   *  Under the desktop shell the page opens in the system browser and no popup
   *  is created; the minted URL is still kept for the row in case the OS
   *  refuses. In a plain browser the popup must be created synchronously in
   *  this click gesture (`opener` cleared), and the row link covers a blocked
   *  popup. Neither path may let the provider navigate this window. */
  const authorize = async (server: CustomMcpServerDetails) => {
    if (busy || batchPending || rowPending.has(server.id)) return;
    setRowPending((current) => withKey(current, server.id));
    setFailure(undefined);
    const delegated = canOpenExternalInShell();
    const popup = delegated || typeof window === "undefined" || typeof window.open !== "function"
      ? null
      : window.open("about:blank", "_blank", "popup,width=620,height=760");
    if (popup !== null) popup.opener = null;
    try {
      const started = await startMcpAuthorization(client, server.id, `${window.location.origin}/api/mcp/oauth/callback`);
      if (delegated) delegateExternalToShell(started.authorizationUrl);
      else if (popup !== null && !popup.closed) popup.location.replace(started.authorizationUrl);
      authorizationTests.current.delete(server.id);
      setAuthorizingUrls((current) => ({ ...current, [server.id]: started.authorizationUrl }));
      loaded.reload();
    } catch (reason) {
      if (popup !== null) popup.close();
      setFailure(reason instanceof Error ? reason.message : TEXT.errors.generic);
    } finally {
      setRowPending((current) => withoutKey(current, server.id));
    }
  };

  const endAuthorization = async (server: CustomMcpServerDetails, operation: "cancel" | "clear") => {
    if (busy || batchPending || rowPending.has(server.id)) return;
    setRowPending((current) => withKey(current, server.id));
    setFailure(undefined);
    try {
      await (operation === "clear" ? clearMcpAuthorization(client, server.id) : cancelMcpAuthorization(client, server.id));
      setAuthorizingUrls(({ [server.id]: _removed, ...remaining }) => remaining);
      loaded.reload();
    } catch (reason) {
      setFailure(reason instanceof Error ? reason.message : TEXT.errors.generic);
    } finally {
      setRowPending((current) => withoutKey(current, server.id));
    }
  };

  const current = importOpen ? importEntries?.[importIndex]?.draft : draft;
  const editing = current?.id !== undefined;
  const sourceLocked = importEntries?.some((entry) => entry.saved) ?? false;
  const pending = importEntries?.filter((entry) => !entry.saved).length ?? 0;
  useEffect(() => {
    const t = TEXT.settings.system.mcp;
    const label = failure === t.nameRequired || failure === t.duplicateName ? t.name
      : failure === t.commandRequired ? t.command
        : failure === t.timeoutInvalid ? t.timeout : failure === t.urlInvalid ? t.url : undefined;
    if (label) Array.from(formRef.current?.querySelectorAll<HTMLElement>("[aria-label]") ?? [])
      .find((element) => element.getAttribute("aria-label") === label)?.focus();
  }, [failure, importIndex]);
  const change = (patch: Partial<Draft>) => {
    setFailure(undefined);
    if (importOpen) setImportEntries((entries) => entries?.map((entry, index) => index === importIndex
      ? { ...entry, draft: { ...entry.draft, ...patch }, error: undefined } : entry));
    else setDraft((previous) => ({ ...(previous ?? emptyDraft()), ...patch }));
  };
  const closeForm = () => {
    setDraft(undefined); setImportOpen(false); resetImport(); setFailure(undefined);
  };

  /** Toggle whether a data source is selected by default for new sessions.
   *
   *  Two built-in rows may be pressed while the first write is still in flight.
   *  They share one array, so the writes are serialized and each body is built
   *  from the latest intent when it runs; otherwise the second PUT would send
   *  the old snapshot and drop the first selection. */
  const toggleDefaultUse = async (id: string) => {
    const page = loaded.value;
    if (!page || busy || batchPending || saving.has(id)) return;
    const current = selectionRef.current ?? page.enabledConnectorIds;
    const nextSelected = !current.includes(id);
    const next = nextSelected
      ? [...current.filter((value) => value !== id), id]
      : current.filter((value) => value !== id);
    selectionRef.current = next;
    setFailure(undefined);
    setSelectionIntent((currentIntent) => ({ ...currentIntent, [id]: nextSelected }));
    setSaving((currentSaving) => withKey(currentSaving, id));
    settingsWrites.current += 1;
    const write = settingsQueue.current.then(async () => {
      const payload = selectionRef.current ?? next;
      await putGlobalSettings(client, {
        ...page.overrides,
        enabledConnectorIds: payload,
      });
    });
    settingsQueue.current = write.catch(() => undefined);
    try {
      await write;
    } catch (reason) {
      // A refused OFF leaves the source enabled on the server, so it has to
      // come back here: a later toggle built from this list plus the old page
      // read would otherwise drop it.
      const restored = selectionRef.current ?? next;
      selectionRef.current = nextSelected
        ? restored.filter((value) => value !== id)
        : restored.includes(id) ? restored : [...restored, id];
      setSelectionIntent((currentIntent) => withoutIntent(currentIntent, id));
      setFailure(reason instanceof Error ? reason.message : TEXT.settings.saveFailed);
    } finally {
      settingsWrites.current -= 1;
      setSaving((currentSaving) => withoutKey(currentSaving, id));
      loaded.reload();
    }
  };

  // Use the same serializer as editing: stored secrets and legacy STDIO args survive.
  const toggleEnabled = async (server: CustomMcpServerDetails) => {
    if (busy || batchPending || saving.has(server.id) || rowPending.has(server.id)) return;
    const currentlyEnabled = enabledIntent[server.id] ?? server.enabled;
    const enabled = !currentlyEnabled;
    setFailure(undefined);
    setEnabledIntent((current) => ({ ...current, [server.id]: enabled }));
    setSaving((current) => withKey(current, server.id));
    try { await saveMcpServer(client, inputOf({ ...draftOf(server), enabled }), server.id); }
    catch (reason) {
      setEnabledIntent((current) => withoutIntent(current, server.id));
      setFailure(reason instanceof Error ? reason.message : TEXT.settings.saveFailed);
    }
    finally { setSaving((current) => withoutKey(current, server.id)); loaded.reload(); }
  };
  const setAllEnabled = async (enabled: boolean) => {
    // Bulk writes the same servers a row write does, so neither may start while
    // the other is in flight.
    if (busy || batchPending || saving.size > 0 || rowPending.size > 0) return;
    setFailure(undefined);
    setBatchPending(true);
    const failed: string[] = [];
    const targets = visibleServers.filter((item) => (enabledIntent[item.id] ?? item.enabled) !== enabled);
    for (const server of targets) {
      // The intent and the row's progress are set one row at a time, so the
      // list itself says how far the batch has got.
      setEnabledIntent((current) => ({ ...current, [server.id]: enabled }));
      setSaving((current) => withKey(current, server.id));
      try { await saveMcpServer(client, inputOf({ ...draftOf(server), enabled }), server.id); }
      catch {
        failed.push(server.name);
        setEnabledIntent((current) => withoutIntent(current, server.id));
      }
      finally { setSaving((current) => withoutKey(current, server.id)); }
    }
    loaded.reload(); setBatchPending(false);
    if (failed.length) setFailure(TEXT.settings.system.mcp.bulkFailed(failed.join(", ")));
  };
  const tryServer = async (id: string) => {
    if (busy || batchPending || !onTry || rowPending.has(id)) return;
    setRowPending((current) => withKey(current, id));
    setFailure(undefined);
    try { await onTry(id); }
    catch (reason) { setFailure(reason instanceof Error ? reason.message : TEXT.errors.generic); }
    finally { setRowPending((current) => withoutKey(current, id)); }
  };

  /** A server waiting on its consent page settles in the browser, not here: the
   *  callback flips its state and nothing tells this page. Polling only while a
   *  row is `authorizing` is what turns it into `authorized` when the user comes
   *  back, and it stops the moment the state settles.
   *
   *  A grant that lands is tested straight away, the way the Desktop client does it:
   *  the tool list the row shows is what tells the user the connection works. */
  const authorizingIds = (servers ?? [])
    .filter((server) => server.authorization?.state === "authorizing")
    .map((server) => server.id);
  const authorizingKey = [...new Set([...authorizingIds, ...Object.keys(authorizingUrls)])].sort().join(",");
  const reloadServers = loaded.reload;
  useEffect(() => {
    if (authorizingKey === "") return undefined;
    const waiting = new Set(authorizingKey.split(","));
    let active = true;
    let polling = false;
    const poll = async () => {
      if (polling) return;
      polling = true;
      try {
        const items = await listMcpServers(client);
        if (!active) return;
        const settled = new Set(waiting);
        for (const item of items) {
          if (waiting.has(item.id) && item.authorization?.state === "authorizing") {
            settled.delete(item.id);
            authorizationTests.current.delete(item.id);
          }
        }
        for (const item of items) {
          if (settled.has(item.id) && item.authorization?.state === "authorized" && !authorizationTests.current.has(item.id)) {
            authorizationTests.current.add(item.id);
            await testMcpServer(client, item.id).catch(() => undefined);
            if (!active) return;
          }
        }
        if (!active) return;
        if (settled.size > 0) {
          setAuthorizingUrls((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !settled.has(id))));
        }
        reloadServers();
      } catch {
        // The next tick retries; a failed read must not stop the watch.
      } finally {
        polling = false;
      }
    };
    const timer = globalThis.setInterval(() => void poll(), 1_500);
    return () => {
      active = false;
      globalThis.clearInterval(timer);
    };
  }, [authorizingKey, client, reloadServers]);

  const submit = async (form: HTMLFormElement) => {
    if (!current || busy || batchPending || importOpen && importError) return;
    if (current.name.trim() === "") { setFailure(TEXT.settings.system.mcp.nameRequired); return; }
    const secretRows = current.transport === "stdio" ? current.envRows : current.headerRows;
    const problem = secretProblem(secretRows);
    if (problem) {
      setFailure(problem);
      if (problem === TEXT.settings.system.mcp.secretRenameRequired) {
        const index = secretRows.findIndex(row => row.originalKey !== undefined && row.originalKey !== row.key.trim() && row.value === "");
        form.querySelectorAll(".mcp-secret-row")[index]?.querySelector<HTMLInputElement>('input[type="password"]')?.focus();
      }
      return;
    }
    if (!form.reportValidity()) return;
    // Every hidden batch entry is checked before the first write.
    if (importOpen && importEntries && importEntries.length > 1) {
      const names = new Set<string>();
      for (const [index, entry] of importEntries.entries()) {
        const duplicate = names.has(entry.draft.name.trim().toLowerCase());
        names.add(entry.draft.name.trim().toLowerCase());
        const problem = !entry.saved ? draftProblem(entry.draft) ?? (duplicate ? TEXT.settings.system.mcp.duplicateName : undefined) : undefined;
        if (problem) { setImportIndex(index); setFailure(problem); return; }
      }
      setBusy(true); setFailure(undefined);
      const results = importEntries.map((entry) => ({ ...entry }));
      try {
        for (const entry of results) {
          if (entry.saved) continue;
          try { await saveMcpServer(client, inputOf(entry.draft)); entry.saved = true; entry.error = undefined; }
          catch (reason) { entry.error = reason instanceof Error ? reason.message : TEXT.settings.saveFailed; }
          setImportEntries([...results]);
        }
        loaded.reload();
        const failed = results.findIndex((entry) => !entry.saved);
        if (failed < 0) { closeForm(); onToast(TEXT.settings.system.mcp.addedCount(results.length), "info"); }
        else { setImportIndex(failed); setFailure(results[failed]!.error); onToast(TEXT.settings.system.mcp.importProgress(results.filter((entry) => entry.saved).length, results.length), "error"); }
      } finally { setBusy(false); }
      return;
    }
    setBusy(true); setFailure(undefined);
    try {
      const saved = await saveMcpServer(client, inputOf(current), current.id);
      // A reader can reopen the form before the catalog reload returns. Keep
      // the server-confirmed secret-key map so removed keys cannot reappear as
      // null credentials in that next draft.
      const base = loaded.value;
      if (base) {
        const previous = servers ?? base.custom;
        const custom = previous.some(server => server.id === saved.id)
          ? previous.map(server => server.id === saved.id ? saved : server)
          : [...previous, saved];
        writeSettingsCache(client, "mcp-servers", { ...base, custom });
        setDiscovery({ base, servers: custom });
      }
      let checkedProblem: string | undefined;
      if (!editing) {
        try { checkedProblem = testProblem(await testMcpServer(client, saved.id)); }
        catch (reason) { checkedProblem = reason instanceof Error ? reason.message : TEXT.errors.generic; }
      }
      closeForm(); loaded.reload();
      onToast(checkedProblem ? TEXT.settings.system.mcp.savedCheckFailed(checkedProblem) : TEXT.settings.system.mcp.saved, checkedProblem ? "error" : "info");
    } catch (reason) { setFailure(reason instanceof Error ? reason.message : TEXT.settings.saveFailed); }
    finally { setBusy(false); }
  };

  const isSelected = (id: string) => {
    const page = loaded.value;
    return page ? page.enabledConnectorIds.includes(id) : false;
  };

  const testServer = (server: CustomMcpServerDetails) => {
    if (busy || batchPending || rowPending.has(server.id) || saving.has(server.id)) return;
    setRowPending((current) => withKey(current, server.id));
    setFailure(undefined);
    void testMcpServer(client, server.id)
      .then((next) => {
        loaded.reload();
        const problem = testProblem(next);
        onToast(
          problem ?? TEXT.settings.system.mcp.testPassed,
          problem ? "error" : "info",
        );
      })
      .catch((reason: unknown) => {
        setFailure(reason instanceof Error ? reason.message : TEXT.errors.generic);
      })
      .finally(() => setRowPending((current) => withoutKey(current, server.id)));
  };

  const removeServer = (server: CustomMcpServerDetails) => onConfirm({
    accept: TEXT.menu.delete,
    body: TEXT.settings.system.mcp.deleteBody(server.name),
    eyebrow: TEXT.settings.system.mcp.heading,
    title: TEXT.settings.system.mcp.deleteTitle(server.name),
    onAccept: async () => {
      if (busy || batchPending || rowPending.has(server.id) || saving.has(server.id)) return;
      setRowPending((current) => withKey(current, server.id));
      setFailure(undefined);
      try {
        await deleteMcpServer(client, server.id);
        setDetailId((id) => id === server.id ? undefined : id);
        loaded.reload();
        onToast(TEXT.settings.system.mcp.deleted, "info");
      } catch (reason) {
        setFailure(reason instanceof Error ? reason.message : TEXT.errors.generic);
      } finally { setRowPending((current) => withoutKey(current, server.id)); }
    },
  });
  const detailServer = (servers ?? loaded.value?.custom)?.find((server) => server.id === detailId);
  // The detail sheet draws the same row the list does, so it shows the same
  // pressed intent until the server answers.
  const detailServerView = detailServer && detailId !== undefined
    ? { ...detailServer, enabled: enabledIntent[detailId] ?? detailServer.enabled }
    : undefined;
  const detailSource = loaded.value?.builtins.find((source) => source.manifest.id === detailId);

  return (
    <div className="settings-group-detail mcp-settings">
      <header className="mcp-page-header"><h2>MCP</h2><p>{TEXT.settings.system.groups.mcp.description}</p></header>

      <LoadGate loaded={loaded}>
        {(page) => (
          <Group>
            <div className="settings-catalog-toolbar mcp-page-toolbar">
              <div {...categoryTabs.tabListProps} role="tablist" aria-label="MCP">
                {(["all", "mine", "official"] as const).map((value) => <button {...categoryTabs.tabProps(value)} key={value} type="button"
                  onClick={() => setCategory(value)}>
                  {value === "all" ? TEXT.settings.system.mcp.allMcp : value === "mine" ? TEXT.settings.system.mcp.myMcp : TEXT.settings.system.mcp.officialMcp}
                  {" "}({value === "all" ? (servers ?? page.custom).length + page.builtins.length : value === "mine" ? (servers ?? page.custom).length : page.builtins.length})
                </button>)}
              </div>
              <div className="settings-catalog-actions">
                <BulkToggles
                  busy={busy || batchPending || saving.size > 0 || rowPending.size > 0}
                  disableDisabled={!visibleServers.some(server => enabledIntent[server.id] ?? server.enabled)}
                  enableDisabled={!visibleServers.some(server => !(enabledIntent[server.id] ?? server.enabled))}
                  onAll={next => void setAllEnabled(next)}
                  variant="toolbar"
                />
                <CatalogSearch label={TEXT.settings.system.mcp.searchMcp} value={query} onChange={setQuery} />
                <McpAddMenu disabled={busy || batchPending} onChoose={(source) => { if (source === "manual") openCreate(); else openImport(); }} />
              </div>
            </div>
            <p className="mcp-bulk-hint">{TEXT.settings.system.mcp.bulkHint}</p>
            {page.custom.length === 0 && page.builtins.length === 0 ? (
              // The panel element exists in the empty state as well: every tab
              // names it with `aria-controls`, and an IDREF to nothing is what
              // an empty catalog used to hand assistive tech (#1855 review).
              <div {...categoryTabs.panelProps(category)} className="mcp-servers-grid">
                <p className="settings-empty">{TEXT.settings.system.mcp.empty}</p>
              </div>
            ) : (
              <div {...categoryTabs.panelProps(category)} className="mcp-servers-grid">
                {!visibleServers.length && !visibleBuiltins.length ? <p className="settings-empty">{TEXT.settings.system.mcp.noMatches}</p> : null}
                {visibleServers.map((server) => {
                  const display = catalogServerStatus(server);
                  return <McpServerCard key={server.id}
                    name={server.name} description={server.description} builtin={false}
                    status={display.status} tone={display.tone} tools={server.tools.length}
                    selected={enabledIntent[server.id] ?? server.enabled} saving={saving.has(server.id)} busy={rowPending.has(server.id) || saving.has(server.id) || batchPending} switchDisabled={rowPending.has(server.id) || batchPending} onSelect={() => void toggleEnabled(server)} onTry={() => void tryServer(server.id)} tryDisabled={!(enabledIntent[server.id] ?? server.enabled) || !onTry}
                    onOpen={() => openDetails(server.id)} onEdit={() => openEdit(server)} onDelete={() => removeServer(server)} onTest={() => testServer(server)} />;
                })}
                {visibleBuiltins.map((source) => <McpServerCard key={source.manifest.id}
                  name={source.manifest.displayName || source.manifest.id} description={source.manifest.description || ""} builtin
                  status={statusLabel(source.status.status)} tone={catalogTone(source.status.status)} tools={Object.keys(source.manifest.tools ?? {}).length}
                  selected={selectionIntent[source.manifest.id] ?? isSelected(source.manifest.id)} saving={saving.has(source.manifest.id)} busy={rowPending.has(source.manifest.id) || saving.has(source.manifest.id) || batchPending} switchDisabled={rowPending.has(source.manifest.id) || source.status.status === "waiting" || batchPending} onSelect={() => void toggleDefaultUse(source.manifest.id)}
                  onOpen={() => openDetails(source.manifest.id)} onTry={() => void tryServer(source.manifest.id)} tryDisabled={source.status.status !== "ready" || !onTry} />)}

              </div>
            )}
          </Group>
        )}
      </LoadGate>

      {detailServerView || detailSource ? <McpServerDetails server={detailServerView} source={detailSource}
        failure={failure}
        onToggleEnabled={() => { if (detailServerView) void toggleEnabled(detailServerView); else if (detailSource) void toggleDefaultUse(detailSource.manifest.id); }}
        onToggleDefault={() => void toggleDefaultUse(detailId!)}
        onTry={() => void tryServer(detailId!)} tryDisabled={!onTry || (detailServerView ? !detailServerView.enabled : detailSource?.status.status !== "ready")}
        onDelete={() => { if (detailServerView) { setDetailId(undefined); removeServer(detailServerView); } }}
        returnFocus={detailFocus.current}
        status={statusLabel(detailServer?.status ?? detailSource?.status.status ?? "untested")}
        notice={detailSource?.status.status === "waiting" ? TEXT.settings.system.mcp.waitingLocalService : undefined}
        switchDisabled={detailSource?.status.status === "waiting"}
        selected={selectionIntent[detailId ?? ""] ?? isSelected(detailId ?? "")} busy={busy || batchPending || (detailId !== undefined && rowPending.has(detailId))} saving={detailId !== undefined && saving.has(detailId)} onClose={() => setDetailId(undefined)}
        authorizationUrl={detailId ? authorizingUrls[detailId] : undefined}
        onEdit={() => { if (detailServerView) openEdit(detailServerView); }} onTest={() => { if (detailServerView) testServer(detailServerView); }}
        onAuthorize={() => { if (detailServerView) void authorize(detailServerView); }}
        onEndAuthorization={(operation) => { if (detailServerView) void endAuthorization(detailServerView, operation); }} /> : null}

      {draft || importOpen ? (
        <McpModal
          
          className="mcp-config-modal"
          returnFocus={detailFocus.current}
          label={editing ? TEXT.settings.system.mcp.editTitle : TEXT.settings.system.mcp.createTitle}
          closeDisabled={busy}
          onClose={() => { if (!busy) closeForm(); }}
          wide
        >
          {importOpen ? <section className="mcp-json-source">
            <details open={sourceOpen} onToggle={(event) => setSourceOpen(event.currentTarget.open)}>
              <summary>{TEXT.settings.system.mcp.jsonSource}{importFileName ? <small>{importFileName}</small> : null}</summary>
              <p className="settings-note">{TEXT.settings.system.mcp.importFillHint}</p>
              <button type="button" className="secondary-button" disabled={busy || sourceLocked} onClick={() => importFileInput.current?.click()}>{TEXT.settings.system.mcp.importFile}</button>
              <textarea aria-label={TEXT.settings.system.mcp.importJson} className="field-textarea is-code" disabled={busy || sourceLocked}
                rows={7} spellCheck={false} value={importText} onChange={(event) => { setImportFileName(undefined); populateImport(event.target.value); }} />
            </details>
            <input accept=".json,application/json" aria-label={TEXT.settings.system.mcp.importFile} disabled={busy || sourceLocked} hidden type="file" ref={importFileInput}
              onChange={(event) => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; if (file) void loadImportFile(file); }} />
            {importError ? <p className="mcp-inline-error" role="alert">{importError}</p> : null}
            {importEntries?.length ? <div className="mcp-import-configurations">
              <p className="mcp-check-note" role="status">{sourceLocked
                ? TEXT.settings.system.mcp.importProgress(importEntries.filter((entry) => entry.saved).length, importEntries.length)
                : TEXT.settings.system.mcp.importFilled(importEntries.length)}</p>
              {importEntries.length > 1 ? <Select label={TEXT.settings.system.mcp.chooseConfiguration} disabled={busy} value={String(importIndex)}
                onChange={(value) => { const index = Number(value); setImportIndex(index); setFailure(importEntries[index]?.error); }}
                options={importEntries.map((entry, index) => ({ value: String(index), label: entry.draft.name + (entry.saved ? " · " + TEXT.settings.system.mcp.importAdded : entry.error ? " · " + TEXT.settings.system.mcp.statusError : "") }))} /> : null}
            </div> : null}
          </section> : null}
          <form
            className="settings-card is-form"
            ref={formRef}
            noValidate
            onSubmit={(event) => { event.preventDefault(); void submit(event.currentTarget); }}
          >
            <fieldset disabled={busy || batchPending || importEntries?.[importIndex]?.saved} className="settings-card-form mcp-form-fields">
              {current ? <>
              <Row title={TEXT.settings.system.mcp.name}>
                <input
                  ref={importOpen ? importedName : undefined}
                  aria-invalid={failure === TEXT.settings.system.mcp.nameRequired || failure === TEXT.settings.system.mcp.duplicateName || undefined}
                  aria-describedby={failure === TEXT.settings.system.mcp.nameRequired || failure === TEXT.settings.system.mcp.duplicateName ? errorId : undefined}
                  aria-label={TEXT.settings.system.mcp.name}
                  className="field-input"
                  maxLength={100}
                  required
                  onChange={(event) => change({ name: event.target.value })}
                  value={current.name}
                />
              </Row>
              <Row title={TEXT.settings.system.mcp.description}>
                <textarea
                  aria-label={TEXT.settings.system.mcp.description}
                  className="field-textarea"
                  rows={2}
                  onChange={(event) => change({ description: event.target.value })}
                  value={current.description}
                />
              </Row>
              <Row title={TEXT.settings.system.mcp.transport}>
                <Select
                  label={TEXT.settings.system.mcp.transport}
                  onChange={(value) => change({ transport: value as Draft["transport"] })}
                  options={[
                    { label: "Streamable HTTP", value: "http" },
                    { label: "SSE", value: "sse" },
                    { label: "STDIO", value: "stdio" },
                  ]}
                  value={current.transport}
                />
              </Row>
              {current.transport === "stdio" ? (
                <>
                  <Row title={TEXT.settings.system.mcp.command}>
                    <input
                      aria-invalid={failure === TEXT.settings.system.mcp.commandRequired || undefined}
                      aria-describedby={failure === TEXT.settings.system.mcp.commandRequired ? errorId : undefined}
                      aria-label={TEXT.settings.system.mcp.command}
                      className="field-input"
                      required
                      onChange={(event) => change({ command: event.target.value })}
                      value={current.command}
                    />
                  </Row>
                  <Row hint={TEXT.settings.system.mcp.argsHint} title={TEXT.settings.system.mcp.args}>
                    <textarea
                      aria-label={TEXT.settings.system.mcp.args}
                      className="field-textarea is-code"
                      rows={3}
                      onChange={(event) => change({ args: event.target.value })}
                      value={current.args}
                    />
                  </Row>
                  <Row hint={TEXT.settings.system.mcp.optional} title={TEXT.settings.system.mcp.cwd}>
                    <input
                      aria-label={TEXT.settings.system.mcp.cwd}
                      className="field-input"
                      onChange={(event) => change({ cwd: event.target.value })}
                      value={current.cwd}
                    />
                  </Row>
                  <SecretFields
                    label={TEXT.settings.system.mcp.env}
                    onChange={(envRows) => change({ envRows })}
                    rows={current.envRows}
                  />
                </>
              ) : (
                <>
                  <Row title={TEXT.settings.system.mcp.url}>
                    <input
                      aria-invalid={failure === TEXT.settings.system.mcp.urlInvalid || undefined}
                      aria-describedby={failure === TEXT.settings.system.mcp.urlInvalid ? errorId : undefined}
                      aria-label={TEXT.settings.system.mcp.url}
                      className="field-input"
                      type="url"
                      required
                      onChange={(event) => change({ url: event.target.value })}
                      value={current.url}
                    />
                  </Row>
                  <Row title={TEXT.settings.system.mcp.authMode}>
                    <Select
                      label={TEXT.settings.system.mcp.authMode}
                      onChange={(value) => change({ authMode: value as Draft["authMode"] })}
                      options={[
                        { label: TEXT.settings.system.mcp.authHeaders, value: "headers" },
                        { label: TEXT.settings.system.mcp.authOauth, value: "oauth" },
                      ]}
                      value={current.authMode}
                    />
                  </Row>
                  {current.authMode === "oauth" ? (
                    <>
                      <Row hint={TEXT.settings.system.mcp.optional} title={TEXT.settings.system.mcp.clientId}>
                        <input
                          aria-label={TEXT.settings.system.mcp.clientId}
                          className="field-input"
                          onChange={(event) => change({
                            oauth: { ...current.oauth, clientId: event.target.value },
                          })}
                          value={current.oauth.clientId}
                        />
                      </Row>
                      <Row
                        hint={current.savedOauthSecret
                          ? TEXT.settings.system.mcp.secretSaved
                          : TEXT.settings.system.mcp.optional}
                        title={TEXT.settings.system.mcp.clientSecret}
                      >
                        <input
                          aria-label={TEXT.settings.system.mcp.clientSecret}
                          autoComplete="off"
                          className="field-input"
                          onChange={(event) => change({
                            oauth: { ...current.oauth, clientSecret: event.target.value },
                          })}
                          type="password"
                          value={current.oauth.clientSecret}
                        />
                      </Row>
                      <Row hint={TEXT.settings.system.mcp.optional} title={TEXT.settings.system.mcp.scope}>
                        <input
                          aria-label={TEXT.settings.system.mcp.scope}
                          className="field-input"
                          onChange={(event) => change({
                            oauth: { ...current.oauth, scope: event.target.value },
                          })}
                          value={current.oauth.scope}
                        />
                      </Row>
                      <Row hint={TEXT.settings.system.mcp.optional} title={TEXT.settings.system.mcp.metadataUrl}>
                        <input
                          aria-label={TEXT.settings.system.mcp.metadataUrl}
                          className="field-input"
                          onChange={(event) => change({
                            oauth: { ...current.oauth, clientMetadataUrl: event.target.value },
                          })}
                          value={current.oauth.clientMetadataUrl}
                        />
                      </Row>
                      <Row title={TEXT.settings.system.mcp.callback}>
                        <input
                          aria-label={TEXT.settings.system.mcp.callback}
                          className="field-input"
                          readOnly
                          value={`${window.location.origin}/api/mcp/oauth/callback`}
                        />
                      </Row>
                    </>
                  ) : null}
                  <SecretFields
                    label={TEXT.settings.system.mcp.headers}
                    onChange={(headerRows) => change({ headerRows })}
                    rows={current.headerRows}
                  />
                </>
              )}
              <Row title={TEXT.settings.system.mcp.timeout}>
                <input
                  aria-invalid={failure === TEXT.settings.system.mcp.timeoutInvalid || undefined}
                  aria-describedby={failure === TEXT.settings.system.mcp.timeoutInvalid ? errorId : undefined}
                  aria-label={TEXT.settings.system.mcp.timeout}
                  className="field-input is-number"
                  min="1"
                  max="600"
                  required
                  onChange={(event) => change({ timeoutSeconds: event.target.value })}
                  type="number"
                  value={current.timeoutSeconds}
                />
              </Row>
              <Row title={TEXT.settings.system.mcp.enableService}>
                <Switch label={TEXT.settings.system.mcp.enableService} value={current.enabled} disabled={busy}
                  onChange={(enabled) => change({ enabled })} />
              </Row>
              </> : <p className="mcp-check-note">{TEXT.settings.system.mcp.importEmptyHint}</p>}
            </fieldset>
            {failure ? <small id={errorId} className="row-note is-error" role="alert">{failure}</small> : null}
            <div className="settings-card-actions mcp-form-actions">
              <button className="secondary-button" disabled={busy} onClick={closeForm} type="button">{TEXT.settings.cancel}</button>
              <button className="primary-button" disabled={busy || batchPending || !current || importOpen && (!!importError || pending === 0)} type="submit">
                {editing ? TEXT.settings.system.save : TEXT.settings.system.mcp.confirmAdd(importOpen ? pending : 1)}
              </button>
            </div>
          </form>
        </McpModal>
      ) : null}

      {failure && !draft && !importOpen && !detailId ? <small className="row-note is-error" role="alert">{failure}</small> : null}

    </div>
  );
}

/** Key/value slots for `env` and `headers`. Saved keys show as empty password
 *  fields whose placeholder says the value is stored. */
function SecretFields({
  label,
  onChange,
  rows,
}: {
  label: string;
  onChange: (rows: SecretRow[]) => void;
  rows: SecretRow[];
}) {
  return (
    <div className="mcp-secret-fields">
      <strong>{label}</strong>
      {rows.map((row, index) => (
        <div className="mcp-secret-row" key={index}>
          <input
            aria-label={`${label} ${TEXT.settings.system.mcp.key} ${index + 1}`}
            className="field-input"
            onChange={(event) => onChange(rows.map((item, itemIndex) =>
              itemIndex === index ? { ...item, key: event.target.value } : item))}
            placeholder={TEXT.settings.system.mcp.key}
            value={row.key}
          />
          <input
            aria-label={`${label} ${TEXT.settings.system.mcp.value} ${index + 1}`}
            autoComplete="off"
            className="field-input"
            onChange={(event) => onChange(rows.map((item, itemIndex) =>
              itemIndex === index ? { ...item, value: event.target.value } : item))}
            placeholder={row.originalKey === row.key.trim() && row.value === ""
              ? TEXT.settings.system.mcp.secretSaved
              : TEXT.settings.system.mcp.value}
            type="password"
            value={row.value}
          />
          <button
            aria-label={TEXT.settings.system.mcp.removeEntry}
            className="link-button is-danger"
            onClick={() => onChange(rows.filter((_, itemIndex) => itemIndex !== index))}
            type="button"
          >
            {TEXT.menu.delete}
          </button>
        </div>
      ))}
      <button
        className="secondary-button"
        onClick={() => onChange([...rows, { key: "", value: "" }])}
        type="button"
      >
        {TEXT.settings.system.mcp.addEntry}
      </button>
    </div>
  );
}
