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

import { useEffect, useState, type ComponentProps } from "react";

import type { ReactNode } from "react";

import { LANDING_CATEGORIES, type LandingCategory, type LandingSeed } from "../app/landing.js";
import { TEXT } from "../text.js";
import { Composer, type ComposerTag } from "./Composer.js";

/** Everything the composer needs except the three things the welcome page
 *  decides for it: its layout, the category chip, and the prompt a topic
 *  drops in. */
type ComposerProps = Omit<ComponentProps<typeof Composer>, "landing" | "seed" | "tag">;

/** The welcome page's category, topic row and current seed. Kept in one hook
 *  so the page and the shared session stage read the same state. The state
 *  belongs to one session/draft page: the surface key ends it — that is what
 *  `landingKey` names, and the reset happens during render so a new page never
 *  draws the old page's chip for a frame. */
export function useLandingSelection(surfaceKey: string, externalSeed?: LandingSeed) {
  const [state, setState] = useState<{
    key: string;
    category?: LandingCategory;
    browsing: boolean;
    seed?: LandingSeed;
  }>(() => ({ key: surfaceKey, browsing: false, seed: externalSeed }));
  if (state.key !== surfaceKey) {
    setState({ key: surfaceKey, browsing: false, seed: externalSeed });
  }
  useEffect(() => {
    if (externalSeed !== undefined) setState(current => ({ ...current, seed: externalSeed }));
  }, [externalSeed]);

  const topics = state.category === undefined ? [] : TEXT.landing.topics[state.category];
  const tag: ComposerTag | undefined = state.category === undefined
    ? undefined
    : {
        kind: state.category,
        label: TEXT.landing.categories[state.category],
        onClear: () => {
          setState(current => ({ ...current, category: undefined, browsing: false }));
        },
      };
  const choose = (next: LandingCategory) => {
    setState(current => ({ ...current, category: next, browsing: true }));
  };
  const pickTopic = (prompt: string) => {
    setState(current => ({
      ...current,
      browsing: false,
      seed: { nonce: (current.seed?.nonce ?? 0) + 1, text: prompt },
    }));
  };
  return { browsing: state.browsing, category: state.category, seed: state.seed, tag, topics, choose, pickTopic };
}

export type LandingSelection = ReturnType<typeof useLandingSelection>;

/** The welcome page's decorative half: the wordmark over the three ways into
 *  a new session and, once a category is chosen, its row of starter topics.
 *  It owns no composer state and unmounts freely — the composer lives in the
 *  shared session stage so a landing flip never remounts it (#3156). */
export function LandingDecor({ selection }: { selection: LandingSelection }) {
  const { browsing, category, topics, choose, pickTopic } = selection;
  return (
    <>
      <div className="landing-brand">
        {/* Decorative: the wordmark beside it already names the product. */}
        <span aria-hidden="true" className="landing-mascot" />
        <div className="landing-brand-text">
          <h1 className="landing-wordmark">{TEXT.appName}</h1>
          <p className="landing-tagline">{TEXT.landing.tagline}</p>
        </div>
      </div>

      <div className="landing-pills">
        {browsing && category !== undefined
          ? topics.map((topic) => (
              <button
                className="landing-pill is-topic"
                key={topic.label}
                onClick={() => pickTopic(topic.prompt)}
                type="button"
              >
                <span>{topic.label}</span>
                <span aria-hidden="true" className="landing-topic-arrow" />
              </button>
            ))
          : LANDING_CATEGORIES.map((key) => (
              <button className="landing-pill" key={key} onClick={() => choose(key)} type="button">
                <span aria-hidden="true" className="landing-icon" data-kind={key} />
                <span>{TEXT.landing.categories[key]}</span>
              </button>
            ))}
      </div>
    </>
  );
}

/**
 * The welcome page: the wordmark over the three ways into a new session, and
 * the composer floating under them rather than pinned to the bottom of the
 * window.
 *
 * A category is two states, not one. Choosing it puts its name in the composer
 * as a chip and opens its row of starter topics; choosing a topic drops that
 * prompt into the composer and folds the row back to the three categories, so
 * the next topic is one click away without losing the chip. The chip keeps the
 * turn's subject attached until the ✕ clears it.
 *
 * Standalone welcome page (static renders, tests). The app itself draws the
 * shared session stage (`SessionStage`), which keeps the composer mounted
 * across the landing flip (#3156) while rendering the same `LandingDecor`.
 */
export function Landing({
  composer,
  externalSeed,
  notice,
}: {
  composer: ComposerProps;
  externalSeed?: LandingSeed;
  /** A row about the Session itself, drawn above the composer the way the
   *  transcript branch draws it — an empty archived Session lands here, and it
   *  has to offer the same way out (#1686 review F1). */
  notice?: ReactNode;
}) {
  const selection = useLandingSelection("landing", externalSeed);
  return (
    <div className="landing">
      <div className="landing-inner">
        <LandingDecor selection={selection} />
        {notice}
        <Composer {...composer} landing seed={selection.seed} tag={selection.tag} />
      </div>
    </div>
  );
}
