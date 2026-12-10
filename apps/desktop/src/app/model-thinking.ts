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
 * Which thinking mode and effort a model will actually run at (#2139).
 *
 * Two questions live here, and both are pure so the settings row and the model
 * menu cannot answer them differently:
 *
 *  - **What may this model be configured with?** `modelThinkingControls` is the
 *    variant-aware contract `packages/schema/src/model-catalog.ts` already
 *    defines; a variant that cannot express thinking at all reports
 *    `supported: false`, and the row must not offer a choice it cannot honour.
 *  - **What will the next run send?** `runs/index.ts` resolves
 *    `snapshot.thinkingMode ?? model.thinkingMode ?? "auto"` (and the same for
 *    effort) and then gates the pair, and `packages/model/src/client.ts` emits
 *    a thinking field only for a mode it can express. The displayed value is
 *    therefore the emitted one: following the provider default sends no field
 *    at all, and an effort is shown only while thinking is on. Showing the
 *    source is the point: the issue asks the reader to know which layer is in
 *    force before a run.
 *
 * Effort values are the provider's own strings. They are never translated here
 * or on the wire; only the surrounding words are localized.
 */
import type { ModelThinkingControls, ModelThinkingEffort, ModelThinkingMode } from "@sciencediscovery/schema";
import { constrainCatalogThinking, modelThinkingControls } from "@sciencediscovery/schema";

import type { ModelProfile, ModelProvider, SessionDetail } from "../api/types.js";

/** The choices the row offers for one model, and what is stored today. */
export interface ModelThinkingView {
  controls: ModelThinkingControls;
  /** The variant's modes, with the inherit/provider-default choice first. */
  modeChoices: ModelThinkingMode[];
  /** The variant's effort stops, in the order it declared them. */
  effortChoices: ModelThinkingEffort[];
  /** The stored default, if the profile has one. */
  savedMode?: ModelThinkingMode;
  savedEffort?: ModelThinkingEffort;
  /** Stored values this variant no longer accepts: shown, never sent silently. */
  mismatch?: { effort?: string; mode?: string };
}

/** Inherit/provider default is `auto` on the wire; it is always offered, because
 *  a profile that stores nothing must stay expressible after the reader touches
 *  the control once. */
export const THINKING_INHERIT_MODE: ModelThinkingMode = "auto";

export function modelThinkingView(
  profile: ModelProfile | undefined,
  providers: readonly ModelProvider[],
): ModelThinkingView {
  // A profile with neither a protocol nor an endpoint cannot be resolved into a
  // variant (the catalog resolver reads the URL to pick one). Such a record is
  // still drawn: the row says there is no thinking control rather than throwing.
  const resolvable = profile !== undefined && (profile.apiProtocol !== undefined || typeof profile.baseUrl === "string");
  const controls = resolvable
    ? modelThinkingControls(profile, providers)
    : { efforts: [], legacyBudget: false, modes: [], supported: false };
  const modeChoices = [THINKING_INHERIT_MODE, ...controls.modes.filter((mode) => mode !== THINKING_INHERIT_MODE)];
  const savedMode = profile?.thinkingMode;
  const savedEffort = profile?.thinkingEffort;
  if (!controls.supported) {
    // Nothing about thinking reaches the provider on this endpoint, so a stored
    // pair is inert rather than wrong. There is also nothing the row could offer
    // to clear it: the service always stores a mode and an effort (a record that
    // omits them falls back to `auto` / the catalog default), and a value this
    // variant cannot express is not narrowed on write — so a reset would write
    // the same pair back and the warning would return on the next render. The
    // help text says the values are kept and never sent, which is the truth.
    return {
      controls,
      effortChoices: [],
      modeChoices: [THINKING_INHERIT_MODE],
      ...(savedMode === undefined ? {} : { savedMode }),
      ...(savedEffort === undefined ? {} : { savedEffort }),
    };
  }
  const mismatch: { effort?: string; mode?: string } = {};
  if (savedMode !== undefined && !modeChoices.includes(savedMode)) mismatch.mode = savedMode;
  // The effort only rides the request while thinking is on, and only a variant
  // that declares stops has one to send. Stored under `auto`/`disabled`, or on a
  // variant with no stops, it is inert: reporting it would warn about a value no
  // run reads.
  if (savedMode === "enabled" && savedEffort !== undefined && controls.efforts.length > 0
    && !controls.efforts.includes(savedEffort)) {
    mismatch.effort = savedEffort;
  }
  return {
    controls,
    effortChoices: [...controls.efforts],
    modeChoices,
    ...(savedMode === undefined ? {} : { savedMode }),
    ...(savedEffort === undefined ? {} : { savedEffort }),
    ...(Object.keys(mismatch).length === 0 ? {} : { mismatch }),
  };
}

/** Where the value a run will use came from.
 *
 *  `settings` is the layer this client cannot name: the service resolves the
 *  project and deployment settings before the record reaches the app, so a
 *  resolved value that differs from the model's own default is "a more specific
 *  setting" and nothing finer can be claimed from here.
 *
 *  `endpoint` is not a layer but a refusal: the selected endpoint cannot express
 *  thinking on its protocol, so the run sends nothing whatever the record says. */
export type ThinkingSource = "endpoint" | "model" | "provider" | "session" | "settings";

export interface EffectiveThinking {
  mode: ModelThinkingMode;
  effort?: ModelThinkingEffort;
  source: ThinkingSource;
}

/**
 * The pair the next run of this Session sends, and whose it is.
 *
 * `detail` is the open Session's record as the workspace already holds it: the
 * service resolves the whole precedence (project, deployment, session) into
 * `thinkingMode` / `thinkingEffort`, and `settingsOverrides` says whether this
 * Session pinned one itself. A Session that pinned neither falls through to the
 * model's own default and then to the provider's — the same order `runs/index.ts`
 * uses.
 *
 * The answer is then run through the same gates a request goes through, so the
 * menu cannot promise a field the wire will not carry:
 *
 *  - an endpoint with no thinking control sends nothing at all;
 *  - a variant with no declared stop list has no effort to send;
 *  - `packages/model/src/client.ts` writes a thinking field only for `enabled`
 *    or `disabled`, so `auto` — and the effort under it — never reaches the
 *    provider either.
 */
export function effectiveThinking(
  detail: Pick<SessionDetail, "settingsOverrides"> & Partial<Pick<SessionDetail, "thinkingEffort" | "thinkingMode">> | undefined,
  profile: ModelProfile | undefined,
  providers: readonly ModelProvider[] = [],
): EffectiveThinking {
  const pinnedMode = detail?.settingsOverrides?.thinkingMode;
  const pinnedEffort = detail?.settingsOverrides?.thinkingEffort;
  const requestedMode = (pinnedMode ?? detail?.thinkingMode ?? profile?.thinkingMode ?? "auto") as ModelThinkingMode;
  const requestedEffort = pinnedEffort ?? detail?.thinkingEffort ?? profile?.thinkingEffort ?? "high";
  // A resolved value that disagrees with the model's own default came from a
  // layer below the app (project or deployment). Counting it as the model
  // default would label someone else's choice as this model's.
  const resolvedDiffers = (detail?.thinkingMode !== undefined && detail.thinkingMode !== profile?.thinkingMode)
    || (detail?.thinkingEffort !== undefined && detail.thinkingEffort !== profile?.thinkingEffort);
  const source: ThinkingSource = pinnedMode !== undefined || pinnedEffort !== undefined
    ? "session"
    : resolvedDiffers
      ? "settings"
      : profile?.thinkingMode !== undefined || profile?.thinkingEffort !== undefined
        ? "model"
        : "provider";
  if (profile === undefined) return { mode: "auto", source: "provider" };
  // A profile with neither a protocol nor a base URL cannot be resolved into a
  // variant — the schema helper infers the protocol from `baseUrl`, so it must
  // not be reached with `baseUrl` absent. Treat it the same as an endpoint with
  // no thinking control: nothing about thinking is sent, and the menu says so.
  if (profile.apiProtocol === undefined && typeof profile.baseUrl !== "string") {
    return { mode: "auto", source: "endpoint" };
  }
  const controls = modelThinkingControls(profile, providers);
  if (!controls.supported) return { mode: "auto", source: "endpoint" };
  const constrained = constrainCatalogThinking(profile.model, requestedMode, requestedEffort, profile.facts);
  const mode: ModelThinkingMode = controls.modes.includes(constrained.mode) ? constrained.mode : "auto";
  // `runs/index.ts` deletes the effort when the variant declares no stops, and
  // otherwise narrows it to one the variant accepts, preferring `high`.
  const effort = controls.efforts.length === 0
    ? undefined
    : controls.efforts.includes(constrained.effort)
      ? constrained.effort
      : controls.efforts.includes("high")
        ? "high"
        : controls.efforts[0];
  if (mode !== "enabled" || effort === undefined) return { mode, source };
  return { effort, mode, source };
}
