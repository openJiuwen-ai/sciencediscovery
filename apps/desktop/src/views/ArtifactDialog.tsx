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

/**
 * The artifact behind a citation chip, shown the way the previous client showed it:
 * a dialog in the middle of the window with the version picker and the download
 * in its header, and 预览 / 溯源 as its two tabs.
 *
 * 预览 draws the document with the same renderer the right panel uses, so a
 * CSV is a table, a report is Markdown with its own chips, and a structure is
 * the viewer. 溯源 is the version's own record — the files it was derived
 * from, the code that ran, the execution log and the managed environment —
 * copied from the old UI's provenance tab. Two things are deliberately absent:
 * 把这个做得更好 (the evolve wizard) and 在科学记忆中查看该产物 (the memory
 * graph), neither of which this window has somewhere to open.
 */

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";

import type { ApiClient } from "../api/client.js";
import { listArtifactReviews, listReviewerAuditTasks, requestReview } from "../api/reviewer.js";
import {
  listSessions,
  readArtifactProvenance,
  readArtifactRecord,
  type DocumentBytes,
} from "../api/sessions.js";
import type {
  ArtifactCodeProvenance,
  ArtifactReviewRun,
  ArtifactVersionProvenance,
  ComposerReference,
  ReviewerAuditTask,
  ScientificArtifactVersion,
  Session,
  SessionArtifactOutput,
} from "../api/types.js";
import { artifactName } from "../app/artifact-labels.js";
import { readCachedDocument } from "../app/document-cache.js";
import { documentPayload } from "../app/document-payload.js";
import { documentKind } from "../app/preview-kind.js";
import { captureReadingAnchor, restoreReadingAnchor, type ReadingAnchor } from "../app/reading-anchor.js";
import type { PreviewSlot } from "../app/preview-tabs.js";
import { formatStamp, TEXT } from "../text.js";
import { useDialogFocusTrap } from "./use-dialog-focus-trap.js";
import { useTopmostKeys } from "./use-dialog-escape.js";
import { useRestoreFocus } from "./use-restore-focus.js";
import { DocumentPreview } from "./DocumentPreview.js";
import { FullscreenIcon } from "./FullscreenIcon.js";
import { ReaderFontControls, readerFontStyle, useReaderFont } from "./ReaderFontControls.js";
import { ReviewArtifactBody } from "./reviewer/ReviewCard.js";

interface Props {
  /** Where the focus goes when what opened this is gone. */
  restoreFocus?: () => HTMLElement | null | undefined;
  client: ApiClient;
  onClose: () => void;
  /**
   * A 上游文件 row opens its artifact in the right panel instead of switching
   * this dialog: the provenance stays in front of the reader while the file
   * itself opens beside it. Without a panel to open (the demo page), the row
   * falls back to switching the dialog.
   */
  onOpenArtifact?: (output: SessionArtifactOutput) => void;
  /** A chip inside the opened document — a report cites its own evidence —
   *  opens the same surfaces a chip in the transcript does. */
  onReferenceClick?: (reference: ComposerReference) => void;
  /**
   * Width of the right panel, when it is open. The scrim stops at the panel
   * and the dialog centres in what is left, so the two never cover each
   * other.
   */
  panelOffset?: number;
  /** The citation the reader pressed: the artifact id, and the version the
   *  report cited when it named one. */
  reference: ComposerReference;
  /** The report's Session, used when the reference does not name one. */
  sessionId?: string;
}

/** Which Artifact the dialog is showing. A dependency row in 溯源 switches it
 *  in place, the way the old UI's `← derived from` links did. */
interface Target {
  id: string;
  version?: number;
}

type ArtifactState =
  | { status: "loading" }
  | { message: string; status: "error" }
  | { output: SessionArtifactOutput; status: "ready"; versions: ScientificArtifactVersion[] };

type PreviewState =
  | { status: "loading" }
  | { message: string; status: "error" }
  | { document: DocumentBytes; name: string; slot: PreviewSlot; status: "ready" };

type ProvenanceState =
  | { status: "loading" }
  | { message: string; status: "error" }
  | { provenance: ArtifactVersionProvenance; status: "ready" };

type ReviewState =
  | { status: "loading" }
  | { message: string; status: "error" }
  | { reviews: ArtifactReviewRun[]; status: "ready" };

const VERSION_SOURCE_MAX_CHARACTERS = 18;

/** A Session title long enough to identify itself and short enough for a
 *  `<select>` option, as the old UI's version picker did. */
function truncateSource(title: string): string {
  const characters = Array.from(title);
  if (characters.length <= VERSION_SOURCE_MAX_CHARACTERS) return title;
  return `${characters.slice(0, VERSION_SOURCE_MAX_CHARACTERS - 1).join("")}…`;
}

/** The version's own bytes, downloaded under the artifact's name — the old
 *  UI's 下载当前版本. */
function downloadDocument(name: string, bytes: DocumentBytes): void {
  if (typeof document === "undefined") return;
  const url = URL.createObjectURL(
    new Blob([bytes.bytes as BlobPart], { type: bytes.mediaType || "application/octet-stream" }),
  );
  const anchor = document.createElement("a");
  anchor.download = name;
  anchor.href = url;
  anchor.style.display = "none";
  document.body.append(anchor);
  anchor.click();
  // Chromium/Electron consumes blob URLs asynchronously after the click.
  // Revoking in the same task can cancel the download before it starts.
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
    anchor.remove();
  }, 60_000);
}

export function ArtifactDialog({
  restoreFocus,
  client,
  onClose,
  onOpenArtifact,
  onReferenceClick,
  panelOffset = 0,
  reference,
  sessionId,
}: Props) {
  const target = reference.sessionId ?? sessionId;
  const [current, setCurrent] = useState<Target>({ id: reference.id, version: reference.version });
  const [state, setState] = useState<ArtifactState>({ status: "loading" });
  const [versionId, setVersionId] = useState<string>();
  const [sessions, setSessions] = useState<Session[]>();
  const [mode, setMode] = useState<"preview" | "provenance" | "review">("preview");
  const [preview, setPreview] = useState<PreviewState>({ status: "loading" });
  const [provenance, setProvenance] = useState<ProvenanceState>({ status: "loading" });
  /** Every review of this session; the tab filters to the version on screen. */
  const [reviews, setReviews] = useState<ReviewState>({ status: "loading" });
  /** The durable queue, read with the reviews: it is the only place a
   *  checkpoint message id can be found from a review's `toolCallId`, which is
   *  what a re-run has to name. */
  const [reviewTasks, setReviewTasks] = useState<ReviewerAuditTask[]>([]);
  /** The review whose re-run is being requested, while the request is in flight. */
  /** What the last re-run attempt had to say. */
  const [reviewNote, setReviewNote] = useState<string>();
  /** The checkpoint this tab asked to re-review, until its task leaves the queue. */
  const [reviewQueued, setReviewQueued] = useState<string>();
  const [expanded, setExpanded] = useState(false);
  /** Whether the preview is stretched over the window. Escape leaves this mode
   *  before it closes the dialog, and the reader's place is kept by content. */
  const [fullscreen, setFullscreen] = useState(false);
  /** The reader's type size, shared with the right panel through the store. */
  const [readerFont, setReaderFont] = useReaderFont(fullscreen);
  const [attempt, setAttempt] = useState(0);
  /** The scrolling body. Each tab is a page of its own, so 溯源 opens at its
   *  first line even when the reader had read the preview a few screens down;
   *  picking another version likewise starts that version at the top. The body
   *  keeps its scroll offset across a content swap, which is what put the
   *  provenance record halfway down its own page. */
  const bodyRef = useRef<HTMLDivElement>(null);
  // Tab stays inside the document while it is open (#1745).
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (bodyRef.current !== null) bodyRef.current.scrollTop = 0;
  }, [mode, versionId]);
  /** The reader's place when the mode starts or ends; the body is wrapped
   *  again at the other width, so the same offset would name another place. */
  const anchor = useRef<ReadingAnchor<Element> | undefined>(undefined);
  const toggleFullscreen = (): void => {
    anchor.current = bodyRef.current === null ? undefined : captureReadingAnchor(bodyRef.current);
    setFullscreen((value) => !value);
  };
  /** Re-reads the version's record without touching the selection. */
  const [provenanceAttempt, setProvenanceAttempt] = useState(0);
  /** Re-reads the version's bytes without touching the selection. */
  const [previewAttempt, setPreviewAttempt] = useState(0);

  // A structure's full-screen view sits above the dialog and is the first
  // thing Escape should leave; the viewer handles it, so the dialog stands
  // back until the document is back to its box. The card a citation opens over
  // this dialog is above it too, and takes the key first for the same reason:
// the reader goes back one surface at a time. Inside the dialog the reading
  // mode is one layer: the first Escape leaves it, the second closes the
  // dialog, and the shortcut toggles it only on the preview tab.
  useTopmostKeys(
    {
      onEscape: fullscreen ? toggleFullscreen : onClose,
      onShortcut: mode === "preview" ? toggleFullscreen : undefined,
    },
    !expanded,
  );
  useRestoreFocus(restoreFocus);
  useDialogFocusTrap(panel, { initial: "panel" });

  // The reading mode belongs to 预览: the other tabs draw pages of their own,
  // and the header control that leaves the mode is only there on the preview.
  useEffect(() => {
    if (mode !== "preview" && fullscreen) setFullscreen(false);
  }, [fullscreen, mode]);

  // The body has its new width by now, so the reader's place is put back
  // before anything is painted.
  useLayoutEffect(() => {
    if (bodyRef.current !== null) restoreReadingAnchor(bodyRef.current, anchor.current);
    anchor.current = undefined;
  }, [fullscreen]);

  // The artifact and every version it has. A citation may pin a version
  // number (the one the report cited); that pin wins over the newest version
  // below when the catalog lists it, so an `[artifact1]`@v1 chip opens v1
  // rather than the drifted latest. A pinned version the catalog does not list
  // stays missing rather than silently showing another version.
  //
  // The id is resolved from the Session's artifact directory, not from
  // `artifact-outputs`: an uploaded file is an Artifact with no turn, so the
  // turn-attributed list never held it and every chip for it read as missing.
  useEffect(() => {
    let alive = true;
    setState({ status: "loading" });
    const read = async (): Promise<ArtifactState> => {
      if (target === undefined) return { message: TEXT.memory.artifactMissing, status: "error" };
      const record = await readArtifactRecord(client, target, current.id);
      if (record === undefined) return { message: TEXT.memory.artifactMissing, status: "error" };
      const newest = record.versions.at(-1);
      if (newest === undefined) return { message: TEXT.memory.artifactMissing, status: "error" };
      return {
        output: { artifact: record.artifact, version: newest },
        status: "ready",
        versions: record.versions,
      };
    };
    void read().then(
      (next) => {
        if (!alive) return;
        setState(next);
        if (next.status !== "ready") return;
        const pinned = current.version === undefined
          ? undefined
          : next.versions.find((version) => version.version === current.version);
        if (current.version !== undefined && pinned === undefined) {
          setVersionId(undefined);
          setPreview({ status: "loading" });
          setProvenance({ status: "loading" });
          return;
        }
        const chosen = pinned ?? next.versions.at(-1);
        setVersionId(chosen?.id);
        // The version's bytes are their own request, and the effect that reads
        // them only runs after this commit. Starting that read here — the same
        // read it will ask for, which the cache hands back rather than
        // repeating — overlaps the bytes with the render instead of queueing
        // them behind it. A failure is not swallowed: the effect retries and
        // shows it, because nothing is cached on a failed read.
        if (chosen !== undefined && target !== undefined) {
          void readCachedDocument(client, chosen.sessionId || target, chosen.id).catch(() => {});
        }
      },
      (failure: unknown) => {
        if (alive) {
          setState({
            message: failure instanceof Error ? failure.message : TEXT.memory.openArtifactFailed,
            status: "error",
          });
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [attempt, client, current.id, current.version, target]);

  // The Session titles a version can come from, for the header's source line
  // and the picker's option text.
  const projectId = state.status === "ready" ? state.output.artifact.projectId : undefined;
  useEffect(() => {
    if (projectId === undefined) return;
    let alive = true;
    setSessions(undefined);
    void listSessions(client, projectId, "all")
      .then((items) => {
        if (alive) setSessions(items);
      })
      .catch(() => {
        if (alive) setSessions([]);
      });
    return () => {
      alive = false;
    };
  }, [client, projectId]);

  // The chosen version's bytes and provenance, in parallel: the provenance tab
  // is one press away, and the old UI read both as soon as the version opened.
  // Each read has its own retry so retrying one does not reload the other.
  useEffect(() => {
    if (state.status !== "ready" || versionId === undefined) return;
    const version = state.versions.find((candidate) => candidate.id === versionId);
    if (version === undefined) return;
    let alive = true;
    setPreview({ status: "loading" });
    const readSession = version.sessionId || target || "";
    const name = artifactName(state.output);
    const path = version.sourcePath ?? "";
    void readCachedDocument(client, readSession, version.id).then(
      (document) => {
        if (!alive) return;
        setPreview({
          document,
          name,
          slot: {
            artifactId: state.output.artifact.id,
            home: false,
            id: `artifact:${version.id}`,
            label: name,
            loading: false,
            path,
            references: version.references,
            sessionId: version.sessionId || target,
            source: "artifact",
            versionId: version.id,
            ...documentPayload(document.bytes, path === "" ? name : path, document.mediaType),
          },
          status: "ready",
        });
      },
      (failure: unknown) => {
        if (alive) {
          setPreview({
            message: failure instanceof Error ? failure.message : TEXT.memory.openArtifactFailed,
            status: "error",
          });
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [client, previewAttempt, state, target, versionId]);

  useEffect(() => {
    if (state.status !== "ready" || versionId === undefined) return;
    const version = state.versions.find((candidate) => candidate.id === versionId);
    if (version === undefined) return;
    let alive = true;
    setProvenance({ status: "loading" });
    const readSession = version.sessionId || target || "";
    void readArtifactProvenance(client, readSession, version.id).then(
      (record) => {
        if (alive) setProvenance({ provenance: record, status: "ready" });
      },
      (failure: unknown) => {
        if (alive) {
          setProvenance({
            message: failure instanceof Error ? failure.message : TEXT.memory.provenance.error,
            status: "error",
          });
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [client, provenanceAttempt, state, target, versionId]);

  const output = state.status === "ready" ? state.output : undefined;
  const artifact = output?.artifact;
  const versions = state.status === "ready" ? state.versions : [];
  const version = versions.find((candidate) => candidate.id === versionId);
  const missingVersion = state.status === "ready"
    && current.version !== undefined
    && version === undefined
    ? current.version
    : undefined;

  // Reviews belong to the Session that produced the version, which is where
  // the artifact came from even when a citation opens a dependency.
  const reviewSession = version?.sessionId || target;
  const [reviewAttempt, setReviewAttempt] = useState(0);
  useEffect(() => {
    if (reviewSession === undefined) return;
    let alive = true;
    setReviews({ status: "loading" });
    void Promise.allSettled([
      listArtifactReviews(client, reviewSession),
      listReviewerAuditTasks(client, reviewSession),
    ]).then(([listed, tasks]) => {
      if (!alive) return;
      if (tasks.status === "fulfilled") setReviewTasks(tasks.value);
      if (listed.status === "fulfilled") {
        setReviews({ reviews: listed.value, status: "ready" });
      } else {
        setReviews({
          message: listed.reason instanceof Error ? listed.reason.message : TEXT.reviewer.noReviews,
          status: "error",
        });
      }
    });
    return () => {
      alive = false;
    };
  }, [client, reviewAttempt, reviewSession]);

  // A re-run asked for from this tab lands through the queue, like every other
  // review, and nothing pushes it at the dialog. While the queue still owes
  // that checkpoint a review, read both again; the moment it is done the new
  // verdict is already in the reviews this same read returns.
  useEffect(() => {
    if (reviewQueued === undefined || reviewSession === undefined) return;
    let alive = true;
    const timer = window.setInterval(() => {
      void Promise.allSettled([
        listArtifactReviews(client, reviewSession),
        listReviewerAuditTasks(client, reviewSession),
      ]).then(([listed, tasks]) => {
        if (!alive) return;
        if (listed.status === "fulfilled") setReviews({ reviews: listed.value, status: "ready" });
        if (tasks.status === "fulfilled") {
          setReviewTasks(tasks.value);
          const outstanding = tasks.value.some((task) => task.toolCallId === reviewQueued
            && (task.status === "queued" || task.status === "running"));
          if (!outstanding) {
            setReviewQueued(undefined);
            window.clearInterval(timer);
          }
        }
      });
    }, 6000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [client, reviewQueued, reviewSession]);

  /** Ask for the session's artifacts to be reviewed again.
   *
   *  The route takes the id of the checkpoint message it appends, and a re-run
   *  cannot reuse the checkpoint it was pressed on: the store refuses an
   *  existing id whose tool call id differs from the manual one. So this mints
   *  a new id, and the poll follows the task that names it. */
  const rerunReview = async () => {
    if (reviewSession === undefined) {
      setReviewNote(TEXT.reviewer.noCheckpoint);
      return;
    }
    setReviewNote(undefined);
    try {
      const { task } = await requestReview(client, reviewSession, crypto.randomUUID());
      setReviewNote(TEXT.reviewer.rerunQueued);
      setReviewQueued(task.toolCallId);
    } catch (failure) {
      setReviewNote(failure instanceof Error ? failure.message : TEXT.errors.generic);
    }
  };

  const title = output === undefined ? reference.label || reference.id : artifactName(output);
  const showVersionSources = new Set(versions.map((candidate) => candidate.sessionId)).size > 1;
  /** The kinds the type-size control acts on, as the panel decides it. */
  const previewKind = preview.status === "ready" ? documentKind(preview.name, preview.slot.mediaType) : undefined;
  const textual = previewKind === "markdown" || previewKind === "prose";

  const versionOption = (candidate: ScientificArtifactVersion): string => {
    const when = formatStamp(candidate.createdAt);
    if (!showVersionSources || sessions === undefined) return `v${candidate.version} · ${when}`;
    const title = sessions.find((session) => session.id === candidate.sessionId)?.title
      ?? TEXT.memory.artifactDialog.deletedSession;
    return `v${candidate.version} · ${TEXT.memory.artifactDialog.versionSource(truncateSource(title))} · ${when}`;
  };

  const sourceLine = version === undefined || sessions === undefined
    ? undefined
    : TEXT.memory.artifactDialog.updatedInSession(
      sessions.find((session) => session.id === version.sessionId)?.title
        ?? TEXT.memory.artifactDialog.deletedSession,
    );

  const download = () => {
    if (version === undefined || preview.status !== "ready") return;
    downloadDocument(preview.name, preview.document);
  };

  // The frame is drawn from the press, not from the bytes: the title and the
  // tabs are already known, and a dialog that stays invisible for two round
  // trips reads as a press that did nothing. The body holds a placeholder
  // line and reserves a document's worth of height while it waits, so the
  // dialog does not open as a strip and grow into a page (which is why the
  // old UI waited for the content instead).
  const bodyLoading = state.status === "loading"
    || (missingVersion === undefined && (
      (state.status === "ready" && mode === "preview" && preview.status === "loading")
      || (state.status === "ready" && mode === "review" && reviews.status === "loading")
    ));

  const split = panelOffset > 0;
  const dialog = (
    <div
      className={`modal-backdrop artifact-backdrop${split ? " is-split" : ""}${fullscreen ? " is-fullscreen" : ""}`}
      onPointerDown={onClose}
      style={split
        ? ({ "--artifact-panel-offset": `${panelOffset}px` } as CSSProperties)
        : undefined}
    >
      <section
        aria-label={title}
        aria-modal="true"
        className={`artifact-dialog${split ? " is-split" : ""}${bodyLoading ? " is-loading" : ""}${fullscreen ? " is-fullscreen" : ""}`}
        onPointerDown={(event) => event.stopPropagation()}
        ref={panel}
        role="dialog"
        tabIndex={-1}
      >
        <header className="artifact-dialog-head">
          <div className="artifact-dialog-title">
            <div className="artifact-dialog-eyebrow">
              <span className="memory-kind-chip is-artifact">{artifact?.kind ?? "artifact"}</span>
              {missingVersion !== undefined ? (
                <span className="artifact-dialog-version">{TEXT.memory.version(missingVersion)}</span>
              ) : version !== undefined && version.version > 1 ? (
                <span className="artifact-dialog-version">
                  {TEXT.memory.artifactDialog.versionOf(version.version, versions.length)}
                </span>
              ) : null}
            </div>
            <h2>{title}</h2>
            {sourceLine === undefined ? null : (
              <p className="artifact-dialog-source" title={version?.sessionId}>{sourceLine}</p>
            )}
          </div>
          <div className="artifact-dialog-controls">
            {versions.length === 0 ? null : (
              <label className="artifact-dialog-picker">
                <span>{TEXT.memory.artifactDialog.versionLabel}</span>
                <select
                  aria-label={TEXT.memory.artifactDialog.versionAria}
                  onChange={(event) => setVersionId(event.target.value)}
                  value={versionId ?? ""}
                >
                  {missingVersion === undefined ? null : (
                    <option disabled value="">{TEXT.memory.version(missingVersion)}</option>
                  )}
                  {versions.toReversed().map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>{versionOption(candidate)}</option>
                  ))}
                </select>
              </label>
            )}
            {/* The two controls the panel also has: the size group acts on
              prose only, and the full-screen control exists only where the
              preview has a document to stretch. */}
            {fullscreen && textual ? <ReaderFontControls onChange={setReaderFont} size={readerFont} /> : null}
            {mode === "preview" && missingVersion === undefined && preview.status === "ready" ? (
              <button
                aria-label={fullscreen ? TEXT.workspace.exitFullscreen : TEXT.workspace.fullscreen}
                aria-pressed={fullscreen}
                className="artifact-dialog-icon"
                onClick={toggleFullscreen}
                title={fullscreen ? TEXT.workspace.exitFullscreen : TEXT.workspace.fullscreen}
                type="button"
              >
                <FullscreenIcon fullscreen={fullscreen} />
              </button>
            ) : null}
            <button
              className="artifact-dialog-download"
              disabled={version === undefined || preview.status !== "ready"}
              onClick={download}
              type="button"
            >
              {TEXT.memory.artifactDialog.download}
            </button>
            <button aria-label={TEXT.dialog.close} className="modal-close" onClick={onClose} type="button">
              ×
            </button>
          </div>
        </header>

        <nav className="memory-tabs artifact-dialog-tabs">
          <button
            aria-pressed={mode === "preview"}
            className={mode === "preview" ? "is-active" : ""}
            onClick={() => setMode("preview")}
            type="button"
          >
            {TEXT.memory.artifactDialog.previewTab}
          </button>
          <button
            aria-pressed={mode === "provenance"}
            className={mode === "provenance" ? "is-active" : ""}
            onClick={() => setMode("provenance")}
            type="button"
          >
            {TEXT.memory.provenanceTab}
          </button>
          <button
            aria-pressed={mode === "review"}
            className={mode === "review" ? "is-active" : ""}
            onClick={() => setMode("review")}
            type="button"
          >
            {TEXT.reviewer.tab}
          </button>
        </nav>

        <div
          aria-busy={bodyLoading}
          className="doc-body artifact-dialog-body"
          ref={bodyRef}
          style={fullscreen && textual ? readerFontStyle(readerFont) : undefined}
        >
          {bodyLoading ? <p className="doc-note">{TEXT.memory.artifactDialog.loading}</p> : null}
          {state.status === "error" ? (
            <Failure message={state.message} onRetry={() => setAttempt((value) => value + 1)} />
          ) : null}
          {state.status === "ready" && missingVersion !== undefined ? (
            <div className="memory-state artifact-dialog-missing">
              <strong>{TEXT.memory.artifactDialog.missingVersion(missingVersion)}</strong>
            </div>
          ) : null}
          {state.status === "ready" && missingVersion === undefined && mode === "preview" ? (
            preview.status === "error" ? (
              <Failure
                message={preview.message}
                onRetry={() => setPreviewAttempt((value) => value + 1)}
              />
            )
              : preview.status === "ready" ? (
                <div className="artifact-canvas">
                  <DocumentPreview
                    expanded={expanded}
                    onExpand={setExpanded}
                    onReferenceClick={onReferenceClick}
                    slot={preview.slot}
                  />
                </div>
              ) : null
          ) : null}
          {state.status === "ready" && missingVersion === undefined && mode === "provenance" ? (
            // The old UI's loader for this tab was a plain sentence, not a
            // spinner, and provenance is the slower of the two reads.
            provenance.status === "loading"
              ? <p className="doc-note">{TEXT.memory.provenance.loading}</p>
              : provenance.status === "error" ? (
                <Failure
                  message={provenance.message}
                  onRetry={() => setProvenanceAttempt((value) => value + 1)}
                  title={TEXT.memory.provenance.error}
                />
              ) : (
                <ArtifactProvenanceView
                  onOpenDependency={(dependency) => {
                    if (dependency.artifact === undefined || dependency.version === undefined) return;
                    if (onOpenArtifact === undefined) {
                      // No panel to open (the demo page): keep the old
                      // behaviour of switching this dialog in place.
                      setCurrent({ id: dependency.artifact.id, version: dependency.version.version });
                      return;
                    }
                    onOpenArtifact({ artifact: dependency.artifact, version: dependency.version });
                  }}
                  provenance={provenance.provenance}
                />
              )
          ) : null}
          {state.status === "ready" && missingVersion === undefined && mode === "review" ? (
            reviews.status === "error" ? (
              <Failure
                message={reviews.message}
                onRetry={() => setReviewAttempt((value) => value + 1)}
                title={TEXT.reviewer.title}
              />
            ) : reviews.status === "ready" ? (
              (() => {
                // A review answers for one version; the tab shows the ones
                // that answered for the version on screen.
                const rows = reviews.reviews.filter((review) => review.artifactVersionId === versionId);
                if (rows.length === 0) return <p className="doc-note">{TEXT.reviewer.noReviews}</p>;
                return (
                  <div className="review-dialog">
                    {reviewNote === undefined ? null : <p className="doc-note">{reviewNote}</p>}
                    {rows.map((review) => (
                      <ReviewArtifactBody
                        key={review.id}
                        // Hidden only while this card's own request is in
                        // flight; a second click would queue the same work twice.
                        onRerun={reviewQueued === undefined ? () => void rerunReview() : undefined}
                        review={review}
                        showName={false}
                      />
                    ))}
                  </div>
                );
              })()
            ) : null
          ) : null}
        </div>
      </section>
    </div>
  );

  return typeof document === "undefined" || document.body === undefined
    ? dialog
    : createPortal(dialog, document.body);
}

function Failure({ message, onRetry, title = TEXT.memory.openArtifactFailed }: {
  message: string;
  onRetry?: () => void;
  title?: string;
}) {
  return (
    <div className="memory-state">
      <strong>{title}</strong>
      <p>{message}</p>
      {onRetry === undefined ? null : (
        <button className="secondary-button" onClick={onRetry} type="button">
          {TEXT.memory.provenance.retry}
        </button>
      )}
    </div>
  );
}

/* ── 溯源, as the old UI's provenance tab shows it ──────────────────────── */

function downloadScript(item: ArtifactCodeProvenance, version: number): void {
  if (typeof document === "undefined") return;
  const extension = item.language === "r" ? "R" : item.language === "shell" ? "sh" : "py";
  const url = URL.createObjectURL(new Blob([item.code], { type: "text/plain" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `artifact-v${version}-${item.runId}.${extension}`;
  anchor.style.display = "none";
  document.body.append(anchor);
  anchor.click();
  // Chromium/Electron consumes blob URLs asynchronously after the click.
  // Revoking in the same task can cancel the download before it starts.
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
    anchor.remove();
  }, 60_000);
}

const ENVIRONMENT_VALUE_PREVIEW = 160;

function ProcessEnvironment({ environment }: { environment: Record<string, string> | null }) {
  const text = TEXT.memory.artifactProvenance;
  if (environment === null) {
    return <p className="memory-trace-empty">{text.processEnvironmentUnavailable}</p>;
  }
  const entries = Object.entries(environment).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return (
    <details className="memory-process-environment">
      <summary>{text.processEnvironment(entries.length)}</summary>
      {entries.length === 0 ? <p className="memory-trace-empty">{text.processEnvironmentEmpty}</p> : (
        <dl>
          {entries.map(([key, value]) => (
            <div className="memory-process-environment-row" key={key}>
              <dt><code>{key}</code></dt>
              <dd>
                {value.length <= ENVIRONMENT_VALUE_PREVIEW ? <code>{value}</code> : (
                  <details>
                    <summary><code>{value.slice(0, ENVIRONMENT_VALUE_PREVIEW)}…</code></summary>
                    <pre>{value}</pre>
                  </details>
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </details>
  );
}

type ProvenanceDependency = ArtifactVersionProvenance["dependencies"][number];

function ArtifactProvenanceView({
  onOpenDependency,
  provenance,
}: {
  onOpenDependency: (dependency: ProvenanceDependency) => void;
  provenance: ArtifactVersionProvenance;
}) {
  const text = TEXT.memory.artifactProvenance;
  return (
    <div className="memory-artifact-provenance">
      {provenance.sourceSessionDeleted === true ? (
        <p className="memory-trace-empty">{text.sourceSessionDeleted}</p>
      ) : null}
      {/* An artifact that nothing was derived from says nothing here: a
          heading and a "none recorded" line were only ever a placeholder, and
          the old UI left the block out entirely. The code that wrote it and
          the run that executed it follow either way. */}
      {provenance.dependencies.length === 0 ? null : (
        <section className="memory-provenance-block is-dependencies">
          <h4>{text.dependencies}</h4>
          <div className="memory-dependency-list">
            {provenance.dependencies.map((dependency, index) => {
              if (dependency.kind === "source_file") {
                const name = dependency.artifact
                  ? dependency.artifact.name || dependency.artifact.logicalName
                  : dependency.name ?? dependency.path ?? dependency.fileId ?? text.unknownSourceFile;
                const key = `${dependency.version?.id ?? dependency.fileId ?? name}:${index}`;
                if (dependency.artifact !== undefined && dependency.version !== undefined) {
                  return (
                    <button
                      className="memory-dependency is-file"
                      key={key}
                      onClick={() => onOpenDependency(dependency)}
                      type="button"
                    >
                      {name} <span className="memory-dependency-version">{TEXT.memory.version(dependency.version.version)}</span>
                    </button>
                  );
                }
                const reason = dependency.unavailableReason === undefined
                  || dependency.unavailableReason === "source_file_not_in_catalog"
                  ? text.sourceFileUnavailable
                  : dependency.unavailableReason;
                return (
                  <button
                    aria-disabled="true"
                    aria-label={`${name}: ${reason}`}
                    className="memory-dependency is-file is-unavailable"
                    key={key}
                    title={reason}
                    type="button"
                  >
                    {name} <span className="memory-dependency-unavailable">{reason}</span>
                  </button>
                );
              }
              const { artifact, version } = dependency;
              const name = artifact.name || artifact.logicalName;
              return (
                <button
                  className="memory-dependency"
                  key={version.id}
                  onClick={() => onOpenDependency(dependency)}
                  type="button"
                >
                  {name} <span className="memory-dependency-version">{TEXT.memory.version(version.version)}</span>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {provenance.code.length === 0 ? null : (
        <section className="memory-provenance-block">
          <h4>{text.code}</h4>
          {provenance.code.map((item) => (
            <article className="memory-code" key={item.runId}>
              <header className="memory-code-head">
                <strong>{item.tool} · {item.runId.slice(0, 8)}</strong>
                <button
                  className="memory-node-action"
                  onClick={() => downloadScript(item, provenance.version.version)}
                  type="button"
                >
                  {text.downloadScript}
                </button>
              </header>
              <pre className="memory-code-body">{item.code}</pre>
            </article>
          ))}
        </section>
      )}

      {provenance.executionLog.length === 0 ? null : (
        <section className="memory-provenance-block">
          <h4>{text.execution}</h4>
          {provenance.executionLog.map((log) => (
            <article className="memory-execution" key={log.runId}>
              <header className="memory-execution-head">
                <strong>{log.status} · {text.exitCode(log.exitCode)}</strong>
                <code className="memory-run-id">{log.runId.slice(0, 8)}</code>
              </header>
              <p className="memory-working-dir">
                <span>{text.workingDirectory}</span>
                <code>{log.workingDirectory || text.unavailable}</code>
              </p>
              <pre className="memory-log-body">
                {log.stdout || text.stdoutEmpty}
                {log.stderr ? `\n\nstderr:\n${log.stderr}` : ""}
              </pre>
              <ProcessEnvironment environment={log.processEnvironment} />
            </article>
          ))}
        </section>
      )}

      {provenance.environments.length === 0 ? null : (
        <section className="memory-provenance-block">
          <h4>{text.environment}</h4>
          {provenance.environments.map((environment) => (
            <article className="memory-environment" key={environment.id}>
              <header>
                <strong>{environment.language} {environment.languageVersion}</strong>
              </header>
              <p>{environment.provisioner} · {environment.platform}</p>
              <small>{environment.packages.join(", ") || text.noPackages}</small>
            </article>
          ))}
        </section>
      )}
    </div>
  );
}
