// Auto-update (B4-3, D4 §5 — inherits the Windows-side F11 conservative
// policy, mac carrier differences live inside electron-updater itself):
// check after startup (10 min past the cold start) + every 6h; PROMPT ONLY —
// the user confirms the download (cancellable); install goes through the
// drain gate (running tasks finished, stack stopped); NEVER a silent
// background upgrade. The update-source URL is frozen by the publish
// section of electron-builder.yml (B4-2) — electron-updater reads it from
// the app's own embedded publish config; nothing here names a URL.
//
// Decision logic is pure and unit-tested (updatePolicy / nextCheckDelayMs /
// shouldPromptForUpdate / drainGateVerdict); the electron-updater plumbing
// stays a thin IO layer behind setupAutoUpdate().

import type { App } from "electron";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_UPDATE_CHANNEL, parseUpdateChannel, type UpdateChannel } from "./release-manifest.ts";

/** Policy constants (F11: conservative). Pure. */
export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // every 6h
/** First check, delayed well past the cold start. The startup window is
 *  already busy with the backend's first-boot provisioning (frozen-payload
 *  verify, stack spawn, catalog refresh), and an update check competing for
 *  bandwidth and sockets there is user-visible. 30s was too early: it landed
 *  inside that window rather than after it. Ten minutes puts the check after
 *  a first start has settled, and costs nothing in practice — a user who
 *  opens the app and leaves it running still gets a prompt within one
 *  session, and the 6h interval covers everyone else. */
export const UPDATE_FIRST_CHECK_DELAY_MS = 10 * 60 * 1000; // 10 min, past the cold start

/** The check schedule. There is deliberately no "prompt expires" setting:
 *  the card stays until the user acts on it or closes it. An earlier field
 *  claimed the prompt expired after an hour, but nothing ever read it — the
 *  setting described a behaviour that did not exist (design D2, place 4). */
export interface UpdatePolicy {
  intervalMs: number;
  firstDelayMs: number;
}

/** The effective policy. Pure. */
export function updatePolicy(): UpdatePolicy {
  return {
    intervalMs: UPDATE_CHECK_INTERVAL_MS,
    firstDelayMs: UPDATE_FIRST_CHECK_DELAY_MS,
  };
}

/** Decide whether a found update should prompt. Pure.
 * F11: only prompt, never auto-download. A skipped version re-prompts on
 * the next periodic check (no nag loop inside one interval). */
export function shouldPromptForUpdate(
  currentVersion: string,
  updateVersion: string | null | undefined,
): boolean {
  if (!updateVersion) return false;
  // electron-updater already applies semver ordering before emitting
  // update-available; a defensive equality guard keeps a same-version
  // feed glitch from prompting (D4 §5: no phantom prompts).
  return updateVersion !== currentVersion;
}

/** Verdict of the pre-install drain gate (F19排水 inherited by F11).
 * Pure. */
export type DrainVerdict =
  | { ok: true }
  | { ok: false; reason: "stack-running" | "stack-stopping" };

/**
 * Evaluate the drain gate before installing an update.
 * Pure.
 *
 * @param stackState null = no stack ever spawned this session;
 *                   "running" = stack handle alive;
 *                   "stopping" = stop() in flight.
 */
export function drainGateVerdict(stackState: "none" | "running" | "stopping"): DrainVerdict {
  if (stackState === "running") {
    // F19: wait for running tasks to finish + child tree confirmed gone
    // BEFORE installing. The stack is a whole process tree (python workers
    // writing to the data dir) — swapping the .app / running the installer
    // under it risks corrupted state.
    return { ok: false, reason: "stack-running" };
  }
  if (stackState === "stopping") return { ok: false, reason: "stack-stopping" };
  return { ok: true };
}

/** [W42] Outcome of a manual「检查更新」, rendered beside the button.
 *
 *  "up-to-date" and "available" are the two halves of the old "checked": the
 *  probe reached the feed and answered, and WHICH answer it gave is the whole
 *  point of pressing the button. Reporting a found update as "check complete,
 *  the card will tell you" made the most useful outcome the vaguest one.
 *
 *  "error" carries a CAUSE rather than a message string. The reason is that
 *  the three failures users actually hit have nothing in common and lead to
 *  opposite advice: an unreachable feed is the user's network, a missing
 *  `latest.yml` is a broken release, and an unarmed updater is a dev build.
 *  Collapsing them into one sentence ("check failed, check your network")
 *  sent everyone to debug the one thing that is usually fine — measured on
 *  the v0.4.2 release, whose GitHub release had no assets at all, so every
 *  client reported a network problem while the network was fine. Pure. */
export type CheckResult =
  | { kind: "up-to-date"; current: string }
  | { kind: "available"; version: string }
  | { kind: "busy" }
  | { kind: "error"; reason: CheckFailureReason; detail?: string };

/** One step of a manual check, for the settings row to narrate.
 *
 *  A check is not one request. electron-updater's GitHubProvider first fetches
 *  the release list (`releases.atom`) to resolve a tag, then fetches that
 *  release's `latest.yml`, then (if a version is offered) the blockmap. On a
 *  slow or proxied link that is several seconds of nothing on screen, which
 *  reads as a hang — the row showed "检查中…" in two places and told the user
 *  nothing else.
 *
 *  These steps are emitted from the HTTP layer itself, so they describe
 *  requests that really went out. A fabricated script ("connecting… verifying…")
 *  would be worse than silence: it would claim work that is not happening.
 *  `step` is a closed union precisely so the wording cannot drift from what
 *  the shell actually does. */
export type CheckStep =
  /** Asking the release list for the newest published version. */
  | "resolve-release"
  /** Fetching `latest.yml` (the update manifest) for that release. */
  | "fetch-manifest"
  /** Fetching the blockmap / installer — only on a check that finds a version. */
  | "fetch-artifact"
  /** Waiting on something we cannot attribute to a known URL. Honest default. */
  | "waiting";

/** Map a request URL onto the step it represents. Pure.
 *
 *  The URL is the only thing the HTTP layer knows, so this is where the
 *  shell's knowledge of the feed's shape lives. The three patterns are the
 *  three requests GitHubProvider actually makes, verified against
 *  electron-updater@6.8.12 by instrumenting its httpExecutor and reading the
 *  URLs off the wire (see docs: the probe printed
 *  `/owner/repo/releases.atom` for the release-list fetch).
 *
 *  Unrecognised URLs fall through to "waiting" rather than to a guess. A
 *  generic provider, a mirror, or a future electron-updater version could
 *  request anything; naming it wrongly would be the same class of bug as
 *  blaming the network for a missing file. */
export function checkStepForUrl(url: string): CheckStep {
  if (/\/releases\.atom(?:\?|$)/i.test(url)) return "resolve-release";
  if (/latest[\w.-]*\.ya?ml(?:\?|$)/i.test(url)) return "fetch-manifest";
  if (/\/release\.ya?ml(?:\?|$)/i.test(url)) return "fetch-manifest";
  if (/\.(?:blockmap|exe|dmg|zip|AppImage)(?:\?|$)/i.test(url)) return "fetch-artifact";
  // GitHub resolves a tag through HTML pages before it ever reaches the
  // artifact: `/releases/latest` redirects to `/releases/tag/<tag>`, and both
  // are followed as ordinary requests. Measured on the real feed, these two
  // were 2 of the 4 requests a single check makes. Without this branch they
  // fell through to "waiting" and the row visibly stepped BACK from
  // "reading latest.yml" to "connecting…" — a progress line that goes
  // backwards reads as a retry, which is worse than saying nothing.
  if (/\/releases\/(?:latest|tag\/)/i.test(url)) return "resolve-release";
  return "waiting";
}

/** Why a manual check failed, in the terms the user has to act on. */
export type CheckFailureReason =
  /** The feed answered but the file the updater needs is not there: the
   *  release exists without `latest.yml` / the blockmap, or the tag has no
   *  assets at all. Nothing the user can fix; re-checking will not help. */
  | "feed-missing"
  /** No usable connection: DNS, TLS, proxy, offline, timeout. */
  | "network"
  /** The updater is not armed at all — a dev build, or a build whose publish
   *  configuration was stripped. The button should not have offered itself. */
  | "inactive"
  /** The probe outlived the wait budget without answering. */
  | "timeout"
  /** Anything else, including a malformed feed. Kept separate so an
   *  unclassified failure is reported honestly rather than mislabelled. */
  | "unknown";

/** Map an electron-updater rejection onto the reason the user needs.
 *
 *  The classification reads the error `code` when electron-updater set one
 *  (it prefixes its own with `ERR_UPDATER_`) and falls back to the syscall
 *  codes Node sets on socket failures. Both are checked because a 404 inside
 *  `GitHubProvider` is rewritten into `ERR_UPDATER_CHANNEL_FILE_NOT_FOUND`,
 *  while a refused connection reaches us as a bare `ECONNREFUSED` with no
 *  `ERR_UPDATER_` code at all. Pure. */
export function classifyCheckFailure(error: unknown): CheckFailureReason {
  const record = (error ?? {}) as { code?: unknown; name?: unknown; message?: unknown };
  const code = typeof record.code === "string" ? record.code : "";
  const message = typeof record.message === "string" ? record.message : String(error ?? "");

  // Release-side defects: the feed URL resolved, the artifact did not.
  // ERR_UPDATER_CHANNEL_FILE_NOT_FOUND is the one this repo actually hits —
  // a release whose assets were never uploaded (v0.4.2), or a tag the client
  // guesses and the upstream does not have.
  if (
    code === "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND"
    || code === "ERR_UPDATER_LATEST_VERSION_NOT_FOUND"
    || code === "ERR_UPDATER_NO_PUBLISHED_VERSIONS"
    || code === "ERR_UPDATER_RELEASE_NOT_FOUND"
    || code === "ERR_UPDATER_ASSET_NOT_FOUND"
    || code === "ERR_UPDATER_BLOCKMAP_FILE_NOT_FOUND"
  ) {
    return "feed-missing";
  }

  // A malformed feed is a publisher bug too, but it is NOT "the file is
  // missing" and no re-release of the same file fixes it.
  if (code === "ERR_UPDATER_INVALID_RELEASE_FEED" || code === "ERR_UPDATER_INVALID_UPDATE_INFO") {
    return "unknown";
  }

  // Transport failures. `fetch failed` is what Electron's net stack surfaces
  // when the request never left the machine (no route, proxy refused, DNS);
  // the syscall codes cover the same ground reached through a different path.
  const transport = new Set([
    "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT",
    "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "CERT_HAS_EXPIRED",
    "ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "SELF_SIGNED_CERT_IN_CHAIN",
  ]);
  if (transport.has(code)) return "network";
  if (code === "ERR_UPDATE_MANIFEST_NOT_FOUND" || code === "ERR_UPDATE_PACKAGE_MISSING") return "feed-missing";
  if (code === "ERR_UPDATE_NETWORK") return "network";
  if (code === "ERR_UPDATE_TIMEOUT") return "timeout";
  if (
    code === "ERR_UPDATE_MANIFEST_INVALID"
    || code === "ERR_UPDATE_PLATFORM_UNSUPPORTED"
    || code === "ERR_UPDATE_LOCAL_VERSION_UNKNOWN"
    || code === "ERR_UPDATE_LOCAL_BUILD_DATE_UNKNOWN"
    || code === "ERR_UPDATE_CHECKSUM_MISMATCH"
    || code === "ERR_UPDATE_INSTALL_FAILED"
  ) {
    return "unknown";
  }
  if (/fetch failed|net::ERR_|getaddrinfo|socket hang up/i.test(message)) return "network";
  // The updater's own timeout wording; a 5xx is also "try again later" from
  // the user's point of view, but that is a server problem we must not blame
  // on their connection, so only timeouts land here.
  if (/timed? ?out/i.test(message)) return "timeout";

  return "unknown";
}

/** Why the drain gate blocked an install. */
export type DrainBlockedReason = "stack-running" | "stack-stopping";

/** The "stop and install" confirmation dialog copy, in both languages. Pure.
 *  Whole dialog (title, message, detail, buttons) switches with the shell
 *  language — issue #2546 small issue 3: before this, only the message was
 *  English and the title/detail/buttons stayed Chinese on an English UI.
 *
 *  Issue #2610: `installClosesApp` is true only on macOS, where the install
 *  quits the app and hands the bundle swap to Squirrel's ShipIt with no
 *  window for roughly a minute (and reopening the app in that gap cancels
 *  the install). Windows/Linux run the NSIS installer with its own UI and
 *  keep the original copy — the default is the non-macOS wording. */
export interface DrainBlockedDialog {
  title: string;
  message: string;
  detail: string;
  buttons: [string, string];
}

export function drainBlockedDialog(
  reason: DrainBlockedReason,
  locale: "zh-CN" | "en",
  installClosesApp = false,
): DrainBlockedDialog {
  const zh = locale === "zh-CN";
  if (zh) {
    return {
      title: "ScienceDiscovery 更新",
      message: reason === "stack-running"
        ? "后端仍在运行，请先完成或停止正在运行的任务——后端完全停止后才会安装更新。"
        : "后端仍在停止中，等它完全停止后会继续安装更新。",
      detail: installClosesApp
        ? "选择「停止并安装」将停止后端进程并关闭应用以安装更新，安装大约需要一分钟；应用会自动重新打开，期间请不要再次打开应用。选「暂不安装」将在下次检查时再次提醒。"
        : "选择「停止并安装」将停止后端进程并立即重启安装更新；选「暂不安装」将在下次检查时再次提醒。",
      buttons: ["暂不安装", "停止并安装"],
    };
  }
  return {
    title: "ScienceDiscovery Update",
    message: reason === "stack-running"
      ? "The backend is still running. Finish or stop the running tasks first — the update installs only after the backend has fully stopped."
      : "The backend is still shutting down. The update will continue once it has fully stopped.",
    detail: installClosesApp
      ? "Choose “Stop and install” to stop the backend and close the app to install the update. This takes about a minute; the app reopens by itself, so do not reopen it until then. Choose “Not now” to be reminded at the next check."
      : "Choose “Stop and install” to stop the backend and restart to install the update now; choose “Not now” to be reminded at the next check.",
    buttons: ["Not now", "Stop and install"],
  };
}

/** [W41] Phase of the update journey the ready card reflects. Pure.
 *  "idle"      — nothing found (or dismissed by the user);
 *  "available" — a newer version exists, the card offers 「开始更新」;
 *  "downloading"— the user clicked; progress is reported separately;
 *  "failed"    — the download did not finish. The card says so and offers
 *                「重试」 (design D7). The app never retries on its own;
 *  "ready"     — the package is on disk, the card offers 「重启并安装」.
 *  The card is the only surface: no modal, no OS notification. */
export type UpdatePhase = "idle" | "available" | "downloading" | "failed" | "ready";

/** What the ready card should render for a given phase. Pure.
 *  `progress` is 0–100 while downloading (null when unknown — electron-updater
 *  reports bytes without a total early in the transfer). */
export interface UpdateCardModel {
  visible: boolean;
  title: string;
  /** Version the card is about; empty when nothing is offered. */
  version: string;
  actionLabel: string;
  /** Accessible name for the close button. Carried here because the overlay
   *  has no dictionary of its own — same reason the copy above lives in the
   *  model (an English aria-label on a Chinese card reads wrong aloud). */
  dismissLabel: string;
  /** True while the action button is inert (transfer in flight). */
  busy: boolean;
  /** Design D2 place 3: true while an install is in progress — the backend
   *  is stopping and the app is about to quit. An install has no measurable
   *  progress, so the renderer shows a moving bar that says "working"
   *  without a percentage. Distinct from `busy` because a download is busy
   *  too, and the two look different. */
  installing: boolean;
  progress: number | null;
  /** Design D7: one line under the version that says why the button is being
   *  offered again. Empty unless the download failed. Carried in the model
   *  for the same reason as the other copy: the overlay has no dictionary. */
  note: string;
  /** Design D7: the title is bad news and is painted in the failure colour.
   *  A flag rather than a colour, so the overlay owns its own palette. */
  failed: boolean;
}

export function updateCardModel(
  phase: UpdatePhase,
  version: string,
  progress: number | null,
  locale: "zh-CN" | "en",
  /** F12: true once the install has begun — the backend is stopping and the
   *  app is about to quit. The button goes inert and says so, because a
   *  ready-looking button is what invites a second click. */
  installing = false,
  /** Issue #2546 small issue 2: the last click's stopStack() rejected, so the
   *  install did not start. The download is still fine (title stays normal),
   *  but the note line says why nothing installed and invites a retry. */
  stopFailed = false,
  /** Issue #2610: true only on macOS, where installing quits the app and the
   *  bundle swap runs with no window for about a minute. While installing,
   *  the card warns that the window is about to close instead of only saying
   *  「正在安装…」. Non-macOS keeps the old silent note (Windows/Linux run
   *  the NSIS installer, which has its own UI). */
  installClosesApp = false,
  /** Issue #2610 (A): the previous session wrote an install marker and came
   *  back on the same version — the install did not finish (Squirrel's
   *  ShipIt aborts when the app is reopened during the swap). The ready card
   *  says so and invites a retry. Cleared on dismiss / new offer / next click. */
  installAborted = false,
  /** The backend stopped, but dispatching/installing the update threw (bad
   *  bundle path, failed swap, relaunch failure, ...). Kept separate from
   *  stopFailed so the card does not blame the backend for an install-stage
   *  failure. Cleared on dismiss / new offer / next click. */
  installFailed = false,
): UpdateCardModel {
  const zh = locale === "zh-CN";
  if (phase === "idle") {
    return {
      visible: false, title: "", version: "", actionLabel: "",
      dismissLabel: "", busy: false, installing: false, progress: null,
      note: "", failed: false,
    };
  }
  if (phase === "available") {
    return {
      visible: true,
      title: zh ? "新版本已就绪" : "New version available",
      version,
      actionLabel: zh ? "开始更新" : "Start update",
      dismissLabel: zh ? "关闭" : "Close",
      busy: false,
      installing: false,
      progress: null,
      // Issue #2610 (A): after a relaunch on a stale same-version marker the
      // first card is this `available` one — it must carry the "last update
      // did not finish" hint instead of looking like an ordinary offer. The
      // flag is cleared when the user clicks, dismisses, or a new version is
      // offered, so the hint lives exactly one offer.
      note: installAborted
        ? (zh ? "上次更新未完成，请重试" : "The last update did not finish. Please try again.")
        : "",
      failed: false,
    };
  }
  if (phase === "failed") {
    // Design D7. Before this phase a failed download put the card back to
    // "available": the user clicked, something happened, and the card looked
    // exactly as before the click. The title now says the download failed,
    // and the button says what to do about it. The reason itself stays in the
    // log: on a card 268px wide it would be cut off or wrap to several lines.
    return {
      visible: true,
      title: zh ? "下载失败" : "Download failed",
      version,
      actionLabel: zh ? "重试" : "Retry",
      dismissLabel: zh ? "关闭" : "Close",
      busy: false,
      installing: false,
      progress: null,
      note: zh ? "下载失败，请重试" : "The download did not finish. Please try again.",
      failed: true,
    };
  }
  if (phase === "downloading") {
    const suffix = progress === null ? "" : ` ${Math.floor(progress)}%`;
    return {
      visible: true,
      title: zh ? `正在下载${suffix}` : `Downloading${suffix}`,
      version,
      actionLabel: zh ? "下载中…" : "Downloading…",
      dismissLabel: zh ? "关闭" : "Close",
      busy: true,
      installing: false,
      progress,
      note: "",
      failed: false,
    };
  }
  let note = "";
  if (installing) {
    // Issue #2610: on macOS the window is about to close for roughly a minute
    // while Squirrel swaps the bundle. Say so on the card, not only "installing".
    if (installClosesApp) note = zh ? "更新即将安装，窗口将关闭，请稍候…" : "The window will close while the update installs…";
  } else if (stopFailed) {
    note = zh
      ? "停止后端失败，更新尚未安装，请重试"
      : "Could not stop the backend, so the update was not installed. Please try again.";
  } else if (installFailed) {
    note = zh
      ? "更新安装失败，更新尚未安装，请重试"
      : "Could not install the update, so it was not installed. Please try again.";
  } else if (installAborted) {
    note = zh ? "上次更新未完成，请重试" : "The last update did not finish. Please try again.";
  }
  return {
    visible: true,
    title: zh ? "更新已下载，可以安装" : "Update downloaded",
    version,
    actionLabel: installing
      ? (zh ? "正在安装…" : "Installing…")
      : (zh ? "重启并安装" : "Restart and install"),
    dismissLabel: zh ? "关闭" : "Close",
    busy: installing,
    installing: phase === "ready" && installing,
    progress: null,
    note,
    failed: false,
  };
}

/** Compute the next check delay. Pure.
 * The FIRST check is delayed past the cold start; every subsequent check
 * runs on the flat interval regardless of wall-clock drift (a check that
 * fired late must not cascade the lateness). */
export function nextCheckDelayMs(hasCheckedAlready: boolean, policy: UpdatePolicy): number {
  return hasCheckedAlready ? policy.intervalMs : policy.firstDelayMs;
}

/** Whether auto-update is active in this process at all. Pure.
 * Dev builds must not hit the update feed (version is a placeholder);
 * packaged builds on both platforms update (win: NSIS, mac: zip — the
 * carrier difference is electron-updater's own business, D4 §5). */
export function updateEnabled(isPackaged: boolean): boolean {
  return isPackaged;
}

/** The userData-relative file that remembers which update versions the user
 *  closed the card on. One version per line. Sits beside the `locale` file,
 *  same best-effort rules as direct-execution.ts. */
export const UPDATE_DISMISSED_FILE = "update-dismissed";

/** Pure parse: file contents → the remembered versions. Blank and malformed
 *  lines are dropped, so a hand-edited file can never produce a bogus skip. */
export function parseDismissedVersions(raw: string | null): Set<string> {
  const out = new Set<string>();
  for (const line of (raw ?? "").split(/\r?\n/)) {
    const version = line.trim();
    if (version !== "") out.add(version);
  }
  return out;
}

/** Pure render: the remembered versions → what the file holds. */
export function renderDismissedVersions(versions: Iterable<string>): string {
  return [...versions].join("\n");
}

/** Where the update code keeps "the user closed this version" between
 *  sessions. Read at startup, written whenever the set changes. A store that
 *  is not given means "remember for this session only". */
export interface DismissStore {
  read(): Set<string>;
  write(versions: Set<string>): void;
}

/** The userData-relative file that remembers the chosen update channel. */
export const UPDATE_CHANNEL_FILE = "update-channel";

/** Where the chosen 正式版/开发版 channel lives between sessions. */
export interface ChannelStore {
  read(): UpdateChannel;
  write(channel: UpdateChannel): void;
}

/** On-disk channel store. An unreadable/invalid file falls back to release;
 *  a failed write propagates so the settings row can report that the choice
 *  was not saved. */
export function fileChannelStore(userDataDir: string): ChannelStore {
  const file = join(userDataDir, UPDATE_CHANNEL_FILE);
  return {
    read() {
      try {
        return parseUpdateChannel(readFileSync(file, "utf8")) ?? DEFAULT_UPDATE_CHANNEL;
      } catch {
        return DEFAULT_UPDATE_CHANNEL;
      }
    },
    write(channel) {
      if (channel !== "release" && channel !== "daily") {
        throw new Error(`invalid update channel: ${String(channel)}`);
      }
      writeFileSync(file, `${channel}\n`, "utf8");
    },
  };
}

/** The on-disk store, for the packaged app. Best-effort on both sides: an
 *  unreadable file reads as "nothing dismissed" and a failed write leaves
 *  the old file in place — neither may break an update check. */
export function fileDismissStore(userDataDir: string): DismissStore {
  const file = join(userDataDir, UPDATE_DISMISSED_FILE);
  return {
    read() {
      try {
        return parseDismissedVersions(readFileSync(file, "utf8"));
      } catch {
        return new Set();
      }
    },
    write(versions) {
      try {
        writeFileSync(file, renderDismissedVersions(versions), "utf8");
      } catch {
        // best effort: the next session simply forgets the dismissal
      }
    },
  };
}

/** Issue #2610: the userData-relative file that records "an install is in
 *  flight" across the quit-and-swap gap. Written just before
 *  quitAndInstall() on macOS; read at the very top of the next launch, before
 *  any window or backend exists:
 *    - same version + fresh timestamp → the swap is still running: notify and
 *      exit immediately, so Squirrel's ShipIt does not see a running instance
 *      of the old bundle and abort ("App Still Running Error");
 *      The recorded build identity (version.json repoCommit/builtAt) must also
 *      match the running build — a same-appVersion daily rebuild is completed,
 *      not in flight. installMac clears this marker as soon as the swap's two
 *      renames succeed, so even reinstalling the identical build is safe;
 *    - same version + stale timestamp → the install never completed (e.g. the
 *      user reopened the app during the swap and ShipIt aborted): clear the
 *      marker and tell the user on the ready card to try again;
 *    - a different version or a different build identity → the install
 *      completed: clear the marker.
 *  Only macOS writes it (Windows/Linux install via the NSIS installer, which
 *  shows its own UI and cannot be cancelled by a relaunch). Best-effort: a
 *  missing/corrupt file reads as "no marker" and a failed write never blocks
 *  the install. */
export const INSTALL_MARKER_FILE = "update-install-marker.json";
/** How long a marker counts as "the install is still in flight". The macOS
 *  swap measured ~13 s (bundle copy) + ~4 s (relaunch); the backend stop
 *  precedes the marker and takes ~22 s at most. Five minutes covers a slow
 *  disk comfortably while letting a genuinely stuck marker turn into the
 *  "last update did not finish" message instead of an endless exit loop. */
export const INSTALL_MARKER_TTL_MS = 5 * 60 * 1000;

export interface InstallMarker {
  /** The version that started the install (`app.getVersion()` before the swap). */
  fromVersion: string;
  /** Epoch ms when quitAndInstall was dispatched. */
  startedAt: number;
  /** Build identity of the running app when the install was dispatched
   *  (version.json `repoCommit`). Optional: markers written before build
   *  identity was recorded stay readable and keep the old version-only rule. */
  fromRepoCommit?: string;
  /** Build timestamp of the running app when the install was dispatched
   *  (version.json `builtAt`). Also optional / backward compatible. */
  fromBuiltAt?: string;
}

/** Build identity used to tell two builds of the same appVersion apart. */
export interface InstallBuildIdentity {
  repoCommit?: string;
  builtAt?: string;
}

/** Pure parse: file contents → marker, or null for anything unusable
 *  (missing file, malformed JSON, wrong shape, blank version, non-finite
 *  timestamp). A corrupt marker must never brick startup. */
export function parseInstallMarker(raw: string | null): InstallMarker | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const record = value as { fromVersion?: unknown; startedAt?: unknown; fromRepoCommit?: unknown; fromBuiltAt?: unknown };
  if (typeof record.fromVersion !== "string" || record.fromVersion.trim() === "") return null;
  if (typeof record.startedAt !== "number" || !Number.isFinite(record.startedAt)) return null;
  const fromRepoCommit = typeof record.fromRepoCommit === "string" && record.fromRepoCommit.trim() !== "" ? record.fromRepoCommit.trim() : undefined;
  const fromBuiltAt = typeof record.fromBuiltAt === "string" && record.fromBuiltAt.trim() !== "" ? record.fromBuiltAt.trim() : undefined;
  return {
    fromVersion: record.fromVersion.trim(),
    startedAt: record.startedAt,
    ...(fromRepoCommit ? { fromRepoCommit } : {}),
    ...(fromBuiltAt ? { fromBuiltAt } : {}),
  };
}

/** Pure render: the marker → what the file holds. */
export function renderInstallMarker(marker: InstallMarker): string {
  return JSON.stringify({
    fromVersion: marker.fromVersion,
    startedAt: marker.startedAt,
    ...(marker.fromRepoCommit ? { fromRepoCommit: marker.fromRepoCommit } : {}),
    ...(marker.fromBuiltAt ? { fromBuiltAt: marker.fromBuiltAt } : {}),
  });
}

/** Compare the marker's build identity with the running build. Pure.
 *  Returns false when a known field differs (different build even if the
 *  appVersion is identical), true when at least one known field matches and
 *  none differ, or null when nothing comparable is available (legacy marker
 *  or unreadable current version.json) — callers then keep the old
 *  version-only rule. */
function sameInstallBuild(marker: InstallMarker, currentBuild?: InstallBuildIdentity): boolean | null {
  if (!currentBuild) return null;
  let compared = false;
  for (const [from, current] of [
    [marker.fromRepoCommit, currentBuild.repoCommit],
    [marker.fromBuiltAt, currentBuild.builtAt],
  ] as const) {
    const a = from?.trim();
    const b = current?.trim();
    if (!a || !b) continue;
    compared = true;
    if (a !== b) return false;
  }
  return compared ? true : null;
}

/** What the next launch should do about an install marker. Pure.
 *  "none"       — no marker: a normal launch;
 *  "installing" — same version AND same build identity (or a legacy marker
 *                 with no comparable build identity), marker fresh: the swap
 *                 is in flight → notify and exit immediately;
 *  "aborted"    — same version and same build, marker stale: the install never
 *                 completed → clear the marker and show the "last update did
 *                 not finish" note on the ready card;
 *  "completed"  — the version changed OR the same appVersion now reports a
 *                 different build identity (daily rebuild): the install
 *                 succeeded → clear the marker;
 *  "stale"      — different version but the marker is stale: clear it, no
 *                 message. */
export function classifyInstallMarker(
  marker: InstallMarker | null,
  currentVersion: string,
  now: number,
  ttlMs: number = INSTALL_MARKER_TTL_MS,
  currentBuild?: InstallBuildIdentity,
): "none" | "installing" | "aborted" | "completed" | "stale" {
  if (!marker) return "none";
  const fresh = now - marker.startedAt <= ttlMs;
  if (marker.fromVersion !== currentVersion) return fresh ? "completed" : "stale";
  // Same appVersion. A different build (daily rebuild / reinstall of another
  // commit or rebuild) means the swap we are recovering from is over; do not
  // exit early just because the version string stayed the same.
  if (sameInstallBuild(marker, currentBuild) === false) return "completed";
  return fresh ? "installing" : "aborted";
}

/** The on-disk marker store. Best-effort like fileDismissStore: an unreadable
 *  file reads as null and a failed write/clear never breaks the install. */
export interface InstallMarkerStore {
  read(): InstallMarker | null;
  write(marker: InstallMarker): void;
  /** Remove the marker. Returns true only when no marker remains on disk;
   *  false when removal failed (callers use it for honest logging / fallback). */
  clear(): boolean;
}

export function fileInstallMarkerStore(userDataDir: string): InstallMarkerStore {
  const file = join(userDataDir, INSTALL_MARKER_FILE);
  return {
    read() {
      try {
        return parseInstallMarker(readFileSync(file, "utf8"));
      } catch {
        return null;
      }
    },
    write(marker) {
      try {
        writeFileSync(file, renderInstallMarker(marker), "utf8");
      } catch {
        // best effort: the install itself still proceeds
      }
    },
    clear() {
      try {
        rmSync(file, { force: true });
        return !existsSync(file);
      } catch {
        // best effort: caller logs the failure; build identity is the fallback
        return false;
      }
    },
  };
}

/** Read the app's stack state for the drain gate from main.ts-owned data.
 * Pure adapter (main.ts supplies the raw facts). */
export function stackStateFrom(
  hasHandle: boolean,
  stopInFlight: boolean,
): "none" | "running" | "stopping" {
  if (!hasHandle) return "none";
  return stopInFlight ? "stopping" : "running";
}

export interface AutoUpdaterLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  // allowPrerelease / channel left default: the release feed is stable-only
  // (electron-builder.yml releaseType draft + latest channel).
  /** [W45] The HTTP layer every provider request goes through. Present on a
   *  real electron-updater; optional here so the fakes in the test suite do
   *  not have to model it, and so a future major version dropping it
   *  degrades to "no narration" instead of crashing the updater. */
  httpExecutor?: {
    createRequest: (options: unknown, callback: (...args: unknown[]) => void) => unknown;
  };
  /** Option A's release.yaml updater has no HTTP executor to instrument;
   *  setupAutoUpdate assigns this callback so the custom updater can report
   *  the step it is on (manual checks narrate it; background checks stay quiet). */
  onCheckStep?: (step: CheckStep) => void;
}

/** Wiring options for setupAutoUpdate (the thin IO layer). */
export interface SetupOptions {
  app: App;
  autoUpdater: AutoUpdaterLike;
  /** Main-process logger (goes to the shell log). */
  log: (line: string) => void;
  /** [W41] Push the card state to the renderer (fire-and-forget). Replaces
   *  the old modal `prompt`: the card IS the prompt, and it never blocks.
   *  Called on every phase change and on every progress tick. */
  onCard: (model: UpdateCardModel) => void;
  /** [W41] Locale used for the card copy. Read per call so a locale change
   *  takes effect on the next phase transition. */
  locale: () => "zh-CN" | "en";
  /** Facts for the drain gate, supplied by main.ts. */
  stackFacts: () => { hasHandle: boolean; stopInFlight: boolean };
  /** Stop the stack (drain gate passes only when it resolves). */
  stopStack: () => Promise<void>;
  /** Timer factories (injectable for tests; must be a matched pair). */
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  /** Dialog/UI hook shown when the drain gate blocks install. Receives the
   *  REASON (not a pre-rendered sentence): the dialog's whole copy depends on
   *  the language, and main.ts renders it through drainBlockedDialog(). */
  onDrainBlocked?: (reason: DrainBlockedReason) => void;
  /** F15: called when the user DISMISSED the drain-blocked dialog without
   *  choosing "stop and install" (e.g. 「暂不安装」). The pending install
   *  is dropped so periodic checks resume — otherwise "blocked" silently
   *  became "never check again this session". The updater clears the flag
   *  itself; the hook exists so main.ts can log/react to the dismissal. */
  onDrainDismissed?: () => void;
  /** F15: register a callback the drain-blocked dialog calls when the user
   *  dismisses it — drops the pending install (periodic checks resume).
   *  Same plumbing pattern as registerDrainRetry: main.ts holds the
   *  reference; the updater never imports main. */
  registerDrainDismiss?: (dismiss: () => void) => void;
  /** F8: receives the re-entry hook the drain-blocked dialog calls when
   *  the user chooses "stop and install" — it reruns stopStack + the
   *  visible install for a PENDING (gate-blocked) update. Pure plumbing:
   *  main.ts holds the reference; the updater never imports main. */
  registerDrainRetry?: (retry: () => void) => void;
  /** [W41] Receives the card's action hook: the renderer calls it when the
   *  user clicks the card button. Behaviour depends on the current phase —
   *  "available" starts the download, "ready" runs the drain gate and
   *  installs. Same plumbing pattern as registerDrainRetry. */
  registerCardAction?: (action: () => void) => void;
  /** [W41] Receives the dismiss hook: the card's close button drops the
   *  current offer so the next periodic check re-offers it without the card
   *  reappearing the instant the user closed it. */
  registerCardDismiss?: (dismiss: () => void) => void;
  /** Design D2 place 1: where "the user closed this version" is kept between
   *  sessions. Without one the record lasts for this session only, which is
   *  what the tests that do not care about restarts want. */
  dismissStore?: DismissStore;
  /** [W41] Receives a repaint hook: re-emits the CURRENT card model with the
   *  locale `locale()` returns right now. main.ts calls it when the SPA
   *  reports a different language, so a card on screen switches copy instead
   *  of waiting for the next phase transition to catch up. */
  registerCardRepaint?: (repaint: () => void) => void;
  /** [W42] Receives a hook the settings page calls for「检查更新」. A manual
   *  check runs the same path as the periodic one, so the outcome is
   *  identical — the card appears if a newer version exists. Provided as a
   *  hook rather than a return value so the caller stays decoupled from the
   *  closure that owns the timers. */
  registerCheckNow?: (checkNow: () => void) => void;
  /** [W42] Outcome of a manual check, for the settings page to render next
   *  to the button. The periodic path never calls this: silence is the
   *  correct behaviour for a background probe, and the opposite for a
   *  button someone just clicked. */
  onCheckResult?: (result: CheckResult) => void;
  /** Option A channel switching: persisted channel and the hook the main
   *  process calls when the user picks 正式版/开发版 in 关于. The setter
   *  returns the effective channel; a transfer/pending install rejects the
   *  switch with reason "busy" so the running update is never mixed with
   *  another channel's manifest. */
  channelStore?: ChannelStore;
  registerChannelSetter?: (setter: (channel: UpdateChannel) => { ok: boolean; channel: UpdateChannel; reason?: "busy" }) => void;
  /** [W45] Progress of a manual check, for the settings row to narrate while
   *  it runs. Separate from onCheckResult because these are interim, not
   *  verdicts: the row keeps showing the last step until the verdict lands.
   *
   *  Only a manual check reports here. The periodic probe is silent by
   *  design (F11), and narrating a background probe would be noise nobody
   *  asked for in a place nobody is looking. */
  onCheckProgress?: (step: CheckStep) => void;
  /** Issue #2610: the host platform. Only "darwin" changes behaviour — the
   *  macOS dialog/card copy warns the app will close, the install marker is
   *  written before quitAndInstall, and the handoff callback fires. Default
   *  "win32" keeps the Windows/Linux copy and writes no marker. */
  platform?: "win32" | "darwin";
  /** Issue #2610: called right before quitAndInstall on macOS, after the
   *  backend has stopped — main.ts posts the 「正在安装更新，请稍候…」 system
   *  notification here. updater.ts never imports electron at runtime. */
  onInstallHandoff?: () => void;
  /** Issue #2610: where the in-flight install marker is kept between the quit
   *  and the next launch. macOS only; without one no marker is written. */
  installMarkerStore?: InstallMarkerStore;
  /** Issue #2610 follow-up: build identity of the running app (version.json
   *  repoCommit/builtAt), recorded in the marker so a same-appVersion daily
   *  rebuild is not mistaken for an unfinished swap. */
  readBuildIdentity?: () => InstallBuildIdentity;
  /** Issue #2610 (A): true when the early-startup check classified a stale
   *  marker on the old version — the ready card then shows "the last update
   *  did not finish" until the user acts on it. */
  initialInstallAborted?: boolean;
  /** Issue #2610: clock for the marker timestamp (injectable for tests). */
  now?: () => number;
}

/**
 * Wire the [W41] card-driven update flow. Thin IO.
 *
 * Flow: (startup + interval) → checkForUpdates → [update-available] →
 * card "available" (NO download yet) → user clicks → downloadUpdate →
 * [download-progress] ticks → [update-downloaded] → card "ready" →
 * user clicks → drain gate → stopStack → quitAndInstall(false, true).
 *
 * Differences from the F11 modal flow this replaces: nothing is modal, and
 * the install never happens on its own. The card holds the decision at both
 * ends (start the transfer, start the install), which is strictly less
 * intrusive than a dialog that interrupts and an install that restarts the
 * app mid-use.
 */
export function setupAutoUpdate(opts: SetupOptions): void {
  const { app, autoUpdater, log } = opts;
  const setTimeoutImpl = opts.setTimeout ?? setTimeout;
  const clearTimeoutImpl = opts.clearTimeout ?? clearTimeout;
  const policy = updatePolicy();
  /** Issue #2610: macOS is the only platform whose install closes the app and
   *  swaps the bundle with no window (ShipIt). */
  const isMac = opts.platform === "darwin";
  const now = opts.now ?? (() => Date.now());

  // F11: never silent — both automatic knobs OFF. The only path to install
  // is the user clicking the card, then the drain gate, then an explicit
  // (visible) quitAndInstall.
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;

  let checkTimer: ReturnType<typeof setTimeoutImpl> | null = null;
  let hasCheckedAlready = false;
  let downloadInFlight = false;
  // F8: a downloaded update that the drain gate blocked stays pending —
  // "blocked" must mean "install after the backend stops", not "never".
  let pendingInstall = false;
  /** True from the moment an install begins (the stop starts) until the app
   *  quits. F12: the drain gate reads the stack facts at click time, and the
   *  first stop clears the handle on entry, so a later click would find
   *  "nothing running", pass the gate and start a SECOND stop — which finds
   *  nothing left to stop and resolves at once, installing while the first
   *  stop is still tearing the backend down. One install per session. */
  let installing = false;
  /** Issue #2546 small issue 2: the last stopStack() failed, so the card
   *  carries a note saying the install did not happen. Cleared on the next
   *  click, on dismiss, and when a new offer replaces the current one. */
  let installStopFailed = false;
  /** Issue #2780 follow-up: the stop succeeded but the install stage threw.
   *  Tracked separately so the ready card says "install failed" instead of
   *  the misleading "could not stop the backend" note. */
  let installDispatchFailed = false;
  /** Issue #2610 (A): the previous session left a stale install marker on
   *  this same version. Show "the last update did not finish" on the ready
   *  card until the user acts (click / dismiss / new offer). */
  let installAborted = opts.initialInstallAborted === true;
  /** F4: true only once `autoUpdater.quitAndInstall` has actually been called
   *  (set on the line before it, cleared when the install fails or the stop
   *  aborts). While the backend stop is still running the app is not installing
   *  yet — an `error` in that window belongs to an older check or the feed, and
   *  must not drop the card back to ready and re-open the F12 double-install. */
  let installDispatched = false;

  // [W41] Card state. `phase` is the single source the renderer paints;
  // `offeredVersion` survives a dismiss so the next check can re-offer
  // without the card resurrecting immediately.
  let phase: UpdatePhase = "idle";
  let offeredVersion = "";
  let downloadProgress: number | null = null;
  /** Versions the user closed the card on. A re-check skips these so the
   *  card does not pop back within the same session; a NEW version still
   *  shows. */
  const dismissedVersions = opts.dismissStore ? opts.dismissStore.read() : new Set<string>();
  /** Keep the session set and the on-disk record saying the same thing. */
  const rememberDismissed = (versions: Set<string>): void => {
    if (opts.dismissStore) opts.dismissStore.write(versions);
  };

  const pushCard = (): void => {
    opts.onCard(updateCardModel(
      phase, offeredVersion, downloadProgress, opts.locale(),
      installing, installStopFailed, isMac, installAborted, installDispatchFailed,
    ));
  };

  const setPhase = (next: UpdatePhase): void => {
    phase = next;
    if (next !== "downloading") downloadProgress = null;
    pushCard();
  };

  // Initial paint: the renderer may attach after setup runs, so main.ts
  // re-sends the current model when the page finishes loading.
  pushCard();

  const scheduleNext = (): void => {
    const delay = nextCheckDelayMs(hasCheckedAlready, policy);
    checkTimer = setTimeoutImpl(runCheck, delay);
  };

  const stopStackThenInstall = (): void => {
    if (installing) return;
    installing = true;
    installStopFailed = false;
    installDispatchFailed = false;
    installDispatched = false;
    installAborted = false;
    // The card must say so the moment the stop starts, not when the app
    // quits: stopping the backend takes seconds, and a button that still
    // looks idle through them is what invites the second click.
    pushCard();
    let stopCompleted = false;
    void opts.stopStack().then(() => {
      stopCompleted = true;
      // Non-silent install: visible restart, per "never silent". The drain
      // gate already passed (or the user just chose to stop the backend);
      // stopStack resolves only after the child tree is confirmed gone,
      // so the swap cannot race a live python worker.
      pendingInstall = false;
      // F4: from here on an `error` is the install's own failure (Squirrel.Mac
      // reports a failed staging / verification only that way).
      installDispatched = true;
      if (isMac) {
        // Issue #2610: the app is about to quit and Squirrel's ShipIt swaps
        // the bundle with no window for about a minute. Record that an
        // install is in flight (so the next launch can tell it apart from a
        // normal start), then post the handoff notification. Both are
        // best-effort and synchronous: the process is torn down right after.
        // A marker written here must not survive a failed handoff, so the
        // write and the notification sit inside the same try as the dispatch.
        let markerWritten = false;
        const buildIdentity = opts.readBuildIdentity?.() ?? {};
        const marker: InstallMarker = {
          fromVersion: app.getVersion(),
          startedAt: now(),
          ...(buildIdentity.repoCommit ? { fromRepoCommit: buildIdentity.repoCommit } : {}),
          ...(buildIdentity.builtAt ? { fromBuiltAt: buildIdentity.builtAt } : {}),
        };
        try {
          opts.installMarkerStore?.write(marker);
          markerWritten = true;
          opts.onInstallHandoff?.();
          autoUpdater.quitAndInstall(false, true);
        } catch (err) {
          // quitAndInstall threw synchronously (or the handoff failed before
          // it): nothing is installing after all, so the in-flight marker
          // must not survive to mislead the next launch. Rethrow into the
          // catch below (install-stage failure path).
          if (markerWritten) opts.installMarkerStore?.clear();
          throw err;
        }
      } else {
        autoUpdater.quitAndInstall(false, true);
      }
    }).catch((err: unknown) => {
      // Either the stop rejected (nothing installs; backend still up) or the
      // stop succeeded and the install dispatch threw (e.g. bundle swap or
      // relaunch failed). Put the card back to ready either way, but record
      // which stage failed so the note and the log tell the truth.
      installing = false;
      installDispatched = false;
      // The pending flag goes with it. It was set when the gate blocked the
      // card, and it means "an install is waiting for the backend to stop".
      // Nothing is waiting now that the attempt failed, so leaving it set
      // would answer every later check "busy" until the app restarts.
      pendingInstall = false;
      installStopFailed = !stopCompleted;
      installDispatchFailed = stopCompleted;
      log(stopCompleted
        ? `update install aborted (install stage failed after backend stopped): ${String(err)}`
        : `update install aborted (backend stop failed): ${String(err)}`);
      setPhase("ready");
    });
  };

  /** [W41] The one action the card's button drives, branched on phase.
   *  "available" | "failed" → start the transfer; "ready" → gate + install.
   *  Design D7: the button on a failed card is 「重试」, and it does exactly
   *  what 「开始更新」 does — the same call, from the same place. The phase
   *  only decides what the card says while it offers it. */
  const runCardAction = (): void => {
    if (phase === "available" || phase === "failed") {
      if (downloadInFlight) return;
      // Issue #2610 (A): the stale-marker hint on the available card belongs
      // to the previous attempt; the user is acting on it now.
      if (installAborted) { installAborted = false; pushCard(); }
      downloadInFlight = true;
      setPhase("downloading");
      autoUpdater.downloadUpdate().catch(err => {
        downloadInFlight = false;
        log(`update download failed: ${String(err)}`);
        // Say so on the card rather than putting it back the way it was
        // (design D7): the offer is still one click away, and the user can
        // see that the last click did not work.
        setPhase("failed");
      });
      return;
    }
    if (phase === "ready") {
      // A previous failed stop / aborted install left a note on the card;
      // the user is trying again, so the stale note goes the moment the
      // click lands.
      if (installStopFailed || installDispatchFailed || installAborted) {
        installStopFailed = false; installDispatchFailed = false; installAborted = false; pushCard();
      }
      const facts = opts.stackFacts();
      const verdict = drainGateVerdict(stackStateFrom(facts.hasHandle, facts.stopInFlight));
      if (!verdict.ok) {
        log(`update ready but drain gate blocked: ${verdict.reason}`);
        pendingInstall = true;
        opts.onDrainBlocked?.(verdict.reason);
        return;
      }
      log("update: user clicked install — stopping the backend, then installing");
      stopStackThenInstall();
      return;
    }
    // idle / downloading: the button is inert; ignore stray clicks.
  };
  opts.registerCardAction?.(runCardAction);

  // [W41] Closing the card drops the current offer: the version is
  // remembered as dismissed so the next 6h check does not resurrect it.
  // Design D2 place 1: this now answers a DOWNLOADED card too. It used to
  // answer only "available", so the × on a ready card did nothing at all.
  // Closing a ready card keeps the installer electron-updater cached — the
  // record is "do not show this version unprompted", not "throw it away".
  opts.registerCardDismiss?.(() => {
    if (installing) return;
    // A failed card closes like an available one (design D7): the version is
    // remembered as dismissed, and nothing downloads until it is offered again.
    if ((phase === "available" || phase === "failed" || phase === "ready") && offeredVersion) {
      const downloaded = phase === "ready";
      dismissedVersions.add(offeredVersion);
      rememberDismissed(dismissedVersions);
      log(downloaded
        ? `update ${offeredVersion}: downloaded card dismissed — the installer is kept; the periodic check skips this version, a manual check offers it again`
        : `update ${offeredVersion}: card dismissed — the periodic check skips this version; a manual check offers it again`);
      offeredVersion = "";
      installStopFailed = false;
      installDispatchFailed = false;
      installAborted = false;
      setPhase("idle");
    }
  });

  // [W41] Repaint on demand: a locale switch re-renders the visible card
  // with the new copy (the model carries the strings, so a repaint is just
  // a new model — no renderer-side dictionary).
  opts.registerCardRepaint?.(() => {
    if (phase === "idle") return;
    pushCard();
  });

  // F8: the drain-blocked dialog's "stop and install" lands here — a
  // pending install exists (the gate blocked it), so rerun the same
  // stopStack → visible install sequence. Guarded: with nothing pending
  // this is a no-op (a stale dialog click must not install anything).
  opts.registerDrainRetry?.(() => {
    if (!pendingInstall) return;
    log("update: drain retry — stopping the backend, then installing");
    stopStackThenInstall();
  });

  // F15: the "not now" branch of the drain-blocked dialog. Dropping the
  // pending install is what lets runCheck stop short-circuiting — the next
  // 6h check re-finds the update and re-offers it. Without this, a single
  // "暂不安装" click froze update checks for the whole session.
  opts.registerDrainDismiss?.(() => {
    if (!pendingInstall) return;
    log("update: user dismissed the drain-blocked dialog — periodic checks resume");
    pendingInstall = false;
    opts.onDrainDismissed?.();
  });

  // [W45] Narration for a manual check. `narrating` is what makes the same
  // instrumented HTTP layer silent during the periodic probe: the hook is
  // installed once at setup (re-wrapping a method on every click would stack
  // wrappers and multiply callbacks), and the flag decides whether its
  // observations are reported.
  let narrating = false;
  let lastStep: CheckStep | null = null;
  /** A check only moves forward, so a step never regresses on screen.
   *
   *  Real feeds do not arrive in a tidy order: a redirect chain, a retried
   *  request, or a provider that warms a second host can produce a request
   *  belonging to an earlier phase AFTER a later one. Showing that literally
   *  makes the line go "reading latest.yml" → "connecting…", which a reader
   *  interprets as a retry or a failure — the exact opposite of the calm
   *  "it is working through the steps" the narration exists to convey. So an
   *  earlier step is dropped rather than displayed; the placeholder only ever
   *  appears before the first real request for the same reason. */
  const stepOrder: Record<CheckStep, number> = {
    waiting: 0, "resolve-release": 1, "fetch-manifest": 2, "fetch-artifact": 3,
  };
  const narrate = (step: CheckStep): void => {
    if (!narrating || step === lastStep) return;
    if (lastStep !== null && stepOrder[step] < stepOrder[lastStep]) return;
    lastStep = step;
    opts.onCheckProgress?.(step);
  };

  // Instrument the one place every provider request passes through. The URL
  // is read off `options` rather than assumed: electron-updater's GitHub and
  // generic providers both hand {protocol, hostname, path} to createRequest,
  // but a custom provider could pass `href`/`url`, so all three are checked.
  // Anything unparseable is left alone — a thrown error here would break the
  // update path itself, which is far worse than a missing progress line.
  const executor = autoUpdater.httpExecutor;
  if (executor && typeof executor.createRequest === "function") {
    const original = executor.createRequest.bind(executor);
    executor.createRequest = (options: unknown, callback: (...args: unknown[]) => void) => {
      try {
        const o = (options ?? {}) as {
          href?: unknown; url?: unknown; protocol?: unknown; hostname?: unknown; path?: unknown;
        };
        const absolute = typeof o.href === "string" ? o.href : typeof o.url === "string" ? o.url : null;
        const url = absolute ?? `${typeof o.protocol === "string" ? o.protocol : ""}//`
          + `${typeof o.hostname === "string" ? o.hostname : ""}${typeof o.path === "string" ? o.path : ""}`;
        narrate(checkStepForUrl(url));
      } catch { /* narration must never break the request */ }
      return original(options, callback);
    };
  }
  // Option A's release.yaml updater has no HTTP executor to instrument; it
  // calls this callback instead. Only manual checks narrate (narrate()
  // ignores everything while `narrating` is false).
  autoUpdater.onCheckStep = (step: CheckStep) => narrate(step);

  const runCheck = (): void => {
    hasCheckedAlready = true;
    // F4: an install in flight (stop running / quitAndInstall dispatched) is
    // busy too — a check started then can only race the install it overlaps.
    if (downloadInFlight || pendingInstall || installing) { scheduleNext(); return; }
    // Wrapped for the same reason as the manual check below: a
    // checkForUpdates() that throws before returning a promise must still
    // count as a failed check, not as an exception out of a timer callback.
    void Promise.resolve().then(() => autoUpdater.checkForUpdates()).catch(err => {
      // A failed check is normal offline behaviour — log, never nag.
      log(`update check failed: ${String(err)}`);
    });
    scheduleNext();
  };

  // [W42] Manual check, driven by the settings page's「检查更新」button.
  //
  // Three deliberate differences from runCheck:
  //  - It does NOT touch the periodic schedule. Resetting the 6h timer on a
  //    click would let a user who pokes the button repeatedly starve the
  //    automatic path; the two are independent triggers of the same probe.
  //  - It ignores `dismissedVersions`. A dismiss is "not now" for the card,
  //    not "never ask again" — a user who then asks explicitly should see
  //    the answer, otherwise the button looks broken.
  //  - It reports back, because a button needs an outcome. The periodic path
  //    stays silent by design (F11: never nag); this one answers the click
  //    with the current version or the failure, and the card still appears
  //    through update-available exactly as before.
  //
  // It still refuses to start a SECOND transfer or to drop a pending
  // install: those are real states, not scheduling opinions.
  const runManualCheck = (): void => {
    if (downloadInFlight || pendingInstall || installing) {
      log("update: manual check ignored — a transfer, a pending install or an install is in flight");
      opts.onCheckResult?.({ kind: "busy" });
      return;
    }
    log(`update: manual check requested (current ${app.getVersion()})`);
    hasCheckedAlready = true;
    // Clear the dismissals so this explicit ask can surface the offer again.
    dismissedVersions.clear();
    rememberDismissed(dismissedVersions);
    // Start narrating from the first request, not from the click: a step
    // emitted before any request went out would be a claim, not an
    // observation. `waiting` covers the gap until the first URL arrives.
    narrating = true;
    lastStep = null;
    narrate("waiting");
    // The call sits inside the chain rather than in front of it. As written
    // before, a checkForUpdates() that threw before returning a promise left
    // no promise to catch, so the click threw and `narrating` stayed true —
    // after which every background probe narrated itself into a place nobody
    // is looking. Wrapping the call turns both outcomes into a rejection.
    void Promise.resolve().then(() => autoUpdater.checkForUpdates()).then((result) => {
      narrating = false;
      // electron-updater resolves with UpdateCheckResult|null. A null means
      // the updater is inactive (isUpdaterActive() returned false: not a
      // packaged build), which is a different thing from "no update".
      if (result == null) {
        opts.onCheckResult?.({ kind: "error", reason: "inactive" });
        return;
      }
      // The resolution carries the verdict — doCheckForUpdates() emits
      // update-available/update-not-available BEFORE it resolves, so the card
      // is already handled by its own listener. What the button must report
      // is which of the two happened; the old code reported "checked" for
      // both, which told a user with an available update nothing.
      const verdict = result as { isUpdateAvailable?: unknown; updateInfo?: { version?: unknown } };
      const version = typeof verdict.updateInfo?.version === "string" ? verdict.updateInfo.version : "";
      if (verdict.isUpdateAvailable === true && version !== "") {
        opts.onCheckResult?.({ kind: "available", version });
        return;
      }
      opts.onCheckResult?.({ kind: "up-to-date", current: app.getVersion() });
    }).catch((err: unknown) => {
      narrating = false;
      // The reason, not the raw error: main.ts stores this and the settings
      // page turns it into a sentence that tells the user what to do. The
      // error text itself stays in the log, where it helps a bug report.
      log(`update: manual check failed: ${String(err)}`);
      opts.onCheckResult?.({ kind: "error", reason: classifyCheckFailure(err), detail: String(err) });
    });
  };
  opts.registerCheckNow?.(runManualCheck);

  // Option A: 正式版/开发版 chosen in 关于. Persist first, then drop any
  // offer that belonged to the previous channel and run one check against
  // the new manifest view. While a download/install is in flight the switch
  // is refused rather than mixing two channels' bytes.
  const channelStore = opts.channelStore;
  opts.registerChannelSetter?.((channel) => {
    const current = channelStore?.read() ?? DEFAULT_UPDATE_CHANNEL;
    if (downloadInFlight || pendingInstall || installing) {
      log("update: channel switch ignored — a transfer or a pending install is in flight");
      return { ok: false, channel: current, reason: "busy" as const };
    }
    channelStore?.write(channel);
    if (phase !== "idle") {
      offeredVersion = "";
      setPhase("idle");
    }
    dismissedVersions.clear();
    rememberDismissed(dismissedVersions);
    log(`update: channel switched to ${channel}`);
    runManualCheck();
    return { ok: true, channel };
  });

  autoUpdater.on("update-available", (info: unknown) => {
    const version = (info as { version?: string } | undefined)?.version ?? null;
    if (!version) return;
    if (!shouldPromptForUpdate(app.getVersion(), version)) return;
    // The user closed this exact version earlier this session.
    if (dismissedVersions.has(version)) return;
    // Already offering / transferring / holding this one — do not restart.
    // A failed download keeps its card too: a periodic check that finds the
    // same version must not wipe the failure off it (design D7).
    if (offeredVersion === version && phase !== "idle") return;
    log(`update ${version}: available — card shown, no download until the user clicks`);
    offeredVersion = version;
    // F2 (review): a new offer starts a fresh card. The stop-failure note
    // belonged to the previous version (never to this one — stopStack has not
    // been tried for it yet), so it must not carry over to its ready card.
    installStopFailed = false;
    installDispatchFailed = false;
    // Issue #2610: a stale-marker note from the early startup gate belongs to
    // the version it was recorded for. On the first offer after startup the
    // card is idle — keep the note so the offered card can show it. Only a new
    // offer replacing a card already on screen (a different version) drops it.
    if (phase !== "idle") installAborted = false;
    setPhase("available");
  });

  autoUpdater.on("update-not-available", () => {
    // Quiet: nothing to offer means nothing on screen (F11 spirit).
  });

  // [W41] Byte-level progress for the card's "Downloading 42%" title.
  autoUpdater.on("download-progress", (progress: unknown) => {
    const p = progress as { percent?: number } | undefined;
    if (phase !== "downloading") return;
    downloadProgress = typeof p?.percent === "number" ? p.percent : null;
    pushCard();
  });

  // F14: the real electron-updater event is "update-downloaded" (exports
  // .UPDATE_DOWNLOADED in electron-updater/out/types.js). "download-complete"
  // is NOT an UpdaterEvents member — the handler never ran in production,
  // which is exactly the kind of thing a fake updater cannot catch (its
  // fire() takes any string), so the name is now pinned by the test that
  // asserts the exact UpdaterEvents set.
  autoUpdater.on("update-downloaded", () => {
    downloadInFlight = false;
    if (offeredVersion) dismissedVersions.delete(offeredVersion);
    log("update downloaded: card switched to install-ready (install waits for the click)");
    setPhase("ready");
  });

  autoUpdater.on("error", (err: unknown) => {
    log(`updater error: ${String(err)}`);
    // macOS: electron-updater's MacUpdater hands the staged zip to Squirrel,
    // which reports a staging / verification failure only through this
    // `error` event — quitAndInstall() returns normally. Without resetting
    // `installing` here the card stays on "Installing…" forever and every
    // later click returns at the guard in stopStackThenInstall. The app has
    // not quit, the backend is still up, so the downloaded update is still on
    // disk: offer 「重启并安装」 again.
    //
    // F4: only once quitAndInstall has actually been dispatched. Before that
    // the card is still waiting for the backend stop, and an error arriving in
    // that window (an older check failing offline, a feed hiccup) is not an
    // install failure — resetting there would let a second click start a
    // second stop/install while the first stop is still running.
    if (installing && installDispatched) {
      installing = false;
      installDispatched = false;
      pendingInstall = false;
      // Issue #2610 (F1): the app is still running with a fresh in-flight
      // marker on disk. Without clearing it, the next launch within the TTL
      // would classify it as `installing`, post the handoff notice and exit
      // early — a boot loop for an install that already failed.
      if (isMac) opts.installMarkerStore?.clear();
      installDispatchFailed = true;
      log(`update install failed: ${String(err)}`);
      setPhase("ready");
    }
  });

  app.on("will-quit", () => {
    if (checkTimer !== null) clearTimeoutImpl(checkTimer);
  });

  // Startup check delayed well past the cold start (bandwidth contention with
  // the backend's first-boot provisioning would be user-visible, and a probe
  // landing inside that window measured no better than one landing after it).
  scheduleNext();
  log(`auto-update armed (first check in ${Math.round(policy.firstDelayMs / 60_000)}min, then every ${Math.round(policy.intervalMs / 3_600_000)}h; card-driven, nothing downloads or installs on its own)`);
}
