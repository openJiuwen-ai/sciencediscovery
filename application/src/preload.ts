// Preload: runs before the SD web app on 127.0.0.1:4310 and injects the
// local access token into the page origin's storage — a fully invisible
// token flow (preload injection replaces the plain URL-fragment flow: the
// write happens here, in preload, and the fragment is stripped before any
// page JS runs).
//
// The main process loads the UI as http://127.0.0.1:4310/#token=<token>. This
// script moves it into localStorage under the web app's own TOKEN_STORAGE_KEY
// ("sciencediscovery-token", the desktop storage module) so every API call
// carries it as Bearer, then strips the fragment exactly like the app's loader.
//
// It also exposes window.sdShell for the shell's own pages:
//   - saveToken (token-entry fallback page)
//   - wizard (first-run wizard; all backend HTTP stays in the main process,
//     so the model key never touches renderer storage or a file:// origin)
//
// [W41] It additionally paints the shell's update card (bottom-left corner)
// over the SPA. That is why the overlay lives here and not in the SPA: the UI
// is a remote app on 127.0.0.1:4310 — an update offer is a property of the
// INSTALLATION, not of that bundle, so it has to survive an SPA reload and
// need zero SPA changes. The shell's own file:// pages (loading / wizard /
// fallback) deliberately show no card; see CARD_ORIGIN_OK below.

import { contextBridge, ipcRenderer } from "electron";
import type { CheckResult, CheckStep, UpdateCardModel } from "./updater.ts";
import type { UpdateChannel } from "./release-manifest.ts";
import { cardBottomPx } from "./update-card-position.ts";

const TOKEN_KEY = "sciencediscovery-token";

function injectFromUrl(): boolean {
  const fragment = new URLSearchParams(window.location.hash.slice(1));
  const token = fragment.get("token")?.trim();
  if (!token) return false;
  try {
    window.localStorage.setItem(TOKEN_KEY, token);
  } catch {
    return false;
  }
  fragment.delete("token");
  const url = new URL(window.location.href);
  url.hash = fragment.toString();
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  return true;
}

const injected = injectFromUrl();

// --- [W41] Update card ------------------------------------------------------
//
// The shell's "new version ready" card: a white rounded panel pinned to the
// bottom-left corner, a title, and one green action button — plus a close ×
// that drops the offer. It paints over the SPA but belongs to none of it.
//
// Isolation: the card lives in a shadow root. The SPA ships a large global
// stylesheet (button resets, box-sizing, font stacks, focus rings) that would
// otherwise restyle the card as the app evolves; a shadow root makes the card
// immune to it AND keeps the card's styles from leaking back into the app.
// Nothing here reads app CSS variables on purpose — the card must look the
// same regardless of which SPA theme build is running.
//
// Text comes from the model (main.ts bakes the locale in), so there is no
// second dictionary to keep in sync with the app's i18n.

const CARD_HOST_ID = "sd-update-card-host";

interface CardRefs {
  host: HTMLElement;
  shadow: ShadowRoot;
  /** The card panel itself (inside the shadow root), positioned by positionCard. */
  card: HTMLElement;
  title: HTMLElement;
  version: HTMLElement;
  note: HTMLElement;
  button: HTMLButtonElement;
  close: HTMLButtonElement;
  track: HTMLElement;
  fill: HTMLElement;
  announce: HTMLElement;
}

let cardRefs: CardRefs | null = null;
let cardModel: UpdateCardModel | null = null;
/** Re-measures the card position on window resize; registered once in ensureCard. */
let cardResizeBound = false;

function cardMarkup(): string {
  // Styles are inside the shadow root: page CSS cannot reach them and these
  // cannot reach the page. Values mirror the app's tokens (surface #fff,
  // text-strong #111827, muted #667085, success-bright #22a06b) without
  // depending on them.
  return `
    <style>
      :host { all: initial; }
      .card {
        position: fixed;
        left: 16px;
        bottom: 16px;
        z-index: 2147483000;
        box-sizing: border-box;
        width: 268px;
        padding: 14px 14px 12px;
        display: flex;
        flex-direction: column;
        gap: 10px;
        background: #ffffff;
        border: 1px solid #e6e9ee;
        border-radius: 12px;
        box-shadow: 0 12px 30px rgba(31, 41, 55, .16), 0 2px 6px rgba(31, 41, 55, .06);
        font-family: Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-size: 13px;
        line-height: 1.45;
        color: #111827;
        -webkit-font-smoothing: antialiased;
      }
      .card[hidden] { display: none; }
      .head { display: flex; align-items: flex-start; gap: 8px; }
      .title {
        flex: 1 1 auto;
        margin: 0;
        font-size: 13.5px;
        font-weight: 600;
        letter-spacing: .01em;
        color: #111827;
        word-break: break-word;
      }
      .close {
        flex: 0 0 auto;
        width: 20px;
        height: 20px;
        margin: -2px -2px 0 0;
        padding: 0;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: #98a2b3;
        font: inherit;
        font-size: 15px;
        line-height: 1;
        cursor: pointer;
      }
      .close:hover { background: #f2f4f7; color: #475467; }
      .close[hidden] { display: none; }
      .version {
        margin: -4px 0 0;
        font-size: 11.5px;
        color: #667085;
        font-variant-numeric: tabular-nums;
      }
      .version[hidden] { display: none; }
      /* Design D7: the one line that says why the card is offering the
         download again. Drawn the way the About page draws a failed check
         (about-settings.css): a 6px dot in a column of its own, and the
         sentence beside it, so a sentence that wraps stays aligned under
         its first line. The dot is the failure colour; the card keeps its
         own palette because a shadow root cannot read the app's custom
         properties. The About page's --danger is #c23b3b (tokens.css). */
      .note {
        display: grid;
        grid-template-columns: 14px minmax(0, 1fr);
        column-gap: 6px;
        margin: -6px 0 0;
        font-size: 12.5px;
        line-height: 1.5;
        color: #c23b3b;
      }
      .note[hidden] { display: none; }
      .note .mark {
        align-self: start;
        justify-self: center;
        width: 6px;
        height: 6px;
        margin-top: calc((1.5em - 6px) / 2);
        border-radius: 50%;
        background: currentColor;
      }
      .note .text { overflow-wrap: anywhere; }
      /* A failed download is bad news, so its title carries the same colour
         as the line under it. Only the title: the card's frame, the version
         and the button keep their usual colours. */
      .card.failed .title { color: #c23b3b; }
      .track {
        height: 4px;
        border-radius: 999px;
        background: #eef1f5;
        overflow: hidden;
      }
      .track[hidden] { display: none; }
      .fill {
        height: 100%;
        width: 0%;
        border-radius: 999px;
        background: #22a06b;
        transition: width .2s ease;
      }
      /* Design D2 place 3: an install has no measurable progress, so the
         track becomes a moving bar that says "working" without a percentage.
         The fill stops being a percentage and slides back and forth. */
      .card.installing .track { position: relative; }
      .card.installing .fill {
        width: 38%;
        transition: none;
        animation: install-flow 1.4s ease-in-out infinite;
      }
      @keyframes install-flow {
        0%   { transform: translateX(0); }
        50%  { transform: translateX(165%); }
        100% { transform: translateX(0); }
      }
      /* With the system's "reduce motion" on, the bar keeps moving but slower
         (the confirmed design): a bar standing still at a third of the track
         would read as a download that stalled. */
      @media (prefers-reduced-motion: reduce) {
        .card.installing .fill { animation-duration: 3s; }
      }
      .action {
        box-sizing: border-box;
        width: 100%;
        margin: 0;
        padding: 7px 12px;
        border: 0;
        border-radius: 8px;
        background: #22a06b;
        color: #ffffff;
        font: inherit;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
        transition: background .15s ease;
      }
      .action:hover { background: #1a8a5a; }
      .action:active { background: #157a4f; }
      .action:disabled { background: #b8c5dc; cursor: default; }
      /* Design D2 place 3: an install in progress is not a dead control —
         the app is working. The button keeps its text and turns light green
         instead of grey. Chosen by the owner; the bar above it moves. */
      .card.installing .action:disabled { background: #a9dcc4; color: #ffffff; }
      .action:focus-visible, .close:focus-visible { outline: 2px solid #9ab8ec; outline-offset: 2px; }
      /* Screen-reader-only live region. The card itself is not aria-live:
         the download title changes several times a second, and an aria-live
         wrapper would read the whole panel out on every percentage tick.
         The announce line updates only on phase transitions. */
      .sr {
        position: absolute;
        width: 1px; height: 1px;
        margin: -1px; padding: 0;
        overflow: hidden;
        clip: rect(0 0 0 0);
        clip-path: inset(50%);
        white-space: nowrap;
        border: 0;
      }
    </style>
    <div class="card" hidden>
      <div class="head">
        <p class="title"></p>
        <button class="close" type="button">&times;</button>
      </div>
      <p class="version" hidden></p>
      <p class="note" hidden><span class="mark" aria-hidden="true"></span><span class="text"></span></p>
      <div class="track" hidden><div class="fill"></div></div>
      <button class="action" type="button"></button>
      <p class="sr" aria-live="polite"></p>
    </div>`;
}

function ensureCard(): CardRefs | null {
  if (cardRefs) return cardRefs;
  if (!document.body && !document.documentElement) return null;
  // A reload re-runs this script; adopt an existing host instead of stacking
  // a second card (the shadow root survives only within one document, so this
  // is belt-and-braces for a hot reload of the preload in dev).
  const existing = document.getElementById(CARD_HOST_ID);
  const host = existing ?? document.createElement("div");
  if (!existing) {
    host.id = CARD_HOST_ID;
    // The host itself paints nothing: the card inside positions itself fixed.
    host.style.all = "initial";
    (document.body ?? document.documentElement).appendChild(host);
  }
  const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
  if (!shadow.querySelector(".card")) shadow.innerHTML = cardMarkup();
  const get = <T extends Element>(sel: string): T => {
    const el = shadow.querySelector(sel);
    if (!el) throw new Error(`update card: missing ${sel}`);
    return el as T;
  };
  const refs: CardRefs = {
    host,
    shadow,
    card: get<HTMLElement>(".card"),
    title: get<HTMLElement>(".title"),
    version: get<HTMLElement>(".version"),
    note: get<HTMLElement>(".note"),
    button: get<HTMLButtonElement>(".action"),
    close: get<HTMLButtonElement>(".close"),
    track: get<HTMLElement>(".track"),
    fill: get<HTMLElement>(".fill"),
    announce: get<HTMLElement>(".sr"),
  };
  refs.button.addEventListener("click", () => {
    // Fire-and-forget: main owns the phase machine and pushes the next model.
    void ipcRenderer.invoke("sd-shell:update-card-action");
  });
  refs.close.addEventListener("click", () => {
    void ipcRenderer.invoke("sd-shell:update-card-dismiss");
  });
  cardRefs = refs;
  // The card sits above the avatar area at the bottom of the SPA rail. The
  // rail is SPA DOM (outside this shadow root) and reflows on window resize,
  // so the position is measured rather than hard-coded. Bound once: ensureCard
  // returns the cached refs on every later call.
  if (!cardResizeBound) {
    cardResizeBound = true;
    window.addEventListener("resize", () => positionCard(cardRefs));
    watchAnchor(refs);
  }
  positionCard(refs);
  return refs;
}

/** The SPA elements the card's vertical position is anchored to, in order of
 *  preference: the whole account entry area (`.rail-foot`, which includes
 *  its top padding), then the avatar itself if the area is not rendered. */
const CARD_ANCHOR_SELECTORS = [".rail-foot", ".rail-user-avatar"] as const;

/** The element the card must sit above, or null when the SPA has no account
 *  entry (or it is not in the DOM yet — the SPA mounts after this preload
 *  runs). Queried from the page document, never the shadow root. */
function cardAnchor(): Element | null {
  for (const selector of CARD_ANCHOR_SELECTORS) {
    const found = document.querySelector(selector);
    if (found) return found;
  }
  return null;
}

/** Measure the anchor and move the card above it.
 *
 *  The card keeps `left: 16px` and its `bottom: 16px` fallback from the
 *  stylesheet; only the measured offset is written inline. When the anchor is
 *  missing the inline value is cleared so the stylesheet fallback applies and
 *  the card returns to its original bottom-left corner position. */
function positionCard(refs: CardRefs | null): void {
  if (!refs) return;
  const anchor = cardAnchor();
  const top = anchor ? anchor.getBoundingClientRect().top : null;
  const bottom = cardBottomPx(top, window.innerHeight);
  // No anchor (or a measurement that did not give a usable number): fall back
  // to the stylesheet's bottom: 16px rather than writing a guessed offset.
  if (top === null || !Number.isFinite(top)) {
    refs.card.style.bottom = "";
    return;
  }
  refs.card.style.bottom = `${bottom}px`;
}

/** Re-measure when the anchor moves because the SPA reflows its rail (font
 *  scale, a layout change), and late-mount the anchor if the card was built
 *  before the SPA rendered. The MutationObserver disconnects the moment the
 *  anchor is found, so it never observes for the life of the window. */
function watchAnchor(refs: CardRefs): void {
  const anchor = cardAnchor();
  if (anchor && typeof ResizeObserver !== "undefined") {
    const observer = new ResizeObserver(() => positionCard(refs));
    observer.observe(anchor);
    return;
  }
  if (anchor || typeof MutationObserver === "undefined") return;
  const observer = new MutationObserver(() => {
    if (!cardAnchor()) return;
    observer.disconnect();
    positionCard(refs);
    watchAnchor(refs);
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
}

/** Last announce text, so a progress tick does not re-announce the same phase. */
let lastAnnounced = "";

function paintCard(model: UpdateCardModel | null): void {
  cardModel = model;
  const refs = ensureCard();
  if (!refs) return;
  const card = refs.card;
  if (!model || !model.visible) {
    card.hidden = true;
    card.classList.remove("failed");
    refs.note.hidden = true;
    lastAnnounced = "";
    refs.announce.textContent = "";
    return;
  }
  card.hidden = false;
  // Re-measure on every paint: the SPA may have re-rendered its rail since
  // the last time the card was shown (login/logout, a window resize).
  positionCard(refs);
  refs.title.textContent = model.title;
  // The version line is informational: hidden when the model has none.
  refs.version.textContent = model.version ? `v${model.version.replace(/^v/, "")}` : "";
  refs.version.hidden = !model.version;
  // Design D7: the note line is shown only when the model carries one, and
  // is cleared whenever it is not, so a card that goes from "failed" back to
  // "downloading" does not keep the failure on screen.
  refs.note.querySelector(".text")!.textContent = model.note ?? "";
  refs.note.hidden = !model.note;
  // The card's other elements (version, button, close) are painted from the
  // model every time, so they need no clearing; the class is the same idea.
  card.classList.toggle("failed", model.failed === true);
  refs.button.textContent = model.actionLabel;
  refs.button.disabled = model.busy;
  refs.close.hidden = model.busy;
  refs.close.setAttribute("aria-label", model.dismissLabel);
  refs.close.title = model.dismissLabel;
  // Announce the TRANSITION, not every percentage tick: strip the " 42%" tail
  // so "Downloading 41%" → "Downloading 42%" stays silent to a screen reader.
  const base = model.busy
    ? model.title.replace(/\s*\d+%$/, "").trim()
    : model.title;
  // Issue #2546 small issue 2: a stop-failed card keeps its normal title
  // (the download really did finish) and carries the explanation on the note
  // line. Without the note the transition announce would be the SAME title as
  // before the click, so nothing would be spoken — include the note then.
  const announcement = !model.failed && model.note
    ? `${base} ${model.note}`
    : base;
  if (announcement !== lastAnnounced) {
    lastAnnounced = announcement;
    refs.announce.textContent = announcement;
  }
  // Progress bar appears only for a known percentage; an unknown total keeps
  // the title-only "Downloading" state rather than a bar stuck at 0.
  // An install in progress shows the same track as a moving bar: it has no
  // percentage to show, and says "working" by moving (design D2 place 3).
  card.classList.toggle("installing", model.installing === true);
  const showProgress = (model.busy && model.progress !== null) || model.installing === true;
  refs.track.hidden = !showProgress;
  if (showProgress && model.progress !== null && model.installing !== true) {
    const pct = Math.max(0, Math.min(100, model.progress));
    refs.fill.style.width = `${pct}%`;
    // The bar is decorative to assistive tech (the title already says the
    // percentage) and must not claim a role it cannot fulfil.
    refs.track.setAttribute("aria-hidden", "true");
  } else if (model.installing === true) {
    // A download may have left a percentage in the inline style, and inline
    // wins over the stylesheet: clear it so the moving bar keeps its own width.
    refs.fill.style.width = "";
    refs.track.setAttribute("aria-hidden", "true");
  }
}

function mountUpdateCard(): void {
  paintCard(cardModel);
  // Pull once: the main process's first push may have fired before this
  // document (and therefore this listener) existed.
  void ipcRenderer
    .invoke("sd-shell:update-card-get")
    .then((value: UpdateCardModel | null) => {
      if (value && !cardModel) paintCard(value);
    })
    .catch(() => { /* the card is cosmetic; never break the page over it */ });
}

// Where the card belongs: the SPA (http://127.0.0.1:4310) — the app the user
// actually works in. The shell's own pages are file:// (loading / wizard /
// fallback), and an update offer over the first-run wizard or a startup
// progress screen would be noise: the offer waits, the phase lives in the
// main process, and the card appears the moment the SPA loads.
//
// The listener is registered INSIDE this guard, not just the first mount:
// a push arriving while the loading page is up would otherwise build the
// card's DOM on a file:// document that is about to be replaced.
const CARD_ORIGIN_OK = /^https?:$/.test(window.location.protocol);

if (CARD_ORIGIN_OK) {
  ipcRenderer.on("sd-shell:update-card", (_event, model: UpdateCardModel) => {
    paintCard(model ?? null);
  });
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountUpdateCard, { once: true });
  } else {
    mountUpdateCard();
  }
}


const wizard = {
  getState: (): Promise<{
    step: "data-dir" | "starting" | "model" | "done";
    dataDir: string | null;
    defaultDataDir: string;
  }> => ipcRenderer.invoke("sd-shell:wizard-get-state"),
  browseDir: (): Promise<string | null> => ipcRenderer.invoke("sd-shell:wizard-browse-dir"),
  checkDir: (path: string): Promise<unknown> => ipcRenderer.invoke("sd-shell:wizard-check-dir", path),
  confirmDir: (path: string): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke("sd-shell:wizard-confirm-dir", path),
  backendStatus: (): Promise<{ status: "idle" | "starting" | "healthy" | "failed"; epoch: number | null; message?: string }> =>
    ipcRenderer.invoke("sd-shell:wizard-backend-status"),
  /** Open the shell's logs folder (shell.log lives there). */
  openLogs: (): Promise<string> => ipcRenderer.invoke("sd-shell:wizard-open-logs"),
  retryBackend: (path: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("sd-shell:wizard-backend-retry", path),
  selfCheck: (): Promise<unknown> => ipcRenderer.invoke("sd-shell:wizard-self-check"),
  // Optional model configuration step (simplified connect form).
  listProviderPresets: (): Promise<{ presets: unknown[]; providers: unknown[] }> =>
    ipcRenderer.invoke("sd-shell:wizard-list-provider-presets"),
  previewProviderModels: (body: unknown): Promise<{ models: unknown[] }> =>
    ipcRenderer.invoke("sd-shell:wizard-preview-provider-models", body),
  createProvider: (body: unknown): Promise<unknown> =>
    ipcRenderer.invoke("sd-shell:wizard-create-provider", body),
  updateProvider: (providerId: string, body: unknown): Promise<unknown> =>
    ipcRenderer.invoke("sd-shell:wizard-update-provider", providerId, body),
  addProviderModel: (providerId: string, body: unknown): Promise<unknown> =>
    ipcRenderer.invoke("sd-shell:wizard-add-provider-model", providerId, body),
  testModel: (modelId: string): Promise<unknown> =>
    ipcRenderer.invoke("sd-shell:wizard-test-model", modelId),
  setDefaultModel: (modelId: string): Promise<unknown> =>
    ipcRenderer.invoke("sd-shell:wizard-set-default-model", modelId),
  skipModel: (): Promise<void> => ipcRenderer.invoke("sd-shell:wizard-skip-model"),
  finish: (): Promise<void> => ipcRenderer.invoke("sd-shell:wizard-finish"),
};

/** External Project folders: a native folder picker (the main process keeps
 *  the path) and "open this folder in the file manager", limited to the data
 *  dir and folders this process handed out. The renderer never names a path it
 *  invented, and the server validates the folder before a Project uses it. */
const projectFolders = {
  pick: (): Promise<{ path: string } | null> => ipcRenderer.invoke("sd-shell:workspace-pick"),
  open: (path: string): Promise<{ ok: boolean; reason?: string; message?: string }> =>
    ipcRenderer.invoke("sd-shell:storage-open", path),
};

/** Local read-only context (issue #2054): the user chooses files or a folder
 *  through the native dialog; the main process lists a chosen folder's direct
 *  files with sizes and reveals a chosen path in the file manager. Only paths
 *  this shell handed out (or remembered from an earlier selection) are acted
 *  on, and a missing path answers explicitly instead of failing silently. */
const localContext = {
  pickFiles: (): Promise<{
    canceled: boolean;
    files: Array<{ kind: "file"; name: string; path: string; size: number }>;
  }> => ipcRenderer.invoke("sd-shell:local-context-pick-files"),
  pickFolder: (): Promise<{
    canceled: boolean;
    folder?: { name: string; path: string };
    message?: string;
    reason?: "invalid" | "missing" | "not-a-directory";
  }> => ipcRenderer.invoke("sd-shell:local-context-pick-folder"),
  listFolder: (path: string): Promise<{
    entries?: Array<{ kind: "file"; name: string; path: string; size: number }>;
    message?: string;
    name?: string;
    ok: boolean;
    path?: string;
    reason?: "invalid" | "missing" | "not-authorized" | "not-a-directory" | "unreadable";
    truncated?: boolean;
  }> => ipcRenderer.invoke("sd-shell:local-context-list-folder", path),
  reveal: (path: string): Promise<{
    message?: string;
    missing?: boolean;
    ok: boolean;
    reason?: "invalid" | "missing" | "not-authorized" | "unopenable";
  }> => ipcRenderer.invoke("sd-shell:local-context-reveal", path),
};

/** Study-package export helpers: native save dialog, destination-bound write,
 *  "open file location" and the OS downloads directory. The main process keeps
 *  the chosen path and hands the renderer an opaque token, so the renderer can
 *  never name a file of its own choosing.
 *
 *  `write` also carries the export's own metadata (which task, which session,
 *  which profile): the main process records the finished export in the durable
 *  history, so the row keeps the token that can still reveal it after a
 *  restart.
 *
 *  The stream* channels write the same archive chunk by chunk, so a multi-GiB
 *  package is never held as one ArrayBuffer; `streamEnd` carries the same
 *  metadata and records the same history row. */
const exportFile = {
  saveDialog: (
    suggestedName: string,
    options?: {
      buttonLabel?: string;
      filters?: Array<{ extensions: string[]; name: string }>;
      title?: string;
    },
  ): Promise<{ canceled: boolean; token: string | null }> =>
    ipcRenderer.invoke("sd-shell:export-save-dialog", { options, suggestedName }),
  write: (token: string, data: ArrayBuffer, meta?: {
    recordId?: string;
    projectId?: string;
    sessionId?: string;
    sessionTitle?: string;
    level?: "necessary" | "complete";
  }): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("sd-shell:export-write", { token, data, meta }),
  streamBegin: (token: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("sd-shell:export-stream-begin", token),
  streamChunk: (token: string, data: ArrayBuffer): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("sd-shell:export-stream-chunk", { token, data }),
  streamEnd: (token: string, meta?: {
    recordId?: string;
    projectId?: string;
    sessionId?: string;
    sessionTitle?: string;
    level?: "necessary" | "complete";
  }): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("sd-shell:export-stream-end", { token, meta }),
  streamAbort: (token: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("sd-shell:export-stream-abort", token),
  showInFolder: (token: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("sd-shell:export-show-in-folder", token),
  downloadsDir: (): Promise<string> => ipcRenderer.invoke("sd-shell:export-downloads-dir"),
};

/** The account session's storage, kept by the main process behind safeStorage.
 *  Synchronous to match the Storage interface `packages/account-session` uses;
 *  a read/write only happens on sign-in and rotation. */
const accountSessionStorage = {
  getItem: (key: string): string | null => {
    const value: unknown = ipcRenderer.sendSync("sd-shell:account-session-read", key);
    return typeof value === "string" ? value : null;
  },
  setItem: (key: string, value: string): void => {
    ipcRenderer.sendSync("sd-shell:account-session-write", key, value);
  },
  removeItem: (key: string): void => {
    ipcRenderer.sendSync("sd-shell:account-session-remove", key);
  },
};

/** HUAWEI sign-in through the system browser. The main process starts a
 *  one-shot loopback server and returns its callback URL; the renderer builds
 *  the account-service sign-in URL with it as `returnUrl` and asks the shell to
 *  open it in the default browser. The ticket comes back as an IPC event.
 *  A plain browser has no bridge: the SPA keeps its in-page navigation. */
const accountSignIn = {
  begin: (): Promise<{ flowId: string; callbackUrl: string }> =>
    ipcRenderer.invoke("sd-shell:account-signin-begin"),
  open: (url: string): Promise<void> => ipcRenderer.invoke("sd-shell:account-signin-open", url),
  cancel: (flowId?: string): Promise<void> => ipcRenderer.invoke("sd-shell:account-signin-cancel", flowId),
  onResult: (callback: (result: { flowId: string; ticket?: string; error?: string }) => void): (() => void) => {
    const listener = (_event: unknown, value: { flowId: string; ticket?: string; error?: string }) => callback(value);
    ipcRenderer.on("sd-shell:account-signin-result", listener);
    return () => ipcRenderer.removeListener("sd-shell:account-signin-result", listener);
  },
};

/** Wake signals from the shell (system resume / unlock). A suspended machine
 *  freezes the refresh timer; the renderer renews the account session as soon
 *  as the OS reports the session is usable again. */
const sessionWake = {
  onWake: (callback: () => void): (() => void) => {
    const listener = () => callback();
    ipcRenderer.on("sd-shell:session-wake", listener);
    return () => ipcRenderer.removeListener("sd-shell:session-wake", listener);
  },
};

/** The durable list of finished exports (#1154). Rows carry no filesystem path
 *  the renderer could use for a write: the folder is for display, the token is
 *  the only handle it may hand back. */
const exportHistory = {
  list: (): Promise<Array<{
    bytes: number;
    directory: string;
    exists: boolean;
    filename: string;
    id: string;
    level?: "necessary" | "complete";
    projectId?: string;
    savedAt: string;
    sessionId?: string;
    sessionTitle?: string;
    token: string;
  }>> => ipcRenderer.invoke("sd-shell:export-history-list"),
  reveal: (token: string): Promise<{ missing: boolean; ok: boolean }> =>
    ipcRenderer.invoke("sd-shell:export-history-reveal", token),
  forget: (id: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("sd-shell:export-history-forget", id),
};

contextBridge.exposeInMainWorld("sdShell", {
  tokenInjected: injected,
  projectFolders,
  localContext,
  /** Platform tag for the shell's own pages ("win32" | "darwin" | "linux"),
   *  so Windows-specific copy (antivirus hints, MAX_PATH advice) can be
   *  swapped without UA sniffing. Truth comes from the main process's world,
   *  not the renderer. */
  platform: process.platform,
  /** [About] Read-only build identity for 设置 › 关于, resolved by the main
   *  process from the packaged `resources/version.json` (with
   *  `app.getVersion()` and `process.platform` as dev fallbacks). A plain
   *  browser has no bridge and the SPA falls back to `/health`. */
  build: (): Promise<{
    appVersion?: string;
    repoCommit?: string;
    builtAt?: string;
    platform?: string;
  } | null> => ipcRenderer.invoke("sd-shell:build-identity"),
  /** Takeover: the shell wizard (data directory) and the startup flow
   *  always complete before any SPA is loaded in this app — loadUi happens
   *  only after the stack is healthy, which only happens after the data-dir
   *  confirm. So the SPA's own wizard can open straight at model
   *  configuration instead of re-asking workspace/boot. A plain browser has
   *  no shell → the SPA keeps its full three-step flow. */
  wizardIntroDone: true,
  /** Loading page (issue #2335): is this launch a first run that provisions
   *  the runtime, and what copy should it render?
   *
   *  Read synchronously (sendSync) on purpose. The first `pushStage("connect")`
   *  fires from startupFlow within a frame or two of loadFile, and the page
   *  registers its onLoadingStage listener asynchronously — a stage payload
   *  carrying this flag would be dropped on exactly the launch that needs it
   *  (the first one). A synchronous read at script-parse time cannot be missed.
   *
   *  `copy` comes from the same pure function the tests assert against, so the
   *  page does not keep a second copy of the strings to drift out of sync.
   *
   *  Cheap: the main process memoises the needsUnpack() answer and the launch
   *  mode per run, so this is two boolean/object lookups. Returns the daily
   *  copy when the answer is unknown (plain browser, or a shell whose preload
   *  predates the channel) — the safe default, since guessing "first run"
   *  would show a multi-minute warning on a routine start. */
  firstRun: ((): { firstRun: boolean; copy: { heading: string; sub: string; hint: string } } => {
    const fallback = {
      firstRun: false,
      copy: {
        heading: "正在启动本地服务",
        sub: "正在拉起本地服务，通常十几秒即可进入工作台。",
        hint: "启动期间可以最小化窗口，服务准备好后会自动进入。",
      },
    };
    try {
      const answer: unknown = ipcRenderer.sendSync("sd-shell:first-run");
      if (answer && typeof answer === "object") {
        const { firstRun, copy } = answer as { firstRun?: unknown; copy?: Partial<typeof fallback.copy> };
        if (copy && typeof copy.heading === "string" && typeof copy.sub === "string" && typeof copy.hint === "string") {
          return { firstRun: firstRun === true, copy: { heading: copy.heading, sub: copy.sub, hint: copy.hint } };
        }
      }
      return fallback;
    } catch {
      return fallback;
    }
  })(),
  /** Fallback page: persist a user-provided token, then reconnect. */
  saveToken: (token: string): Promise<boolean> => ipcRenderer.invoke("sd-shell:save-token", token),
  /** Open an http(s) URL in the system browser. The main process rejects
   *  every other scheme and returns false when the OS refuses; callers keep
   *  their copyable-URL fallback. */
  openExternal: (url: string): Promise<boolean> => ipcRenderer.invoke("sd-shell:open-external", url),
  /** The SPA reports its locale choice so the shell can hand it to the
   *  fail-closed page (a different origin that cannot read the SPA's
   *  localStorage — F13). Best-effort: no return value the SPA needs. */
  reportLocale: (locale: "zh-CN" | "en"): void => {
    try { void ipcRenderer.invoke("sd-shell:report-locale", locale); } catch { /* cosmetic mirror */ }
  },
  /** [SD-PERF] The SPA reports that the loading page is gone and the first
   *  real screen is drawn — the moment a user would call "the app is open".
   *  Only the renderer knows it: `loadUi-loadURL` marks the moment the UI
   *  ADDRESS started loading, and the frontend then fetches its bundle plus
   *  `/api/models`, `/api/settings` and `/api/providers` before anything the
   *  user recognises appears. One-way and best-effort, the same shape as
   *  `reportLocale`: the shell owns the clock and shell.log, the renderer
   *  only says "it happened". A plain browser has no bridge and never
   *  reports; a shell whose preload predates this field simply gets no
   *  `UI-PAINTED` line, and the metric reads as missing rather than fast.
   *
   *  The rejection is caught too, not just a synchronous throw: `invoke`
   *  returns a promise, so a handler that fails (a shell tearing the window
   *  down mid-launch, a channel that no longer exists) rejects ASYNCHRONOUSLY
   *  and a bare `try/catch` around `void invoke(...)` would let that become
   *  an unhandled rejection — a perf notice taking the app down, which is the
   *  one thing this bridge promises never to do. `reportLocale` has the same
   *  hole; it is left alone here because changing it is outside this batch. */
  reportUiPainted: (screen?: "setup" | "ready"): void => {
    try {
      void ipcRenderer.invoke("sd-shell:ui-painted", screen).catch(() => { /* perf mirror */ });
    } catch { /* perf mirror */ }
  },
  /** Loading page: live startup stage pushed by the main process. */
  onLoadingStage: (callback: (stage: {
    stage: string;
    text: string;
    /** 1-based step number and total steps ("step 3/8"). */
    current: number;
    total: number;
    /** Pre-formatted remaining-time hint, e.g. "about 2 min left" ("" when unknown). */
    estimate: string;
    /** Raw remaining seconds (0 when unknown) for the page's live countdown. */
    estimateSec: number;
  }) => void): void => {
    ipcRenderer.on("sd-shell:loading-stage", (_event, value) => callback(value));
  },
  /** Loading page: rerun the backend startup flow (slow/error states). */
  retryBackend: (): Promise<void> => ipcRenderer.invoke("sd-shell:retry-backend"),
  /** Receive JiuwenSwarm readiness/progress updates after the main UI
   *  loads, so the app can disable chat until the cluster is actually
   *  ready. Returns an unsubscribe function so an unmounted listener can
   *  take its ipcRenderer listener back down. */
  onJiuwenState: (callback: (state: {
    ready: boolean;
    elapsed?: number;
    attempt?: number;
    message?: string;
  }) => void): (() => void) => {
    const listener = (_event: unknown, value: {
      ready: boolean;
      elapsed?: number;
      attempt?: number;
      message?: string;
    }) => callback(value);
    ipcRenderer.on("sd-shell:jiuwenswarm-state", listener);
    return () => ipcRenderer.removeListener("sd-shell:jiuwenswarm-state", listener);
  },
  /** Pull the current state once on mount — the
   *  first push races the renderer's listener registration and can be lost. */
  getJiuwenState: (): Promise<{
    ready: boolean;
    elapsed?: number;
    attempt?: number;
    message?: string;
  } | null> => ipcRenderer.invoke("sd-shell:jiuwenswarm-get-state"),
  /** Account session storage, encrypted by the main process (safeStorage). */
  accountSessionStorage,
  /** HUAWEI sign-in through the system browser (one-shot loopback callback). */
  accountSignIn,
  /** System resume / unlock, forwarded by the main process. */
  sessionWake,
  /** First-run wizard. */
  wizard,
  /** Study-package export helpers (undefined outside the shell). */
  exportFile,
  /** Finished exports, kept across restarts (#1154). */
  exportHistory,
  /** [W41] The installation update card. The shell overlay already paints it
   *  (see the top of this file) — these are the read/act handles for the SPA
   *  in case it ever wants to react (e.g. soften its own "update" row). Both
   *  act on the shell's phase machine, so a call while the card is idle is a
   *  no-op rather than an error. `onUpdate` mirrors the card pushes and
   *  returns an unsubscribe, matching onJiuwenState. */
  update: {
    get: (): Promise<UpdateCardModel | null> => ipcRenderer.invoke("sd-shell:update-card-get"),
    action: (): Promise<boolean> => ipcRenderer.invoke("sd-shell:update-card-action"),
    dismiss: (): Promise<boolean> => ipcRenderer.invoke("sd-shell:update-card-dismiss"),
    /** [W42] 设置 › 通用 ›「检查更新」. Returns the immediate verdict
     *  (`null` = the probe is running, pull `checkResult()` shortly) or an
     *  error describing why the button cannot work in this build. */
    checkNow: (): Promise<CheckResult | null> => ipcRenderer.invoke("sd-shell:update-check-now"),
    /** [W42] Outcome of the last manual check; `null` until one runs. */
    checkResult: (): Promise<CheckResult | null> => ipcRenderer.invoke("sd-shell:update-check-result"),
    /** [W45] Step of a check in progress, for the settings row's narration.
     *  `null` once the verdict lands — the row reads this instead of
     *  animating a scripted sequence, so what it shows is a request that
     *  really went out. */
    checkProgress: (): Promise<CheckStep | null> => ipcRenderer.invoke("sd-shell:update-check-progress"),
    /** Option A: 设置 › 关于 › 更新渠道. release = 正式版 (default), daily = 开发版. */
    channel: (): Promise<UpdateChannel> => ipcRenderer.invoke("sd-shell:update-channel-get"),
    /** Persist the chosen channel; a transfer/pending install replies busy. */
    setChannel: (channel: UpdateChannel): Promise<{ ok: boolean; channel: UpdateChannel; reason?: "busy" }> =>
      ipcRenderer.invoke("sd-shell:update-channel-set", channel),
    onUpdate: (callback: (model: UpdateCardModel) => void): (() => void) => {
      const listener = (_event: unknown, value: UpdateCardModel): void => callback(value);
      ipcRenderer.on("sd-shell:update-card", listener);
      return () => ipcRenderer.removeListener("sd-shell:update-card", listener);
    },
  },
  /** [mac-direct] 设置 › 连接 › 沙箱网络 reads/writes the installation-level opt-in for
   *  direct candidate execution. Only a darwin shell answers `available: true`
   * (Windows hard-sets the env flag it implies, a plain browser has no shell),
   * so the settings row renders only where the answer says it exists. The
   * write replies with the re-read persisted value — a failed write shows up
   * as the toggle bouncing back rather than a stale switch. */
  directExecution: {
    get: (): Promise<{ available: boolean; enabled: boolean }> =>
      ipcRenderer.invoke("sd-shell:direct-execution-get"),
    set: (enabled: boolean): Promise<{ available: boolean; enabled: boolean }> =>
      ipcRenderer.invoke("sd-shell:direct-execution-set", enabled),
  },
  /** [U5c] This session's sandbox probe verdict, read by the settings row's
   *  status line — the one place sandbox health is surfaced (owner decision
   *  2026-11-23: the boot neither blocks nor mentions the sandbox). Replies
   *  `{ kind: "failed", reason, diagnostics }` when the probe failed (the
   *  session then runs unsandboxed, and the per-run confirmation stays armed
   *  for evolution candidates), or `{ kind: "ok" }`. `platform` names the
   *  native sandbox that answered: "darwin" (Seatbelt) or "win32"
   *  (AppContainer, issue #1690). null when this host has no desktop sandbox
   *  to probe (Linux, a development host). A plain browser has no bridge at
   *  all. Pull on demand: the verdict is decided once in whenReady and never
   *  changes while the app runs. */
  seatbeltStatus: (): Promise<
    | { kind: "ok"; platform: "darwin" | "win32"; directActive: boolean; modeKnown: boolean }
    | {
      kind: "failed";
      platform: "darwin" | "win32";
      reason: string;
      diagnostics: string[];
      detail: {
        failCode: "spawn-error" | "signal" | "exit-code" | "launcher-refused" | "timeout";
        signal?: string;
        exitCode?: number;
        spawnError?: string;
        /** The launcher's own `appcontainer=fail:` text (failCode "launcher-refused"). */
        launcherReason?: string;
      };
      directActive: boolean;
      modeKnown: boolean;
    }
    | null
  > => ipcRenderer.invoke("sd-shell:seatbelt-status-get"),
  // [U5c] The U4 seatbeltOptIn bridge (error-page authorize-and-relaunch)
  // is retired with the Seatbelt gate itself, and the U5 ready-page banner
  // is retired with the wizard's seatbelt fields: sandbox health shows in
  // 设置 › 连接 › 沙箱网络's status row alone. The settings switch above remains the
  // one installation-level entrance.
});
