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

import { useEffect, useRef, useState } from "react";

import type { ApiClient } from "../../api/client.js";
import { isCreditsModel, isCreditsProvider } from "../../auth/credits-model.js";
import {
  clearModelTestResult,
  deleteModel,
  listProviderModels,
  testModel,
  updateModel,
} from "../../api/models.js";
import type { ModelProfile, ModelProvider, ProviderModelList } from "../../api/types.js";
import type { ModelThinkingEffort, ModelThinkingMode } from "@sciencediscovery/schema";
import {
  modelThinkingView,
  THINKING_INHERIT_MODE,
  thinkingSliderChange,
  thinkingSliderIndex,
  thinkingSliderStops,
  thinkingSliderStopCurrent,
  type ThinkingSliderStop,
} from "../../app/model-thinking.js";
import { useLoaded } from "../../app/use-loaded.js";
import type { WorkspaceActions, WorkspaceState } from "../../app/use-workspace.js";
import { formatRelativeTime, formatStamp, TEXT } from "../../text.js";
import { ConfirmDialog } from "../ConfirmDialog.js";
import { ModelForm } from "../ModelForm.js";
import { effectiveModelTimeoutMs, modelTimeoutChange, modelTimeoutSeconds, parseModelTimeoutSeconds } from "../model-timeout.js";
import { modelTestFailure, modelTestFailureLine } from "../model-test-failure.js";
import {
  modelTestDestinationChanged,
  modelTestDiagnostics,
  modelTestProtocolLine,
  modelTestRecordLine,
} from "../model-test-record.js";
import { modelBrand } from "../model-brand.js";
import { modelDisplayName, modelLabel, modelProviderOf, providerName } from "../provider-name.js";
import { ListSelect, type ListChoice } from "./ListSelect.js";
import { Tag } from "./rows.js";
import { SettingsModal } from "./SettingsModal.js";

interface Props {
  actions: WorkspaceActions;
  /** The modal's open state lives in the page header, where the handoff puts
   *  the 添加模型 button; this panel owns the modal it opens. */
  adding: boolean;
  client: ApiClient;
  onAddingChange: (next: boolean) => void;
  /** Whether a HUAWEI account is signed in. The credits model belongs to the
   *  account, so without one it stays listed — it comes back with the next
   *  sign-in — but reads as unavailable rather than as a working model. */
  signedIn: boolean;
  /** The credits models the account gateway has retired, by profile id; absent
   *  until the gateway's list has answered. Only these may be deleted here — the
   *  credits model in use is recreated on every sign-in. */
  staleModelIds?: ReadonlySet<string>;
  state: WorkspaceState;
}

const TONES = ["tone-1", "tone-2", "tone-3", "tone-4", "tone-5", "tone-6"];

/** The newest stored probe in a provider's group, or `undefined` when none of
 *  its models has been tested. The heading states the provider as a whole, so
 *  the newest result is the one that answers "was this reachable last?". */
function newestConnectivityTest(
  profiles: readonly ModelProfile[],
): ModelProfile["lastConnectivityTest"] {
  let newest: ModelProfile["lastConnectivityTest"];
  let newestAt = Number.NEGATIVE_INFINITY;
  let newestIndex = -1;
  for (const [index, profile] of profiles.entries()) {
    const test = profile.lastConnectivityTest;
    if (test === undefined) continue;
    const at = Date.parse(test.testedAt);
    if (Number.isNaN(at) || at < newestAt) continue;
    // Equal timestamps resolve to the later row, the same order the card
    // draws them in; the tie-break is explicit so a heading assertion cannot
    // depend on the loop's implicit last-wins behaviour.
    if (at === newestAt && index <= newestIndex) continue;
    newest = test;
    newestAt = at;
    newestIndex = index;
  }
  return newest;
}

/** What the provider's credential state is, as the heading says it. The token
 *  itself never leaves the service, so this is all a client can state. */
function credentialState(provider: ModelProvider): { className: string; text: string } {
  if (provider.tokenOptional) return { className: "is-optional", text: TEXT.settings.model.tokenOptional };
  return provider.hasApiToken
    ? { className: "is-ok", text: TEXT.settings.model.tokenSaved }
    : { className: "is-missing", text: TEXT.settings.model.tokenMissing };
}

/** The short label under a slider stop; the longer provider-default wording
 *  stays in `aria-valuetext` so the thumb never hides what "默认" means. */
function thinkingStopLabel(stop: ThinkingSliderStop, long = false): string {
  switch (stop.kind) {
    case "auto": return long ? TEXT.settings.model.thinking.modes.auto : TEXT.settings.model.thinking.defaultStop;
    case "off": return TEXT.settings.model.thinking.modes.disabled;
    case "on": return TEXT.settings.model.thinking.modes.enabled;
    case "effort": return stop.effort;
  }
}

/**
 * 设置 › 模型: one card per provider, its profiles as rows inside it, the add
 * button in the page's top corner, and the form in a modal. A profile with no
 * provider record keeps a card of its own, so grouping never hides one.
 *
 * A row's actions are the lifecycle this service actually exposes: test the
 * connection, make the profile the default, and delete. Deletion goes through
 * the app's confirmation dialog because it is the one action here that cannot
 * be undone. A primary model can be replaced in the same confirmation; explicit
 * session choices remain unavailable until the user chooses another model.
 *
 * A row opens in place onto the one field `PUT /api/models` changes without
 * touching the provider, the token, or any session: which model the profile
 * calls, and the name that follows it. For a provider model that field is a
 * dropdown of what the provider reports — the same list 添加模型 chooses from —
 * so switching models never means retyping an id. A standalone profile has no
 * provider to ask, and keeps a free-text name.
 */
export function ModelSettings({ actions, adding, client, onAddingChange, signedIn, staleModelIds, state }: Props) {

  /** Whether the add form holds edits a close would throw away, and whether the
   *  question is on screen. 取消, Escape, the × and the backdrop all leave
   *  through `requestClose`, so one guard covers the three ways out (#1837). */
  const [formDirty, setFormDirty] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const requestClose = () => {
    if (formDirty) setDiscardOpen(true);
    else onAddingChange(false);
  };

  // The form is gone: nothing is left to lose, so neither the flag nor the
  // question may outlive it.
  useEffect(() => {
    if (!adding) {
      setFormDirty(false);
      setDiscardOpen(false);
    }
  }, [adding]);
  const [probing, setProbing] = useState<string>();
  /** The result this visit just produced, shown before the refreshed catalog
   *  comes back. The stored `lastConnectivityTest` is the durable copy. */
  const [probe, setProbe] = useState<Record<string, { ok: boolean; text: string; testedAt?: string }>>({});
  /** The row whose diagnosis was just copied, for the button's 已复制 state. */
  const [copiedId, setCopiedId] = useState<string>();
  /** Which row is open, and the name being typed into it. */
  const [openId, setOpenId] = useState<string>();
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [renameFailure, setRenameFailure] = useState<string>();
  /** The probe limit being typed on the open row, in seconds. */
  const [timeoutDraft, setTimeoutDraft] = useState("");
  /** Whether the reader has edited that box since the row opened or the last
   *  save. An untouched box that loses focus is not a request to store
   *  anything: for a model without a value of its own it holds the inherited
   *  limit. An edited one is, even when the typed number equals what was shown. */
  const [timeoutEdited, setTimeoutEdited] = useState(false);
  const [savingTimeout, setSavingTimeout] = useState(false);
  const [timeoutFailure, setTimeoutFailure] = useState<string>();
  /** A failed delete, kept on the row it belongs to: once the dialog closes the
   *  row is the only thing that still identifies the action. */
  const [rowFailure, setRowFailure] = useState<{ id: string; message: string }>();
  /** The row whose thinking default is being written, and the failure it got
   *  back (#2139). One at a time: the control that wrote it is what reports. */
  const [thinkingSaving, setThinkingSaving] = useState<string>();
  const [thinkingFailure, setThinkingFailure] = useState<{ id: string; message: string }>();
  /** The stop the slider is showing while a drag or save is in flight. Kept
   *  outside the catalog so the thumb follows the pointer without a PUT per
   *  stop and survives the round trip that stores it (#2691). */
  const [thinkingDraft, setThinkingDraft] = useState<{ id: string; index: number }>();
  const thinkingDraftRef = useRef<{ id: string; index: number } | undefined>(undefined);
  /** The row's slider gesture in progress: a pointer drag or a held key. The
   *  value is written once when it settles (pointerup / keyup / stop click). */
  const thinkingGestureRef = useRef<{ id: string } | undefined>(undefined);
  const thinkingSaveInFlight = useRef<string | undefined>(undefined);
  const [visionSaving, setVisionSaving] = useState<string>();
  const [visionFailure, setVisionFailure] = useState<{ id: string; message: string }>();

  const isDefault = (profile: ModelProfile) => profile.id === state.defaultModelId;

  const removeProfile = (profile: ModelProfile, name: string) => {
    actions.confirmAction({
      accept: TEXT.settings.model.delete,
      body: TEXT.settings.model.deleteBody,
      eyebrow: name,
      ...(isDefault(profile) ? {
        modelReplacement: {
          label: TEXT.settings.model.replacement,
          emptyLabel: TEXT.settings.model.leaveUnset,
          // A retired credits model cannot run, so it is no replacement; the
          // names are the ones the rows show.
          models: state.models
            .filter((model) => model.id !== profile.id && !staleModelIds?.has(model.id))
            .map((model) => ({ ...model, name: modelDisplayName(model, state.providers) })),
        },
      } : {}),
      onAccept: async (replacementModelId) => {
        setRowFailure(undefined);
        try {
          await deleteModel(client, profile.id, replacementModelId);
          await actions.refreshCatalog();
        } catch (reason) {
          setRowFailure({
            id: profile.id,
            message: reason instanceof Error ? reason.message : TEXT.settings.model.deleteFailed,
          });
        }
      },
      title: TEXT.settings.model.deleteConfirm(name),
    });
  };

  const toggleRow = (profile: ModelProfile) => {
    const next = openId === profile.id ? undefined : profile.id;
    setOpenId(next);
    // The stored name is prefilled as it is shown here, not as it is stored:
    // the app's own default gateway name is translated on the way out, and the
    // field should start from the words on screen.
    setDraft(next ? providerName(profile.name) : "");
    setRenameFailure(undefined);
    setThinkingDraft(undefined);
    thinkingDraftRef.current = undefined;
    thinkingGestureRef.current = undefined;
    // The box shows the limit a test of this model waits for now, which may be
    // the model's own value or one inherited from the deployment.
    const displayedTimeout = next ? modelTimeoutSeconds(effectiveModelTimeoutMs(profile)) : "";
    setTimeoutDraft(displayedTimeout);
    setTimeoutEdited(false);
    setTimeoutFailure(undefined);
  };

  const saveName = async (profile: ModelProfile) => {
    const name = draft.trim();
    if (name === "") return;
    setSaving(true);
    setRenameFailure(undefined);
    try {
      await updateModel(client, profile, { model: profile.model, name });
      setOpenId(undefined);
      // The name is also the composer's label, so the catalog is what has to be
      // re-read — updating this page's copy alone would leave the menu stale.
      await actions.refreshCatalog();
    } catch (reason) {
      setRenameFailure(reason instanceof Error ? reason.message : TEXT.settings.model.nameFailed);
    } finally {
      setSaving(false);
    }
  };

  /**
   * Save the probe limit of the open row.
   *
   * Seconds are what the reader types; milliseconds are what the service
   * stores. A non-integer or out-of-range entry stays in the box with the
   * reason beside it, so a typo is never written as a clamped value the reader
   * did not ask for. An edited box is saved whenever its number differs from
   * what the model stores. That includes a model which stores nothing and
   * currently inherits the deployment's limit: typing the inherited number
   * makes it the model's own, so the model stops following the deployment.
   */
  const saveTimeout = async (profile: ModelProfile) => {
    // A save already on its way carries this box's number: the box cannot be
    // edited while it is disabled, and losing focus when it is disabled is not
    // a second request.
    if (!timeoutEdited || savingTimeout) return;
    const milliseconds = parseModelTimeoutSeconds(timeoutDraft);
    if (milliseconds === undefined) {
      setTimeoutFailure(TEXT.settings.model.timeoutInvalid);
      return;
    }
    setTimeoutFailure(undefined);
    const change = modelTimeoutChange(profile, milliseconds);
    if (change === undefined) {
      // The model already holds this number.
      setTimeoutEdited(false);
      return;
    }
    setSavingTimeout(true);
    try {
      await updateModel(client, profile, {
        connectivityTimeoutMs: change,
        model: profile.model,
        name: profile.name,
      });
      // The edit ends only once the number is stored. Until then the box shows
      // a limit the service may not hold yet, which a test started from this
      // row has to know.
      setTimeoutEdited(false);
      await actions.refreshCatalog();
    } catch (reason) {
      setTimeoutFailure(reason instanceof Error ? reason.message : TEXT.settings.model.timeoutSaveFailed);
    } finally {
      setSavingTimeout(false);
    }
  };

  /**
   * Save the model's own thinking default (#2139).
   *
   * The whole record is PUT the way every other write on this page is, and the
   * row then renders the catalog answer rather than the submitted values: the
   * service narrows a mode or effort the variant does not accept, so what was
   * stored and what a run will send agree only after that answer.
   */
  const saveThinking = async (
    profile: ModelProfile,
    change: { thinkingEffort?: ModelThinkingEffort; thinkingMode?: ModelThinkingMode },
  ) => {
    // One write at a time: a second pointerup or reset while the first PUT is
    // still on its way would race the answer the row renders.
    if (thinkingSaveInFlight.current !== undefined) return;
    thinkingSaveInFlight.current = profile.id;
    setThinkingSaving(profile.id);
    setThinkingFailure(undefined);
    try {
      await updateModel(client, profile, { model: profile.model, name: profile.name, ...change });
      await actions.refreshCatalog();
    } catch (reason) {
      setThinkingFailure({
        id: profile.id,
        message: reason instanceof Error ? reason.message : TEXT.settings.model.thinking.saveFailed,
      });
    } finally {
      thinkingSaveInFlight.current = undefined;
      setThinkingSaving(undefined);
      setThinkingDraft(undefined);
      thinkingDraftRef.current = undefined;
    }
  };

  /**
   * Save whether the model reads images. A provider's listing or the model
   * catalog sets it when the model is added; a provider that does not say
   * (DeepSeek's own listing, a hand-typed model) leaves it off, and this is
   * where the person turns it on. The sketchpad offers only such models.
   */
  const saveVision = async (profile: ModelProfile, vision: boolean) => {
    setVisionSaving(profile.id);
    setVisionFailure(undefined);
    try {
      await updateModel(client, profile, { model: profile.model, name: profile.name, vision });
      await actions.refreshCatalog();
    } catch (reason) {
      setVisionFailure({
        id: profile.id,
        message: reason instanceof Error ? reason.message : TEXT.settings.model.vision.saveFailed,
      });
    } finally {
      setVisionSaving(undefined);
    }
  };

  /**
   * Test the model from its row.
   *
   * A test started while the row's limit box is edited runs under the number
   * in that box, not under whatever the service stored before: the save that
   * follows an edit may still be on its way, or may have been refused. A box
   * that is edited but is not a valid limit stops the test instead of quietly
   * measuring another value. An untouched box adds nothing, and the service
   * resolves the limit itself.
   */
  const probeModel = async (profile: ModelProfile) => {
    let editedLimitMs: number | undefined;
    if (openId === profile.id && timeoutEdited) {
      editedLimitMs = parseModelTimeoutSeconds(timeoutDraft);
      if (editedLimitMs === undefined) {
        setTimeoutFailure(TEXT.settings.model.timeoutInvalid);
        return;
      }
    }
    setProbing(profile.id);
    try {
      const result = await testModel(client, profile.id, false, editedLimitMs);
      setProbe((current) => ({
        ...current,
        [profile.id]: {
          ok: result.ok,
          testedAt: result.testedAt,
          text: result.ok
            ? TEXT.settings.model.testOk(result.latencyMs)
            : TEXT.settings.model.testFailed(modelTestFailureLine(modelTestFailure(result))),
        },
      }));
      // The service stored the same result before answering; re-reading the
      // catalog is what makes leaving the page lose nothing.
      await actions.refreshCatalog().catch(() => undefined);
    } catch (reason) {
      // The probe threw instead of answering, so no category came back: the line
      // stays the generic one and the thrown sentence follows it as the detail.
      const detail = reason instanceof Error ? reason.message.trim() : "";
      setProbe((current) => ({
        ...current,
        [profile.id]: {
          ok: false,
          text: TEXT.settings.model.testFailed(
            detail === ""
              ? TEXT.errors.generic
              : modelTestFailureLine({ detail, message: TEXT.errors.generic }),
          ),
        },
      }));
    } finally {
      setProbing(undefined);
    }
  };

  /** Paste a stored result as plain text, for a chat or an issue. */
  const copyDiagnostics = async (profile: ModelProfile) => {
    const record = profile.lastConnectivityTest;
    if (!record) return;
    try {
      await navigator.clipboard.writeText(modelTestDiagnostics(record, profile));
      setCopiedId(profile.id);
      window.setTimeout(() => setCopiedId((current) => (current === profile.id ? undefined : current)), 2_000);
    } catch {
      setRowFailure({ id: profile.id, message: TEXT.settings.model.copyFailed });
    }
  };

  /** Forget the stored result without running another probe. */
  const dismissResult = async (profile: ModelProfile) => {
    setRowFailure(undefined);
    try {
      await clearModelTestResult(client, profile.id);
      setProbe((current) => {
        const next = { ...current };
        delete next[profile.id];
        return next;
      });
      await actions.refreshCatalog();
    } catch (reason) {
      setRowFailure({
        id: profile.id,
        message: reason instanceof Error ? reason.message : TEXT.settings.model.dismissFailed,
      });
    }
  };

  const providersById = new Map(state.providers.map((provider) => [provider.id, provider] as const));
  // One card per provider, in the order the catalog lists providers; profiles
  // that name no provider, or a provider the catalog no longer has, keep their
  // own trailing card instead of disappearing (#2368).
  const providerGroups = new Map<string, { profiles: ModelProfile[]; provider: ModelProvider }>(
    state.providers.map((provider) => [provider.id, { profiles: [], provider }] as const),
  );
  const standaloneProfiles: ModelProfile[] = [];
  for (const profile of state.models) {
    const provider = profile.providerId === undefined ? undefined : providersById.get(profile.providerId);
    if (provider === undefined) standaloneProfiles.push(profile);
    else providerGroups.get(provider.id)!.profiles.push(profile);
  }
  // A row's tone follows the flat list it was written in, so grouping does not
  // recolour a model when its provider gains another one.
  const rowIndex = new Map(state.models.map((profile, index) => [profile.id, index] as const));

  const renderRow = (profile: ModelProfile) => {
    const index = rowIndex.get(profile.id) ?? 0;
    const name = providerName(profile.name);
    // A provider-backed profile gets the provider's listing to choose
    // from. Without one there is nothing to list, and the name stays a
    // free-text field.
    const provider = profile.providerId === undefined
      ? undefined
      : providersById.get(profile.providerId);
    // The credits model is owned by the signed-in account: signed out,
    // it stays on the list so the user knows it exists, but none of its
    // actions work until the next sign-in.
    const unavailable = !signedIn && isCreditsModel(profile, provider);
    // A credits model the gateway no longer lists: it cannot run, so this row
    // offers nothing but removing it. `staleModelIds` is absent until the
    // gateway's list has answered, and then nothing is retired. Signed out
    // there is no account whose gateway could have answered, so a credits
    // model is unavailable rather than retired.
    const retired = signedIn && staleModelIds?.has(profile.id) === true;
    const open = openId === profile.id && !unavailable && !retired;
    // Extracted so JSX narrowing survives: repeated indexed access
    // (`probe[profile.id]`) does not narrow under noUncheckedIndexedAccess.
    // A result from this visit wins over the stored one; the stored one
    // is what makes the row survive leaving and reopening the page.
    const stored = profile.lastConnectivityTest;
    const probeResult = probe[profile.id] ?? (stored === undefined ? undefined : {
      ok: stored.ok,
      testedAt: stored.testedAt,
      text: modelTestRecordLine(stored),
    });
    const relative = probeResult?.testedAt === undefined ? "" : formatRelativeTime(probeResult.testedAt);
    // What this variant accepts (#2139): the same contract the run path gated
    // on, so a choice the row offers is one a run can send.
    const thinking = modelThinkingView(profile, state.providers);
    const thinkingStops = thinking.controls.supported ? thinkingSliderStops(thinking) : [];
    const savedStopIndex = thinkingSliderIndex(thinking, thinkingStops);
    const shownStopIndex = Math.min(
      Math.max(thinkingDraft?.id === profile.id ? thinkingDraft.index : savedStopIndex, 0),
      Math.max(thinkingStops.length - 1, 0),
    );
    const shownStop = thinkingStops[shownStopIndex];
    const thinkingSavingRow = thinkingSaving === profile.id;
    const thinkingPercent = thinkingStops.length > 1
      ? `${(shownStopIndex / (thinkingStops.length - 1)) * 100}%`
      : "0%";
    const commitThinkingStop = (stopIndex: number) => {
      const stop = thinkingStops[stopIndex];
      if (stop === undefined || thinkingSaveInFlight.current !== undefined) return;
      if (thinkingSliderStopCurrent(thinking, stop)) {
        setThinkingDraft(undefined);
        thinkingDraftRef.current = undefined;
        return;
      }
      const draft = { id: profile.id, index: stopIndex };
      setThinkingDraft(draft);
      thinkingDraftRef.current = draft;
      void saveThinking(profile, thinkingSliderChange(stop));
    };
    const savedThinking = [
      thinking.mismatch?.mode === undefined ? undefined : `${TEXT.settings.model.thinking.mode} ${thinking.mismatch.mode}`,
      thinking.mismatch?.effort === undefined ? undefined : `${TEXT.settings.model.thinking.effort} ${thinking.mismatch.effort}`,
    ].filter((entry): entry is string => entry !== undefined).join(" / ");
    return (
      <article
        className={`model-row${open ? " is-open" : ""}${unavailable ? " is-unavailable" : ""}`}
        key={profile.id}
      >
        <span className={`model-row-mark ${TONES[index % TONES.length]}`} aria-hidden="true">
          {name.trim().slice(0, 1).toUpperCase()}
        </span>
        <button
          aria-expanded={open}
          className="model-row-main"
          disabled={unavailable || retired}
          onClick={() => toggleRow(profile)}
          title={TEXT.settings.model.expand}
          type="button"
        >
          <span className="model-row-title">
            {/* A provider-backed row speaks the model half because the card's
              * heading names the provider. Without a provider record the stored
              * name is the only name, so the row keeps it whole (#2368). */}
            <strong>{provider === undefined ? name : modelLabel(name)}</strong>
            {isDefault(profile) ? <Tag tone="primary">{TEXT.settings.model.default}</Tag> : null}
            {unavailable ? <Tag tone="off">{TEXT.settings.model.requiresSignIn}</Tag> : null}
            {retired ? <Tag tone="off">{TEXT.settings.model.retired}</Tag> : null}
          </span>
          <small>
            <span className="model-row-name">{profile.model}</span>
            {/* The row is one line with an ellipsis, so a failure's tail —
              * the API's own diagnosis — is cut before it can be read. The
              * title carries the whole line the row cannot show. */}
            {probeResult ? (
              <>
                <span
                  className={`model-row-probe ${probeResult.ok ? "is-ok" : "is-fail"}`}
                  title={probeResult.ok ? TEXT.settings.model.testOkNotice : probeResult.text}
                >
                  {/* The age leads, not trails: a failure sentence is long
                    * enough to reach the ellipsis, and "when" is the half
                    * of 「上次测试」 that would be cut first. */}
                  {relative === "" ? null : (
                    <em className="model-row-probe-note">{`${relative} · `}</em>
                  )}
                  {probeResult.text}
                </span>
                {/* The pass keeps a visible limit on what it proves, on its
                  * own muted line so the verdict stays one short phrase. A
                  * title alone is not reachable by keyboard or touch — the
                  * reader who never hovers is exactly the one the caveat
                  * exists for (#824, #1535). The full sentence stays in the
                  * title. */}
                {probeResult.ok ? (
                  <span
                    className="model-row-probe-caveat"
                    title={TEXT.settings.model.testOkNotice}
                  >{TEXT.settings.model.testOkShort}</span>
                ) : null}
              </>
            ) : null}
          </small>
        </button>
        <div className="model-row-actions">
          {unavailable ? null : retired ? (
            <button
              aria-label={TEXT.settings.model.delete}
              className="model-icon-button"
              onClick={() => removeProfile(profile, modelDisplayName(profile, state.providers))}
              title={TEXT.settings.model.retiredHint}
              type="button"
            >
              <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="15">
                <path d="M4.5 6.5h15M9.5 6.5V4.8c0-.7.6-1.3 1.3-1.3h2.4c.7 0 1.3.6 1.3 1.3v1.7M6.5 6.5l.8 12.2c0 .9.8 1.6 1.7 1.6h6c.9 0 1.7-.7 1.7-1.6l.8-12.2" />
              </svg>
            </button>
          ) : (
            <>
              {isDefault(profile) ? null : (
                <>
                  <button
                    className="link-button"
                    onClick={() => void actions.setDefaultModel(profile.id)}
                    type="button"
                  >
                    {TEXT.settings.model.setDefault}
                  </button>
                  <span aria-hidden="true" className="sep" />
                </>
              )}
              <button
                aria-label={TEXT.settings.model.test}
                className="model-icon-button"
                disabled={probing === profile.id}
                onClick={() => void probeModel(profile)}
                title={TEXT.settings.model.test}
                type="button"
              >
                {probing === profile.id ? <span className="spinner" /> : (
                  <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="15">
                    <path d="M3 12h3l2.2-5 3.4 10 2.6-7 1.8 4H21" />
                  </svg>
                )}
              </button>
              {/* The credits model is recreated by the app on every sign-in,
                  so deleting it only produces a confusing gap until the
                  next reload: it has no delete action. It is recognised the
                  way the app recognises it everywhere else — by the gateway
                  URL too, so a renamed provider does not slip past. */}
              {isCreditsModel(profile, provider) ? null : (
                <button
                  aria-label={TEXT.settings.model.delete}
                  className="model-icon-button"
                  onClick={() => removeProfile(profile, modelDisplayName(profile, state.providers))}
                  title={TEXT.settings.model.delete}
                  type="button"
                >
                  <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="15">
                    <path d="M4.5 6.5h15M9.5 6.5V4.8c0-.7.6-1.3 1.3-1.3h2.4c.7 0 1.3.6 1.3 1.3v1.7M6.5 6.5l.8 12.2c0 .9.8 1.6 1.7 1.6h6c.9 0 1.7-.7 1.7-1.6l.8-12.2" />
                  </svg>
                </button>
              )}
            </>
          )}
        </div>
        {open ? (
          <div className="model-row-detail">
            {provider ? (
              <ModelPicker
                client={client}
                onChanged={actions.refreshCatalog}
                profile={profile}
                provider={provider}
              />
            ) : (
              <>
                <label className="model-field">
                  <span>{TEXT.settings.model.name}</span>
                  <input
                    className="field-input"
                    disabled={saving}
                    onChange={(event) => setDraft(event.target.value)}
                    spellCheck={false}
                    value={draft}
                  />
                </label>
                <small className="field-help">{TEXT.settings.model.nameHint}</small>
                {draft.trim() === "" ? (
                  <small className="row-note is-error">{TEXT.settings.model.nameRequired}</small>
                ) : null}
                {renameFailure ? <small className="row-note is-error">{renameFailure}</small> : null}
                <div className="model-row-detail-actions">
                  <button
                    className="secondary-button"
                    disabled={saving}
                    onClick={() => setOpenId(undefined)}
                    type="button"
                  >
                    {TEXT.settings.model.cancel}
                  </button>
                  <button
                    className="primary-button"
                    disabled={saving || draft.trim() === "" || draft.trim() === name}
                    onClick={() => void saveName(profile)}
                    type="button"
                  >
                    {TEXT.settings.model.save}
                  </button>
                </div>
              </>
            )}
            <label className="model-field">
              <span>{TEXT.settings.model.timeout}</span>
              <input
                className="field-input"
                disabled={savingTimeout}
                inputMode="numeric"
                onBlur={() => void saveTimeout(profile)}
                onChange={(event) => {
                  setTimeoutDraft(event.target.value);
                  setTimeoutEdited(true);
                  setTimeoutFailure(undefined);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void saveTimeout(profile);
                  }
                }}
                spellCheck={false}
                value={timeoutDraft}
              />
            </label>
            <small className="field-help">{TEXT.settings.model.timeoutHint}</small>
            {timeoutFailure ? <small className="row-note is-error">{timeoutFailure}</small> : null}
            <div className="model-vision">
              <label className="model-vision-choice">
                <input
                  checked={profile.vision === true}
                  disabled={visionSaving === profile.id}
                  onChange={(event) => void saveVision(profile, event.target.checked)}
                  type="checkbox"
                />
                <span>{TEXT.settings.model.vision.label}</span>
              </label>
              <small className="field-help">{TEXT.settings.model.vision.hint}</small>
              {visionFailure?.id === profile.id ? (
                <small className="row-note is-error">{visionFailure.message}</small>
              ) : null}
            </div>
            <div className="model-thinking">
              <strong className="model-thinking-title">{TEXT.settings.model.thinking.title}</strong>
              {thinking.controls.supported ? (
                <div className="idea-intensity-slider model-thinking-slider">
                  <div className="idea-intensity-track-wrap">
                    <div aria-hidden="true" className="idea-intensity-track">
                      <div className="idea-intensity-fill" style={{ width: thinkingPercent }} />
                    </div>
                    <input
                      aria-label={TEXT.settings.model.thinking.effort}
                      aria-valuetext={shownStop === undefined ? undefined : thinkingStopLabel(shownStop, true)}
                      className="idea-intensity-range"
                      disabled={thinkingSavingRow}
                      max={Math.max(thinkingStops.length - 1, 0)}
                      min={0}
                      onBlur={() => {
                        if (thinkingGestureRef.current?.id !== profile.id) return;
                        thinkingGestureRef.current = undefined;
                        const draft = thinkingDraftRef.current;
                        if (draft?.id === profile.id) commitThinkingStop(draft.index);
                      }}
                      onChange={(event) => {
                        const next = Number(event.target.value);
                        if (!Number.isInteger(next) || next < 0 || next >= thinkingStops.length) return;
                        const draft = { id: profile.id, index: next };
                        setThinkingDraft(draft);
                        thinkingDraftRef.current = draft;
                        // A pointer drag or held arrow key is still moving:
                        // wait for its settled event so passing over stops
                        // does not send a PUT per stop.
                        if (thinkingGestureRef.current?.id !== profile.id) commitThinkingStop(next);
                      }}
                      onKeyDown={(event) => {
                        if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(event.key)) {
                          thinkingGestureRef.current = { id: profile.id };
                        }
                      }}
                      onKeyUp={() => {
                        if (thinkingGestureRef.current?.id !== profile.id) return;
                        thinkingGestureRef.current = undefined;
                        const draft = thinkingDraftRef.current;
                        if (draft?.id === profile.id) commitThinkingStop(draft.index);
                      }}
                      onPointerCancel={() => {
                        if (thinkingGestureRef.current?.id !== profile.id) return;
                        thinkingGestureRef.current = undefined;
                        setThinkingDraft(undefined);
                        thinkingDraftRef.current = undefined;
                      }}
                      onPointerDown={() => { thinkingGestureRef.current = { id: profile.id }; }}
                      onPointerUp={() => {
                        if (thinkingGestureRef.current?.id !== profile.id) return;
                        thinkingGestureRef.current = undefined;
                        const draft = thinkingDraftRef.current;
                        if (draft?.id === profile.id) commitThinkingStop(draft.index);
                      }}
                      step={1}
                      type="range"
                      value={shownStopIndex}
                    />
                  </div>
                  <div className="idea-intensity-stops">
                    {thinkingStops.map((stop, stopIndex) => (
                      <button
                        aria-pressed={shownStopIndex === stopIndex}
                        className={`idea-intensity-stop${shownStopIndex === stopIndex ? " is-active" : ""}`}
                        disabled={thinkingSavingRow}
                        key={stop.id}
                        onClick={() => commitThinkingStop(stopIndex)}
                        type="button"
                      >
                        {thinkingStopLabel(stop)}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <small className="field-help">{TEXT.settings.model.thinking.unsupported}</small>
              )}
              {thinking.mismatch === undefined ? null : (
                <div className="row-note is-error model-thinking-mismatch">
                  <span>{TEXT.settings.model.thinking.mismatch(savedThinking)}</span>
                  <button
                    className="link-button"
                    disabled={thinkingSavingRow}
                    onClick={() => void saveThinking(profile, {
                      thinkingMode: THINKING_INHERIT_MODE,
                      // A stop this variant no longer accepts survives a
                      // mode-only write: the service keeps a stored effort
                      // it is not asked to change, and it does not narrow
                      // one either. Writing a stop the variant declares is
                      // what makes this reset change the stored pair.
                      ...(thinking.mismatch?.effort === undefined
                        ? {}
                        : { thinkingEffort: thinking.effortChoices.includes("high") ? "high" : thinking.effortChoices[0] }),
                    })}
                    type="button"
                  >
                    {TEXT.settings.model.thinking.reset}
                  </button>
                </div>
              )}
              {thinkingFailure?.id === profile.id ? (
                <small className="row-note is-error">{thinkingFailure.message}</small>
              ) : null}
            </div>
            {stored ? (
              <div className="model-test-record">
                <div className="model-test-record-title">
                  <strong>{TEXT.settings.model.lastTest}</strong>
                  <span className={stored.ok ? "is-ok" : "is-fail"}>
                    {stored.ok ? TEXT.settings.model.lastTestPassed : TEXT.settings.model.lastTestFailed}
                  </span>
                  <small>{formatStamp(stored.testedAt)}</small>
                </div>
                <small className="model-test-record-line">{modelTestRecordLine(stored)}</small>
                <small>
                  {`${stored.category} · ${stored.latencyMs} ms · ${TEXT.settings.model.lastTestLimit(Math.round(stored.timeoutMs / 1000))}`}
                  {stored.providerStatus === undefined ? "" : ` · ${TEXT.settings.model.lastTestProviderStatus(stored.providerStatus)}`}
                </small>
                <small>
                  {`${stored.destination.baseUrl} · ${stored.destination.apiProtocol}`}
                  {stored.destination.apiVariant === undefined ? "" : ` / ${stored.destination.apiVariant}`}
                </small>
                {stored.protocols?.length ? (
                  <ul className="model-test-record-matrix">
                    {stored.protocols.map((protocol) => (
                      <li key={protocol.apiProtocol}>{modelTestProtocolLine(protocol)}</li>
                    ))}
                  </ul>
                ) : null}
                {modelTestDestinationChanged(stored, profile) ? (
                  <small className="row-note is-error">{TEXT.settings.model.lastTestDestinationChanged}</small>
                ) : null}
                <div className="model-row-detail-actions">
                  <button
                    className="secondary-button"
                    onClick={() => void copyDiagnostics(profile)}
                    type="button"
                  >
                    {copiedId === profile.id ? TEXT.settings.model.copied : TEXT.settings.model.copyDiagnostics}
                  </button>
                  <button
                    className="secondary-button"
                    onClick={() => void dismissResult(profile)}
                    type="button"
                  >
                    {TEXT.settings.model.dismissResult}
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
        {rowFailure?.id === profile.id ? (
          <small className="row-note is-error model-row-failure">{rowFailure.message}</small>
        ) : null}
      </article>
    );
  };

  /**
   * One provider card: its identity, credential and newest probe on the
   * heading, its models as the existing rows underneath. Every action stays on
   * the row it belongs to — grouping changes where a model is drawn, not what
   * can be done to it.
   */
  const renderProviderCard = (provider: ModelProvider, profiles: readonly ModelProfile[]) => {
    const unavailable = !signedIn && isCreditsProvider(provider);
    const newest = newestConnectivityTest(profiles);
    const credential = credentialState(provider);
    return (
      <section
        aria-label={providerName(provider.name)}
        className={`model-provider-card${unavailable ? " is-unavailable" : ""}`}
        key={provider.id}
      >
        <header className="model-provider-head">
          <span
            aria-hidden="true"
            className="model-provider-mark"
            data-brand={modelBrand({ model: "", name: provider.name, providerId: provider.id }, state.providers)}
          />
          <div className="model-provider-identity">
            <div className="model-provider-title">
              <h3>{providerName(provider.name)}</h3>
              {unavailable ? <Tag tone="off">{TEXT.settings.model.requiresSignIn}</Tag> : null}
            </div>
            <div className="model-provider-meta">
              <span>{TEXT.settings.model.modelCount(profiles.length)}</span>
              <span className={`model-provider-credential ${credential.className}`}>{credential.text}</span>
              {newest === undefined ? null : (
                <span
                  className={`model-provider-test ${newest.ok ? "is-ok" : "is-fail"}`}
                  title={modelTestRecordLine(newest)}
                >
                  {`${TEXT.settings.model.lastTest} · ${formatRelativeTime(newest.testedAt)} · ${newest.ok
                    ? TEXT.settings.model.lastTestPassed
                    : TEXT.settings.model.lastTestFailed}`}
                </span>
              )}
            </div>
          </div>
        </header>
        {profiles.length === 0 ? (
          <p className="model-provider-empty">{TEXT.settings.model.providerEmpty}</p>
        ) : (
          <div className="model-provider-rows">{profiles.map((profile) => renderRow(profile))}</div>
        )}
      </section>
    );
  };

  /** A profile with no provider record keeps the card it had: its own heading
   *  says which model it is, and its row keeps every action. */
  const renderStandaloneCard = (profile: ModelProfile) => {
    // No provider record means no current provider name to take the place of
    // the one stored on the profile; the card keeps the whole stored name.
    const name = providerName(profile.name);
    // A standalone credits profile has no provider half, so the profile's own
    // gateway URL is what marks it unavailable while signed out.
    const unavailable = !signedIn && isCreditsModel(profile, undefined);
    return (
      <section
        aria-label={name}
        className={`model-provider-card is-standalone${unavailable ? " is-unavailable" : ""}`}
        key={`standalone:${profile.id}`}
      >
        <header className="model-provider-head">
          <span
            aria-hidden="true"
            className="model-provider-mark"
            data-brand={modelBrand(profile, state.providers)}
          />
          <div className="model-provider-identity">
            <div className="model-provider-title">
              <h3>{name}</h3>
              <Tag tone="off">{TEXT.settings.model.standalone}</Tag>
              {unavailable ? <Tag tone="off">{TEXT.settings.model.requiresSignIn}</Tag> : null}
            </div>
            <div className="model-provider-meta">
              {unavailable ? null : <span>{TEXT.settings.model.standaloneHint}</span>}
            </div>
          </div>
        </header>
        <div className="model-provider-rows">{renderRow(profile)}</div>
      </section>
    );
  };

  return (
    <div className="model-page">
      {state.models.length === 0 && state.providers.length === 0 ? (
        <p className="settings-empty">{TEXT.settings.model.empty}</p>
      ) : (
        <div className="model-list">
          {[...providerGroups.values()].map((group) => renderProviderCard(group.provider, group.profiles))}
          {standaloneProfiles.map((profile) => renderStandaloneCard(profile))}
        </div>
      )}

      {adding ? (
        <SettingsModal
          hint={TEXT.settings.model.addHint}
          label={TEXT.settings.model.add}
          onClose={requestClose}
        >
          <ModelForm
            client={client}
            onCancel={requestClose}
            onDirtyChange={setFormDirty}
            onConfigured={() => {
              onAddingChange(false);
              void actions.refreshCatalog();
            }}
            onProvidersChanged={actions.refreshCatalog}
            presets={state.presets}
            providers={state.providers}
            submitLabel={TEXT.settings.model.save}
          />
        </SettingsModal>
      ) : null}

      {discardOpen ? (
        <ConfirmDialog
          onDismiss={() => setDiscardOpen(false)}
          request={{
            accept: TEXT.settings.model.discardAccept,
            body: TEXT.settings.model.discardBody,
            dismiss: TEXT.settings.model.discardKeep,
            // A plain decision wears no chip; only the empty string says "none".
            eyebrow: "",
            onAccept: () => {
              setDiscardOpen(false);
              onAddingChange(false);
            },
            title: TEXT.settings.model.discardTitle,
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * What the dropdown offers for a provider-backed profile: the provider's own
 * listing, with a model another profile already covers marked and
 * unselectable, and with the saved model always present.
 *
 * The saved model has to stay even when the listing no longer names it: the
 * field is what shows the profile's current model, and an empty field would
 * say the profile had none. It also has to stay while the listing is still
 * loading, for the same reason.
 */
export function providerChoices(
  list: ProviderModelList | undefined,
  profile: ModelProfile,
): ListChoice[] {
  const labelOf = (entry: { displayName?: string; id: string }) => entry.displayName || entry.id;
  const choices: ListChoice[] = (list ? [...list.models] : []).map((entry) => {
    const taken = entry.profileId !== undefined && entry.profileId !== profile.id;
    return {
      ...(taken ? { badge: TEXT.settings.model.addedOption, disabled: true } : {}),
      label: entry.displayName && entry.displayName !== entry.id
        ? `${labelOf(entry)} · ${entry.id}`
        : labelOf(entry),
      value: entry.id,
    };
  });
  if (!choices.some((entry) => entry.value === profile.model)) {
    choices.unshift({ label: profile.model, value: profile.model });
  }
  return choices;
}

/**
 * The model field of a profile that belongs to a provider.
 *
 * The options are what the provider reports, read through the service so the
 * key never reaches the browser. A model another profile already covers is
 * marked and cannot be chosen: the service keys a provider profile by provider
 * and model, so picking it here would leave two profiles claiming one pair.
 * `刷新列表` bypasses the service's cache, which exists so two reads in one
 * visit do not spend two requests on the vendor.
 *
 * Choosing is saving. There is no separate button to press, because the only
 * thing this row edits is which model the profile calls — a value picked from
 * a list of valid ones — so a confirmation step would only ask the user to say
 * the same thing twice.
 */
export function ModelPicker({
  client,
  onChanged,
  profile,
  provider,
}: {
  client: ApiClient;
  /** Re-read the model catalog so the composer's menu follows the new name. */
  onChanged: () => Promise<void>;
  profile: ModelProfile;
  provider: ModelProvider;
}) {
  const [force, setForce] = useState(false);
  const [choice, setChoice] = useState(profile.model);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string>();
  const loaded = useLoaded<ProviderModelList>(() => listProviderModels(client, provider.id, force));

  const list = loaded.value;
  const labelOf = (entry: { displayName?: string; id: string }) => entry.displayName || entry.id;
  const choices = providerChoices(list, profile);

  // Picking is the write: there is no save button, so the dropdown's value is
  // what the service was told. A failed write puts the field back on the model
  // the profile is still on, so the field never claims a change that did not
  // happen.
  const choose = async (next: string) => {
    if (saving || next === profile.model) return;
    setChoice(next);
    setSaving(true);
    setFailure(undefined);
    try {
      // The service names a provider profile after the provider and the
      // model, so a switch carries the new label with it rather than leaving
      // the old model's name on the row.
      const entry = list?.models.find((candidate) => candidate.id === next);
      await updateModel(client, profile, {
        model: next,
        name: `${provider.name} · ${entry ? labelOf(entry) : next}`,
      });
      await onChanged();
    } catch (reason) {
      setChoice(profile.model);
      setFailure(reason instanceof Error ? reason.message : TEXT.settings.model.switchFailed);
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <div className="model-pick-row">
        <ListSelect
          choices={choices}
          disabled={saving || loaded.loading}
          label={TEXT.settings.model.name}
          onChange={(next) => void choose(next)}
          value={choice}
        />
        <button
          className="model-refresh"
          disabled={saving || loaded.loading}
          onClick={() => {
            setForce(true);
            loaded.reload();
          }}
          title={TEXT.settings.model.providerRefreshHint}
          type="button"
        >
          {loaded.loading ? (
            <span className="spinner" />
          ) : (
            <svg
              aria-hidden="true"
              fill="none"
              height="13"
              stroke="currentColor"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="1.8"
              viewBox="0 0 24 24"
              width="13"
            >
              <path d="M20 11a8 8 0 1 0-2.3 6.4M20 5v6h-6" />
            </svg>
          )}
          {loaded.loading ? TEXT.settings.model.refreshing : TEXT.settings.model.providerRefresh}
        </button>
      </div>
      <div className="model-picker-meta">
        <small className="field-help">
          {saving ? TEXT.settings.model.saving : TEXT.settings.model.pickHint}
        </small>
        <small className="settings-detail-meta model-picker-source">
          {TEXT.settings.model.providerSource}
          {list ? ` · ${formatStamp(list.fetchedAt)}` : ""}
        </small>
      </div>
      {loaded.error ? <small className="row-note is-error">{loaded.error}</small> : null}
      {failure ? <small className="row-note is-error">{failure}</small> : null}
    </>
  );
}
