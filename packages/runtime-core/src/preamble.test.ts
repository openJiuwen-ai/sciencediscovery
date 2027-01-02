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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { isPreambleWithoutAnswer } from "./preamble.js";

/** The reported failing turn (#1583): two tool calls, then a promise of work. */
const REPORTED_PREAMBLE = "I'll start by inspecting the workspace to see the uploaded file. "
  + "The file is there, so the columns can be summed. "
  + "Let me inspect it programmatically before computing anything.";

/** The 2m52s control turn's exact text was not published in the report, so this
 *  is a representative answer of that shape: it names the file it delivered and
 *  states the computed result instead of promising one. */
const CONTROL_DELIVERED_REPORT = "sales.csv 共 20 行 4 个数值列。各列的总和与均值已计算完成，结果如下："
  + "\n- revenue: 总和 1,234,567，均值 61,728.35"
  + "\n报告已写入 report.md（数据说明、统计结果、结论三节），分析脚本为 analysis.py。";

test("the preamble predicate accepts the reported stop and rejects delivered answers", () => {
  const fixtures: Array<{ expected: boolean; name: string; text: string }> = [
    { expected: true, name: "reported failing turn", text: REPORTED_PREAMBLE },
    { expected: true, name: "the literal reported excerpt with an ellipsis", text: "I'll start by inspecting the workspace to see the uploaded file. … Let me inspect it programmatically before computing anything." },
    { expected: true, name: "an announced next step", text: "I'll start by inspecting the workspace." },
    { expected: true, name: "a Chinese announced next step", text: "我先读取刚上传的 sales.csv，然后再计算每一列的总和。" },
    { expected: true, name: "a multi-sentence Chinese preamble without spaces after 。", text: "sales.csv 在这个目录下。我来读取这个文件，然后计算每一列的总和与均值。" },
    { expected: true, name: "a list marker before the intention", text: "- Let me inspect it programmatically before computing anything." },
    { expected: true, name: "markdown emphasis around the intention", text: "**Let me inspect it programmatically before computing anything.**" },
    { expected: true, name: "a Chinese list bullet with emphasis", text: "- **我来读取这个文件，然后计算每一列的总和与均值。**" },
    { expected: false, name: "2m52s control answer that delivered report.md", text: CONTROL_DELIVERED_REPORT },
    { expected: false, name: "prose answer that already delivered its result", text: "The file has 20 rows. The revenue column totals 1,234,567 and averages 61,728.35." },
    { expected: false, name: "short factual answer", text: "There are 20 rows." },
    { expected: false, name: "answer naming the produced file", text: "I saved the summary to report.md." },
    { expected: false, name: "clarifying question", text: "Should I include the tax column?" },
    { expected: false, name: "polite closing", text: "Let me know if you'd like the report expanded." },
    { expected: false, name: "a decision already taken", text: "I will use another repair without changing settings." },
    { expected: false, name: "a delivered result behind a list marker", text: "- I saved the summary to report.md." },
    { expected: false, name: "a decimal is not a sentence boundary", text: "Version 3.14 is the answer." },
    { expected: false, name: "empty text", text: "   " },
  ];
  for (const fixture of fixtures) {
    assert.equal(isPreambleWithoutAnswer(fixture.text), fixture.expected, fixture.name);
  }
});
