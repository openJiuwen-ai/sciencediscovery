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

import {
  createFeedbackOpenHook,
  type FeedbackSeed,
} from "@sciencediscovery/operational-logging/feedback-client";

const hook = createFeedbackOpenHook();

/** Which view the feedback dialog opens on. */
export type FeedbackTab = "compose" | "history";

/** The view requested by the most recent open, read and reset by the dialog. */
let pendingTab: FeedbackTab = "compose";

/** Imperative open hook used by entry points that are not the dialog itself. */
export function openFeedback(seed?: FeedbackSeed): void {
  pendingTab = "compose";
  hook.openFeedback(seed);
}

/** Open the dialog straight on one of its two views. */
export function openFeedbackTab(tab: FeedbackTab): void {
  pendingTab = tab;
  hook.openFeedback();
}

/** The view the dialog should open on; consuming it restores the default. */
export function takeFeedbackTab(): FeedbackTab {
  const tab = pendingTab;
  pendingTab = "compose";
  return tab;
}

/** The single mounted dialog subscribes here; returns an unsubscribe function. */
export const subscribeFeedbackOpen = hook.subscribeFeedbackOpen;

export type { FeedbackSeed };
