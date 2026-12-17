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
 * The one back affordance for a page that has a footer (#1649).
 *
 * Leaving a page used to be a link above its title on some pages and a button
 * in the action row on others, so the same gesture moved between the top-left
 * corner and the bottom-right of the window. This is the quiet text form the
 * wizard already uses: the caller supplies the label (each page keeps its own
 * wording — 返回 / 返回技能列表 / 返回运行环境), and the footer is what decides
 * where it sits.
 *
 * It is a real `<button>` rather than a link: nothing here navigates a URL, and
 * `disabled` has to be expressible while a save is in flight.
 */
export function BackAction({ disabled, label, onClick }: {
  disabled?: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <button className="back-action" disabled={disabled} onClick={onClick} type="button">
      {label}
    </button>
  );
}
