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

import { useEffect, useRef, useState, type ReactNode } from "react";

import { TEXT } from "../text.js";

/** The wrapping action's glyph: a line folding back on itself. */
function WrapIcon() {
  return (
    <svg aria-hidden="true" fill="none" height="14" viewBox="0 0 16 16" width="14">
      <path d="M10.9999 8C10.9999 6.89543 10.1046 6 9 6H4.5V5H9C10.6568 5 11.9999 6.34315 11.9999 8C11.9999 9.65685 10.6568 11 9 11H6.20703L6.85351 11.6465L6.14648 12.3535L4.64652 10.8536C4.45126 10.6583 4.45126 10.3417 4.64652 10.1464L6.14648 8.64648L6.85351 9.35352L6.20703 10H9C10.1046 10 10.9999 9.10457 10.9999 8Z" fill="currentColor" />
      <path d="M2 15H1V1H2V15Z" fill="currentColor" />
      <path d="M15 15H14V1H15V15Z" fill="currentColor" />
    </svg>
  );
}

/** The same action switched off: the source keeps its columns. */
function NowrapIcon() {
  return (
    <svg aria-hidden="true" fill="none" height="14" viewBox="0 0 16 16" width="14">
      <path d="M2 15H1V1H2V15Z" fill="currentColor" />
      <path d="M12.3535 7.64645C12.5487 7.84171 12.5487 8.15829 12.3535 8.35355L9.85352 10.8535L9.14648 10.1465L10.793 8.5H3.5V7.5H10.793L9.14648 5.85352L9.85352 5.14648L12.3535 7.64645Z" fill="currentColor" />
      <path d="M15 15H14V1H15V15Z" fill="currentColor" />
    </svg>
  );
}

function CopyIcon() {
  return (
    <svg aria-hidden="true" fill="none" height="14" viewBox="0 0 16 16" width="14">
      <rect height="10.3932" rx="2" stroke="currentColor" width="10.3932" x="1.52075" y="4.07373" />
      <path d="M11.9792 1.53296C13.36 1.53296 14.4792 2.65225 14.4792 4.03296V9.42847C14.4792 10.3756 13.9521 11.1987 13.1755 11.6228V10.3298C13.3652 10.0787 13.4792 9.7674 13.4792 9.42847V4.03296C13.4792 3.20453 12.8077 2.53296 11.9792 2.53296H6.58374C6.27966 2.53301 5.99684 2.6235 5.7605 2.77905H4.42358C4.85652 2.03463 5.66056 1.53304 6.58374 1.53296H11.9792Z" fill="currentColor" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg aria-hidden="true" fill="none" height="14" viewBox="0 0 16 16" width="14">
      <path d="M2.25 8.5L5.49732 11.7473C5.90519 12.1552 6.57263 12.1344 6.95426 11.7018L13.75 4" stroke="currentColor" />
    </svg>
  );
}

/**
 * A fenced block as a card: a header naming the language with a wrap toggle
 * and a copy action, and the block itself shown in full.
 *
 * The body scrolls horizontally by default; the wrap action trades that for
 * soft wrapping. Copy takes the fence's source without its trailing newline.
 */
export function CodeBlock({ children, code, language }: {
  children: ReactNode;
  /** The fence's text, for the copy button. */
  code: string;
  /** The fence's info string, when it had one. */
  language?: string;
}) {
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => {
    if (timer.current !== undefined) clearTimeout(timer.current);
  }, []);
  const copy = (): void => {
    const clipboard = navigator.clipboard;
    if (clipboard === undefined) return;
    void clipboard.writeText(code).then(() => {
      setCopied(true);
      if (timer.current !== undefined) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1_600);
    }, () => undefined);
  };
  const wrapLabel = wrapped ? TEXT.markdown.codeUnwrap : TEXT.markdown.codeWrap;
  const copyLabel = copied ? TEXT.markdown.codeCopied : TEXT.markdown.codeCopy;
  return (
    <div className={`md-code-block${wrapped ? " is-wrapped" : ""}`}>
      <div className="md-code-head">
        <div className="md-code-heading">
          <span className="md-code-lang">{language ?? TEXT.markdown.codeBlock}</span>
        </div>
        <div className="md-code-actions">
          <button
            aria-label={wrapLabel}
            aria-pressed={wrapped}
            className="md-code-button"
            onClick={() => setWrapped((value) => !value)}
            title={wrapLabel}
            type="button"
          >
            {wrapped ? <NowrapIcon /> : <WrapIcon />}
          </button>
          <button
            aria-label={copyLabel}
            className="md-code-button"
            onClick={copy}
            title={copyLabel}
            type="button"
          >
            {copied ? <CheckIcon /> : <CopyIcon />}
          </button>
        </div>
      </div>
      <pre>{children}</pre>
    </div>
  );
}