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

import { useEffect, useState, type CSSProperties } from "react";

import {
  READER_FONT_SIZES,
  normalizeReaderFontSize,
  readerLineHeight,
  storedReaderFontSize,
  type ReaderFontSize,
} from "../app/reader-font.js";
import { READER_FONT_STORAGE_KEY, writeStoredText } from "../state/storage.js";
import { TEXT } from "../text.js";

/** The reader's type size, and the setter that writes the choice down. Both
 *  hosts keep their own copy of the state, so the store is read again while
 *  `sync` is on: a size chosen in the dialog reaches a panel that never
 *  remounts the next time its reading mode starts. */
export function useReaderFont(sync = false): [ReaderFontSize, (size: ReaderFontSize) => void] {
  const [size, setSize] = useState<ReaderFontSize>(() => storedReaderFontSize(
    typeof localStorage === "undefined" ? undefined : localStorage,
  ));
  useEffect(() => {
    if (sync) {
      setSize(storedReaderFontSize(typeof localStorage === "undefined" ? undefined : localStorage));
    }
  }, [sync]);
  const choose = (next: ReaderFontSize): void => {
    setSize(normalizeReaderFontSize(next));
    if (typeof localStorage !== "undefined") {
      writeStoredText(localStorage, READER_FONT_STORAGE_KEY, String(next));
    }
  };
  return [size, choose];
}

/** The two custom properties the document body reads. They are set on the body
 *  rather than on each block so the 70ch measure, which resolves in the body's
 *  own type, follows the size with it. */
export function readerFontStyle(size: ReaderFontSize): CSSProperties {
  return {
    "--doc-font-size": `${size}px`,
    "--doc-line-height": `${readerLineHeight(size)}px`,
  } as CSSProperties;
}

/** The three sizes, offered only where the setting can act on the document. */
export function ReaderFontControls({ onChange, size }: {
  onChange: (size: ReaderFontSize) => void;
  size: ReaderFontSize;
}) {
  return (
    <div aria-label={TEXT.workspace.readerFont} className="reader-font" role="group">
      {READER_FONT_SIZES.map((value) => (
        <button
          aria-label={TEXT.workspace.readerFontSize(value)}
          aria-pressed={size === value}
          className={`reader-font-button${size === value ? " is-active" : ""}`}
          key={value}
          onClick={() => onChange(value)}
          title={TEXT.workspace.readerFontSize(value)}
          type="button"
        >
          {value}
        </button>
      ))}
    </div>
  );
}
