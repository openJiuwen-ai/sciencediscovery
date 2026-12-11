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

// #1638: a settings row's explanation moved behind the "!" mark, but a handful
// of rows keep it painted, because there the hint *is* the answer — a status
// sentence, the clause that says when a flip takes effect, a prerequisite, or
// the inherited value an override card exists to show.
//
// This test pins that allowance at the source level. Hiding one of those rows,
// or adding another always-visible hint, changes the counts below and fails:
// the decision has to be made on purpose instead of through a quiet flag.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = join(HERE, "..", "..", "..");
const VIEWS = join(REPO, "apps", "desktop", "src", "views");

interface RowTag {
  /** Repository-relative path with posix separators. */
  readonly file: string;
  /** The tag's source text, one line per line break collapsed to a space. */
  readonly tag: string;
}

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...sourceFiles(path));
    else if (entry.name.endsWith(".tsx")) found.push(path);
  }
  return found.sort();
}

/**
 * The `<Row …>` opening tags of one file.
 *
 * A parser dependency is not available here (TypeScript 7's package exports the
 * compiler as a separate program), so this walks the source: it stops at the
 * first `>` outside braces and quotes, which is where a JSX opening tag ends.
 * Comments are stripped first, so a `<Row>` mentioned in prose is not a row.
 */
function rowTags(text: string): string[] {
  const source = text.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/\/\/[^\n]*/gu, " ");
  const tags: string[] = [];
  let at = 0;
  while ((at = source.indexOf("<Row", at)) !== -1) {
    const after = source[at + 4] ?? "";
    if (!/[\s>]/u.test(after)) {
      at += 4;
      continue;
    }
    let depth = 0;
    let quote: string | undefined;
    let end = -1;
    for (let index = at + 4; index < source.length; index += 1) {
      const char = source[index];
      if (quote !== undefined) {
        if (char === quote) quote = undefined;
        continue;
      }
      if (char === '"' || char === "'" || char === "`") quote = char;
      else if (char === "{") depth += 1;
      else if (char === "}") depth -= 1;
      else if (char === ">" && depth === 0) {
        end = index;
        break;
      }
    }
    assert.notEqual(end, -1, `an unclosed <Row tag in ${relative(REPO, HERE)}`);
    tags.push(source.slice(at, end + 1).replace(/\s+/gu, " ").trim());
    at = end + 1;
  }
  return tags;
}

function allRowTags(): RowTag[] {
  return sourceFiles(VIEWS).flatMap((file) => {
    const name = relative(REPO, file).split("\\").join("/");
    return rowTags(readFileSync(file, "utf8")).map((tag) => ({ file: name, tag }));
  });
}

const WITH_HINT = (tag: string) => /\bhint=/u.test(tag);
const VISIBLE = (tag: string) => /\bhintVisible\b/u.test(tag) || /tone=("status"|\{"status"\})/u.test(tag);

describe("the settings rows that keep their explanation painted", () => {
  it("is exactly the allowance #1638 argued for", () => {
    const visible = allRowTags().filter((row) => WITH_HINT(row.tag) && VISIBLE(row.tag));
    const byFile = (file: string) => visible.filter((row) => row.file.endsWith(`/${file}`));

    // Four status sentences: the hint is the state, and a tooltip-only state is
    // a state nobody discovers. They must stay status rows, not gain a mark.
    const status = visible.filter((row) => row.tag.includes("TEXT.settings.network.sandbox.status."));
    assert.equal(status.length, 4, "a sandbox status sentence was hidden behind the mark");
    for (const row of status) {
      assert.match(row.tag, /tone="status"/u, `a status row lost its tone: ${row.tag}`);
      assert.equal(/\bhintVisible\b/u.test(row.tag), false, `a status row was turned into an exception flag: ${row.tag}`);
    }

    // The restart clause [F29]: the switch gives no immediate feedback, so the
    // window right after a flip is explained by this line and nothing else.
    const restart = visible.filter((row) => row.tag.includes("TEXT.settings.network.sandbox.directExecution.hint"));
    assert.equal(restart.length, 1, "the restart clause is no longer always visible");
    assert.match(restart[0].tag, /\bhintVisible\b/u, "the restart clause lost its explicit flag");

    // A prerequisite: without a key the provider cannot be chosen, and the row
    // has to say why before the person tries.
    const prerequisite = visible.filter((row) => row.tag.includes("text.keyRequired"));
    assert.equal(prerequisite.length, 1, "the missing-key prerequisite is no longer visible");
    assert.match(prerequisite[0].tag, /\bhintVisible\b/u, "the missing-key prerequisite lost its explicit flag");

    // The idea-tree override card exists to show what is inherited: `全局：5` /
    // `已覆盖` are its content, so all five order rows stay visible.
    const inherited = visible.filter((row) => row.tag.includes("withGlobal("));
    assert.equal(inherited.length, 5, "an inherited-state row was hidden");
    assert.equal(byFile("IdeaTreeSettings.tsx").length, 0, "a plain settings row became an exception");
    assert.equal(byFile("NetworkSettings.tsx").length, 0, "a plain settings row became an exception");

    // The whole allowance, per file: four status rows plus the restart clause in
    // the sandbox block, the prerequisite, and the five inherited rows.
    assert.equal(byFile("SandboxDirectSettings.tsx").length, 5, "the sandbox block's visible rows changed");
    assert.equal(byFile("WebSearchSettings.tsx").length, 2, "the web-search block's visible rows changed");
    assert.equal(byFile("IdeaTreeOverrideDialog.tsx").length, 5, "the override card's visible rows changed");
    // 设置 › 关于 › 当前版本 is not on the list. It used to be, twice over: the
    // sentence for a browser with no shell, and the result of a check, were
    // both handed to the Row as a visible hint. Both now go on the row's own
    // outcome line (a note under the row), which carries neither `hint=` nor
    // `hintVisible`, so the row is no longer part of this allowance at all.
    assert.equal(byFile("UpdateCheckRow.tsx").length, 0, "the update-check row went back to a visible hint");
    assert.equal(visible.length, 12, `the always-visible allowance changed: ${visible.map((row) => row.tag).join(" ; ")}`);
  });

  it("leaves every other hinted row behind the mark", () => {
    const rows = allRowTags().filter((row) => WITH_HINT(row.tag));
    // 设置 › 关于 has no row with an explanation at all any more (design D4):
    // its only row is the version line, whose outcomes go on a note, not a hint.
    // The build-identity group that held the two it used to have is gone.
    assert.equal(rows.filter((row) => row.file.endsWith("/AboutSettings.tsx")).length, 0,
      "the About page drew a row with a hint again");
    // How the hinted rows add up. 34 row hints in the settings pages, plus 5 in
    // the idea-tree override card. (The 33rd `hint=` the issue counted is
    // `SettingsModal`'s title subtitle in ModelSettings, which is a dialog's
    // one-line purpose, not a row control's explanation — it is not a Row and
    // stays where it is.) 设置 › 关于 used to add two hidden `<Row>` tags: the
    // shared value-row helper used by version, build time and platform, plus
    // the commit row with its link. Design D4 removed the build-identity
    // group, so both are gone. The native Web matrix adds three hinted rows:
    // the DeepSeek opt-in and its paid row's inactive state, both hidden, and
    // the reader row, which keeps its line painted when the stored choice
    // cannot run (a prerequisite) and when DeepSeek fetch costs money (the
    // answer to "why is this different"), so it counts as a visible row.
    // The external-environment dialog and details add three hidden hints
    // (interpreter path, installed packages and install authorization).
    // That is 43: the 12 above stay painted, the other 31 stay behind the mark.
    // 设置 › 关于 › 当前版本 is no longer among them. Its two sentences (the
    // reason a browser cannot check, and the result of a check) used to be the
    // row's visible hint, which is what the allowance used to count 14 and 44;
    // both now sit on the row's outcome line, a note rather than a hint.
    assert.equal(rows.length, 43, "a Row gained or lost a hint");
    const hidden = rows.filter((row) => !VISIBLE(row.tag));
    assert.equal(hidden.length, 31, "a hint escaped the mark without joining the allowance");
  });
});
