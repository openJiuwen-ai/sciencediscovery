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

import type { ComponentProps, ReactNode } from "react";

import type { LandingSeed } from "../app/landing.js";
import type { SessionRun } from "../api/types.js";
import { Composer } from "./Composer.js";
import { LandingDecor, useLandingSelection } from "./Landing.js";
import { QueueCard } from "./QueueCard.js";

type ComposerProps = Omit<ComponentProps<typeof Composer>, "landing" | "seed" | "tag">;

/** The queue card's callbacks; the row controls are the shell's to arm. */
export interface SessionStageQueue {
  onCancel?: (runId: string) => void;
  onEdit?: (runId: string) => void;
  onReorder?: (orderedRunIds: string[]) => void;
  onSendNow?: (runId: string) => void;
}

/**
 * The session area's one stage: the welcome page and the transcript share the
 * same wrapper elements and the same composer seat, so `landing` flipping
 * between the two (an empty Session's record arriving, its first message
 * landing, a configuration request appearing) never swaps the Composer between
 * two parents and never unmounts it (#3156).
 *
 * The wrapper and inner div keep one element type/position in both states;
 * only their class changes (`.landing`/`.landing-inner` versus
 * `.session-stage`/`.session-stage-inner`). The composer seat is the third
 * child in both states, keyed, and the Composer inside keeps its surface key,
 * so its menus, caret and sketchpad survive the flip. The welcome page's own
 * category/topic state lives in `useLandingSelection`, keyed to `surfaceKey`.
 */
export function SessionStage({
  landing,
  surfaceKey,
  composer,
  externalSeed,
  notice,
  showComposer,
  queuedRuns,
  queue,
  setPermissionHost,
  children,
}: {
  landing: boolean;
  surfaceKey: string;
  composer: ComposerProps;
  externalSeed?: LandingSeed;
  notice?: ReactNode;
  showComposer: boolean;
  queuedRuns: readonly SessionRun[];
  queue: SessionStageQueue;
  setPermissionHost: (node: HTMLDivElement | null) => void;
  children?: ReactNode;
}) {
  const selection = useLandingSelection(surfaceKey, externalSeed);
  const queued = !landing && queuedRuns.length > 0;
  return (
    <div className={landing ? "landing" : "session-stage"}>
      <div className={landing ? "landing-inner" : "session-stage-inner"}>
        {landing ? <LandingDecor selection={selection} /> : children}
        {notice}
        {showComposer ? (
          <div className={queued ? "queue-seat" : "composer-seat"} key="composer-seat">
            <div className="permission-seat" ref={setPermissionHost} />
            {queued ? <QueueCard {...queue} queuedRuns={queuedRuns} /> : null}
            <Composer
              {...composer}
              key={surfaceKey}
              landing={landing}
              seed={landing ? selection.seed : undefined}
              tag={landing ? selection.tag : undefined}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
