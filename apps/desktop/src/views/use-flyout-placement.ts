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

import { useLayoutEffect, useState } from "react";

/**
 * Keep a flyout inside the viewport. The stylesheet opens it to the right of
 * its containing panel; in a narrow window that would put the right edge under
 * the shell's overflow clip, so measure and slide it left when needed.
 */
export function useFlyoutPlacement() {
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const [left, setLeft] = useState<number>();

  useLayoutEffect(() => {
    if (node === null) return;
    const place = () => {
      const host = node.offsetParent as HTMLElement | null;
      if (host === null) return;
      const margin = 8;
      const hostRect = host.getBoundingClientRect();
      // An absolutely positioned box is laid out from its containing block's
      // padding box, which is where the stylesheet's percentage starts too.
      const hostLeft = hostRect.left + host.clientLeft;
      const width = node.getBoundingClientRect().width;
      const room = window.innerWidth - margin;
      setLeft(hostLeft + host.clientWidth + 4 + width <= room
        ? undefined
        : Math.max(0, room - width - hostLeft));
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [node]);

  return {
    ref: setNode,
    style: left === undefined ? undefined : { left: `${left}px` },
  };
}
