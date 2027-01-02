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

import { useEffect, useState } from "react";

import { TEXT } from "../text.js";

/** How long the check mark replaces the icon after a copy. */
const COPIED_MS = 1600;

/**
 * The transcript's copy control, shared by a finished answer and a reader's
 * prompt.
 *
 * One component, because the two actions must behave the same: the same icon,
 * the same button styling, and the same 1.6 s ✓ / 已复制 feedback before the
 * control returns to its idle name.
 */
export function CopyButton({ content, label }: { content: string; label: string }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);

  return (
    <button
      aria-label={label}
      className="answer-tool"
      onClick={() => {
        void navigator.clipboard?.writeText(content).then(() => setCopied(true));
      }}
      title={copied ? TEXT.conversation.copied : label}
      type="button"
    >
      {copied ? "✓" : (
        <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 24 24" width="15">
          <rect height="12" rx="2.4" width="12" x="8" y="8" />
          <path d="M16 8V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8" />
        </svg>
      )}
    </button>
  );
}
