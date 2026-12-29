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

import assert from "node:assert/strict";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import { RUN_FAILURE_CODES } from "@sciencediscovery/schema";
import { getLanguage, setLanguage, TEXT } from "../src/text.js";
import { formatRunFailure, formatRunFailureTitle, settingsGroupForRunFailure, streamCauseFromDiagnostic, type RunFailureSettings } from "../src/run-failure.js";

const { describe, it, beforeEach } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});

/** The string JiuwenSwarm's round handler reports when a model round dies. */
const FIXED = "interaction round execution failed";

describe("formatRunFailure", () => {
  beforeEach(() => {
    setLanguage("en");
  });

  it("maps timeout to an actionable message", () => {
    assert.match(formatRunFailure("timeout"), /timed out/i);
  });

  it("maps rate-limited to an actionable message", () => {
    assert.match(formatRunFailure("rate-limited"), /limiting requests/i);
  });

  it("maps semantic-error to a neutral, actionable message", () => {
    // `semantic-error` is the backend's catch-all, so the message should not
    // claim the model service explicitly rejected the request.
    const message = formatRunFailure("semantic-error");
    assert.doesNotMatch(message, /rejected/i);
    assert.match(message, /unexpected issue/i);
  });

  it("maps server-error to an actionable message", () => {
    assert.match(formatRunFailure("server-error"), /server error/i);
  });

  it("maps context-window-exceeded to a context-specific remedy", () => {
    const english = formatRunFailure("context-window-exceeded");
    assert.match(english, /context window/i);
    assert.match(english, /new conversation|switch to a model/i);
    assert.equal(
      english,
      "This conversation is too long for the model's context window, so the run stopped. Start a new conversation, or switch to a model with a larger context window.",
    );
    assert.doesNotMatch(english, /before sending/i, "provider-side rejections were sent before failing");
    setLanguage("zh-CN");
    const chinese = formatRunFailure("context-window-exceeded");
    assert.match(chinese, /上下文窗口/);
    assert.match(chinese, /新建会话|切换/);
    assert.equal(
      chinese,
      "对话内容超出当前模型的上下文窗口，运行已停止。建议新建会话，或切换到上下文窗口更大的模型。",
    );
    assert.doesNotMatch(chinese, /发送请求前/, "provider-side rejections were sent before failing");
  });

  it("maps transport-error to an actionable message", () => {
    assert.match(formatRunFailure("transport-error"), /could not be reached/i);
  });

  it("maps unauthorized to an actionable message", () => {
    const message = formatRunFailure("unauthorized");
    assert.match(message, /rejected the credentials/i);
    assert.match(message, /HUAWEI ID credits model.*sign in again/i);
  });

  it("points a credits-model reader at the account page in Chinese", () => {
    setLanguage("zh-CN");
    const message = formatRunFailure("unauthorized");
    assert.match(message, /华为账号积分模型/);
    assert.match(message, /重新登录/);
  });

  it("distinguishes a content-policy 403 from a credential failure", () => {
    // A 403 content-safety refusal is not an auth failure: the card must name
    // the sensitive content and show the error code instead of sending the
    // reader to re-sign in.
    const message = formatRunFailure("content-policy");
    assert.match(message, /content safety review/i);
    assert.match(message, /error code 403/i);
    assert.match(message, /sensitive information/i);
    assert.doesNotMatch(message, /credentials|sign in again/i);
    assert.equal(formatRunFailureTitle("content-policy"), "Content may contain sensitive information");
    assert.notEqual(formatRunFailureTitle("content-policy"), formatRunFailureTitle("unauthorized"));

    setLanguage("zh-CN");
    const zh = formatRunFailure("content-policy");
    assert.match(zh, /内容安全审核/);
    assert.match(zh, /错误码 403/);
    assert.match(zh, /敏感信息/);
    assert.doesNotMatch(zh, /凭据|重新登录/);
    assert.equal(formatRunFailureTitle("content-policy"), "内容可能包含敏感信息");
    assert.notEqual(formatRunFailureTitle("content-policy"), formatRunFailureTitle("unauthorized"));
  });

  it("maps invalid-tool-call to an actionable message", () => {
    assert.match(formatRunFailure("invalid-tool-call"), /tool call/i);
  });

  it("falls back to the unknown message for an unrecognised code", () => {
    assert.match(formatRunFailure("not-a-code"), /stopped before it could finish/i);
  });

  it("falls back when no code is supplied", () => {
    assert.match(formatRunFailure(undefined), /stopped before it could finish/i);
  });

  it("switches to Chinese when the active language is Chinese", () => {
    setLanguage("zh-CN");
    assert.match(formatRunFailure("timeout"), /超时/);
    assert.match(formatRunFailure("transport-error"), /无法连接模型服务/);
    assert.match(formatRunFailure("semantic-error"), /意外问题/);
  });
});

describe("model credential failure", () => {
  it("names the missing API key and the model settings path in both languages", () => {
    setLanguage("zh-CN");
    assert.equal(formatRunFailureTitle("model-credential-missing"), "模型还没有配置 API Key");
    assert.equal(
      formatRunFailure("model-credential-missing"),
      "这个模型在设置里没有保存 API Key，运行无法开始。到 设置 › 模型 补上后重试。",
    );

    setLanguage("en");
    assert.equal(formatRunFailureTitle("model-credential-missing"), "Model has no API key");
    assert.equal(
      formatRunFailure("model-credential-missing"),
      "This model has no saved API key, so the run cannot start. Add one in Settings › Models and try again.",
    );
  });
});

describe("Evolve readiness failure", () => {
  it("names the Evolve runtime and the retry path in both languages", () => {
    setLanguage("en");
    assert.equal(formatRunFailureTitle("evolve-unavailable"), "Evolve runtime not ready");
    assert.equal(
      formatRunFailure("evolve-unavailable"),
      "The Evolve runtime is not ready, so this queued design did not start. Prepare the Evolve runtime, then retry this turn.",
    );

    setLanguage("zh-CN");
    assert.equal(formatRunFailureTitle("evolve-unavailable"), "演化运行时尚未就绪");
    assert.equal(
      formatRunFailure("evolve-unavailable"),
      "演化运行时尚未就绪，这条排队的设计任务没有启动。请准备好演化运行时后再重试本轮。",
    );
  });
});

describe("failure titles and timeout guidance", () => {
  beforeEach(() => setLanguage("zh-CN"));

  it("uses a specific title for every stable failure class and a safe fallback", () => {
    // Read the classes from the schema so a new one cannot arrive without a title:
    // a missing title is a blank heading on a real failure card. `SESSION_MODEL_UNAVAILABLE`
    // is the one exception — the turn renders that class itself instead of a card.
    const titles: Record<Exclude<(typeof RUN_FAILURE_CODES)[number], "SESSION_MODEL_UNAVAILABLE">, string> = {
      timeout: "运行超时",
      unauthorized: "模型鉴权失败",
      "content-policy": "内容可能包含敏感信息",
      "context-window-exceeded": "超出模型上下文窗口",
      "evolve-unavailable": "演化运行时尚未就绪",
      "rate-limited": "模型请求受限",
      "transport-error": "模型服务连接失败",
      "server-error": "模型服务异常",
      "stream-dropped": "模型流未完成",
      "stream-unreadable": "模型响应无法读取",
      "invalid-tool-call": "工具调用无效",
      "model-credential-missing": "模型还没有配置 API Key",
      "hyperbot-unconfigured": "Hyperbot 还未配置",
      "semantic-error": "运行异常",
    };
    const covered = [...Object.keys(titles), "SESSION_MODEL_UNAVAILABLE"].sort();
    assert.deepEqual(covered, [...RUN_FAILURE_CODES].sort(), "every class needs a title and no extra one");
    for (const [code, title] of Object.entries(titles)) assert.equal(formatRunFailureTitle(code), title);
    for (const code of [undefined, "future-code", "__proto__", "constructor"]) {
      assert.equal(formatRunFailureTitle(code), "运行失败");
      assert.equal(formatRunFailure(code), formatRunFailure(undefined));
    }
  });

  it("explains the actual Agent idle duration and the matching recovery setting", () => {
    assert.equal(
      formatRunFailure("timeout", "Agent run stalled: no gateway progress for 1500 ms"),
      "Agent 在 1.5 秒内没有产生进展，运行已终止。建议重试，或在系统设置中适当增加 Agent 空闲超时时间。",
    );
  });

  it("prefers persisted metadata to incidental durations in raw diagnostics", () => {
    const summary = formatRunFailure("timeout", "no gateway progress for 1000 ms", { kind: "gateway_turn", timeoutMs: 2500 });
    assert.match(summary, /单轮运行已超过 2.5 秒/);
    assert.match(summary, /增加单轮超时时间/);
    assert.doesNotMatch(summary, /空闲超时/);
  });

  it("does not invent durations or an idle-timeout cause for generic or malformed errors", () => {
    const generic = formatRunFailure("timeout");
    for (const raw of ["request timeout", "no gateway progress for -1000 ms", "no gateway progress for NaN ms"]) {
      assert.equal(formatRunFailure("timeout", raw), generic);
    }
    for (const timeoutMs of [0, -1, NaN, Infinity]) {
      assert.equal(formatRunFailure("timeout", "no gateway progress for 1000 ms", { kind: "gateway_idle", timeoutMs }), generic);
    }
    assert.doesNotMatch(generic, /Agent 空闲/);
  });

  it("keeps each timeout's cause and recovery setting distinct", () => {
    const cases = [
      ["gateway turn exceeded 2000 ms", /单轮运行已超过 2 秒/, /增加单轮超时时间/],
      ["permission wait timed out after 3000 ms", /授权请求在 3 秒内/, /增加授权等待超时时间/],
      ["execution timed out after 4000 ms", /工具执行已超过 4 秒/, /增加执行超时时间/],
      ["evaluation timed out after 5000 ms", /工具执行已超过 5 秒/, /增加执行超时时间/],
      ["kernel idle timeout after 6000 ms", /内核空闲时间已达到 6 秒/, /增加内核空闲超时时间/],
    ] as const;
    for (const [raw, cause, setting] of cases) {
      const summary = formatRunFailure("timeout", raw);
      assert.match(summary, cause);
      assert.match(summary, setting);
      assert.doesNotMatch(summary, /Agent 空闲超时/);
      if (/execution|evaluation|kernel/.test(raw)) assert.doesNotMatch(summary, /运行已终止/);
    }
  });

  it("uses English titles, seconds and matching advice after switching languages", () => {
    setLanguage("en");
    assert.equal(formatRunFailureTitle("timeout"), "Run timed out");
    assert.match(formatRunFailure("timeout", "no gateway progress for 1000 ms"), /no progress for 1 second,.*Agent idle timeout/);
    assert.doesNotMatch(formatRunFailure("timeout", "no gateway progress for 1000 ms"), /1 seconds/);
    assert.match(formatRunFailure("timeout", "no gateway progress for 2500 ms"), /no progress for 2.5 seconds/);
  });
});


describe("timeout scope", () => {
  it("uses tool and kernel titles from metadata in both languages", () => {
    for (const [locale, toolTitle, kernelTitle] of [["zh-CN", "工具执行超时", "内核空闲超时"], ["en", "Tool execution timed out", "Kernel idle timeout"]] as const) {
      setLanguage(locale);
      assert.equal(formatRunFailureTitle("timeout", "opaque", { kind: "runner_exec", timeoutMs: 1000 }), toolTitle);
      assert.equal(formatRunFailureTitle("timeout", "opaque", { kind: "kernel_idle", timeoutMs: 1000 }), kernelTitle);
      // Persisted metadata wins over incidental text in the diagnostic.
      assert.equal(formatRunFailureTitle("timeout", "no gateway progress for 2000 ms", { kind: "runner_exec", timeoutMs: 1000 }), toolTitle);
    }
  });

  it("recognizes historical tool diagnostics without timeout metadata", () => {
    setLanguage("en");
    for (const raw of ["execution timed out after 4000 ms", "evaluation timed out after 5000 ms"]) {
      assert.equal(formatRunFailureTitle("timeout", raw, undefined, "notice"), "Tool execution timed out");
      assert.doesNotMatch(formatRunFailure("timeout", raw, undefined, "notice"), /run.*terminated/i);
    }
    assert.equal(formatRunFailureTitle("timeout", "kernel idle timeout after 6000 ms"), "Kernel idle timeout");
  });

  it("keeps unknown or malformed notices neutral while actual run failures stay explicit", () => {
    for (const locale of ["en", "zh-CN"] as const) {
      setLanguage(locale);
      assert.equal(formatRunFailureTitle("timeout", "opaque", undefined, "notice"), locale === "en" ? "Timeout notice" : "超时提示");
      const malformed = { kind: "runner_exec", timeoutMs: 0 } as const;
      assert.doesNotMatch(formatRunFailure("timeout", "opaque", malformed, "notice"), /run.*terminated|运行已.*终止/i);
      assert.match(formatRunFailure("timeout"), /run.*terminated|运行已.*终止/i);
    }
  });
});

describe("failure wording stays in one language", () => {
  // Half-translated text is harder to read than either language: a Chinese
  // sentence with an English clause in it makes the reader parse two grammars.
  // Each locale must render a whole sentence in its own script, so switching the
  // interface language is a switch rather than a patch over the other one's string.
  // Product names and established terms are exempt, as they are everywhere else.
  const TERMS = ["API", "Key", "Agent"];
  it("renders each summary and its stream cause without the other language", () => {
    const prose = ["timeout", "unauthorized", "content-policy", "context-window-exceeded", "rate-limited", "transport-error", "server-error",
      "invalid-tool-call", "model-credential-missing", "semantic-error", "stream-dropped", "stream-unreadable"] as const;
    const before = getLanguage();
    try {
      for (const locale of ["zh-CN", "en"] as const) {
        setLanguage(locale);
        for (const code of prose) {
          const message = formatRunFailure(code);
          const cause = streamCauseFromDiagnostic(`${FIXED}: model stream ${code === "stream-unreadable" ? "parse" : "network"}; gateway request chatcmpl-1`);
          assert.ok(cause, `${code} must render a stream cause so both sentences are compared`);
          for (const text of [message, cause]) {
            if (locale === "zh-CN") {
              const latin = TERMS.reduce((rest, term) => rest.replaceAll(term, ""), text);
              assert.doesNotMatch(latin, /[A-Za-z]{2,}/, `zh-CN ${code} must not mix in English words: ${text}`);
            } else {
              assert.doesNotMatch(text, /[\u4e00-\u9fff]/, `en ${code} must not mix in Chinese characters: ${text}`);
            }
          }
        }
      }
    } finally {
      // The language is shared by the whole file; restore it rather than assuming
      // a default, or every later case runs in whichever locale this one ended on.
      setLanguage(before);
    }
  });
});

describe("a stream failure is not confused with a stopped run", () => {
  // A run status `interrupted` means the run did not reach a normal end (the reader
  // stopped it, or a restart cut it off), and it draws as a stop divider. The new
  // failure codes describe the model stream instead. Both surfaces used to say
  // "interrupted", so a reader could not tell "I stopped this" from "the stream
  // died", and any future code matching on the word would conflate them too. These
  // cases pin the wording apart; the codes themselves are named `stream-*` for the
  // same reason.
  const stopped = () => TEXT.conversation.interrupted;

  it("gives the stream codes titles that name the model, not the run", () => {
    const before = getLanguage();
    try {
      for (const locale of ["zh-CN", "en"] as const) {
        setLanguage(locale);
        const stop = stopped();
        for (const code of ["stream-dropped", "stream-unreadable"] as const) {
          const title = formatRunFailureTitle(code);
          assert.notEqual(title, stop, `${locale} ${code} must not reuse the stopped-run word`);
          // The shared word is what made the two indistinguishable. Requiring the
          // stream title to avoid it entirely is the check that survives rewording.
          assert.doesNotMatch(
            title,
            locale === "zh-CN" ? /中断/u : /interrupt/iu,
            `${locale} ${code} title must not reuse the stopped-run wording: ${title}`,
          );
        }
      }
    } finally {
      setLanguage(before);
    }
  });

  it("keeps the stopped-run word itself unchanged", () => {
    // The fix is on the new codes, not on the existing status: a run the reader
    // stopped still says so, in both languages.
    const before = getLanguage();
    try {
      setLanguage("zh-CN");
      assert.equal(stopped(), "已中断");
      setLanguage("en");
      assert.equal(stopped(), "Interrupted");
    } finally {
      setLanguage(before);
    }
  });
});

describe("settings action for a failed run", () => {
  // Every class is named here, including the ones with no button: a new class
  // must decide whether a settings pane is its next step rather than inherit a
  // button from a neighbour.
  const action: Record<string, RunFailureSettings> = {
    "hyperbot-unconfigured": "hyperbot",
    "model-credential-missing": "models",
    timeout: "timeouts",
    "transport-error": "proxies",
    unauthorized: "models",
  };
  // These name a retry, a provider quota, the technical details, or the
  // composer's model chooser — none is a Settings pane.
  const noAction = ["SESSION_MODEL_UNAVAILABLE", "content-policy", "context-window-exceeded", "evolve-unavailable", "invalid-tool-call", "rate-limited", "semantic-error", "server-error", "stream-dropped", "stream-unreadable"];

  it("maps exactly the classes whose own sentence names a settings pane", () => {
    const covered = [...Object.keys(action), ...noAction].sort();
    assert.deepEqual(covered, [...RUN_FAILURE_CODES].sort(), "every class needs a decision");
    for (const [code, group] of Object.entries(action)) {
      assert.equal(settingsGroupForRunFailure(code), group, code);
    }
    for (const code of noAction) assert.equal(settingsGroupForRunFailure(code), undefined, code);
  });

  it("never turns an unknown or hostile code into a pane", () => {
    for (const code of [undefined, "", "future-code", "__proto__", "constructor", "toString"]) {
      assert.equal(settingsGroupForRunFailure(code), undefined, String(code));
    }
  });

  it("names the destination in both languages", () => {
    const before = getLanguage();
    try {
      for (const [locale, expected] of [["zh-CN", "去设置 › 模型"], ["en", "Open Settings › Models"]] as const) {
        setLanguage(locale);
        assert.equal(TEXT.runFailure.openSettings(TEXT.settings.system.groups.models.label), expected);
      }
    } finally {
      setLanguage(before);
    }
  });
});
