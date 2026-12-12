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
    // The network-proxy page (#2425) added three always-visible rows and the
    // allowance is this list, so 12 became 15: the default policy row carries
    // its scope sentence (`hint={extra.scope}`), the bypass row carries the
    // address rule (`hint={text.noProxyHint}`), and each module row shows its
    // module id (`hint={id}`). The server rows lost theirs — the address moved
    // to the row's second line instead of a hint — which is the one row that
    // left the hinted set below.
    // 12 → 15 for the network-proxy page (#2425): the default policy row carries
    // its scope sentence (`hint={extra.scope}`), the bypass row carries the
    // address rule (`hint={text.noProxyHint}`), and each module row shows its
    // module id (`hint={id}`).
    assert.equal(visible.length, 15, `the always-visible allowance changed: ${visible.map((row) => row.tag).join(" ; ")}`);
  });

  it("leaves every other hinted row behind the mark", () => {
    const rows = allRowTags().filter((row) => WITH_HINT(row.tag));
    // 36 row hints in the settings pages plus 5 in the idea-tree override card.
    // (The 33rd `hint=` the issue counted is `SettingsModal`'s title subtitle in
    // ModelSettings, which is a dialog's one-line purpose, not a row control's
    // explanation — it is not a Row and stays where it is.) 设置 › 关于 adds
    // two hidden `<Row>` tags: the shared value-row helper used by version,
    // build time and platform, plus the commit row with its link. The native Web
    // matrix adds two hidden hints: the DeepSeek opt-in and its paid row's
    // inactive state. Its reader row keeps its line painted when the stored
    // choice cannot run (a prerequisite) and when DeepSeek fetch costs money
    // (the answer to "why is this different"), so it counts as a visible row.
    // The external-environment dialog and details add three hidden hints
    // (interpreter path, installed packages and install authorization). The 12
    // above stay painted; the rest must not.
    // The network-proxy page (#2425) paints three rows the merge base already
    // hinted and drops the proxy-server row's hint, so 45 − 1 = 44 rows and
    // 33 − 4 = 29 hidden.
    assert.equal(rows.length, 44, "a Row gained or lost a hint");
    const hidden = rows.filter((row) => !VISIBLE(row.tag));
    assert.equal(hidden.length, 29, "a hint escaped the mark without joining the allowance");
  });
});
