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

import { TEXT } from "../text.js";

/** The facts both send paths already know, in the form the gate reads them. */
export interface SendGateInput {
  /** The agent cluster has finished booting. */
  jwReady: boolean;
  /** The models this build offers — the composer's `models` prop. */
  models: readonly { id: string }[];
  /** Why the Session refuses writes, when it does. */
  readOnly?: "archived" | "evidence";
  running: boolean;
  selectedModelId?: string;
}

/**
 * Why a send cannot start right now, or `undefined` when it can.
 *
 * The failure card's 重试 and the composer are two doors onto one send path
 * (#1844), so they must refuse for the same reasons in the same order: a run in
 * flight, the cluster still booting, a transcript that refuses writes, and a
 * Session model that is not in the offered list. Approximating this — "are
 * there any models at all" — let the card start exactly the run the composer
 * was refusing (#1847/F4/F5).
 *
 * The read-only wording is picked per state: an archived Session is not an
 * imported snapshot, and the composer already has its own sentence for it.
 */
export function retryBlockedReason(gate: SendGateInput): string | undefined {
  if (gate.running) return TEXT.runFailure.retryBlockedRunning;
  if (!gate.jwReady) return TEXT.composer.jwBlocked;
  if (gate.readOnly === "archived") return TEXT.errors.archivedComposer;
  if (gate.readOnly !== undefined) return TEXT.runFailure.retryBlockedReadOnly;
  if (!gate.models.some((model) => model.id === gate.selectedModelId)) return TEXT.runFailure.retryBlockedNoModel;
  return undefined;
}
