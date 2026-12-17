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

import type { SidebarResize } from "../../src/app/use-sidebar-width.js";

/**
 * The task column's splitter as a test double.
 *
 * Its callbacks belong to the shell, which is not what the Sidebar's own tests
 * mount; only the width it reports reaches the markup they assert on. The
 * behaviour of the callbacks is covered by `sidebar-width.test.ts`, which
 * mounts the real hook.
 */
export function sidebarResize(over: Partial<SidebarResize> = {}): SidebarResize {
  return {
    jumpTo: () => {},
    nudge: () => {},
    reset: () => {},
    start: () => {},
    width: 296,
    ...over,
  };
}
