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
 * Idea Tree parameters, for one conversation or for the deployment.
 *
 * The card opens from 会话设置's `idea-tree` row, and from a `/idea-tree-team`
 * command that is waiting for its parameters. It reads the global settings and
 * offers exactly three actions: 确认 (write this conversation's override, then
 * let the shell start the research), 取消 (write nothing), and 覆盖全局设置
 * (write the deployment's defaults, which every conversation without an
 * override follows from then on).
 *
 * 跟随全局设置 is gone on purpose: an override is undone by putting every field
 * back to the deployment value and confirming, which writes the empty override
 * the Session normalizer already understands.
 *
 * The fields are drawn with the same Group/Row/Select the Idea Tree settings
 * page uses, so the card reads as that form rather than a lookalike, and the
 * actions carry the evolve dialog's own button classes.
 *
 * The five fields are the ones the settings catalog exposes; the per-call token
 * cap that used to sit among them was removed (#1281) and is not offered here.
 */

import { useEffect, useRef, useState } from "react";

import type { IdeaTreeSettingsDetails, IdeaTreeSettingsOverride, RuntimeSettingsDetails, UpdateIdeaTreeSettingsRequest } from "@sciencediscovery/schema";

import type { ApiClient } from "../../api/client.js";
import { ApiRequestError } from "../../api/client.js";
import { getEvolveStatus, type EvolveStatus } from "../../api/evolve.js";
import { getSessionSettings, updateSession } from "../../api/sessions.js";
import { getIdeaTreeSettings, updateIdeaTreeSettings } from "../../api/settings.js";
import { TEXT } from "../../text.js";
import { useDialogFocusTrap } from "../use-dialog-focus-trap.js";
import { claimsEscape } from "../dialog-escape.js";
import { ListSelect } from "../settings/ListSelect.js";
import { Group, Row } from "../settings/rows.js";

const t = TEXT.ideaTreeOverride;
const fields = TEXT.settings.system.ideaTree;

/** Only the fields this Session means to change. Sending all five would pin the
 *  whole set at the global values of the moment, so a later global edit would
 *  stop reaching this Session — the opposite of what the override is for. */
function overrideOf(
  settings: IdeaTreeSettingsDetails,
  inherited: IdeaTreeSettingsDetails,
): IdeaTreeSettingsOverride {
  const override: IdeaTreeSettingsOverride = {};
  if (settings.templateId !== inherited.templateId) override.templateId = settings.templateId;
  if (settings.explorationIntensity !== inherited.explorationIntensity) {
    override.explorationIntensity = settings.explorationIntensity;
  }
  if (settings.scoreDirection !== inherited.scoreDirection) override.scoreDirection = settings.scoreDirection;
  if (settings.maxDepth !== inherited.maxDepth) override.maxDepth = settings.maxDepth;
  if (settings.maxNodes !== inherited.maxNodes) override.maxNodes = settings.maxNodes;
  return override;
}

/** A number the card may hold. Both write paths reject anything else — the
 *  Session normalizer wants an integer in range, the global editor the same — so
 *  an emptied box or `3.5` keeps the previous value instead of producing a form
 *  that cannot be saved. */
function integerFrom(raw: string, min: number, max: number, fallback: number): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) return fallback;
  return value;
}

const TEMPLATES = [
  { label: fields.templateGeneral, value: "scientific-hypothesis-general/v1" },
  { label: fields.templateWater, value: "water-treatment-materials/v1" },
];
const INTENSITIES = [
  { label: fields.quick, value: "quick" },
  { label: fields.standard, value: "standard" },
  { label: fields.deep, value: "deep" },
];
const DIRECTIONS = [
  { label: fields.maximize, value: "maximize" },
  { label: fields.minimize, value: "minimize" },
];

/** What a select shows for a value, for the deployment note beside a row. */
function labelOf(options: ReadonlyArray<{ label: string; value: string }>, value: string): string {
  return options.find((option) => option.value === value)?.label ?? value;
}

/** The row's hint, plus the deployment value it inherits and whether this
 *  conversation has moved away from it.
 *
 *  Showing the inherited value is what makes "put the field back to the
 *  deployment value and confirm" an actionable undo now that 跟随全局设置 is
 *  gone: without it the reader has no way to see what they would be going back
 *  to. */
function withGlobal(hint: string, inherited: string, overridden: boolean): string {
  return `${hint} · ${t.globalValue(inherited)}${overridden ? ` · ${t.overridden}` : ""}`;
}

export function IdeaTreeOverrideDialog({
  client,
  onClose,
  onConfirm,
  sessionId,
  seedsCommand,
}: {
  client: ApiClient;
  onClose: () => void;
  /** Present when an Idea Tree command is waiting for this card: confirming
   *  writes the Session override and then lets the shell send the command. */
  onConfirm?: () => void;
  /** The conversation whose research settings would change; absent on the
   *  landing page, where there is nothing to override yet. */
  sessionId?: string;
  /** This card was opened from the settings row, so its confirm is also the
   *  write that makes the token mean anything. A confirm that could not write is
   *  then not allowed at all: a token placed on the deployment values while the
   *  hint promises "these values" is the one outcome the card must not produce. */
  seedsCommand?: boolean;
}) {
  const [draft, setDraft] = useState<IdeaTreeSettingsDetails>();
  /** The deployment values: what each field falls back to, and what a Session
   *  override is measured against. */
  const [inherited, setInherited] = useState<IdeaTreeSettingsDetails>();
  /** The values the card opened with — global plus this Session's pins. The
   *  global write is measured against these, so opening a pinned Session and
   *  pressing 覆盖全局设置 without editing cannot write the pin into the
   *  deployment. */
  const [opened, setOpened] = useState<IdeaTreeSettingsDetails>();
  /** What this Session pins, as the server has it. The form is rebuilt from the
   *  deployment *plus* these after any global write: showing the deployment
   *  alone would hide a pin that is still in force, and the card would claim the
   *  conversation moved to a value it does not run with. */
  const [pins, setPins] = useState<IdeaTreeSettingsOverride>({});
  /** Whether this Session pins anything today, which is what 跟随全局 can undo. */
  const [hasOverride, setHasOverride] = useState(false);
  const [status, setStatus] = useState<"loading" | "idle" | "saving" | "session" | "global" | "unchanged" | "failed">("loading");
  const [failure, setFailure] = useState<string>();
  /** The sidecar is down and the stored settings are only this deployment's
   *  defaults. The card then says so instead of drawing values the research
   *  cannot run with: `GET /api/settings/idea-tree` keeps answering 200 from the
   *  store while Evolve is unavailable, so readiness is its own probe. */
  const [unavailable, setUnavailable] = useState(false);
  /** Set the moment the card is dismissed. A write that resolves afterwards must
   *  not confirm a command the reader cancelled — that would start a long, costly
   *  research against an explicit cancel. */
  const closed = useRef(false);
  // Tab stays inside the dialog while it is open (#1745).
  const panel = useRef<HTMLDivElement>(null);
  useDialogFocusTrap(panel);

  const close = () => {
    closed.current = true;
    onClose();
  };

  useEffect(() => {
    let cancelled = false;
    // Only the latest probe decides the state: if this effect runs again after
    // an unavailable read, a ready answer must clear the alert rather than leave
    // it beside a freshly loaded form. The same last-write-wins rule covers a
    // `failed` message from an earlier read: `markUnavailable` drops it, so the
    // service alert is the only one describing the current state.
    setUnavailable(false);
    // A read that cannot fill the form must also drop whatever the previous
    // read left behind: a stale draft beside the alert would still be writable,
    // and the next write would target whatever session this card now names.
    const markUnavailable = () => {
      setDraft(undefined);
      setOpened(undefined);
      setInherited(undefined);
      setPins({});
      setHasOverride(false);
      // A failure from the previous read no longer describes this card; leaving
      // it would put a second role=alert above the service alert.
      setFailure(undefined);
      setUnavailable(true);
      setStatus("idle");
    };
    // The global values are what every unpinned field follows; the Session's own
    // record says which fields it pinned. Opening on the global values alone
    // would show 5 for a Session that runs with 3, and re-saving would re-pin.
    // Evolve readiness is read alongside them: the settings route hands back the
    // stored defaults even while the sidecar is down, and drawing those as this
    // conversation's values would promise parameters the research cannot use.
    Promise.all([
      getIdeaTreeSettings(client),
      sessionId === undefined ? Promise.resolve(undefined) : getSessionSettings(client, sessionId),
      // Readiness is deliberately fail-closed: a 401, a network blip and a 5xx
      // are indistinguishable from a stopped sidecar here, so every failure
      // removes the form and the alert means "cannot confirm the service is
      // ready", not "the sidecar is definitely down".
      getEvolveStatus(client).catch(() => undefined),
    ])
      .then(([value, session, evolve]: [IdeaTreeSettingsDetails, RuntimeSettingsDetails | undefined, EvolveStatus | undefined]) => {
        if (cancelled) return;
        if (evolve?.state !== "ready") {
          markUnavailable();
          return;
        }
        const pinned = session?.overrides?.ideaTreeOverride ?? {};
        const start = { ...value, ...pinned };
        // A successful read replaces any failure that belonged to an older one.
        setFailure(undefined);
        setDraft(start);
        setOpened(start);
        setInherited(value);
        setPins(pinned);
        setHasOverride(Object.keys(pinned).length > 0);
        setStatus("idle");
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        if (reason instanceof ApiRequestError && reason.status === 503) {
          markUnavailable();
          return;
        }
        setFailure(reason instanceof Error ? reason.message : String(reason));
        setStatus("failed");
      });
    return () => {
      cancelled = true;
    };
  }, [client, sessionId]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onKey = (event: KeyboardEvent) => {
      if (!claimsEscape(event)) return;
      event.preventDefault();
      close();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Unmounting is a dismissal too: a write that lands after it must stay silent.
  useEffect(() => () => { closed.current = true; }, []);

  const patch = (next: Partial<IdeaTreeSettingsDetails>) => {
    setDraft((current) => (current ? { ...current, ...next } : current));
    setStatus("idle");
    setFailure(undefined);
  };

  const saveSession = async () => {
    // Structurally no write can leave this card while it says the service is
    // down, even if a stale draft somehow survived. A waiting command is still
    // the reader's and may leave; the settings row's seed still may not.
    if (unavailable) {
      if (seedsCommand) return;
      // The queued command leaves on the deployment defaults: confirming here
      // means "go", not "the values above are applied", because there was
      // nothing to apply. The settings row's seed is refused for that reason.
      if (!closed.current) onConfirm?.();
      return;
    }
    if (!draft || !sessionId) {
      // The settings row's confirm is what makes its token mean anything, so a
      // confirm that could not write must do nothing: the token would otherwise
      // run on the deployment values while the hint says "with these values".
      if (seedsCommand) return;
      // Otherwise the token the reader typed still has to go back to them.
      if (!closed.current) onConfirm?.();
      return;
    }
    const override = overrideOf(draft, inherited ?? draft);
    const empty = Object.keys(override).length === 0;
    // An empty diff means two different things. With nothing pinned it means the
    // Session already runs with these values, so there is nothing to write. With
    // pins in place it is the natural undo — the reader put every field back to
    // the deployment value — and the write has to happen, or the Session keeps
    // the pins it no longer shows.
    if (empty && !hasOverride) {
      setStatus("session");
      // Nothing to store — but a waiting command still has to leave: the card
      // being confirmed is what lets it out, not the write.
      onConfirm?.();
      return;
    }
    setStatus("saving");
    setFailure(undefined);
    try {
      // The stored pin set becomes exactly this payload — `updateSession`
      // normalizes it on its own. That is safe only because `draft` starts from
      // the pins in force, so every pin the reader kept is in `override`; an
      // empty object is how the normalizer is told "no override".
      await updateSession(client, sessionId, { ideaTreeOverride: override });
      setPins(override);
      setHasOverride(!empty);
      if (closed.current) return;
      setStatus("session");
      onConfirm?.();
    } catch (reason) {
      setFailure(reason instanceof Error ? reason.message : String(reason));
      setStatus("failed");
    }
  };

  const saveGlobal = async () => {
    if (unavailable || !draft) return;
    setStatus("saving");
    setFailure(undefined);
    // Only what this card was used to change. The diff against `inherited`
    // would carry a Session's pins into the deployment as soon as one exists.
    const changed = overrideOf(draft, opened ?? draft);
    const tokensChanged = (draft.maxTokens ?? null) !== (opened?.maxTokens ?? null);
    if (Object.keys(changed).length === 0 && !tokensChanged) {
      setStatus("unchanged");
      return;
    }
    const body: UpdateIdeaTreeSettingsRequest = {
      ...changed,
      ...(tokensChanged ? { maxTokens: draft.maxTokens ?? null } : {}),
    };
    try {
      // Both sides of the diff move: a later Session save would otherwise pin a
      // field at the value it already inherits, and 跟随全局设置 would restore
      // the pre-write numbers. The form is rebuilt from the new deployment plus
      // the pins still in force — `next` alone would drop them from the display
      // while the Session keeps running them.
      const next = await updateIdeaTreeSettings(client, body);
      let inForce = pins;
      if (sessionId !== undefined) {
        try {
          inForce = (await getSessionSettings(client, sessionId)).overrides?.ideaTreeOverride ?? {};
        } catch {
          // A read that fails must not lose the pins the card already knows.
          inForce = pins;
        }
      }
      setInherited(next);
      setPins(inForce);
      setDraft({ ...next, ...inForce });
      setOpened({ ...next, ...inForce });
      setHasOverride(Object.keys(inForce).length > 0);
      setStatus("global");
    } catch (reason) {
      setFailure(reason instanceof Error ? reason.message : String(reason));
      setStatus("failed");
    }
  };

  const busy = status === "saving";

  return (
    <div className="modal-backdrop" onPointerDown={close}>
      <div
        aria-labelledby="idea-tree-override-title"
        aria-modal="true"
        className="modal-panel idea-tree-card"
        onPointerDown={(event) => event.stopPropagation()}
        ref={panel}
        role="dialog"
        tabIndex={-1}
      >
        <header className="modal-header">
          <h2 id="idea-tree-override-title">{t.title}</h2>
          <button aria-label={TEXT.dialog.close} className="modal-close" onClick={close} type="button">
            ×
          </button>
        </header>

        <div className="evolve-create-body">
          {/* While the service is down nothing is written, so the "confirming
              applies these values" sentence would be false. The alert below is
              the only thing this state has to say. */}
          {unavailable ? null : <p className="evolve-create-confirm-hint">{t.hint}</p>}
          {hasOverride ? <p className="evolve-create-confirm-hint" role="note">{t.pinned}</p> : null}

          {status === "loading" ? <p className="status-strip">{t.loading}</p> : null}

          {unavailable ? <p className="idea-panel-unavailable" role="alert">{TEXT.ideaTree.unavailable}</p> : null}

          {draft === undefined ? null : (
            <Group heading={fields.scopeHeading}>
              <Row hintVisible hint={withGlobal(fields.templateHint, labelOf(TEMPLATES, inherited?.templateId ?? draft.templateId), draft.templateId !== inherited?.templateId)} title={fields.template}>
                <ListSelect
                  caption={false}
                  label={fields.template}
                  onChange={(value) => patch({ templateId: value as IdeaTreeSettingsDetails["templateId"] })}
                  choices={TEMPLATES}
                  value={draft.templateId}
                />
              </Row>
              <Row hintVisible hint={withGlobal(fields.intensityHint, labelOf(INTENSITIES, inherited?.explorationIntensity ?? draft.explorationIntensity), draft.explorationIntensity !== inherited?.explorationIntensity)} title={fields.intensity}>
                <ListSelect
                  caption={false}
                  label={fields.intensity}
                  onChange={(value) => patch({ explorationIntensity: value as IdeaTreeSettingsDetails["explorationIntensity"] })}
                  choices={INTENSITIES}
                  value={draft.explorationIntensity}
                />
              </Row>
              <Row hintVisible hint={withGlobal(fields.directionHint, labelOf(DIRECTIONS, inherited?.scoreDirection ?? draft.scoreDirection), draft.scoreDirection !== inherited?.scoreDirection)} title={fields.direction}>
                <ListSelect
                  caption={false}
                  label={fields.direction}
                  onChange={(value) => patch({ scoreDirection: value as IdeaTreeSettingsDetails["scoreDirection"] })}
                  choices={DIRECTIONS}
                  value={draft.scoreDirection}
                />
              </Row>
              <Row hintVisible hint={withGlobal(fields.maxDepthHint, String(inherited?.maxDepth ?? draft.maxDepth), draft.maxDepth !== inherited?.maxDepth)} title={fields.maxDepth}>
                <input
                  aria-label={fields.maxDepth}
                  className="field-input"
                  min={1}
                  max={20}
                  onChange={(event) => patch({ maxDepth: integerFrom(event.target.value, 1, 20, draft.maxDepth) })}
                  type="number"
                  value={draft.maxDepth}
                />
              </Row>
              <Row hintVisible hint={withGlobal(fields.maxNodesHint, String(inherited?.maxNodes ?? draft.maxNodes), draft.maxNodes !== inherited?.maxNodes)} title={fields.maxNodes}>
                <input
                  aria-label={fields.maxNodes}
                  className="field-input"
                  min={2}
                  max={10000}
                  onChange={(event) => patch({ maxNodes: integerFrom(event.target.value, 2, 10_000, draft.maxNodes) })}
                  type="number"
                  value={draft.maxNodes}
                />
              </Row>
            </Group>
          )}

          {sessionId === undefined ? <p className="evolve-create-confirm-hint">{t.noSession}</p> : null}
          {failure === undefined ? null : <p className="evolve-create-blocked" role="alert">{failure}</p>}
          {status === "session" ? <p className="evolve-create-confirm-hint" role="status">{t.savedSession}</p> : null}
          {status === "global" ? <p className="evolve-create-confirm-hint" role="status">{t.savedGlobal}</p> : null}
          {status === "unchanged" ? <p className="evolve-create-confirm-hint" role="status">{t.unchanged}</p> : null}

          <div className="modal-footer">
            <button
              className="evolve-create-submit"
              // Two different guarantees, so two different rules.
              //
              // Releasing a waiting command keeps its old rule: only a failed
              // *read* leaves nothing to save, and a failed write keeps the
              // draft so the reader can press again. The command is theirs; it
              // leaves even when the write cannot happen.
              //
              // Seeding from the settings row is the opposite: it needs a
              // conversation and a draft that was actually read, because the
              // token is placed under exactly what this card wrote. A confirm
              // that could not write would run on the deployment values instead,
              // so it is refused rather than downgraded.
              disabled={busy || (unavailable
                // The service is down, so there is nothing to read or write.
                // A command already waiting on this card still belongs to the
                // reader and must leave; the settings row's seed cannot, because
                // its token promises the values this card would have written.
                ? onConfirm === undefined || seedsCommand
                : (seedsCommand
                  ? sessionId === undefined || draft === undefined
                  : (draft === undefined && (onConfirm === undefined || status !== "failed"))
                    || (sessionId === undefined && onConfirm === undefined)))}
              onClick={() => void saveSession()}
              type="button"
            >
              {onConfirm === undefined ? t.saveSession : t.confirmSend}
            </button>
            <button className="evolve-create-cancel" onClick={close} type="button">{t.cancel}</button>
            <button className="evolve-create-cancel" disabled={busy || unavailable || draft === undefined} onClick={() => void saveGlobal()} type="button">
              {t.saveGlobal}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
