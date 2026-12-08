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
 * The card opens from 会话设置's `研究思路树` row, and from a `/idea-tree-team`
 * command that is waiting for its parameters. It reads the global settings and
 * offers three actions: 取消 (write nothing), 覆盖全局设置 (write the
 * deployment's defaults), and 确定 (write this conversation's override, then
 * let the shell start the research).
 *
 * 跟随全局设置 is gone on purpose: an override is undone by putting every field
 * back to the deployment value and confirming, which writes the empty override
 * the Session normalizer already understands.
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
import { MaximizeBarsGlyph, MinimizeBarsGlyph } from "./glyphs.js";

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
  { label: fields.quick, value: "quick" as const },
  { label: fields.standard, value: "standard" as const },
  { label: fields.deep, value: "deep" as const },
];
const DIRECTIONS = [
  { label: fields.maximize, desc: t.maximizeDesc, value: "maximize" as const },
  { label: fields.minimize, desc: t.minimizeDesc, value: "minimize" as const },
];

/** What a select shows for a value, for the deployment note beside a row. */
function labelOf(options: ReadonlyArray<{ label: string; value: string }>, value: string): string {
  return options.find((option) => option.value === value)?.label ?? value;
}

/** Subtle inherited deployment value tag beside a field so the reader can always
 *  see what releasing a Session pin goes back to. */
function globalTag(inherited: string, overridden: boolean): string {
  return `${t.globalValue(inherited)}${overridden ? ` · ${t.overridden}` : ""}`;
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
   *  write that makes the token mean anything. */
  seedsCommand?: boolean;
}) {
  const [draft, setDraft] = useState<IdeaTreeSettingsDetails>();
  const [inherited, setInherited] = useState<IdeaTreeSettingsDetails>();
  const [opened, setOpened] = useState<IdeaTreeSettingsDetails>();
  const [pins, setPins] = useState<IdeaTreeSettingsOverride>({});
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
      if (seedsCommand) return;
      if (!closed.current) onConfirm?.();
      return;
    }
    const override = overrideOf(draft, inherited ?? draft);
    const empty = Object.keys(override).length === 0;
    if (empty && !hasOverride) {
      setStatus("session");
      onConfirm?.();
      return;
    }
    setStatus("saving");
    setFailure(undefined);
    try {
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
      const next = await updateIdeaTreeSettings(client, body);
      let inForce = pins;
      if (sessionId !== undefined) {
        try {
          inForce = (await getSessionSettings(client, sessionId)).overrides?.ideaTreeOverride ?? {};
        } catch {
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
  const intensityIndex = draft
    ? Math.max(0, INTENSITIES.findIndex((item) => item.value === draft.explorationIntensity))
    : 1;
  const intensityPercent = `${(intensityIndex / (INTENSITIES.length - 1)) * 100}%`;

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
          {hasOverride ? <p className="evolve-create-confirm-hint idea-override-pinned" role="note">{t.pinned}</p> : null}

          {status === "loading" ? <p className="status-strip">{t.loading}</p> : null}

          {unavailable ? <p className="idea-panel-unavailable" role="alert">{TEXT.ideaTree.unavailable}</p> : null}

          {draft === undefined ? null : (
            <div className="idea-override-form">
              <div className="idea-override-field">
                <div className="idea-override-label-row">
                  <span className="idea-override-label">{fields.template}</span>
                  <span className={`idea-override-global${draft.templateId !== inherited?.templateId ? " is-overridden" : ""}`}>
                    {globalTag(labelOf(TEMPLATES, inherited?.templateId ?? draft.templateId), draft.templateId !== inherited?.templateId)}
                  </span>
                </div>
                <ListSelect
                  caption={false}
                  label={fields.template}
                  onChange={(value) => patch({ templateId: value as IdeaTreeSettingsDetails["templateId"] })}
                  choices={TEMPLATES}
                  value={draft.templateId}
                />
                <small className="idea-override-hint">{fields.templateHint}</small>
              </div>

              <div className="idea-override-field">
                <div className="idea-override-label-row">
                  <span className="idea-override-label">{fields.direction}</span>
                  <span className={`idea-override-global${draft.scoreDirection !== inherited?.scoreDirection ? " is-overridden" : ""}`}>
                    {globalTag(labelOf(DIRECTIONS, inherited?.scoreDirection ?? draft.scoreDirection), draft.scoreDirection !== inherited?.scoreDirection)}
                  </span>
                </div>
                <div aria-label={fields.direction} className="idea-direction-cards" role="radiogroup">
                  {DIRECTIONS.map((option) => {
                    const selected = draft.scoreDirection === option.value;
                    return (
                      <button
                        aria-checked={selected}
                        className={`idea-direction-card${selected ? " is-selected" : ""}`}
                        key={option.value}
                        onClick={() => patch({ scoreDirection: option.value })}
                        role="radio"
                        type="button"
                      >
                        <span className="idea-direction-card-head">
                          {option.value === "maximize" ? <MaximizeBarsGlyph size={16} /> : <MinimizeBarsGlyph size={16} />}
                          <strong>{option.label}</strong>
                        </span>
                        <span className="idea-direction-card-desc">{option.desc}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="idea-override-field">
                <div className="idea-override-label-row">
                  <span className="idea-override-label">{fields.intensity}</span>
                  <span className={`idea-override-global${draft.explorationIntensity !== inherited?.explorationIntensity ? " is-overridden" : ""}`}>
                    {globalTag(labelOf(INTENSITIES, inherited?.explorationIntensity ?? draft.explorationIntensity), draft.explorationIntensity !== inherited?.explorationIntensity)}
                  </span>
                </div>
                <small className="idea-override-hint">{fields.intensityHint}</small>
                <div className="idea-intensity-slider">
                  <div className="idea-intensity-track-wrap">
                    <div aria-hidden="true" className="idea-intensity-track">
                      <div className="idea-intensity-fill" style={{ width: intensityPercent }} />
                    </div>
                    <input
                      aria-label={fields.intensity}
                      aria-valuetext={labelOf(INTENSITIES, draft.explorationIntensity)}
                      className="idea-intensity-range"
                      max={INTENSITIES.length - 1}
                      min={0}
                      onChange={(event) => {
                        const next = INTENSITIES[Number(event.target.value)];
                        if (next) patch({ explorationIntensity: next.value });
                      }}
                      step={1}
                      type="range"
                      value={intensityIndex}
                    />
                  </div>
                  <div className="idea-intensity-stops">
                    {INTENSITIES.map((option) => (
                      <button
                        className={`idea-intensity-stop${draft.explorationIntensity === option.value ? " is-active" : ""}`}
                        key={option.value}
                        onClick={() => patch({ explorationIntensity: option.value })}
                        type="button"
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="idea-override-field">
                <div className="idea-override-label-row">
                  <label className="idea-override-label" htmlFor="idea-override-max-depth">{fields.maxDepth}</label>
                  <span className={`idea-override-global${draft.maxDepth !== inherited?.maxDepth ? " is-overridden" : ""}`}>
                    {globalTag(String(inherited?.maxDepth ?? draft.maxDepth), draft.maxDepth !== inherited?.maxDepth)}
                  </span>
                </div>
                <input
                  aria-label={fields.maxDepth}
                  className="field-input idea-override-input"
                  id="idea-override-max-depth"
                  max={20}
                  min={1}
                  onChange={(event) => patch({ maxDepth: integerFrom(event.target.value, 1, 20, draft.maxDepth) })}
                  type="number"
                  value={draft.maxDepth}
                />
                <small className="idea-override-hint">{fields.maxDepthHint}</small>
              </div>

              <div className="idea-override-field">
                <div className="idea-override-label-row">
                  <label className="idea-override-label" htmlFor="idea-override-max-nodes">{fields.maxNodes}</label>
                  <span className={`idea-override-global${draft.maxNodes !== inherited?.maxNodes ? " is-overridden" : ""}`}>
                    {globalTag(String(inherited?.maxNodes ?? draft.maxNodes), draft.maxNodes !== inherited?.maxNodes)}
                  </span>
                </div>
                <input
                  aria-label={fields.maxNodes}
                  className="field-input idea-override-input"
                  id="idea-override-max-nodes"
                  max={10000}
                  min={2}
                  onChange={(event) => patch({ maxNodes: integerFrom(event.target.value, 2, 10_000, draft.maxNodes) })}
                  type="number"
                  value={draft.maxNodes}
                />
                <small className="idea-override-hint">{fields.maxNodesHint}</small>
              </div>
            </div>
          )}

          {sessionId === undefined ? <p className="evolve-create-confirm-hint">{t.noSession}</p> : null}
          {failure === undefined ? null : <p className="evolve-create-blocked" role="alert">{failure}</p>}
          {status === "session" ? <p className="evolve-create-confirm-hint" role="status">{t.savedSession}</p> : null}
          {status === "global" ? <p className="evolve-create-confirm-hint" role="status">{t.savedGlobal}</p> : null}
          {status === "unchanged" ? <p className="evolve-create-confirm-hint" role="status">{t.unchanged}</p> : null}

          <div className="modal-footer">
            <button className="evolve-create-cancel" onClick={close} type="button">{t.cancel}</button>
            <button className="evolve-create-cancel" disabled={busy || unavailable || draft === undefined} onClick={() => void saveGlobal()} type="button">
              {t.saveGlobal}
            </button>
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
          </div>
        </div>
      </div>
    </div>
  );
}
