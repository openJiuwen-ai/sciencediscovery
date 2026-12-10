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

import { fetchFeedbackStatus, submitFeedback, submitFeedbackFollowUp, type FeedbackFailure } from "./api/feedback.js";
import { FeedbackHistoryRow } from "./FeedbackHistoryRow.js";
import { FEEDBACK_IMAGE_ACCEPT, prepareFeedbackImages, type ImagePrepareError } from "./feedback-images.js";
import {
  buildFeedbackRecord,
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
} from "./feedback-store.js";
import { openFeedback, subscribeFeedbackOpen, type FeedbackSeed } from "./feedback-open.js";
import { CloseIcon, ImageIcon, SendIcon, SpinnerIcon, TrashIcon } from "./icons.js";
import { useLocale, type MessageKey } from "./i18n/index.js";

declare const __SCIENCE_DISCOVERY_BUILD__: string;

const KIND_LABEL_KEYS: Record<FeedbackKind, MessageKey> = {
  bug: "feedback.kind.bug",
  idea: "feedback.kind.idea",
  other: "feedback.kind.other",
};

const REPRODUCIBILITY_OPTIONS = ["always", "sometimes", "once"];
const IMPACT_OPTIONS = ["blocker", "major", "minor"];

const REPRODUCIBILITY_LABEL_KEYS: Record<string, MessageKey> = {
  always: "feedback.reproducibility.always",
  sometimes: "feedback.reproducibility.sometimes",
  once: "feedback.reproducibility.once",
};

const IMPACT_LABEL_KEYS: Record<string, MessageKey> = {
  blocker: "feedback.impact.blocker",
  major: "feedback.impact.major",
  minor: "feedback.impact.minor",
};

const FAILURE_MESSAGE_KEYS: Record<FeedbackFailure["code"], MessageKey> = {
  network: "feedback.failure.network",
  timeout: "feedback.failure.timeout",
  forbidden: "feedback.failure.forbidden",
  rate_limited: "feedback.failure.rateLimited",
  duplicate: "feedback.failure.duplicate",
  too_large: "feedback.failure.tooLarge",
  unavailable: "feedback.failure.unavailable",
  upstream: "feedback.failure.unavailable",
  invalid: "feedback.failure.invalid",
  missing: "feedback.followUp.notFound",
  http: "feedback.failure.network",
};

const HISTORY_STATUS_KEYS: Record<"submitted" | FeedbackStatus, MessageKey> = {
  submitted: "feedback.history.status.submitted",
  received: "feedback.history.status.received",
  "in-progress": "feedback.history.status.in-progress",
  resolved: "feedback.history.status.resolved",
  declined: "feedback.history.status.declined",
  closed: "feedback.history.status.closed",
};

/** On opening the history tab, rows checked within this window are trusted;
 *  everything else is refreshed, at most five at a time. */
const STATUS_REFRESH_MS = 5 * 60 * 1000;
const STATUS_REFRESH_LIMIT = 5;

const IMAGE_ERROR_KEYS: Record<ImagePrepareError, MessageKey> = {
  type: "feedback.images.error.type",
  size: "feedback.images.error.size",
  decode: "feedback.images.error.decode",
};

type SubmitState =
  | { state: "idle" }
  | { state: "success"; receipt: string }
  | { state: "failure"; failure: FeedbackFailure; message?: string };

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

export function FeedbackDialog() {
  const { t, locale } = useLocale();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"compose" | "history">("compose");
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
  const [preparingImages, setPreparingImages] = useState(false);
  const imageInputRef = useRef<HTMLInputElement>(null);

  function optionLabel(map: Record<string, MessageKey>, value: string): string {
    const key = map[value];
    return key ? t(key) : value;
  }

  useEffect(() => subscribeFeedbackOpen((incoming) => {
    const draft = loadFeedbackDraft(storage());
    setSeed(incoming);
    setFollowUpReceipt(incoming?.followUpReceipt);
    setOpen(true);
    setTab("compose");
    setSubmitState({ state: "idle" });
    setPiiConfirmed(false);
    setCopyState("idle");
    setSubmitting(false);
    setImages([]);
    setImageError(undefined);
    setPreparingImages(false);
    setKind(incoming?.kind ?? draft.kind);
    setBody(incoming?.body ?? (incoming?.followUpReceipt ? "" : draft.body));
    setContact(draft.contact);
    setReproducibility(draft.reproducibility);
    setImpact(draft.impact);
    setDiagnostics(incoming?.diagnostics ?? "");
    setIncludeDiagnostics(incoming?.diagnostics ? true : draft.includeDiagnostics);
    setHistory(loadFeedbackHistory(storage()));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), []);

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
    if (showTriage && reproducibility) {
      lines.push(`${t("feedback.reproducibility.label")}: ${optionLabel(REPRODUCIBILITY_LABEL_KEYS, reproducibility)}`);
    }
    if (showTriage && impact) lines.push(`${t("feedback.impact.label")}: ${optionLabel(IMPACT_LABEL_KEYS, impact)}`);
    return lines.length ? `\n\n${lines.join("\n")}` : "";
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showTriage, reproducibility, impact, t]);
  const bodyBudget = FEEDBACK_MAX_BODY - triageSuffix.length;

  /** `maxLength` only stops new keystrokes; text written before a budget change
   *  would stay in the box and get trimmed by the send path without a word.
   *  Clamping keeps the visible text and the budget identical. */
  useEffect(() => {
    setBody((current) => (current.length > bodyBudget ? current.slice(0, bodyBudget) : current));
  }, [bodyBudget]);

  const piiKindLabels = useMemo(() => {
    const labels = new Set<string>();
    for (const hint of piiHints) {
      labels.add(hint.kind === "phone" ? t("feedback.pii.phone") : hint.kind === "id-card" ? t("feedback.pii.idCard") : t("feedback.pii.email"));
    }
    return [...labels];
  }, [piiHints, t]);

  function close(): void {
    if (submitting) return;
    setOpen(false);
  }

  function titleForPayload(): string {
    if (followUpReceipt) return `${t("feedback.followUp.title")} ${followUpReceipt}`;
    return seed?.title ?? deriveFeedbackTitle(body);
  }

  function fullText(): string {
    const lines: string[] = [];
    // A failed follow-up still has to name the report it belongs to; the
    // compose-only fields stay hidden.
    if (followUpReceipt) lines.push(`${t("feedback.followUp.receiptLabel")}: ${followUpReceipt}`);
    if (!followUpReceipt) {
      lines.push(`${t("feedback.kind.label")}: ${t(KIND_LABEL_KEYS[kind])}`);
      if (showTriage && reproducibility) lines.push(`${t("feedback.reproducibility.label")}: ${optionLabel(REPRODUCIBILITY_LABEL_KEYS, reproducibility)}`);
      if (showTriage && impact) lines.push(`${t("feedback.impact.label")}: ${optionLabel(IMPACT_LABEL_KEYS, impact)}`);
      if (includeDiagnostics && diagnostics) lines.push("", `${t("feedback.diagnostics.label")}:`, diagnostics);
    }
    lines.push("", body);
    if (!followUpReceipt && contact.trim()) lines.push("", `${t("feedback.contact.label")}: ${contact.trim()}`);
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
      version: typeof __SCIENCE_DISCOVERY_BUILD__ === "string" ? __SCIENCE_DISCOVERY_BUILD__ : "development",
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
          setSubmitState({ state: "success", receipt: followUpReceipt });
        } else {
          const message = outcome.failure === "processing"
            ? t("feedback.followUp.processing")
            : outcome.failure === "unverified"
              ? t("feedback.followUp.unverified")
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
    if (checking.includes(record.receipt)) return t("feedback.history.status.checking");
    if (note === "failed") return t("feedback.history.status.failed");
    if (note === "no-record") return t("feedback.history.status.noRecord");
    return t(HISTORY_STATUS_KEYS[record.status] ?? "feedback.history.status.submitted");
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
        setHistory(updateFeedbackRecord(storage(), receipt, {
          status: result.status.status,
          result: result.status.result,
          // Always written, including an empty list: a note the maintainer
          // retracted must disappear from the row, not survive as stale text.
          notes: result.status.notes,
          notesTruncated: result.status.notesTruncated,
          issueUrl: result.status.issueUrl,
          statusCheckedAt: new Date().toISOString(),
        }));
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
    } finally {
      setPreparingImages(false);
      // Clear the input so picking the same file again still fires `change`.
      if (imageInputRef.current) imageInputRef.current.value = "";
    }
  }

  function removeImage(index: number): void {
    setImages((current) => current.filter((_, position) => position !== index));
    setImageError(undefined);
  }

  async function copyReceipt(receipt: string): Promise<void> {
    setCopyState(await copyToClipboard(receipt) ? "copied" : "failed");
  }

  /** Shared by the compose footer and the failure view: both hand the draft to
   *  GitHub when the anonymous route is unwanted or unavailable. The text is
   *  redacted like the submit path, because the description can carry server
   *  output (paths, key assignments) that must not reach a shared issue. */
  function openIssue(): void {
    const tabWindow = window.open("about:blank", "_blank");
    if (!tabWindow) return;
    tabWindow.opener = null;
    tabWindow.document.write('<meta name="referrer" content="no-referrer">');
    tabWindow.location.replace(errorIssueUrl(titleForPayload(), redactFeedbackText(fullText())));
  }

  if (!open) return null;

  return (
    <div className="config-backdrop feedback-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <section aria-label={t("feedback.dialogTitle")} aria-modal="true" className="config-panel feedback-dialog" role="dialog">
        <div className="config-header">
          <div><span className="eyebrow">{t("feedback.entry")}</span><h2>{followUpReceipt ? t("feedback.followUp.title") : t("feedback.dialogTitle")}</h2></div>
          <div className="feedback-header-actions">
            {!followUpReceipt && tab === "compose" && submitState.state === "idle" ? (
              <button className="feedback-issue-link" onClick={openIssue} type="button">{t("feedback.openIssue")}</button>
            ) : null}
            <button className="icon-button" onClick={close} aria-label={t("feedback.close")} title={t("feedback.close")}><CloseIcon size={20} /></button>
          </div>
        </div>

        {followUpReceipt ? (
          <p className="feedback-followup-banner">{t("feedback.followUp.banner", { receipt: followUpReceipt })}</p>
        ) : (
          <div className="feedback-tabs" role="tablist">
            <button role="tab" aria-selected={tab === "compose"} className={tab === "compose" ? "active" : undefined} type="button" onClick={() => setTab("compose")}>{t("feedback.tab.compose")}</button>
            <button role="tab" aria-selected={tab === "history"} className={tab === "history" ? "active" : undefined} type="button" onClick={() => setTab("history")}>{t("feedback.tab.history")}</button>
          </div>
        )}

        {!followUpReceipt && tab === "history" ? (
          <div className="feedback-history">
            {history.length === 0 ? <p className="muted">{t("feedback.history.empty")}</p> : history.map((record) => (
              <FeedbackHistoryRow
                key={record.receipt}
                record={record}
                kindLabel={t(KIND_LABEL_KEYS[record.kind])}
                statusLabel={statusLabelFor(record)}
                deleteLabel={t("feedback.history.delete")}
                refreshLabel={t("feedback.history.refresh")}
                resultLabel={t("feedback.history.result")}
                progressLabels={{
                  notes: t("feedback.history.notes"),
                  expand: t("feedback.history.notesExpand"),
                  collapse: t("feedback.history.notesCollapse"),
                  issue: t("feedback.history.issue"),
                  truncated: t("feedback.history.notesTruncated"),
                }}
                showResult={!statusNote[record.receipt]}
                checking={checking.includes(record.receipt)}
                followUpLabel={t("feedback.history.followUp")}
                onDelete={deleteRecord}
                onRefresh={checkStatus}
                onFollowUp={(receipt) => openFeedback({ followUpReceipt: receipt })}
              />
            ))}
          </div>
        ) : submitState.state === "success" ? (
          <div className="feedback-result">
            <h3>{followUpReceipt ? t("feedback.followUp.successTitle") : t("feedback.success.title")}</h3>
            <p>{followUpReceipt ? t("feedback.followUp.successNote") : t("feedback.success.note")}</p>
            <div className="feedback-receipt-banner">{submitState.receipt}</div>
            <div className="feedback-actions">
              {followUpReceipt ? null : (
                <button className="primary-button" type="button" onClick={() => void copyReceipt(submitState.receipt)}>
                  {copyState === "copied" ? t("feedback.success.copied") : t("feedback.success.copyReceipt")}
                </button>
              )}
              <button className="secondary-button" type="button" onClick={() => {
                if (followUpReceipt) leaveFollowUp();
                else close();
              }}>{followUpReceipt ? t("feedback.followUp.done") : t("feedback.success.done")}</button>
            </div>
          </div>
        ) : submitState.state === "failure" ? (
          <div className="feedback-result feedback-failure">
            <h3>{submitState.message ?? t(FAILURE_MESSAGE_KEYS[submitState.failure.code])}</h3>
            {submitState.failure.code === "duplicate" && submitState.failure.receipt ? (
              <div className="feedback-receipt-banner">{submitState.failure.receipt}</div>
            ) : null}
            {submitState.failure.code === "invalid" && submitState.failure.fields ? (
              <div className="feedback-field-errors">
                <p>{t("feedback.failure.fieldsTitle")}</p>
                <ul>
                  {Object.entries(submitState.failure.fields).map(([field, reason]) => (
                    <li key={field}><code>{field}</code> {reason}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            <p>{t("feedback.failure.kept")}</p>
            <div className="feedback-actions">
              <button className="secondary-button" type="button" onClick={() => void copyToClipboard(fullText()).then((ok) => setCopyState(ok ? "copied" : "failed"))}>
                {copyState === "copied" ? t("feedback.success.copied") : t("feedback.failure.copyAll")}
              </button>
              <button className="secondary-button" type="button" onClick={openIssue}>{t("feedback.failure.openIssue")}</button>
              <button className="secondary-button" type="button" onClick={() => setSubmitState({ state: "idle" })}>{t("feedback.back")}</button>
            </div>
          </div>
        ) : (
          <div className="feedback-form">
            {followUpReceipt ? null : <div className="feedback-kind" role="radiogroup" aria-label={t("feedback.kind.label")}>
              {FEEDBACK_KINDS.map((option) => (
                <button className={kind === option ? "active" : undefined} key={option} role="radio" aria-checked={kind === option} type="button" onClick={() => setKind(option)}>
                  {t(KIND_LABEL_KEYS[option])}
                </button>
              ))}
            </div>}

            <label>
              <span>{t("feedback.body.label")}</span>
              <textarea
                autoFocus
                className="feedback-body"
                maxLength={bodyBudget}
                onChange={(event) => { setBody(event.target.value); setPiiConfirmed(false); }}
                placeholder={followUpReceipt ? t("feedback.followUp.placeholder") : t("feedback.body.placeholder")}
                rows={6}
                value={body}
              />
              <span className="feedback-counter">{t("feedback.body.counter", { count: trimmedBody.length, max: bodyBudget })}</span>
            </label>
            {showBodyTooShort ? <p className="feedback-inline-error" role="status">{t("feedback.body.tooShort", { min: followUpReceipt ? FEEDBACK_FOLLOW_UP_MIN_BODY : FEEDBACK_MIN_BODY })}</p> : null}

            {/* Attachments belong to the description, so they sit right under it
                instead of trailing the submit button across the dialog. */}
            <div className="feedback-images">
              <div className="feedback-images-head">
                <div className="feedback-images-title">
                  <span>{t("feedback.images.label")}</span>
                  <small>{t("feedback.images.privacy")}</small>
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
                  <ImageIcon size={14} />
                  {images.length >= FEEDBACK_MAX_IMAGES
                    ? t("feedback.images.limit", { max: FEEDBACK_MAX_IMAGES })
                    : t("feedback.images.add")}
                </button>
              </div>
              {images.length > 0 ? (
                <ul className="feedback-image-list">
                  {images.map((image, index) => (
                    <li className="feedback-image-item" key={`${image.name}-${index}`}>
                      <img alt={image.name} src={`data:${image.mime};base64,${image.data}`} />
                      <button
                        aria-label={t("feedback.images.remove")}
                        className="feedback-image-remove"
                        disabled={submitting}
                        onClick={() => removeImage(index)}
                        title={t("feedback.images.remove")}
                        type="button"
                      >
                        <TrashIcon size={12} />
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
              {preparingImages ? <p className="feedback-hint" role="status">{t("feedback.images.preparing")}</p> : null}
              {imageError ? <p className="feedback-inline-error" role="status">{t(IMAGE_ERROR_KEYS[imageError])}</p> : null}
            </div>

            {/* The dialog is wide, so contact and the two triage selects share
                one row while wrapping to fewer columns as the window narrows. */}
            {followUpReceipt ? null : <div className="feedback-meta-grid">
              <label>
                <span>{t("feedback.contact.label")}</span>
                <input
                  className="feedback-contact"
                  onChange={(event) => setContact(event.target.value)}
                  placeholder={t("feedback.contact.placeholder")}
                  value={contact}
                />
              </label>
              {showTriage ? (
                <>
                  <label>
                    <span>{t("feedback.reproducibility.label")}</span>
                    <select value={reproducibility} onChange={(event) => setReproducibility(event.target.value)}>
                      <option value="">{t("feedback.selectPlaceholder")}</option>
                      {REPRODUCIBILITY_OPTIONS.map((option) => <option key={option} value={option}>{optionLabel(REPRODUCIBILITY_LABEL_KEYS, option)}</option>)}
                    </select>
                  </label>
                  <label>
                    <span>{t("feedback.impact.label")}</span>
                    <select value={impact} onChange={(event) => setImpact(event.target.value)}>
                      <option value="">{t("feedback.selectPlaceholder")}</option>
                      {IMPACT_OPTIONS.map((option) => <option key={option} value={option}>{optionLabel(IMPACT_LABEL_KEYS, option)}</option>)}
                    </select>
                  </label>
                </>
              ) : null}
            </div>}
            {!followUpReceipt && contactInvalid ? <p className="feedback-inline-error" role="status">{t("feedback.contact.invalid")}</p> : null}
            {detailsMissing ? <p className="feedback-hint">{t("feedback.requiredHint")}</p> : null}

            {followUpReceipt ? null : <div className="feedback-diagnostics">
              <label className="feedback-checkbox">
                <input checked={includeDiagnostics} disabled={!diagnostics} type="checkbox" onChange={(event) => setIncludeDiagnostics(event.target.checked)} />
                <span>{t("feedback.diagnostics.label")}</span>
              </label>
              {diagnostics ? (
                <details className="feedback-diagnostics-preview">
                  <summary>{t("feedback.diagnostics.preview")}</summary>
                  <pre>{diagnostics}</pre>
                </details>
              ) : <p className="feedback-hint">{t("feedback.diagnostics.none")}</p>}
            </div>}

            {piiBlocking ? (
              <div className="feedback-pii">
                <p role="status">{t("feedback.pii.warning", { kinds: piiKindLabels.join(t("plugins.listSeparator")) })}</p>
                <label className="feedback-checkbox">
                  <input checked={piiConfirmed} type="checkbox" onChange={(event) => setPiiConfirmed(event.target.checked)} />
                  <span>{t("feedback.pii.confirm")}</span>
                </label>
              </div>
            ) : null}

            <div className="feedback-actions">
              <button className="primary-button" disabled={!canSubmit} type="button" onClick={() => void submit()}>
                {submitting ? <span className="feedback-button-copy"><SpinnerIcon size={14} />{followUpReceipt ? t("feedback.followUp.submitting") : t("feedback.submitting")}</span> : <span className="feedback-button-copy"><SendIcon size={14} />{followUpReceipt ? t("feedback.followUp.submit") : t("feedback.submit")}</span>}
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}