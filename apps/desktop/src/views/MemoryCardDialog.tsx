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
 * The card behind a report's citation chip.
 *
 * A report cites its evidence as `[evidence1]`; pressing one opens this dialog
 * instead of leaving the document. It is the previous client's `EvidenceModal`,
 * minus the memory-graph explorer: 预览 shows what the node says, and 溯源
 * answers "where did this come from" with one card per upstream source — the
 * paper, uploaded file, or web page the evidence was extracted from. There is
 * deliberately no graph canvas.
 *
 * An Artifact citation never reaches this dialog: pressing `[artifact1]` opens
 * the artifact itself in `ArtifactDialog` (see `App.tsx`'s `openReference`), so
 * the card has no properties page for something the reader can simply read.
 *
 * Reads are read-only; deleting one Evidence record is the dialog's only
 * write, and it goes through the control plane's authenticated route.
 */

import { useEffect, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";

import { ApiRequestError, type ApiClient } from "../api/client.js";
import {
  deleteMemoryNode,
  graphCredentialsRejected,
  graphTemporarilyUnavailable,
  listMemoryNodes,
  memoryChain,
} from "../api/memory.js";
import {
  listArtifacts,
  listArtifactVersions,
  readArtifactVersion,
  readWorkspaceFile,
  type DocumentBytes,
} from "../api/sessions.js";
import type {
  ComposerReference,
  MemoryGraphHit,
  MemoryGraphNode,
  ScientificArtifactVersion,
} from "../api/types.js";
import {
  evidenceSources,
  memoryNodeDetail,
  memoryNodeLink,
  memoryNodeTitle,
  resolveCitation,
} from "../app/memory.js";
import { referenceNodeLabel } from "../app/memory-chips.js";
import { paperAbstractParagraphs, paperPlainText } from "../app/paper-abstract.js";
import { TEXT } from "../text.js";
import { ConfirmDialog } from "./ConfirmDialog.js";
import { useTopmostEscape } from "./use-dialog-escape.js";

interface Props {
  client: ApiClient;
  onClose: () => void;
  /** The way out when memory is switched off: the switch is in 设置. A
   *  transient failure is answered in place, by re-reading the citation. */
  onOpenSettings: () => void;
  /** The citation the reader pressed. */
  reference: ComposerReference;
  /** The report's Session, used when the reference does not name one. */
  sessionId?: string;
}

type DetailTab = "preview" | "provenance";

/** What an error state can offer. A transient failure is answered by re-reading
 *  the citation in place; only memory being switched off is answered by the
 *  switch, because a settings page cannot bring a restarting sidecar back. */
export type ErrorRecovery = "retry" | "settings";

type LoadState =
  | { status: "loading" }
  /** `title` separates "switched off" and "service gone" from a generic read
   *  failure: the reason travels in the same 200 body, so only the copy can
   *  tell the reader which one they are looking at. `recovery` says which
   *  action that state gets, so the copy and the button cannot disagree. */
  | { message: string; recovery: ErrorRecovery; status: "error"; title: string }
  | { status: "missing" }
  /** The reads answered, but not the question: a page cut short, or a citation
   *  of a shared id that names no Session. Neither proves the node absent. */
  | { status: "unlocated" }
  | { hit: MemoryGraphHit; status: "ready" };

/** The previous client's classification of an Evidence node's `extra`: content
 *  fields are the claim itself, everything else is a compact meta strip. */
const CONTENT_KEYS = ["content", "source_excerpt"] as const;

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

function formatWhen(iso: string | undefined): string {
  if (iso === undefined) return "";
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return "";
  const date = new Date(time);
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString(TEXT.languageTag, { hour: "2-digit", minute: "2-digit" });
  }
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString(TEXT.languageTag, sameYear
    ? { month: "short", day: "numeric" }
    : { year: "numeric", month: "short", day: "numeric" });
}

function rawValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function hitTitle(hit: MemoryGraphHit): string {
  if (hit.label === "Artifact" || hit.label === "SourceFile" || hit.label === "DbRecord") {
    const name = memoryNodeTitle({ extra: hit.extra, id: hit.id, label: hit.label });
    return name === hit.id ? hit.excerpt || name : name;
  }
  const content = hit.extra?.content;
  return typeof content === "string" && content.trim() !== "" ? content : hit.excerpt || hit.id;
}

/** A SourceFile node id is `source_file:session:<sid>:<filename>`; the trailing
 *  segment is the logical name the artifact list keys on. */
function fileNameOf(node: MemoryGraphNode): string {
  const extra = node.extra ?? {};
  const named = typeof extra.name === "string" && extra.name !== ""
    ? extra.name
    : typeof extra.path === "string" && extra.path !== ""
      ? extra.path
      : undefined;
  if (named !== undefined) return named.slice(named.lastIndexOf("/") + 1);
  return node.id.includes(":") ? node.id.slice(node.id.lastIndexOf(":") + 1) : node.id;
}

/** The card's reading of the `reason` a 200 memory read carries.
 *
 *  Every non-answer is classified in one place so the list and the provenance
 *  chain cannot disagree, and so the reason→copy mapping can be asserted
 *  without rendering. `undefined` means the read answered (the empty body may
 *  still mean "nothing recorded"). An auth rejection is separate from a
 *  transport failure on purpose: it is the one case where retrying cannot
 *  help and where telling the reader the service is down is false. */
export function memoryCardFailure(reason: string | undefined): {
  message: string;
  recovery: ErrorRecovery;
  title: string;
} | undefined {
  if (graphCredentialsRejected(reason)) {
    return { message: TEXT.memory.authBody, recovery: "settings", title: TEXT.memory.authTitle };
  }
  if (graphTemporarilyUnavailable(reason)) {
    return { message: TEXT.memory.unreachableBody, recovery: "retry", title: TEXT.memory.unreachableTitle };
  }
  if (reason === "memory_graph_disabled") {
    return { message: TEXT.memory.disabledBody, recovery: "settings", title: TEXT.memory.disabledTitle };
  }
  return undefined;
}

/**
 * The card itself: header, tabs and body. Kept apart from the portal so it can
 * be rendered — and therefore tested — without a DOM; the dialog below adds
 * only the portal and the Escape registration that need one.
 */
export function MemoryCardContent({
  client,
  onClose,
  onOpenSettings,
  reference,
  sessionId,
}: Props) {
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [tab, setTab] = useState<DetailTab>("preview");
  const [deleteConfirming, setDeleteConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | undefined>(undefined);
  const nodeLabel = referenceNodeLabel(reference.kind);

  useEffect(() => {
    let alive = true;
    if (nodeLabel === undefined) {
      setState({ status: "missing" });
      return;
    }
    setState({ status: "loading" });
    setDeleteError(undefined);
    resolveCitation(reference, sessionId, (label, scope) => listMemoryNodes(client, [label], scope)).then(
      (answer) => {
        if (!alive) return;
        if (answer.status === "unanswered") {
          // A reason is the service saying it could not answer this read — only
          // the copy can tell the reader which kind of non-answer it was. A
          // credentials rejection must not read as a timeout, and a budget
          // refusal (HTTP 503 memory_graph_query_limit) must not read as "this
          // reference does not exist". An unclassified reason is still a
          // non-answer, so it gets the retry copy rather than ``missing``.
          const failure = memoryCardFailure(answer.reason) ?? {
            message: TEXT.memory.unreachableBody,
            recovery: "retry" as const,
            title: TEXT.memory.unreachableTitle,
          };
          setState({ ...failure, status: "error" });
          return;
        }
        if (answer.status === "ready") {
          setState({ hit: answer.hit, status: "ready" });
          return;
        }
        setState(answer.status === "unlocated" ? { status: "unlocated" } : { status: "missing" });
      },
      (failure: unknown) => {
        if (!alive) return;
        setState({
          message: failure instanceof Error ? failure.message : TEXT.memory.errorTitle,
          recovery: "retry",
          status: "error",
          title: TEXT.memory.errorTitle,
        });
      },
    );
    return () => {
      alive = false;
    };
  }, [attempt, client, nodeLabel, reference, sessionId]);

  const kind = reference.kind;
  const provenanceReady = state.status === "ready" && state.hit.label === "Evidence";
  const currentTab = provenanceReady ? tab : "preview";
  const title = state.status === "ready" ? hitTitle(state.hit) : TEXT.memory.title;
  // Only a successfully resolved Evidence record is deletable. Artifact
  // citations open ArtifactDialog instead, and SourceFile/DbRecord are inputs
  // the graph does not own.
  const canDelete = state.status === "ready" && state.hit.label === "Evidence";
  const deleteName = title.length > 140 ? `${title.slice(0, 137)}…` : title;

  const acceptDelete = async (): Promise<void> => {
    if (state.status !== "ready") return;
    setDeleting(true);
    setDeleteError(undefined);
    try {
      await deleteMemoryNode(client, state.hit.id, state.hit.sessionId ?? sessionId);
      onClose();
    } catch (failure) {
      // A failed delete is not a missing record: the card stays on the real
      // error. A refused internal token is the one case where the reader can
      // act, so it gets the card's own credential copy instead of a message
      // that reads like a timeout.
      const code = failure instanceof ApiRequestError ? failure.code : undefined;
      setDeleteError(
        graphCredentialsRejected(code)
          ? TEXT.memory.authBody
          : failure instanceof Error && failure.message !== ""
            ? failure.message
            : TEXT.memory.deleteFailed,
      );
    } finally {
      setDeleting(false);
    }
  };

  const dialog = (
    <div className="modal-backdrop memory-backdrop" onPointerDown={onClose}>
      <section
        aria-label={TEXT.memory.title}
        aria-modal="true"
        className={`memory-dialog is-${kind}`}
        onPointerDown={(event) => event.stopPropagation()}
        role="dialog"
      >
        <header className="memory-dialog-head">
          {/* The kind alone names the card. The alias the report used and the
              record's timestamp were the citation's bookkeeping, not the
              evidence: the reader already sees the content. */}
          <div className="memory-dialog-eyebrow">
            <span className={`memory-kind-chip is-${kind}`}>{TEXT.memory.chipLabels[kind === "workspace_file" ? "sourcefile" : kind]}</span>
          </div>
          <h2 className="evidence-title" title={title}>{title}</h2>
          <button aria-label={TEXT.dialog.close} className="modal-close" onClick={onClose} type="button">
            ×
          </button>
        </header>

        {provenanceReady ? (
          <div className="memory-dialog-tabs">
            <nav aria-label={TEXT.memory.title} className="memory-tabs">
              <button
                aria-pressed={currentTab === "preview"}
                className={currentTab === "preview" ? "is-active" : ""}
                onClick={() => setTab("preview")}
                type="button"
              >
                {TEXT.memory.previewTab}
              </button>
              <button
                aria-pressed={currentTab === "provenance"}
                className={currentTab === "provenance" ? "is-active" : ""}
                onClick={() => setTab("provenance")}
                type="button"
              >
                {TEXT.memory.provenanceTab}
              </button>
            </nav>
          </div>
        ) : null}

        <div className="memory-dialog-body" role="tabpanel">
          {state.status === "loading" ? (
            <div aria-label={TEXT.memory.loading} className="memory-trace-loading" role="status">
              <span className="spinner" aria-hidden="true" />
              <span>{TEXT.memory.loading}</span>
            </div>
          ) : state.status === "error" ? (
            <MemoryState
              action={state.recovery === "retry" ? TEXT.memory.retry : TEXT.memory.openSettings}
              body={state.message}
              onAction={state.recovery === "retry"
                ? () => setAttempt((value) => value + 1)
                : onOpenSettings}
              title={state.title}
            />
          ) : state.status === "unlocated" ? (
            <MemoryState body={TEXT.memory.unlocatedBody} title={TEXT.memory.unlocatedTitle} />
          ) : state.status === "missing" ? (
            <MemoryState body={TEXT.memory.notFoundBody} title={TEXT.memory.notFoundTitle} />
          ) : state.hit.label === "Evidence" && currentTab === "provenance" ? (
            <MemoryProvenance
              client={client}
              hit={state.hit}
              onOpenSettings={onOpenSettings}
              sessionId={sessionId}
            />
          ) : state.hit.label === "Evidence" ? (
            <EvidencePreview hit={state.hit} />
          ) : (
            <MemoryFacts hit={state.hit} />
          )}
        </div>

        {canDelete ? (
          <footer className="memory-dialog-footer">
            {deleteError === undefined ? null : (
              <p className="memory-delete-error" role="alert">
                {TEXT.memory.deleteFailed} {deleteError}
              </p>
            )}
            <button
              aria-label={TEXT.memory.deleteAction}
              className="danger-button memory-delete-button"
              disabled={deleting}
              onClick={() => setDeleteConfirming(true)}
              type="button"
            >
              {deleting ? TEXT.memory.deleting : TEXT.memory.deleteAction}
            </button>
          </footer>
        ) : null}
      </section>
    </div>
  );

  const confirmation = deleteConfirming && canDelete ? (
    <ConfirmDialog
      onDismiss={() => setDeleteConfirming(false)}
      request={{
        accept: TEXT.memory.deleteConfirmAccept,
        body: TEXT.memory.deleteConfirmBody(deleteName),
        eyebrow: "",
        // A plain decision wears no chip. Passing nothing would not do it:
        // ConfirmDialog falls back to 确认 for an omitted eyebrow and only
        // suppresses the chip for the empty string (#1712 review).
        onAccept: acceptDelete,
        title: TEXT.memory.deleteConfirmTitle,
      }}
    />
  ) : null;

  return (
    <>
      {dialog}
      {confirmation}
    </>
  );
}

/** The card behind a report's citation chip, as a portal over the current
 *  dialog. Escape closes this card first when it is the one opened last (a
 *  nested confirmation, for instance, claims the key before it). */
export function MemoryCardDialog(props: Props) {
  // Escape closes the card, but only when nothing above it has claimed the
  // key first — and, in the other direction, the dialog the card was opened in
  // stays open, because the card is the one that was opened last.
  useTopmostEscape(props.onClose);
  const content = <MemoryCardContent {...props} />;
  // Portals need a real body. The card's unit tests mount without a DOM, so a
  // missing `document.body` falls back to inline markup instead of throwing.
  return typeof document === "undefined" || document.body === undefined
    ? content
    : createPortal(content, document.body);
}

function MemoryState({ action, body, onAction, title }: {
  action?: string;
  body: string;
  onAction?: () => void;
  title: string;
}) {
  return (
    <div className="memory-state">
      <strong>{title}</strong>
      <p>{body}</p>
      {action !== undefined && onAction !== undefined ? (
        <button className="secondary-button" onClick={onAction} type="button">{action}</button>
      ) : null}
    </div>
  );
}

/* ── preview ────────────────────────────────────────────────────────────── */

/** The evidence itself, as the old UI's 预览 tab: its content as the claim, and
 *  the fields that qualify it as a compact strip underneath. */
function EvidencePreview({ hit }: { hit: MemoryGraphHit }) {
  const extra = hit.extra ?? {};
  const contentPairs = CONTENT_KEYS
    .filter((key) => isPresent(extra[key]))
    .map((key) => ({ key, value: extra[key] }));
  const metaPairs = [
    { label: TEXT.memory.field.evidenceType, value: extra.evidence_type },
    { label: TEXT.memory.field.locator, value: extra.locator },
    { label: TEXT.memory.field.confidence, value: extra.confidence },
    { label: TEXT.memory.field.recordedAt, value: hit.createdAt === undefined ? "" : formatWhen(hit.createdAt) },
  ].filter((pair) => isPresent(pair.value));

  return (
    <div className="evidence-detail">
      {contentPairs.length === 0 ? null : (
        <section className="evidence-content">
          {contentPairs.map(({ key, value }) => (
            <div key={key}>
              <h3 className="evidence-content-label">
                {key === "source_excerpt" ? TEXT.memory.sourceExcerpt : TEXT.memory.contentLabel}
              </h3>
              <p className="evidence-content-text">{rawValue(value)}</p>
            </div>
          ))}
        </section>
      )}
      {metaPairs.length === 0 ? null : (
        <dl className="evidence-meta">
          {metaPairs.map(({ label, value }) => (
            <div className="evidence-meta-prop" key={label}>
              <dt>{label}</dt>
              <dd>{rawValue(value)}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

/** SourceFile / DbRecord / Session citations keep showing the label's own
 *  fields: this is a citation the report made, so showing the payload honestly
 *  beats a second UI vocabulary for each graph label. */
function MemoryFacts({ hit }: { hit: MemoryGraphHit }) {
  const extra = hit.extra ?? {};
  const fact = (rawKey: string, label: string, value: unknown): ReactElement | null => {
    if (!isPresent(value)) return null;
    return (
      <div className="memory-fact" key={rawKey}>
        <dt>{label}</dt>
        <dd>{rawValue(value)}</dd>
      </div>
    );
  };
  const link = memoryNodeLink({ extra, id: hit.id, label: hit.label });

  return (
    <div className="memory-facts">
      <dl className="memory-fact-grid">
        {fact("name", TEXT.memory.field.name, extra.name)}
        {fact("title", TEXT.memory.field.name, extra.title)}
        {fact("identifier", TEXT.memory.field.locator, extra.identifier)}
        {fact("path", TEXT.memory.field.path, extra.path)}
        {fact("media_type", TEXT.memory.field.mediaType, extra.media_type)}
        {fact("createdAt", TEXT.memory.field.recordedAt, formatWhen(hit.createdAt))}
        {link === undefined ? null : (
          <div className="memory-fact" key="source">
            <dt>{TEXT.memory.field.source}</dt>
            <dd><a href={link} rel="noreferrer" target="_blank">{link}</a></dd>
          </div>
        )}
      </dl>
    </div>
  );
}

/* ── provenance ─────────────────────────────────────────────────────────── */

type ProvenanceState =
  | { status: "loading" }
  | { message: string; recovery: ErrorRecovery; status: "error"; title: string }
  /** Evidence follows the previous client's 溯源 tab: what the evidence was
   *  extracted from, and nothing else. The claims that cite it belong to the
   *  report, not to the evidence. */
  | { sources: MemoryGraphNode[]; status: "ready" };

function MemoryProvenance({ client, hit, onOpenSettings, sessionId }: {
  client: ApiClient;
  hit: MemoryGraphHit;
  onOpenSettings: () => void;
  sessionId?: string;
}) {
  const [state, setState] = useState<ProvenanceState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const readSession = hit.sessionId ?? sessionId;

  useEffect(() => {
    let alive = true;
    setState({ status: "loading" });
    const read = async (): Promise<void> => {
      const sources = await memoryChain(client, hit.id, readSession, "viewSourcePaper");
      if (!alive) return;
      // A chain answers 200 with a reason when the graph is off, gone, or
      // refusing this installation. The same classification as the list step
      // keeps the two tabs from disagreeing: in particular an auth rejection
      // must offer the settings route, not a Retry that resends the same token.
      const failure = memoryCardFailure(sources.reason);
      if (failure) {
        setState({ ...failure, status: "error" });
        return;
      }
      setState({
        sources: evidenceSources(hit.id, sources.nodes),
        status: "ready",
      });
    };
    void read().catch((failure: unknown) => {
      if (alive) {
        setState({
          message: failure instanceof Error ? failure.message : TEXT.memory.provenance.error,
          recovery: "retry",
          status: "error",
          title: TEXT.memory.provenance.error,
        });
      }
    });
    return () => {
      alive = false;
    };
  }, [attempt, client, hit.id, readSession]);

  if (state.status === "loading") {
    return (
      <div aria-label={TEXT.memory.provenance.loading} className="memory-trace-loading" role="status">
        <span className="spinner" aria-hidden="true" />
        <span>{TEXT.memory.provenance.loading}</span>
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <MemoryState
        action={state.recovery === "retry" ? TEXT.memory.provenance.retry : TEXT.memory.openSettings}
        body={state.message}
        onAction={state.recovery === "retry"
          ? () => setAttempt((value) => value + 1)
          : onOpenSettings}
        title={state.title}
      />
    );
  }
  return <EvidenceSources client={client} nodes={state.sources} sessionId={readSession} />;
}

/**
 * A paper's abstract, one paragraph per block. The source's section labels are
 * scaffolding, not prose, so they are not shown: under the paper's title the
 * reader wants the abstract, not a table of contents for it.
 */
function PaperAbstract({ paragraphs }: { paragraphs: string[] }) {
  return (
    <div className="evidence-source-paper-abstract-paragraphs">
      {paragraphs.map((paragraph, index) => (
        <p className="evidence-source-paper-abstract" key={String(index)}>{paragraph}</p>
      ))}
    </div>
  );
}

/**
 * An Evidence's provenance, as the previous client draws it: one card per upstream
 * source, with the card's own kind label. A Paper is its title, abstract and
 * link; an uploaded file is its name and content; a web page is its title,
 * snippet and link.
 */
function EvidenceSources({ client, nodes, sessionId }: {
  client: ApiClient;
  nodes: MemoryGraphNode[];
  sessionId?: string;
}) {
  if (nodes.length === 0) {
    return <p className="memory-trace-empty">{TEXT.memory.provenance.sourcesEmpty}</p>;
  }
  const papers = nodes.filter((node) => node.label === "Paper");
  const sourceFiles = nodes.filter((node) => node.label === "SourceFile");
  const webPages = nodes.filter((node) => node.label === "WebPage");
  const others = nodes.filter((node) => !["Paper", "SourceFile", "WebPage"].includes(node.label));

  return (
    <div className="evidence-source-papers">
      {papers.map((paper) => {
        const extra = paper.extra ?? {};
        // The source's abstract arrives as markup (`<h4>Methods</h4>…`), so it
        // is read into paragraphs here and drawn as text: the card never
        // inserts third-party HTML.
        const abstract = typeof extra.abstract === "string" ? paperAbstractParagraphs(extra.abstract) : [];
        const link = memoryNodeLink(paper);
        return (
          <article className="evidence-source-paper" key={paper.id}>
            <h4 className="evidence-source-paper-label">{TEXT.memory.nodeLabels.Paper}</h4>
            {/* Records carry escaped markup in the title too — `&lt;i&gt;BRCA1
                &lt;/i&gt;` is an italic run, not eight characters. */}
            <h5 className="evidence-source-paper-title">{paperPlainText(memoryNodeTitle(paper))}</h5>
            <div className="evidence-source-paper-detail">
              {abstract.length === 0
                ? <p className="memory-trace-empty">{TEXT.memory.provenance.noAbstract}</p>
                : <PaperAbstract paragraphs={abstract} />}
              {link === undefined ? null : (
                <a className="evidence-source-paper-link" href={link} rel="noreferrer" target="_blank">{link}</a>
              )}
            </div>
          </article>
        );
      })}
      {sourceFiles.map((sourceFile) => {
        // SourceFile node ids are `source_file:session:<sid>:<filename>` — the
        // second segment is the Session the file belongs to, which is where
        // the matching artifact version lives.
        const fileSession = sourceFile.id.split(":")[2] ?? sessionId;
        return (
          <article className="evidence-source-paper" key={sourceFile.id}>
            <h4 className="evidence-source-paper-label">{TEXT.memory.nodeLabels.SourceFile}</h4>
            <h5 className="evidence-source-paper-title">{fileNameOf(sourceFile)}</h5>
            <div className="evidence-source-paper-detail">
              <SourceFilePreview
                client={client}
                fileNode={sourceFile}
                sessionId={fileSession}
              />
            </div>
          </article>
        );
      })}
      {webPages.map((webPage) => {
        const detail = memoryNodeDetail(webPage);
        const link = memoryNodeLink(webPage);
        return (
          <article className="evidence-source-paper" key={webPage.id}>
            <h4 className="evidence-source-paper-label">{TEXT.memory.nodeLabels.WebPage}</h4>
            <h5 className="evidence-source-paper-title">{memoryNodeTitle(webPage)}</h5>
            <div className="evidence-source-paper-detail">
              {detail === undefined ? null : <p className="evidence-source-paper-abstract">{detail}</p>}
              {link === undefined ? null : (
                <a className="evidence-source-paper-link" href={link} rel="noreferrer" target="_blank">{link}</a>
              )}
            </div>
          </article>
        );
      })}
      {others.map((node) => {
        const detail = memoryNodeDetail(node);
        const link = memoryNodeLink(node);
        return (
          <article className="evidence-source-paper" key={node.id}>
            <h4 className="evidence-source-paper-label">
              {node.label in TEXT.memory.nodeLabels
                ? TEXT.memory.nodeLabels[node.label as keyof typeof TEXT.memory.nodeLabels]
                : node.label}
            </h4>
            <h5 className="evidence-source-paper-title">{memoryNodeTitle(node)}</h5>
            <div className="evidence-source-paper-detail">
              {detail === undefined ? null : <p className="evidence-source-paper-abstract">{detail}</p>}
              {link === undefined ? null : (
                <a className="evidence-source-paper-link" href={link} rel="noreferrer" target="_blank">{link}</a>
              )}
            </div>
          </article>
        );
      })}
    </div>
  );
}

/* ── source file preview ────────────────────────────────────────────────── */

type PreviewSource = "latest" | "snapshot";

type FileState =
  | { status: "loading" }
  | { message: string; status: "error" }
  | { name: string; status: "missing" }
  | { mediaType: string; name: string; source: PreviewSource; status: "ready"; url: string };

/** The graph and the catalog may spell the same CAS hash with or without the
 *  `sha256:` algorithm prefix (and in either case); compare the digest itself. */
function normalizedContentHash(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replace(/^sha256:/iu, "");
  return trimmed === "" ? undefined : trimmed.toLowerCase();
}

function contentHashesEqual(left: unknown, right: string | undefined): boolean {
  if (right === undefined) return false;
  const normalized = normalizedContentHash(left);
  return normalized !== undefined && normalized === right;
}

async function contentSha256(bytes: Uint8Array): Promise<string | undefined> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle === undefined) return undefined;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function artifactMatchesSourceFile(
  artifact: { logicalName?: string; name?: string },
  name: string,
  path: string | undefined,
): boolean {
  return artifact.logicalName === name || artifact.name === name
    || (path !== undefined && (artifact.logicalName === path || artifact.name === path));
}

/**
 * The file a piece of evidence was extracted from. The preview is
 * snapshot-first: it resolves the SourceFile's recorded `content_hash` against
 * a matching artifact version, or against workspace bytes whose SHA-256 matches
 * that hash, and shows the cited snapshot even if the workspace file was edited
 * or a newer artifact version was published. When no cited snapshot can be
 * resolved it falls back to the latest artifact version or current workspace
 * file and labels that view as latest/drifted — it never silently substitutes
 * changed bytes for the cited ones. PDFs render in a frame, images inline, and
 * text as a download link — a CSV can be tens of megabytes, so the right
 * surface is a link, not a rendered blob.
 */
function SourceFilePreview({ client, fileNode, sessionId }: {
  client: ApiClient;
  fileNode: MemoryGraphNode;
  sessionId?: string;
}) {
  const [state, setState] = useState<FileState>({ status: "loading" });
  const name = fileNameOf(fileNode);
  const path = typeof fileNode.extra?.path === "string" ? fileNode.extra.path : undefined;
  const citedHash = normalizedContentHash(fileNode.extra?.content_hash);

  useEffect(() => {
    let alive = true;
    let objectUrl: string | undefined;
    setState({ status: "loading" });
    const read = async (): Promise<void> => {
      let snapshotDocument: DocumentBytes | undefined;
      let snapshotMediaType = "";
      let latestDocument: DocumentBytes | undefined;
      let latestMediaType = "";
      let workspaceDocument: DocumentBytes | undefined;
      let workspaceFailure: unknown;

      if (sessionId !== undefined) {
        // Route 1: the artifact catalog. Uploads register a user_upload
        // artifact whose logical name is the file's path; its versions keep
        // the immutable CAS hash the SourceFile recorded when cited.
        const artifacts = await listArtifacts(client, sessionId);
        if (!alive) return;
        const artifact = artifacts.find((item) => artifactMatchesSourceFile(item, name, path));
        let versions: ScientificArtifactVersion[] = [];
        if (artifact !== undefined) {
          versions = await listArtifactVersions(client, sessionId, artifact.id);
          if (!alive) return;
          if (citedHash !== undefined) {
            const matching = [...versions].reverse()
              .find((candidate) => contentHashesEqual(candidate.content.hash, citedHash));
            if (matching !== undefined) {
              try {
                snapshotDocument = await readArtifactVersion(client, sessionId, matching.id);
                if (!alive) return;
                snapshotMediaType = matching.mediaType || artifact.kind;
              } catch {
                if (!alive) return;
                snapshotDocument = undefined;
              }
            }
          }
        }
        // Route 2: the workspace file itself. Paper uploads are mirrored as
        // SourceFile nodes but never register a catalog artifact. It is a
        // cited snapshot only when its bytes still hash to content_hash.
        if (snapshotDocument === undefined && path !== undefined) {
          try {
            workspaceDocument = await readWorkspaceFile(client, sessionId, path);
          } catch (failure) {
            if (!alive) return;
            workspaceFailure = failure;
          }
          if (!alive) return;
          if (workspaceDocument !== undefined && citedHash !== undefined) {
            const digest = await contentSha256(workspaceDocument.bytes);
            if (!alive) return;
            if (contentHashesEqual(digest, citedHash)) {
              snapshotDocument = workspaceDocument;
              snapshotMediaType = workspaceDocument.mediaType;
            }
          }
        }
        // No cited snapshot resolved: read the catalog's latest version (the
        // old fallback) and label it as latest below.
        if (snapshotDocument === undefined && artifact !== undefined) {
          const latestVersion = versions.at(-1);
          if (latestVersion !== undefined) {
            latestDocument = await readArtifactVersion(client, sessionId, latestVersion.id);
            if (!alive) return;
            latestMediaType = latestVersion.mediaType || artifact.kind;
          }
        }
        if (snapshotDocument === undefined && latestDocument === undefined && workspaceDocument !== undefined) {
          latestDocument = workspaceDocument;
          latestMediaType = workspaceDocument.mediaType;
        }
        if (snapshotDocument === undefined && latestDocument === undefined && workspaceFailure !== undefined) {
          if (workspaceFailure instanceof ApiRequestError && workspaceFailure.status === 404) {
            setState({ name, status: "missing" });
            return;
          }
          throw workspaceFailure;
        }
      }
      if (!alive) return;
      const document = snapshotDocument ?? latestDocument;
      if (document === undefined) {
        setState({ name, status: "missing" });
        return;
      }
      const source: PreviewSource = snapshotDocument !== undefined ? "snapshot" : "latest";
      const mediaType = snapshotDocument !== undefined ? snapshotMediaType : latestMediaType;
      objectUrl = URL.createObjectURL(
        new Blob([document.bytes as BlobPart], { type: mediaType || "application/octet-stream" }),
      );
      setState({
        mediaType: mediaType === "" ? TEXT.memory.evidenceSource.unknownType : mediaType,
        name,
        source,
        status: "ready",
        url: objectUrl,
      });
    };
    void read().catch((failure: unknown) => {
      if (alive) {
        setState({
          message: failure instanceof Error ? failure.message : TEXT.memory.evidenceSource.fileFailed,
          status: "error",
        });
      }
    });
    return () => {
      alive = false;
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl);
    };
  }, [citedHash, client, name, path, sessionId]);

  if (state.status === "loading") {
    return <p className="memory-trace-empty">{TEXT.memory.evidenceSource.loadingFile}</p>;
  }
  if (state.status === "error") {
    return <p className="memory-trace-empty">{state.message}</p>;
  }
  if (state.status === "missing") {
    return <p className="memory-trace-empty">{TEXT.memory.evidenceSource.fileMissing(state.name)}</p>;
  }
  const notice = state.source === "snapshot"
    ? TEXT.memory.evidenceSource.snapshotNotice
    : TEXT.memory.evidenceSource.latestNotice;
  return (
    <>
      <p
        className={`evidence-source-notice is-${state.source}`}
        data-source-state={state.source}
      >
        {notice}
      </p>
      {state.mediaType === "application/pdf" ? (
        <iframe
          className="evidence-source-frame"
          src={state.url}
          title={state.name}
        />
      ) : state.mediaType.startsWith("image/") ? (
        <img alt={state.name} className="evidence-source-image" src={state.url} />
      ) : (
        <p className="evidence-source-paper-abstract">
          <a className="evidence-source-paper-link" download={state.name} href={state.url}>
            {TEXT.memory.evidenceSource.downloadFile(state.name)}
          </a>
          <span> ({state.mediaType})</span>
        </p>
      )}
    </>
  );
}
