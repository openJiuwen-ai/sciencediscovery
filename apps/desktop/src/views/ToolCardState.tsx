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

import { createContext, useContext, useMemo, type ReactNode } from "react";

import { ToolCardStore } from "../app/tool-card-state.js";

const ToolCardStoreContext = createContext<ToolCardStore | undefined>(undefined);

/**
 * The shared tool-card state for one Conversation Session. A new Session id
 * creates a fresh store, so switching or reopening a Session starts its cards
 * collapsed with no cached output from the previous one.
 */
export function ToolCardStoreProvider({
  children,
  sessionId,
}: {
  children: ReactNode;
  sessionId?: string;
}) {
  const store = useMemo(() => new ToolCardStore(), [sessionId]);
  return <ToolCardStoreContext.Provider value={store}>{children}</ToolCardStoreContext.Provider>;
}

export function useToolCardStore(): ToolCardStore | undefined {
  return useContext(ToolCardStoreContext);
}
