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

import { useEffect, useMemo, useRef, useState } from "react";

import type { ApiClient } from "../api/client.js";
import {
  FEEDBACK_FOLLOW_UP_MIN_BODY,
  FEEDBACK_KINDS,
  FEEDBACK_MAX_BODY,
  FEEDBACK_MAX_IMAGES,
  FEEDBACK_MIN_BODY,
  buildFeedbackPayload,
  classifyContact,
  deriveFeedbackTitle,
  detectFeedbackPii,
  redactFeedbackText,
  type FeedbackImage,
  type FeedbackKind,
  type FeedbackMeta,
  type FeedbackStatus,
} from "@sciencediscovery/operational-logging/feedback";
import { errorIssueUrl } from "@sciencediscovery/operational-logging/diagnostics";

import { buildVersionLabel } from "../app/build-identity.js";
import { delegateExternalToShell } from "../app/shell-bridge.js";
import { useBuildIdentity } from "../app/use-build-identity.js";
import { useLanguage } from "../app/use-language.js";
import { TEXT } from "../text.js";
import { useTabs } from "../views/use-tabs.js";
import { useTopmostEscapeWhileOpen } from "../views/use-dialog-escape.js";
import { FeedbackHistoryRow } from "./FeedbackHistoryRow.js";
import { DIALOG_FOCUSABLE, useDialogFocusTrap } from "../views/use-dialog-focus-trap.js";
import { openFeedback, subscribeFeedbackOpen, takeFeedbackTab, type FeedbackSeed } from "./open.js";
import { FEEDBACK_IMAGE_ACCEPT, prepareFeedbackImages, type ImagePrepareError } from "./feedback-images.js";
import {
  buildFeedbackRecord,
  buildFeedbackStatusPatch,
  clearFeedbackDraft,
  loadFeedbackDraft,
  loadFeedbackHistory,
  readFeedbackInstallId,
  removeFeedbackRecord,
  saveFeedbackDraft,
  saveFeedbackRecord,
  updateFeedbackRecord,
  type FeedbackRecord,
  type FeedbackStorage,
} from "./store.js";
import { fetchFeedbackStatus, submitFeedback, submitFeedbackFollowUp, type FeedbackFailure } from "./submit.js";

const REPRODUCIBILITY_OPTIONS = ["always", "sometimes", "once"];
const IMPACT_OPTIONS = ["blocker", "major", "minor"];

type SubmitState =
  | { state: "idle" }
  | { state: "success"; receipt: string }
  | { state: "failure"; failure: FeedbackFailure; message?: string };

/** On opening the history tab, rows checked within this window are trusted;
 *  everything else is refreshed, at most five at a time. */
const STATUS_REFRESH_MS = 5 * 60 * 1000;
const STATUS_REFRESH_LIMIT = 5;

function storage(): FeedbackStorage {
  return window.localStorage;
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand("copy");
      textarea.remove();
      return copied;
    } catch {
      return false;
    }
  }
}

/**
 * Open a prefilled issue draft. Under the shell it becomes a system-browser
 * URL and no window is created; in a plain browser it is the existing blank
 * tab with the referrer meta. Exported so the branch is testable without
 * rendering the whole dialog.
 */
export function openIssueDraft(url: string): void {
  if (delegateExternalToShell(url)) return;
  const tabWindow = window.open("about:blank", "_blank");
  if (!tabWindow) return;
  tabWindow.opener = null;
  tabWindow.document.write('<meta name="referrer" content="no-referrer">');
  tabWindow.location.replace(url);
}

export function FeedbackDialog({ client }: { client?: Pick<ApiClient, "request"> } = {}) {
  // Re-render on a language switch so `TEXT.feedback` resolves afresh.
  const locale = useLanguage();
  // The same identity the About page shows: the shell's version.json first,
  // then the authenticated /health build. A plain browser has neither and the
  // payload says "unknown" rather than the desktop bundle's 0.0.0.
  const build = useBuildIdentity(client);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"compose" | "history">("compose");
  const tabs = useTabs({
    idBase: "feedback",
    onChange: setTab,
    value: tab,
    values: ["compose", "history"] as const,
  });
  const [seed, setSeed] = useState<FeedbackSeed | undefined>(undefined);
  const [followUpReceipt, setFollowUpReceipt] = useState<string | undefined>(undefined);
  const [kind, setKind] = useState<FeedbackKind>("bug");
  const [body, setBody] = useState("");
  const [contact, setContact] = useState("");
  const [reproducibility, setReproducibility] = useState("");
  const [impact, setImpact] = useState("");
  const [includeDiagnostics, setIncludeDiagnostics] = useState(true);
  const [diagnostics, setDiagnostics] = useState("");
  const [piiConfirmed, setPiiConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitState, setSubmitState] = useState<SubmitState>({ state: "idle" });
  const [history, setHistory] = useState<FeedbackRecord[]>([]);
  const [checking, setChecking] = useState<string[]>([]);
  const [statusNote, setStatusNote] = useState<Record<string, "failed" | "no-record">>({});
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [images, setImages] = useState<FeedbackImage[]>([]);
  const [imageError, setImageError] = useState<ImagePrepareError | undefined>(undefined);
  // How many files the newest pick could not attach because the cap was full.
  // Kept apart from `imageError`: that one names a file that failed, this one
  // explains a pick that partly succeeded.
  const [skippedImages, setSkippedImages] = useState(0);
  const [preparingImages, setPreparingImages] = useState(false);
  const imageInputRef = useRef<HTMLInputElement>(null);

  const submittingRef = useRef(submitting);
  useEffect(() => { submittingRef.current = submitting; }, [submitting]);

  const fb = TEXT.feedback;

  const KIND_LABELS: Record<FeedbackKind, string> = {
    bug: fb.kind.bug,
    idea: fb.kind.idea,
    other: fb.kind.other,
  };
  const REPRODUCIBILITY_LABELS: Record<string, string> = {
    always: fb.reproducibility.always,
    sometimes: fb.reproducibility.sometimes,
    once: fb.reproducibility.once,
  };
  const IMPACT_LABELS: Record<string, string> = {
    blocker: fb.impact.blocker,
    major: fb.impact.major,
    minor: fb.impact.minor,
  };
  const FAILURE_MESSAGES: Record<FeedbackFailure["code"], string> = {
    network: fb.failure.network,
    timeout: fb.failure.timeout,
    forbidden: fb.failure.forbidden,
    rate_limited: fb.failure.rateLimited,
    duplicate: fb.failure.duplicate,
    too_large: fb.failure.tooLarge,
    unavailable: fb.failure.unavailable,
    upstream: fb.failure.unavailable,
    invalid: fb.failure.invalid,
    missing: fb.followUp.notFound,
    http: fb.failure.network,
  };

  function optionLabel(map: Record<string, string>, value: string): string {
    return map[value] ?? value;
  }

  useEffect(() => subscribeFeedbackOpen((incoming) => {
    const draft = loadFeedbackDraft(storage());
    setSeed(incoming);
    setFollowUpReceipt(incoming?.followUpReceipt);
    setOpen(true);
    setTab(takeFeedbackTab());
    setSubmitState({ state: "idle" });
    setPiiConfirmed(false);
    setCopyState("idle");
    setSubmitting(false);
    setImages([]);
    setImageError(undefined);
    setSkippedImages(0);
    setPreparingImages(false);
    setKind(incoming?.kind ?? draft.kind);
    setBody(incoming?.body ?? (incoming?.followUpReceipt ? "" : draft.body));
    setContact(draft.contact);
    setReproducibility(draft.reproducibility);
    setImpact(draft.impact);
    setDiagnostics(incoming?.diagnostics ?? "");
    setIncludeDiagnostics(incoming?.diagnostics ? true : draft.includeDiagnostics);
    setHistory(loadFeedbackHistory(storage()));
  }), []);

  // The dialog is mounted with the app and open only sometimes, so it takes its
  // Escape token while it is open: a surface behind it — the workspace panel's
  // full screen — stands back instead of closing underneath this one.
  useTopmostEscapeWhileOpen(() => {
    if (!submittingRef.current) setOpen(false);
  }, open);
  // Tab stays inside the dialog while it is open (#1745); the dialog is mounted
  // with the app, so the trap is armed by `open` rather than by mounting.
  const panel = useRef<HTMLElement>(null);
  const resultView = useRef<HTMLDivElement>(null);
  const historyView = useRef<HTMLDivElement>(null);
  useDialogFocusTrap(panel, { active: open });

  // The result, failure and follow-up views replace the form, so the control that
  // had focus is unmounted and `document.activeElement` falls back to <body>; a
  // keydown there never reaches the trap on the panel. Whenever the panel's view
  // changes, put focus back where the change happened — the result or the history
  // list — rather than on the header's ×, which is the first control in DOM order
  // (review F3/F5). Focus that is still inside the panel is left alone, so typing
  // and autoFocus keep working.
  useEffect(() => {
    if (!open) return;
    const node = panel.current;
    if (!node) return;
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active instanceof Node && node.contains(active)) return;
      const firstInside = (root: ParentNode): HTMLElement | undefined =>
        [...root.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE)]
          .find((candidate) => candidate.getClientRects().length > 0);
      const changed = [resultView.current, historyView.current]
        .find((candidate) => candidate !== null && candidate.getClientRects().length > 0);
      if (changed) {
        // A changed view with no focusable descendant — the emptied history list —
        // cannot hold the keyboard itself: Tab would leave the panel from a
        // tabIndex=-1 container. Fall back to the panel, whose node branch in the
        // trap cycles to the first or last control (#1745 review).
        (firstInside(changed) ?? node).focus();
        return;
      }
      (firstInside(node) ?? node).focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open, tab, submitState, followUpReceipt, history]);

  useEffect(() => {
    if (!open || followUpReceipt || submitState.state !== "idle") return;
    saveFeedbackDraft(storage(), { kind, body, contact, reproducibility, impact, includeDiagnostics });
  }, [open, followUpReceipt, submitState, kind, body, contact, reproducibility, impact, includeDiagnostics]);

  const trimmedBody = useMemo(() => body.trim(), [body]);
  const piiHints = useMemo(() => detectFeedbackPii(body), [body]);
  const contactType = useMemo(() => classifyContact(contact), [contact]);

  const bodyTooShort = trimmedBody.length < (followUpReceipt ? FEEDBACK_FOLLOW_UP_MIN_BODY : FEEDBACK_MIN_BODY);
  /** Only complain once there is something to complain about: an untouched
   *  field shows the placeholder's range, not a red error on open. */
  const showBodyTooShort = body.length > 0 && bodyTooShort;
  const contactInvalid = contact.trim().length > 0 && contactType === undefined;
  const piiBlocking = piiHints.length > 0 && !piiConfirmed;
  // Frequency and impact only make sense for a defect report; an idea or an
  // open-ended note has nothing to reproduce, so those fields stay hidden.
  const showTriage = !followUpReceipt && kind === "bug";
  const detailsMissing = showTriage && (reproducibility === "" || impact === "");
  const canSubmit = !submitting && !preparingImages && !bodyTooShort
    && (followUpReceipt ? true : !contactInvalid)
    && !piiBlocking && !detailsMissing;

  /** The triage lines are appended after the description, so the description
   *  must leave room for them; measuring the suffix lets the counter state the
   *  real budget instead of a cap the send path then trims. */
  const triageSuffix = useMemo(() => {
    const lines: string[] = [];
    if (showTriage && reproducibility) lines.push(`${fb.reproducibility.label}: ${optionLabel(REPRODUCIBILITY_LABELS, reproducibility)}`);
    if (showTriage && impact) lines.push(`${fb.impact.label}: ${optionLabel(IMPACT_LABELS, impact)}`);
    return lines.length ? `\n\n${lines.join("\n")}` : "";
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showTriage, reproducibility, impact, locale]);
  const bodyBudget = FEEDBACK_MAX_BODY - triageSuffix.length;

  /** `maxLength` only stops new keystrokes; text written before a budget change
   *  would stay in the box and get trimmed by the send path without a word.
   *  Clamping keeps the visible text and the budget identical. */
  useEffect(() => {
    setBody((current) => (current.length > bodyBudget ? current.slice(0, bodyBudget) : current));
  }, [bodyBudget]);

  const piiKindLabels = piiHints.map((hint) => (
    hint.kind === "phone" ? fb.pii.phone : hint.kind === "id-card" ? fb.pii.idCard : fb.pii.email
  ));
  const uniquePiiKinds = [...new Set(piiKindLabels)];

  function close(): void {
    if (submitting) return;
    setOpen(false);
  }

  function titleForPayload(): string {
    if (followUpReceipt) return `${fb.followUp.title} ${followUpReceipt}`;
    return seed?.title ?? deriveFeedbackTitle(body);
  }

  function fullText(): string {
    const lines: string[] = [];
    // A failed follow-up still has to name the report it belongs to; the
    // compose-only fields stay hidden.
    if (followUpReceipt) lines.push(`${fb.followUp.receiptLabel}: ${followUpReceipt}`);
    if (!followUpReceipt) {
      lines.push(`${fb.kind.label}: ${KIND_LABELS[kind]}`);
      if (showTriage && reproducibility) lines.push(`${fb.reproducibility.label}: ${optionLabel(REPRODUCIBILITY_LABELS, reproducibility)}`);
      if (showTriage && impact) lines.push(`${fb.impact.label}: ${optionLabel(IMPACT_LABELS, impact)}`);
      if (includeDiagnostics && diagnostics) lines.push("", `${fb.diagnostics.label}:`, diagnostics);
    }
    lines.push("", body);
    if (!followUpReceipt && contact.trim()) lines.push("", `${fb.contact.label}: ${contact.trim()}`);
    return lines.join("\n");
  }

  async function submit(): Promise<void> {
    if (!canSubmit) return;
    setSubmitting(true);
    // Reserve on the *redacted* text: redaction runs before the payload's
    // length cap and lengthens paths and key assignments, so measuring the raw
    // description would let the cap slice off the mandatory triage lines.
    const redactedBody = redactFeedbackText(trimmedBody);
    const finalBody = `${redactedBody.slice(0, Math.max(0, FEEDBACK_MAX_BODY - triageSuffix.length))}${triageSuffix}`;

    const meta: FeedbackMeta = {
      version: buildVersionLabel(build.identity),
      os: typeof navigator === "undefined" ? "unavailable" : navigator.platform || navigator.userAgent,
      locale,
      installId: readFeedbackInstallId(storage()),
      ...seed?.meta,
    };

    if (followUpReceipt) {
      try {
        const outcome = await submitFeedbackFollowUp({
          v: 1,
          receipt: followUpReceipt,
          installId: meta.installId ?? readFeedbackInstallId(storage()),
          body: redactedBody.slice(0, FEEDBACK_MAX_BODY),
          meta,
          images: images.length > 0 ? images : undefined,
          clientTs: new Date().toISOString(),
        });
        if (outcome.ok) {
          setHistory(updateFeedbackRecord(storage(), followUpReceipt, { lastReplyAt: outcome.createdAt }));
          setBody("");
          setImages([]);
          setImageError(undefined);
          setSkippedImages(0);
          setSubmitState({ state: "success", receipt: followUpReceipt });
        } else {
          const message = outcome.failure === "processing"
            ? fb.followUp.processing
            : outcome.failure === "unverified"
              ? fb.followUp.unverified
              : undefined;
          const failure: FeedbackFailure = outcome.failure === "not_found"
            ? { code: "missing" }
            : outcome.failure === "invalid"
              ? { code: "invalid" }
              : outcome.failure === "duplicate"
                ? { code: "duplicate" }
                : outcome.failure === "too_large"
                  ? { code: "too_large" }
                  : outcome.failure === "rate_limited"
                    ? { code: "rate_limited" }
                    : outcome.failure === "upstream"
                      ? { code: "upstream" }
                      : outcome.failure === "http"
                        ? { code: "http", status: 0 }
                        : { code: "unavailable" };
          setSubmitState({ state: "failure", failure, ...(message ? { message } : {}) });
        }
      } finally {
        setSubmitting(false);
      }
      return;
    }

    try {
      const payload = buildFeedbackPayload({
        kind,
        title: titleForPayload(),
        body: finalBody,
        contact: contactType ? { type: contactType, value: contact.trim() } : undefined,
        meta,
        diagnostics: includeDiagnostics ? diagnostics : undefined,
        images: images.length > 0 ? images : undefined,
      });
      const outcome = await submitFeedback(payload);
      if (outcome.ok) {
        saveFeedbackRecord(storage(), buildFeedbackRecord({
          receipt: outcome.receipt,
          kind,
          title: payload.title,
          body: redactedBody,
          submittedAt: outcome.createdAt,
        }));
        clearFeedbackDraft(storage());
        setHistory(loadFeedbackHistory(storage()));
        setImages([]);
        setImageError(undefined);
        setSkippedImages(0);
        setSubmitState({ state: "success", receipt: outcome.receipt });
      } else {
        setSubmitState({ state: "failure", failure: outcome.failure });
      }
    } finally {
      setSubmitting(false);
    }
  }

  function leaveFollowUp(): void {
    const draft = loadFeedbackDraft(storage());
    setKind(draft.kind);
    setBody(draft.body);
    setContact(draft.contact);
    setReproducibility(draft.reproducibility);
    setImpact(draft.impact);
    setIncludeDiagnostics(draft.includeDiagnostics);
    setFollowUpReceipt(undefined);
    setSubmitState({ state: "idle" });
    setTab("history");
  }

  function deleteRecord(receipt: string): void {
    setHistory(removeFeedbackRecord(storage(), receipt));
    setChecking((current) => current.filter((item) => item !== receipt));
    setStatusNote((current) => {
      const next = { ...current };
      delete next[receipt];
      return next;
    });
  }

  function statusLabelFor(record: FeedbackRecord): string {
    const note = statusNote[record.receipt];
    if (checking.includes(record.receipt)) return fb.history.status.checking;
    if (note === "failed") return fb.history.status.failed;
    if (note === "no-record") return fb.history.status.noRecord;
    return fb.history.status[record.status] ?? fb.history.status.submitted;
  }

  async function checkStatus(receipt: string): Promise<void> {
    if (checking.includes(receipt)) return;
    setChecking((current) => [...current, receipt]);
    setStatusNote((current) => {
      const next = { ...current };
      delete next[receipt];
      return next;
    });
    try {
      const result = await fetchFeedbackStatus(receipt, readFeedbackInstallId(storage()));
      if (result.ok) {
        setHistory(updateFeedbackRecord(
          storage(),
          receipt,
          buildFeedbackStatusPatch(result.status, new Date().toISOString()),
        ));
      } else {
        setStatusNote((current) => ({
          ...current,
          [receipt]: result.failure === "no_record" ? "no-record" : "failed",
        }));
        // Throttle a failing or unknown receipt instead of retrying it on
        // every visit; the row's refresh control still asks on demand.
        setHistory(updateFeedbackRecord(storage(), receipt, {
          statusCheckedAt: new Date().toISOString(),
        }));
      }
    } finally {
      setChecking((current) => current.filter((item) => item !== receipt));
    }
  }

  useEffect(() => {
    if (!open || tab !== "history") return;
    const records = loadFeedbackHistory(storage());
    const stale = records.filter((record) => (
      !record.statusCheckedAt
      || Date.now() - Date.parse(record.statusCheckedAt) > STATUS_REFRESH_MS
    )).slice(0, STATUS_REFRESH_LIMIT);
    for (const record of stale) void checkStatus(record.receipt);
    // Only when the tab opens: a status read is a GitHub round trip, not
    // something to repeat on every history write.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tab]);

  async function addImages(files: FileList | null): Promise<void> {
    if (!files || files.length === 0 || preparingImages) return;
    setPreparingImages(true);
    setImageError(undefined);
    try {
      const result = await prepareFeedbackImages(Array.from(files), images);
      setImages(result.images);
      setImageError(result.error);
      // The count describes this pick, so a pick that fits says nothing.
      setSkippedImages(result.skipped);
    } finally {
      setPreparingImages(false);
      // Clear the input so picking the same file again still fires `change`.
      if (imageInputRef.current) imageInputRef.current.value = "";
    }
  }

  function removeImage(index: number): void {
    setImages((current) => current.filter((_, position) => position !== index));
    setImageError(undefined);
    // The count described the pick that filled the cap; removing a thumbnail
    // starts the next pick from a free slot.
    setSkippedImages(0);
  }

  async function copyReceipt(receipt: string): Promise<void> {
    setCopyState(await copyToClipboard(receipt) ? "copied" : "failed");
  }

  function openIssueFromFailure(): void {
    openIssueDraft(errorIssueUrl(titleForPayload(), fullText()));
  }

  if (!open) return null;

  return (
    <div className="modal-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <section
        aria-labelledby="feedback-title"
        aria-modal="true"
        className="modal-panel feedback-dialog"
        onPointerDown={(event) => event.stopPropagation()}
        ref={panel}
        role="dialog"
        tabIndex={-1}
      >
        <header className="modal-header">
          {/* No chip: the title already says what this dialog is (#1712). */}
          <h2 id="feedback-title">{followUpReceipt ? fb.followUp.title : fb.dialogTitle}</h2>
          <button aria-label={TEXT.dialog.close} className="modal-close" onClick={close} title={TEXT.dialog.close} type="button">
            ×
          </button>
        </header>

        {followUpReceipt ? (
          <p className="feedback-followup-banner">{fb.followUp.banner(followUpReceipt)}</p>
        ) : (
          <div {...tabs.tabListProps} className="feedback-tabs" role="tablist">
            <button {...tabs.tabProps("compose")} className={tab === "compose" ? "active" : undefined} type="button" onClick={() => setTab("compose")}>{fb.tab.compose}</button>
            <button {...tabs.tabProps("history")} className={tab === "history" ? "active" : undefined} type="button" onClick={() => setTab("history")}>{fb.tab.history}</button>
          </div>
        )}

        {!followUpReceipt && tab === "history" ? (
          <div {...tabs.panelProps("history")} className="feedback-history modal-body" ref={historyView} tabIndex={-1}>
            {history.length === 0 ? <p className="muted">{fb.history.empty}</p> : history.map((record) => (
              <FeedbackHistoryRow
                key={record.receipt}
                record={record}
                kindLabel={KIND_LABELS[record.kind]}
                statusLabel={statusLabelFor(record)}
                deleteLabel={fb.history.delete}
                refreshLabel={fb.history.refresh}
                resultLabel={fb.history.result}
                progressLabels={{
                  notes: fb.history.notes,
                  expand: fb.history.notesExpand,
                  collapse: fb.history.notesCollapse,
                  issue: fb.history.issue,
                  truncated: fb.history.notesTruncated,
                }}
                showResult={!statusNote[record.receipt]}
                checking={checking.includes(record.receipt)}
                followUpLabel={fb.history.followUp}
                onDelete={deleteRecord}
                onRefresh={checkStatus}
                onFollowUp={(receipt) => openFeedback({ followUpReceipt: receipt })}
              />
            ))}
          </div>
        ) : submitState.state === "success" ? (
          <div {...tabs.panelProps("compose")} className="feedback-result modal-body" ref={resultView} tabIndex={-1}>
            <h3>{followUpReceipt ? fb.followUp.successTitle : fb.success.title}</h3>
            <p>{followUpReceipt ? fb.followUp.successNote : fb.success.note}</p>
            <div className="feedback-receipt-banner">{submitState.receipt}</div>
            <div className="feedback-actions">
              {followUpReceipt ? null : (
                <button className="primary-button" type="button" onClick={() => void copyReceipt(submitState.receipt)}>
                  {copyState === "copied" ? fb.success.copied : fb.success.copyReceipt}
                </button>
              )}
              <button className="secondary-button" type="button" onClick={() => {
                if (followUpReceipt) leaveFollowUp();
                else close();
              }}>{followUpReceipt ? fb.followUp.done : fb.success.done}</button>
            </div>
          </div>
        ) : submitState.state === "failure" ? (
          <div {...tabs.panelProps("compose")} className="feedback-result feedback-failure modal-body" ref={resultView} tabIndex={-1}>
            <h3>{submitState.message ?? FAILURE_MESSAGES[submitState.failure.code]}</h3>
            {submitState.failure.code === "duplicate" && submitState.failure.receipt ? (
              <div className="feedback-receipt-banner">{submitState.failure.receipt}</div>
            ) : null}
            {submitState.failure.code === "invalid" && submitState.failure.fields ? (
              <div className="feedback-field-errors">
                <p>{fb.failure.fieldsTitle}</p>
                <ul>
                  {Object.entries(submitState.failure.fields).map(([field, reason]) => (
                    <li key={field}><code>{field}</code> {reason}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            <p>{fb.failure.kept}</p>
            <div className="feedback-actions">
              <button className="secondary-button" type="button" onClick={() => void copyToClipboard(fullText()).then((ok) => setCopyState(ok ? "copied" : "failed"))}>
                {copyState === "copied" ? fb.success.copied : fb.failure.copyAll}
              </button>
              <button className="secondary-button" type="button" onClick={openIssueFromFailure}>{fb.failure.openIssue}</button>
              <button className="secondary-button" type="button" onClick={() => setSubmitState({ state: "idle" })}>{fb.back}</button>
            </div>
          </div>
        ) : (
          <div {...tabs.panelProps("compose")} className="feedback-form modal-body">
            {followUpReceipt ? null : (
              <div className="feedback-kind" role="radiogroup" aria-label={fb.kind.label}>
                {FEEDBACK_KINDS.map((option) => (
                  <button className={kind === option ? "active" : undefined} key={option} role="radio" aria-checked={kind === option} type="button" onClick={() => setKind(option)}>
                    {KIND_LABELS[option]}
                  </button>
                ))}
              </div>
            )}

            <label className="feedback-field">
              <span>{followUpReceipt ? fb.followUp.label : fb.body.label}</span>
              <textarea
                autoFocus
                className="feedback-body"
                maxLength={bodyBudget}
                onChange={(event) => { setBody(event.target.value); setPiiConfirmed(false); }}
                placeholder={followUpReceipt ? fb.followUp.placeholder : fb.body.placeholder}
                rows={6}
                value={body}
              />
              <span className="feedback-counter">{fb.body.counter(trimmedBody.length, bodyBudget)}</span>
            </label>
            {showBodyTooShort ? <p className="feedback-inline-error" role="status">{fb.body.tooShort(followUpReceipt ? FEEDBACK_FOLLOW_UP_MIN_BODY : FEEDBACK_MIN_BODY)}</p> : null}

            {/* Attachments belong to the description, so they sit right under it
                instead of trailing the submit button across the dialog. */}
            <div className="feedback-images">
              <div className="feedback-images-head">
                <div className="feedback-images-title">
                  <span>{fb.images.label}</span>
                  <small>{fb.images.privacy}</small>
                </div>
                <input
                  accept={FEEDBACK_IMAGE_ACCEPT}
                  className="feedback-image-input"
                  multiple
                  onChange={(event) => void addImages(event.target.files)}
                  ref={imageInputRef}
                  type="file"
                />
                <button
                  className="secondary-button feedback-image-add"
                  disabled={submitting || preparingImages || images.length >= FEEDBACK_MAX_IMAGES}
                  onClick={() => imageInputRef.current?.click()}
                  type="button"
                >
                  {images.length >= FEEDBACK_MAX_IMAGES
                    ? fb.images.limit(FEEDBACK_MAX_IMAGES)
                    : fb.images.add}
                </button>
              </div>
              {images.length > 0 ? (
                <ul className="feedback-image-list">
                  {images.map((image, index) => (
                    <li className="feedback-image-item" key={`${image.name}-${index}`}>
                      <img alt={image.name} src={`data:${image.mime};base64,${image.data}`} />
                      <button
                        aria-label={fb.images.remove}
                        className="feedback-image-remove"
                        disabled={submitting}
                        onClick={() => removeImage(index)}
                        title={fb.images.remove}
                        type="button"
                      >
                        ×
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
              {preparingImages ? <p className="feedback-hint" role="status">{fb.images.preparing}</p> : null}
              {skippedImages > 0 ? (
                <p className="feedback-hint" role="status">
                  {fb.images.truncated(FEEDBACK_MAX_IMAGES, skippedImages)}
                </p>
              ) : null}
              {imageError ? <p className="feedback-inline-error" role="status">{fb.images.error[imageError]}</p> : null}
            </div>

            {/* One row while there is room, fewer columns as the window narrows. */}
            {followUpReceipt ? null : <div className="feedback-meta-grid">
              <label className="feedback-field">
                <span>{fb.contact.label}</span>
                <input
                  className="feedback-contact"
                  onChange={(event) => setContact(event.target.value)}
                  placeholder={fb.contact.placeholder}
                  value={contact}
                />
              </label>
              {showTriage ? (
                <>
                  <label className="feedback-field">
                    <span>{fb.reproducibility.label}</span>
                    <select value={reproducibility} onChange={(event) => setReproducibility(event.target.value)}>
                      <option value="">{fb.selectPlaceholder}</option>
                      {REPRODUCIBILITY_OPTIONS.map((option) => <option key={option} value={option}>{optionLabel(REPRODUCIBILITY_LABELS, option)}</option>)}
                    </select>
                  </label>
                  <label className="feedback-field">
                    <span>{fb.impact.label}</span>
                    <select value={impact} onChange={(event) => setImpact(event.target.value)}>
                      <option value="">{fb.selectPlaceholder}</option>
                      {IMPACT_OPTIONS.map((option) => <option key={option} value={option}>{optionLabel(IMPACT_LABELS, option)}</option>)}
                    </select>
                  </label>
                </>
              ) : null}
            </div>}
            {!followUpReceipt && contactInvalid ? <p className="feedback-inline-error" role="status">{fb.contact.invalid}</p> : null}
            {detailsMissing ? <p className="feedback-hint">{fb.requiredHint}</p> : null}

            {followUpReceipt ? null : <div className="feedback-diagnostics">
              <label className="feedback-checkbox">
                <input checked={includeDiagnostics} disabled={!diagnostics} type="checkbox" onChange={(event) => setIncludeDiagnostics(event.target.checked)} />
                <span>{fb.diagnostics.label}</span>
              </label>
              {diagnostics ? (
                <details className="feedback-diagnostics-preview">
                  <summary>{fb.diagnostics.preview}</summary>
                  <pre>{diagnostics}</pre>
                </details>
              ) : <p className="feedback-hint">{fb.diagnostics.none}</p>}
            </div>}

            {piiBlocking ? (
              <div className="feedback-pii">
                <p role="status">{fb.pii.warning(uniquePiiKinds.join("、"))}</p>
                <label className="feedback-checkbox">
                  <input checked={piiConfirmed} type="checkbox" onChange={(event) => setPiiConfirmed(event.target.checked)} />
                  <span>{fb.pii.confirm}</span>
                </label>
              </div>
            ) : null}

            <div className="feedback-actions">
              <button className="primary-button" disabled={!canSubmit} type="button" onClick={() => void submit()}>
                {submitting
                  ? (followUpReceipt ? fb.followUp.submitting : fb.submitting)
                  : (followUpReceipt ? fb.followUp.submit : fb.submit)}
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}