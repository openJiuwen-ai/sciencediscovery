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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import {
  createSecretValueRedactor,
  redactLogText,
  redactLogValue,
  redactSecretEnvironment,
  redactSecretValues,
} from "./redaction.js";

const TOKEN = "github_pat_11AAAAAA0exampleReadOnlyToken0123456789";

test("redactSecretValues replaces every complete secret occurrence and ignores empty entries", () => {
  assert.equal(redactSecretValues(`a ${TOKEN} b`, [TOKEN]), "a [REDACTED] b");
  assert.equal(redactSecretValues(`${TOKEN}${TOKEN}`, [TOKEN]), "[REDACTED][REDACTED]");
  assert.equal(redactSecretValues("unchanged", [TOKEN]), "unchanged");
  assert.equal(redactSecretValues(`x ${TOKEN} y`, [""]), `x ${TOKEN} y`);
  assert.equal(redactSecretValues(`x ${TOKEN} y`, []), `x ${TOKEN} y`);
  // A shorter secret that is a prefix of a longer one must not split the longer match.
  assert.equal(redactSecretValues(`xx${TOKEN}`, [TOKEN.slice(0, 12), TOKEN]), "xx[REDACTED]");
});

test("createSecretValueRedactor redacts across any chunk boundary and flushes on end", () => {
  const text = `before ${TOKEN} middle ${TOKEN} after`;
  for (let split = 0; split <= text.length; split += 1) {
    const redactor = createSecretValueRedactor([TOKEN]);
    const pieces = [redactor.write(text.slice(0, split)), redactor.write(text.slice(split)), redactor.end()];
    assert.equal(pieces.join(""), "before [REDACTED] middle [REDACTED] after", `split at ${split}`);
    assert.ok(!pieces.join("").includes(TOKEN), `split at ${split} leaks the token`);
  }

  // Character-by-character feeding with multiple secrets stays redacted as well.
  const redactor = createSecretValueRedactor([TOKEN, "short-secret"]);
  let output = "";
  for (const character of `a ${TOKEN} short-secret b`) output += redactor.write(character);
  output += redactor.end();
  assert.equal(output, "a [REDACTED] [REDACTED] b");

  // No secrets means every write passes through unchanged.
  const passthrough = createSecretValueRedactor([]);
  assert.equal(passthrough.write(`raw ${TOKEN}`), `raw ${TOKEN}`);
  assert.equal(passthrough.end(), "");
});

test("createSecretValueRedactor never leaks the suffix of a longer secret that starts with another secret", () => {
  const prefix = TOKEN.slice(0, 12);
  for (const [label, text, expected] of [
    ["longer secret only", `x ${TOKEN} y`, "x [REDACTED] y"],
    ["prefix secret only", `x ${prefix} y`, "x [REDACTED] y"],
    ["longer then prefix", `${TOKEN} ${prefix}`, "[REDACTED] [REDACTED]"],
  ] as const) {
    for (let split = 0; split <= text.length; split += 1) {
      const redactor = createSecretValueRedactor([prefix, TOKEN]);
      const pieces = [redactor.write(text.slice(0, split)), redactor.write(text.slice(split)), redactor.end()];
      const output = pieces.join("");
      assert.equal(output, expected, `${label} split at ${split}`);
      assert.ok(!output.includes(TOKEN) && !output.includes(prefix), `${label} split at ${split} leaks a secret`);
    }
  }
  const endsInPrefix = createSecretValueRedactor([prefix, TOKEN]);
  assert.equal(endsInPrefix.write(prefix) + endsInPrefix.end(), "[REDACTED]", "a complete shorter secret at stream end is still redacted");
});

test("redactSecretEnvironment replaces secret values without mutating the input", () => {
  const input = { GH_TOKEN: TOKEN, MIXED: `pre-${TOKEN}-post`, PATH: "/usr/bin" };
  const redacted = redactSecretEnvironment(input, [TOKEN]);
  assert.deepEqual(redacted, { GH_TOKEN: "[REDACTED]", MIXED: "pre-[REDACTED]-post", PATH: "/usr/bin" });
  assert.equal(input.GH_TOKEN, TOKEN, "the input object is left untouched");
  assert.deepEqual(redactSecretEnvironment(input, []), input);
});

test("log redaction masks fine-grained GitHub tokens in text and values", () => {
  const text = redactLogText(`token ${TOKEN} done`);
  assert.ok(!text.includes(TOKEN));
  assert.match(text, /\[REDACTED\]/);
  const value = JSON.stringify(redactLogValue({ note: `got ${TOKEN}` }));
  assert.ok(!value.includes(TOKEN));
  assert.match(value, /\[REDACTED\]/);
});
