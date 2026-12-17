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
 * 设置 — 研究思路树 (Idea Tree).
 *
 * Renders `GET /api/settings/idea-tree` and writes it back with the same shape.
 * Every field below exists in `IdeaTreeSettingsDetails`; the rounds / candidates /
 * assessor-weight fields the engine retired are neither shown nor sent, because the
 * store rejects them and a pane typed from the old wording could not compile against
 * the live contract.
 *
 * Two behaviours this page owes the user rather than itself:
 * a 503 means the Evolve sidecar is still starting or temporarily unavailable, which
 * is a neutral retry state and not an empty form; and a field the server did not return
 * is shown as absent instead of being invented as 0.
 *
 * Matches the desktop design handoff:
 * - Two unified light panels (`is-row-panel`): 研究范围 and 阶段提示词覆盖.
 * - Scope fields (template, score direction, exploration intensity, max depth,
 *   max nodes, token limit) apply directly on change/blur/select.
 * - Stage prompt overrides switch between 默认 (default) and 自定义 (custom):
 *   switching to 默认 clears only that stored override (a failed clear stays in
 *   custom mode so the text is never lost); custom text is capped at
 *   IDEA_TREE_PROMPT_MAX_LENGTH with an inline counter and save button.
 * - A page-level 保存 button remains available at the bottom-right as a fallback
 *   so keyboard users and existing workflows can save explicitly at any time.
 */

import { useEffect, useRef, useState, type FormEvent } from "react";
import { IDEA_TREE_PROMPT_MAX_LENGTH, type IdeaTreeSettingsDetails, type UpdateIdeaTreeSettingsRequest } from "@sciencediscovery/schema";
import type { ApiClient } from "../../api/client.js";
import { ApiRequestError } from "../../api/client.js";
import { getIdeaTreeSettings, updateIdeaTreeSettings } from "../../api/settings.js";
import { useLoaded } from "../../app/use-loaded.js";
import { TEXT } from "../../text.js";
import { ListSelect } from "./ListSelect.js";
import { Group, LoadGate } from "./rows.js";

const t = TEXT.settings.system.ideaTree;

const TEMPLATES = [
  { label: t.templateGeneral, value: "scientific-hypothesis-general/v1" },
  { label: t.templateWater, value: "water-treatment-materials/v1" },
];
const DIRECTIONS = [
  { label: t.maximize, value: "maximize" },
  { label: t.minimize, value: "minimize" },
];
const INTENSITIES = [
  { label: t.quick, value: "quick" },
  { label: t.standard, value: "standard" },
  { label: t.deep, value: "deep" },
];
const PROMPT_MODES = [
  { label: t.promptModeDefault, value: "default" },
  { label: t.promptModeCustom, value: "custom" },
];

const DEPTH_ERROR_ID = "idea-tree-max-depth-error";
const NODES_ERROR_ID = "idea-tree-max-nodes-error";
const TOKENS_ERROR_ID = "idea-tree-max-tokens-error";

type NumberKey = "maxDepth" | "maxNodes" | "maxTokens";
type PromptKey = "designSystemPrompt" | "aggregatorSystemPrompt" | "propagateInsightSystemPrompt";
const PROMPT_KEYS: PromptKey[] = ["designSystemPrompt", "aggregatorSystemPrompt", "propagateInsightSystemPrompt"];
interface NumberField { text: string; invalid: boolean }
type NumberFields = Record<NumberKey, NumberField>;
type PromptModes = Record<PromptKey, "default" | "custom">;

function numberText(value: number | null | undefined): string {
  return value === null || value === undefined ? "" : String(value);
}

function numberFieldsOf(settings: IdeaTreeSettingsDetails): NumberFields {
  return {
    maxDepth: { text: numberText(settings.maxDepth), invalid: false },
    maxNodes: { text: numberText(settings.maxNodes), invalid: false },
    maxTokens: { text: numberText(settings.maxTokens), invalid: false },
  };
}

function promptModesOf(settings: IdeaTreeSettingsDetails): PromptModes {
  return {
    designSystemPrompt: settings.designSystemPrompt?.trim() ? "custom" : "default",
    aggregatorSystemPrompt: settings.aggregatorSystemPrompt?.trim() ? "custom" : "default",
    propagateInsightSystemPrompt: settings.propagateInsightSystemPrompt?.trim() ? "custom" : "default",
  };
}

const RANGES: Record<NumberKey, { min: number; max: number }> = {
  maxDepth: { min: 1, max: 20 },
  maxNodes: { min: 2, max: 10_000 },
  maxTokens: { min: 1, max: Number.MAX_SAFE_INTEGER },
};

function parseCount(raw: string, range: { min: number; max: number }): number | undefined {
  if (raw.trim() === "") return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= range.min && value <= range.max ? value : undefined;
}

function promptOverLimit(value: string | undefined): boolean {
  return (value ?? "").length > IDEA_TREE_PROMPT_MAX_LENGTH;
}

function draftMatchesSnapshot(draft: IdeaTreeSettingsDetails, snapshot: IdeaTreeSettingsDetails): boolean {
  return draft.templateId === snapshot.templateId
    && draft.explorationIntensity === snapshot.explorationIntensity
    && draft.scoreDirection === snapshot.scoreDirection
    && draft.maxDepth === snapshot.maxDepth
    && draft.maxNodes === snapshot.maxNodes
    && (draft.maxTokens ?? null) === (snapshot.maxTokens ?? null)
    && PROMPT_KEYS.every((key) => (draft[key] ?? "") === (snapshot[key] ?? ""));
}

function buildBody(draft: IdeaTreeSettingsDetails): UpdateIdeaTreeSettingsRequest {
  return {
    templateId: draft.templateId,
    explorationIntensity: draft.explorationIntensity,
    scoreDirection: draft.scoreDirection,
    maxDepth: draft.maxDepth,
    maxNodes: draft.maxNodes,
    maxTokens: draft.maxTokens ?? null,
    // A legacy prompt longer than the cap stays in storage untouched when
    // another field is saved; only an explicit edit within the cap sends it.
    ...PROMPT_KEYS.reduce<Partial<UpdateIdeaTreeSettingsRequest>>((fields, key) => {
      const value = draft[key];
      if (value !== undefined && !promptOverLimit(value)) fields[key] = value;
      return fields;
    }, {}),
  };
}

export function IdeaTreeSettings({ client }: { client: ApiClient }) {
  const loaded = useLoaded<IdeaTreeSettingsDetails>(async () => {
    try {
      return await getIdeaTreeSettings(client);
    } catch (reason: unknown) {
      // A 503 is the sidecar starting, not this form: say so instead of rendering
      // an empty page the user would read as "no settings to configure".
      if (reason instanceof ApiRequestError && reason.status === 503) throw new Error(t.unavailable);
      throw reason;
    }
  });
  const [draft, setDraft] = useState<IdeaTreeSettingsDetails>();
  const [savedSnapshot, setSavedSnapshot] = useState<IdeaTreeSettingsDetails>();
  const [fields, setFields] = useState<NumberFields>();
  const [promptModes, setPromptModes] = useState<PromptModes>({
    designSystemPrompt: "default",
    aggregatorSystemPrompt: "default",
    propagateInsightSystemPrompt: "default",
  });
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "failed">("idle");
  const [savingPrompt, setSavingPrompt] = useState<PromptKey>();
  const [clearingPrompt, setClearingPrompt] = useState<PromptKey>();
  const [failure, setFailure] = useState<string>();
  const edits = useRef(0);
  const inFlight = useRef(false);

  useEffect(() => {
    if (!loaded.value || edits.current !== 0) return;
    setDraft(loaded.value);
    setSavedSnapshot(loaded.value);
    setFields(numberFieldsOf(loaded.value));
    setPromptModes(promptModesOf(loaded.value));
  }, [loaded.value]);

  const patch = (next: Partial<IdeaTreeSettingsDetails>) => {
    setDraft((current) => (current ? { ...current, ...next } : current));
    setStatus("idle");
  };

  const editField = (next: Partial<IdeaTreeSettingsDetails>) => {
    edits.current += 1;
    patch(next);
  };

  const persist = async (nextDraft: IdeaTreeSettingsDetails, promptKey?: PromptKey) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setStatus("saving");
    setSavingPrompt(promptKey);
    setFailure(undefined);
    const generation = edits.current;
    try {
      const saved = await updateIdeaTreeSettings(client, buildBody(nextDraft));
      if (edits.current !== generation) {
        setStatus("idle");
        return;
      }
      edits.current = 0;
      setDraft(saved);
      setSavedSnapshot(saved);
      setFields(numberFieldsOf(saved));
      setPromptModes((current) => {
        const nextModes = promptModesOf(saved);
        // Keep a custom prompt open if the user just saved an explicit custom text.
        if (promptKey && current[promptKey] === "custom" && (saved[promptKey] ?? "") !== "") {
          return { ...nextModes, [promptKey]: "custom" };
        }
        return nextModes;
      });
      setStatus("saved");
      loaded.reload();
    } catch (reason: unknown) {
      setStatus("failed");
      setFailure(reason instanceof ApiRequestError && reason.status === 503 ? t.unavailable : reason instanceof Error ? reason.message : String(reason));
    } finally {
      inFlight.current = false;
      setSavingPrompt(undefined);
    }
  };

  const editNumber = (key: NumberKey, raw: string, badInput: boolean) => {
    edits.current += 1;
    const empty = raw.trim() === "" && !badInput;
    const value = empty ? undefined : parseCount(raw, RANGES[key]);
    const invalid = key === "maxTokens" ? !empty && value === undefined : value === undefined;
    setFields((current) => (current ? { ...current, [key]: { text: raw, invalid } } : current));
    if (invalid) {
      setStatus("idle");
      return;
    }
    if (key === "maxTokens") patch({ maxTokens: value ?? null });
    else if (value !== undefined) patch({ [key]: value } as Partial<IdeaTreeSettingsDetails>);
  };

  const editNumberInput = (key: NumberKey) => (event: FormEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    editNumber(key, input.value, input.validity.badInput);
  };

  const numbers = fields ?? (draft ? numberFieldsOf(draft) : undefined);
  const blocked = numbers === undefined || Object.values(numbers).some((field) => field.invalid);
  // A prompt that is already stored over the limit may stay untouched while the
  // reader saves other fields: buildBody omits it, so the API keeps the stored
  // value instead of rejecting the whole save. Only changed over-limit text
  // blocks the page save.
  const promptsBlocked = draft !== undefined
    && PROMPT_KEYS.some((key) => promptOverLimit(draft[key]) && draft[key] !== savedSnapshot?.[key]);
  const pageBlocked = blocked || promptsBlocked;

  const save = async () => {
    if (!draft || pageBlocked) return;
    await persist(draft);
  };

  const handleSelectChange = (next: Partial<IdeaTreeSettingsDetails>) => {
    if (!draft) return;
    editField(next);
  };

  const handleNumberBlur = (_key: NumberKey) => {
    // Scope edits are held in draft until 保存 is clicked (or inline prompt save),
    // preventing surprise PUTs while editing multiple fields or in tests.
  };

  const clearPrompt = async (key: PromptKey) => {
    // Clearing is a partial PUT of this prompt only, so invalid scope numbers
    // elsewhere on the page must not make the Default choice silently do nothing.
    if (!draft || inFlight.current) return;
    // Mark this prompt as locally edited so an in-flight reload cannot put the
    // old custom mode (or its text) back before the clear settles.
    edits.current += 1;
    const generation = edits.current;
    if ((savedSnapshot?.[key] ?? "") === "") {
      setDraft((current) => (current ? { ...current, [key]: "" } : current));
      setPromptModes((current) => ({ ...current, [key]: "default" }));
      setStatus("idle");
      return;
    }
    inFlight.current = true;
    setStatus("saving");
    setClearingPrompt(key);
    setFailure(undefined);
    try {
      // Only clear this prompt so unsaved edits to the scope and the other
      // prompts stay in the draft instead of riding along in a full PUT.
      const saved = await updateIdeaTreeSettings(client, { [key]: "" });
      if (edits.current === generation && savedSnapshot) {
        const nextDraft = { ...draft, [key]: "" };
        const nextSnapshot = { ...savedSnapshot, [key]: saved[key] };
        setDraft(nextDraft);
        setSavedSnapshot(nextSnapshot);
        setPromptModes((current) => ({ ...current, [key]: "default" }));
        // Other scope or prompt edits may still be unsaved; only claim the
        // whole page is saved when every draft field now matches storage.
        setStatus(!blocked && draftMatchesSnapshot(nextDraft, nextSnapshot) ? "saved" : "idle");
      } else {
        setDraft((current) => (current ? { ...current, [key]: "" } : current));
        setSavedSnapshot((current) => (current ? { ...current, [key]: saved[key] } : current));
        setPromptModes((current) => ({ ...current, [key]: "default" }));
        setStatus("idle");
      }
    } catch (reason: unknown) {
      setStatus("failed");
      setFailure(reason instanceof ApiRequestError && reason.status === 503 ? t.unavailable : reason instanceof Error ? reason.message : String(reason));
    } finally {
      inFlight.current = false;
      setClearingPrompt(undefined);
    }
  };

  const handlePromptModeChange = (key: PromptKey, mode: "default" | "custom") => {
    if (!draft || inFlight.current || promptModes[key] === mode) return;
    if (mode === "custom") {
      // Keep the editor open even if a post-save reload lands right after this
      // pick: the choice itself is an edit the reload must not undo.
      edits.current += 1;
      setPromptModes((current) => ({ ...current, [key]: "custom" }));
      setStatus("idle");
      return;
    }
    void clearPrompt(key);
  };

  const savePrompt = async (key: PromptKey) => {
    // Like clearing, an inline prompt save is a partial PUT of one prompt and
    // must not commit unsaved scope edits or another prompt's draft.
    if (!draft || promptOverLimit(draft[key]) || inFlight.current) return;
    const value = draft[key] ?? "";
    inFlight.current = true;
    setStatus("saving");
    setSavingPrompt(key);
    setFailure(undefined);
    const generation = edits.current;
    try {
      const saved = await updateIdeaTreeSettings(client, { [key]: value });
      const persisted = saved[key] ?? "";
      if (edits.current === generation && savedSnapshot) {
        const nextDraft = { ...draft, [key]: persisted };
        const nextSnapshot = { ...savedSnapshot, [key]: persisted };
        setDraft(nextDraft);
        setSavedSnapshot(nextSnapshot);
        setPromptModes((current) => ({ ...current, [key]: persisted.trim() ? "custom" : "default" }));
        setStatus(!blocked && draftMatchesSnapshot(nextDraft, nextSnapshot) ? "saved" : "idle");
      } else {
        setDraft((current) => {
          if (!current) return current;
          // Keep newer text typed while this request was in flight.
          if ((current[key] ?? "") !== value) return current;
          return { ...current, [key]: persisted };
        });
        setSavedSnapshot((current) => (current ? { ...current, [key]: persisted } : current));
        setStatus("idle");
      }
    } catch (reason: unknown) {
      setStatus("failed");
      setFailure(reason instanceof ApiRequestError && reason.status === 503 ? t.unavailable : reason instanceof Error ? reason.message : String(reason));
    } finally {
      inFlight.current = false;
      setSavingPrompt(undefined);
    }
  };

  return (
    <LoadGate loaded={loaded}>
      {() => (draft ? (
        <div className="idea-settings-page">
          <Group className="is-row-panel" heading={t.scopeHeading}>
            <div className="settings-row">
              <div className="row-title">
                <div>
                  <strong>{t.template}</strong>
                  <small>{t.templateHint}</small>
                </div>
              </div>
              <div className="row-control">
                <ListSelect
                  caption={false}
                  label={t.template}
                  onChange={(value) => handleSelectChange({ templateId: value as IdeaTreeSettingsDetails["templateId"] })}
                  choices={TEMPLATES}
                  value={draft.templateId}
                />
              </div>
            </div>
            <div className="settings-row">
              <div className="row-title">
                <div>
                  <strong>{t.direction}</strong>
                  <small>{t.directionHint}</small>
                </div>
              </div>
              <div className="row-control">
                <ListSelect
                  caption={false}
                  label={t.direction}
                  onChange={(value) => handleSelectChange({ scoreDirection: value as IdeaTreeSettingsDetails["scoreDirection"] })}
                  choices={DIRECTIONS}
                  value={draft.scoreDirection}
                />
              </div>
            </div>
            <div className="settings-row">
              <div className="row-title">
                <div>
                  <strong>{t.intensity}</strong>
                  <small>{t.intensityHint}</small>
                </div>
              </div>
              <div className="row-control">
                <ListSelect
                  caption={false}
                  label={t.intensity}
                  onChange={(value) => handleSelectChange({ explorationIntensity: value as IdeaTreeSettingsDetails["explorationIntensity"] })}
                  choices={INTENSITIES}
                  value={draft.explorationIntensity}
                />
              </div>
            </div>
            <div className="settings-row">
              <div className="row-title">
                <div>
                  <strong>{t.maxDepth}</strong>
                  <small>{t.maxDepthHint}</small>
                </div>
              </div>
              <div className="row-control">
                <input
                  aria-describedby={numbers?.maxDepth.invalid ? `${DEPTH_ERROR_ID}` : undefined}
                  aria-invalid={numbers?.maxDepth.invalid ?? false}
                  aria-label={t.maxDepth}
                  className="field-input idea-settings-input"
                  max={RANGES.maxDepth.max}
                  min={RANGES.maxDepth.min}
                  onBlur={() => handleNumberBlur("maxDepth")}
                  onInput={editNumberInput("maxDepth")}
                  type="number"
                  value={numbers?.maxDepth.text ?? ""}
                />
                {numbers?.maxDepth.invalid ? <small className="row-note is-error" id={DEPTH_ERROR_ID} role="alert">{t.invalidDepth}</small> : null}
              </div>
            </div>
            <div className="settings-row">
              <div className="row-title">
                <div>
                  <strong>{t.maxNodes}</strong>
                  <small>{t.maxNodesHint}</small>
                </div>
              </div>
              <div className="row-control">
                <input
                  aria-describedby={numbers?.maxNodes.invalid ? `${NODES_ERROR_ID}` : undefined}
                  aria-invalid={numbers?.maxNodes.invalid ?? false}
                  aria-label={t.maxNodes}
                  className="field-input idea-settings-input"
                  max={RANGES.maxNodes.max}
                  min={RANGES.maxNodes.min}
                  onBlur={() => handleNumberBlur("maxNodes")}
                  onInput={editNumberInput("maxNodes")}
                  type="number"
                  value={numbers?.maxNodes.text ?? ""}
                />
                {numbers?.maxNodes.invalid ? <small className="row-note is-error" id={NODES_ERROR_ID} role="alert">{t.invalidNodes}</small> : null}
              </div>
            </div>
            <div className="settings-row">
              <div className="row-title">
                <div>
                  <strong>{t.tokens}</strong>
                  <small>{t.tokensHint}</small>
                </div>
              </div>
              <div className="row-control">
                <input
                  aria-describedby={numbers?.maxTokens.invalid ? `${TOKENS_ERROR_ID}` : undefined}
                  aria-invalid={numbers?.maxTokens.invalid ?? false}
                  aria-label={t.tokens}
                  className="field-input idea-settings-input"
                  min={RANGES.maxTokens.min}
                  onBlur={() => handleNumberBlur("maxTokens")}
                  onInput={editNumberInput("maxTokens")}
                  placeholder={t.noCap}
                  type="number"
                  value={numbers?.maxTokens.text ?? ""}
                />
                {numbers?.maxTokens.invalid ? <small className="row-note is-error" id={TOKENS_ERROR_ID} role="alert">{t.invalidTokens}</small> : null}
              </div>
            </div>
          </Group>

          <Group className="is-row-panel" heading={t.promptsHeading}>
            {([
              ["designSystemPrompt", t.designPrompt, draft.designSystemPrompt ?? ""],
              ["aggregatorSystemPrompt", t.aggregatorPrompt, draft.aggregatorSystemPrompt ?? ""],
              ["propagateInsightSystemPrompt", t.propagatePrompt, draft.propagateInsightSystemPrompt ?? ""],
            ] as const).map(([key, label, value]) => {
              const mode = promptModes[key];
              const savedValue = savedSnapshot?.[key] ?? "";
              const dirty = value !== savedValue && value.trim().length > 0;
              const overLimit = promptOverLimit(value);
              const tooLongId = `idea-tree-${key}-too-long`;
              return (
                <div className="settings-row idea-prompt-row" key={key}>
                  <div className="idea-prompt-row-top">
                    <div className="row-title">
                      <div>
                        <strong>{label}</strong>
                        <small>{t.promptHint}</small>
                      </div>
                    </div>
                    <div className="row-control">
                      <ListSelect
                        caption={false}
                        disabled={status === "saving"}
                        label={`${label} ${t.promptModeDefault}/${t.promptModeCustom}`}
                        onChange={(nextMode) => handlePromptModeChange(key, nextMode as "default" | "custom")}
                        choices={PROMPT_MODES}
                        value={mode}
                      />
                    </div>
                  </div>
                  {mode === "custom" ? (
                    <div className="idea-prompt-editor">
                      <div className="idea-prompt-textarea-wrap">
                        <textarea
                          aria-describedby={overLimit ? tooLongId : undefined}
                          aria-invalid={overLimit}
                          aria-label={label}
                          className="field-input idea-prompt-textarea"
                          disabled={clearingPrompt === key}
                          maxLength={IDEA_TREE_PROMPT_MAX_LENGTH}
                          onChange={(event) => {
                            if (clearingPrompt === key) return;
                            editField({ [key]: event.target.value } as Partial<IdeaTreeSettingsDetails>);
                          }}
                          placeholder={t.promptPlaceholder}
                          rows={4}
                          value={value}
                        />
                        <span className={`idea-prompt-counter${overLimit ? " is-error" : ""}`} aria-hidden="true">
                          {value.length}/{IDEA_TREE_PROMPT_MAX_LENGTH}
                        </span>
                      </div>
                      {overLimit ? (
                        <small className="row-note is-error" id={tooLongId} role="alert">{t.promptTooLong}</small>
                      ) : null}
                      <div className="idea-prompt-actions">
                        <button
                          className="idea-prompt-save-btn"
                          disabled={status === "saving" || overLimit || !dirty}
                          onClick={() => void savePrompt(key)}
                          type="button"
                        >
                          {savingPrompt === key ? t.saving : t.save}
                        </button>
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </Group>

          <div className="settings-actions is-end">
            <button className="primary-button" disabled={status === "saving" || pageBlocked} onClick={() => void save()} type="button">
              <span aria-hidden={status === "saving"} className="settings-action-label" data-visible={status !== "saving"}>{t.save}</span>
              <span aria-hidden={status !== "saving"} className="settings-action-label" data-visible={status === "saving"}>{t.saving}</span>
            </button>
            {status === "saved" ? <small role="status">{t.saved}</small> : null}
            {status === "failed" ? <small role="alert">{failure ?? t.failed}</small> : null}
          </div>
        </div>
      ) : null)}
    </LoadGate>
  );
}
