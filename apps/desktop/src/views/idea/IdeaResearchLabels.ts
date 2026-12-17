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

/** Human-readable names for the phases an Idea Tree research reports.
 *
 *  `research.phase` is deliberately an open string: besides the roles the engine
 *  reports itself, it carries the id of a template-defined assessor. The known
 *  roles are mapped to copy; anything else first falls through to the frozen
 *  template's own assessor label, and only then renders as the raw value.
 */

import type { IdeaResearchState } from "@sciencediscovery/schema";

import { TEXT, type Text } from "../../text.js";

type RoleKey = keyof Text["ideaTree"]["role"];

/** The roles the research engine reports itself. Assessment roles are not here:
 *  their ids come from the research template and their labels travel with it. */
const ROLE_KEYS: Record<string, RoleKey> = {
  ideate: "ideate",
  select_directions: "select_directions",
  design: "design",
  aggregate: "aggregate",
  propagate: "propagate",
  complete: "complete",
};

/** A phase the engine reports, localized in the active language.
 *
 *  An unknown value renders as itself: the engine may report a role this build
 *  does not know, and showing the raw token beats showing nothing. */
export function ideaResearchPhaseLabel(
  research: Pick<IdeaResearchState, "template">,
  role: string,
): string {
  const key = ROLE_KEYS[role];
  if (key) return TEXT.ideaTree.role[key];
  // A research restored from an older build has no frozen template. With no
  // assessor label to read, showing the raw id is the intended last resort.
  return research.template?.assessors.find((assessor) => assessor.id === role)?.label ?? role;
}
