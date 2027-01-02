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

import React from "react";
import type { SettingsGroup } from "./SystemSettingsDialog.js";

/** Outline navigation symbols from the settings design handoff. */
export function NavigationGlyph({ group }: { group: SettingsGroup }) {
  const paths: Partial<Record<SettingsGroup, string>> = {
    skills: "M13 2 4 14h7l-1 8 10-13h-7z",
    mcp: "m4 9 12-7c3-1 5 3 2 5L7 13c-2 1-1 3 1 2l11-6c3-1 5 3 2 5l-11 6m0-9 7-4M10 20l2 3",
    specialists: "M12 6V3m-7 7h14a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3v-6a3 3 0 0 1 3-3Zm3 5h.01M16 15h.01",
    models: "m12 2 10 5v11l-10 5-10-5V7Zm-10 5 10 6 10-6M12 13v10",
    "idea-tree": "M12 6v3m-3 5-3 3m9-3 3 3M6 10l3 1m6 0 3-1",
    memory: "m12 3-9 5v10l9 5 9-5v-7M3 8l9 5 5-3M12 13v10m7-21v6m-3-3h6",
    proxies: "M2 12h20M12 2c6 5 6 15 0 20-6-5-6-15 0-20Z",
    "sandbox-network": "M5 3h14l3 5v13H2V8Zm1 6-3 5 3 4m12-9 3 5-3 4m-5-9-2 9",
    "github-access": "M9 19c-5 1.5-5-2.5-7-3m14 6v-3.87a3.37 3.37 0 0 0-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0 0 20 4.77 5.07 5.07 0 0 0 19.91 1S18.73.65 16 2.48a13.38 13.38 0 0 0-7 0C6.27.65 5.09 1 5.09 1A5.07 5.07 0 0 0 5 4.77a5.44 5.44 0 0 0-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 0 0 9 18.13V22",
    remote: "M4 2h16v20H4Zm6 5-3 3 3 3m-3 4h10",
    timeouts: "M12 3a9 9 0 1 0 9 9M12 7v6l4 2m3 4h4",
    quotas: "M3 3h18v15H3Zm3 9 4-4 4 4 4-5M8 22h8",
    "session-management": "M12 2a10 10 0 0 0-8 16l-1 4 5-1A10 10 0 1 0 12 2Zm-5 6h10M7 12h6",
    "export-history": "M10 4H4v18h16v-8M14 2l8 6-8 6V9c-5 0-7 3-7 7 0-7 2-11 7-11Z",
    web: "M16 17H6a5 5 0 1 1 1-10 6 6 0 0 1 11 2m-1 7h6m-3-3v6",
    general: "m9 2-1 3-3 1-3 3 2 3-1 4 3 2 3-1 3 3 3-2 3-1 1-4 2-3-2-3-3-1-1-3Z",
  };
  return <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[group] ?? "M4 4h16v16H4ZM8 9h8M8 14h8"} />
    {group === "idea-tree" ? <>{[[12, 3], [12, 12], [3, 9], [21, 9], [4, 20], [20, 20]].map(([cx, cy]) => <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="2" />)}</> : null}
    {group === "specialists" ? <circle cx="12" cy="3" r="2" /> : null}
    {group === "proxies" ? <circle cx="12" cy="12" r="10" /> : null}
    {group === "general" ? <circle cx="12" cy="12" r="3" /> : null}
  </svg>;
}
