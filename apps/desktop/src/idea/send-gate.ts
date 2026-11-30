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
 * Whether a draft is an Idea Tree command that should open the parameters card
 * first (#1277), and what the card's confirm does with the draft it was holding.
 *
 * Deferring is a UI step, not an interception. The card collects the
 * parameters; what leaves afterwards depends on the draft: a command that
 * already carries its task is complete, so `确认` sends it once through the path
 * a seeded token takes (#1631), while a command with no task — or a send the
 * shell can already see will not happen — is seeded back into the composer as a
 * token for the reader to finish. The send that finally leaves is then their
 * own, and it always carries a task.
 */
import { IDEA_TREE_TEAM_COMMAND, ideaCommandOf, ideaTaskOf, isIdeaTreeCommand } from "./command.js";

export function defersIdeaSend(text: string): boolean {
  return isIdeaTreeCommand(text);
}

/** What confirming the parameters card does with the command it was holding. */
export interface IdeaConfirmStep {
  /** The command the card keeps: the one the reader typed, or the settings
   *  row's team variant when there was none. */
  command: string;
  /** `send` is the one message that leaves; `seed` puts the token and this task
   *  back into the composer, and nothing leaves. */
  kind: "send" | "seed";
  /** The task under the command; empty only when the draft was the command. */
  task: string;
}

/**
 * The card's confirm, decided before any draft is cleared.
 *
 * A draft that already carries its task is ready, and confirming the parameters
 * is the reader's final word on it, so it goes out once. `refused` is a send the
 * shell can already see will not happen — `actions.send` drops a message
 * silently while a turn runs, and a read-only Session refuses it — and there the
 * draft is seeded back instead: emptying the box for a message that never left
 * would be the same silent no-op #1631 is about. A draft with no task has
 * nothing to send, so it only ever seeds.
 */
export function stepConfirmIdeaSend(text: string, refused: boolean): IdeaConfirmStep {
  const command = ideaCommandOf(text) ?? IDEA_TREE_TEAM_COMMAND;
  const task = ideaTaskOf(text);
  return task !== "" && !refused ? { command, kind: "send", task } : { command, kind: "seed", task };
}
