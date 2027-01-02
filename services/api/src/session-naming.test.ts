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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import {
  createLocalSessionTitle,
  type ModelProfile,
} from "@sciencediscovery/schema";

import {
  generateRefinedSessionTitle,
  sanitizeRefinedSessionTitle,
} from "./session-naming.js";

const model: ModelProfile = {
  baseUrl: "https://models.example.test/v1",
  createdAt: "2026-07-30T00:00:00.000Z",
  hasApiToken: true,
  id: "model-1",
  model: "naming-model",
  name: "Naming model",
  proxyPolicy: "inherit",
  updatedAt: "2026-07-30T00:00:00.000Z",
  vision: false,
};

test("local Session titles keep short messages and use a safe default instead of truncating", () => {
  assert.equal(createLocalSessionTitle("  Analyze\nTP53   expression  "), "Analyze TP53 expression");
  for (const message of [
    "研究单细胞数据中的肿瘤免疫微环境与细胞通讯变化及治疗响应机制",
    "Compare TP53 expression across treatment cohorts and identify cell-state-specific effects",
  ]) assert.equal(createLocalSessionTitle(message, "2026-07-30T09:42:00.000Z"), "Session 07-30 09:42");
  assert.equal(createLocalSessionTitle(" \n ", "2026-07-30T09:42:00.000Z"), "Session 07-30 09:42");
});

test("refined Session titles remove wrappers, labels, and terminal punctuation", () => {
  assert.equal(sanitizeRefinedSessionTitle("标题：“TP53 表达与预后分析。”"), "TP53 表达与预后分析");
  assert.equal(sanitizeRefinedSessionTitle("\"Title: TP53 cohort comparison.\""), "TP53 cohort comparison");
  assert.equal(sanitizeRefinedSessionTitle("# \"Title: TP53 cohort comparison.\""), "TP53 cohort comparison");
  assert.equal(sanitizeRefinedSessionTitle("**Session title: Marker gene analysis**"), "Marker gene analysis");
  assert.equal(sanitizeRefinedSessionTitle("```text\n# Protein structure comparison\n```"), "Protein structure comparison");
  assert.equal(
    sanitizeRefinedSessionTitle("A comprehensive analysis of TP53 expression across treatment cohorts and cell states…"),
    "A comprehensive analysis of TP53 expression across treatment cohorts and cell states…",
  );
  assert.equal(sanitizeRefinedSessionTitle("Title:\nTP53 cohort comparison"), "TP53 cohort comparison");
  assert.equal(sanitizeRefinedSessionTitle(" \n "), undefined);
});

test("refined Session titles exclude inline thinking tags and their contents", () => {
  assert.equal(
    sanitizeRefinedSessionTitle("<think>Consider several ways to summarize the request.</think>\nTP53 cohort comparison"),
    "TP53 cohort comparison",
  );
  assert.equal(
    sanitizeRefinedSessionTitle("<think>Reasoning that must never become visible in a title.</think>"),
    undefined,
  );
  assert.equal(sanitizeRefinedSessionTitle("<think>outer<think>inner</think>secret</think>TP53 analysis"), "TP53 analysis");
  assert.equal(sanitizeRefinedSessionTitle("<THINK mode='reason'>secret</THINK>TP53 analysis"), "TP53 analysis");
  assert.equal(sanitizeRefinedSessionTitle("<think>unfinished reasoning"), undefined);
  assert.equal(sanitizeRefinedSessionTitle("</think>TP53 analysis"), "TP53 analysis");
});

test("Session title refinement uses an OpenAI-compatible model and records provider usage", async () => {
  let requestBody: Record<string, unknown> | undefined;
  const refined = await generateRefinedSessionTitle({
    apiToken: "secret",
    fetchImpl: async (_input, init) => {
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer secret");
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        choices: [{ message: { content: "<think>First identify the research subject.</think>\n标题：TP53 单细胞表达分析" } }],
        usage: { completion_tokens: 6, prompt_tokens: 18, input_tokens: 0, output_tokens: 0, total_tokens: 24 },
      }), {
        headers: { "content-type": "application/json" },
        status: 200,
      });
    },
    firstMessage: "分析单细胞数据中的 TP53 表达",
    model,
  });

  assert.equal(requestBody?.model, model.model);
  assert.equal(requestBody?.thinking, undefined);
  assert.equal(requestBody?.max_tokens, 65_536);
  const messages = requestBody?.messages as Array<{ content: string; role: string }>;
  assert.equal(messages[0]?.role, "system");
  assert.match(messages[0]?.content ?? "", /24 Unicode characters/);
  assert.match(messages[0]?.content ?? "", /8 whitespace-separated words and 80 Unicode characters/);
  assert.equal((requestBody?.messages as Array<{ role: string }>)[1]?.role, "user");
  // The message is framed as data to name, not handed over as a request to act on.
  assert.match(messages[1]?.content ?? "", /<first_message>\n分析单细胞数据中的 TP53 表达\n<\/first_message>/);
  assert.equal(refined.title, "TP53 单细胞表达分析");
  assert.deepEqual(refined.usage, {
    cacheReadTokens: null,
    cacheWriteTokens: null,
    inputTokens: 18,
    outputTokens: 6,
    reasoningTokens: null,
    totalTokens: 24,
    usageStatus: "reported",
  });
});

test("#3170 Session title refinement marks the call as title and keeps working on a gateway that rejects metadata", async () => {
  const bodies: Record<string, unknown>[] = [];
  const purposes: (string | null)[] = [];
  // A strict gateway: it refuses any body that carries `metadata`, and accepts everything else.
  const strict = async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    purposes.push(new Headers(init?.headers).get("x-sd-request-purpose"));
    if ("metadata" in body) {
      return new Response(JSON.stringify({ error: { message: "Unrecognized request argument supplied: metadata", type: "invalid_request_error" } }), { status: 400, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: "A strict gateway title" } }] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const refined = await generateRefinedSessionTitle({ apiToken: "secret", fetchImpl: strict, firstMessage: "name this", model });

  assert.equal(refined.title, "A strict gateway title");
  // Every attempt is marked as a title call on the header; the last one drops the body field the gateway refused.
  assert.ok(purposes.length >= 2, `the metadata rejection must trigger a retry, attempts=${purposes.length}`);
  assert.ok(purposes.every((purpose) => purpose === "title"), `every attempt carries the purpose header: ${JSON.stringify(purposes)}`);
  assert.ok(bodies.slice(0, -1).some((body) => "metadata" in body), "the first attempts carry metadata.sd_purpose");
  assert.equal("metadata" in bodies.at(-1)!, false, "the final retry omits metadata");
});

test("Session title refinement retries once when the account token was renewed after a 401", async () => {
  const authorization: Array<string | undefined> = [];
  const refined = await generateRefinedSessionTitle({
    apiToken: "stale",
    fetchImpl: async (_input, init) => {
      const header = new Headers(init?.headers).get("authorization") ?? undefined;
      authorization.push(header);
      if (header === "Bearer stale") {
        return new Response(JSON.stringify({ error: { code: "invalid_token", message: "access token is not valid" } }), { status: 401 });
      }
      return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "TP53 表达分析" } }] }));
    },
    firstMessage: "分析 TP53 表达",
    model,
    renewToken: () => "fresh",
  });
  assert.deepEqual(authorization, ["Bearer stale", "Bearer fresh"]);
  assert.equal(refined.title, "TP53 表达分析");
});

test("Session title refinement reports a rejected custom key without waiting for a renewal", async () => {
  let attempts = 0;
  await assert.rejects(generateRefinedSessionTitle({
    apiToken: "bad-key",
    fetchImpl: async () => {
      attempts += 1;
      return new Response(JSON.stringify({ error: { message: "invalid api key" } }), { status: 401 });
    },
    firstMessage: "分析 TP53 表达",
    model,
    renewToken: () => "bad-key",
  }), /HTTP 401/);
  assert.equal(attempts, 1);
});

test("Session title refinement disables DeepSeek thinking mode", async () => {
  let requestBody: Record<string, unknown> | undefined;
  const refined = await generateRefinedSessionTitle({
    apiToken: "secret",
    fetchImpl: async (_input, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content: "Trump news search" } }],
        usage: { completion_tokens: 3, prompt_tokens: 30, total_tokens: 33 },
      }), { status: 200 });
    },
    firstMessage: "search for news about trumps",
    model: {
      ...model,
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-v4-pro",
    },
  });

  assert.deepEqual(requestBody?.thinking, { type: "disabled" });
  assert.equal(requestBody?.max_tokens, 64);
  assert.equal(refined.title, "Trump news search");
});

test("Session title refinement disables thinking on ark too, not just deepseek", async () => {
  // GLM on Volcano Engine's ark honours the same flag. Without it a one-shot
  // naming call spends its budget reasoning about a title.
  let requestBody: Record<string, unknown> | undefined;
  await generateRefinedSessionTitle({
    apiToken: "secret",
    fetchImpl: async (_input, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content: "ODE solver search" } }],
        usage: { completion_tokens: 3, prompt_tokens: 30, total_tokens: 33 },
      }), { status: 200 });
    },
    firstMessage: "write an ODE solver",
    model: {
      ...model,
      baseUrl: "https://ark.cn-beijing.volces.com/api/coding/v3",
      model: "glm-5.2",
    },
  });

  assert.deepEqual(requestBody?.thinking, { type: "disabled" });
});

test("Session title refinement leaves thinking alone on endpoints that do not take the flag", async () => {
  let requestBody: Record<string, unknown> | undefined;
  await generateRefinedSessionTitle({
    apiToken: "secret",
    fetchImpl: async (_input, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content: "A title" } }],
        usage: { completion_tokens: 3, prompt_tokens: 30, total_tokens: 33 },
      }), { status: 200 });
    },
    firstMessage: "anything",
    model: { ...model, baseUrl: "https://api.openai.com/v1", model: "gpt-4o" },
  });

  assert.equal(requestBody?.thinking, undefined);
});

test("Session title refinement disables thinking for compatible DeepSeek and GLM model IDs", async () => {
  for (const endpoint of [
    { baseUrl: "https://models.example.test/v1", model: "deepseek-v4-flash" },
    { baseUrl: "https://api.modelarts-maas.com/openai/v1", model: "glm-5.2" },
  ]) {
    let requestBody: Record<string, unknown> | undefined;
    const refined = await generateRefinedSessionTitle({
      apiToken: "secret",
      fetchImpl: async (_input, init) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content: "模型兼容性分析" } }],
          usage: { completion_tokens: 4, prompt_tokens: 20, total_tokens: 24 },
        }), { status: 200 });
      },
      firstMessage: "分析模型兼容性",
      model: { ...model, ...endpoint },
    });

    assert.deepEqual(requestBody?.thinking, { type: "disabled" });
    assert.equal(requestBody?.max_tokens, 64);
    assert.equal(refined.title, "模型兼容性分析");
  }
});

test("Session title refinement retries without thinking for a strict compatible endpoint", async () => {
  const requestBodies: Array<Record<string, unknown>> = [];
  const refined = await generateRefinedSessionTitle({
    apiToken: "secret",
    fetchImpl: async (_input, init) => {
      requestBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (requestBodies.length === 1) {
        return new Response(JSON.stringify({ error: "Unknown field: thinking" }), { status: 400 });
      }
      return new Response(JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content: "Gateway fallback" } }],
        usage: { completion_tokens: 2, prompt_tokens: 20, total_tokens: 22 },
      }), { status: 200 });
    },
    firstMessage: "Test a strict gateway",
    model: { ...model, model: "deepseek-v4-flash" },
  });

  assert.equal(requestBodies.length, 2);
  assert.deepEqual(requestBodies[0]?.thinking, { type: "disabled" });
  assert.equal(requestBodies[0]?.max_tokens, 64);
  assert.equal(requestBodies[1]?.thinking, undefined);
  assert.equal(requestBodies[1]?.max_tokens, 65_536);
  assert.equal(refined.title, "Gateway fallback");
});

test("Session title refinement leaves the temperature to a model that takes only its own", async () => {
  for (const modelId of ["kimi-for-coding", "deepseek-v4-flash"]) {
    const requestBodies: Array<Record<string, unknown>> = [];
    const refined = await generateRefinedSessionTitle({
      apiToken: "secret",
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        requestBodies.push(body);
        if ("temperature" in body) {
          return new Response(JSON.stringify({ error: { message: "invalid temperature: only 1 is allowed for this model" } }), { status: 400 });
        }
        return new Response(JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content: "平方和计算" } }],
          usage: { completion_tokens: 3, prompt_tokens: 20, total_tokens: 23 },
        }), { status: 200 });
      },
      firstMessage: "用 Python 计算 1 到 100 的平方和",
      model: { ...model, baseUrl: "https://api.kimi.com/coding/v1", model: modelId },
    });
    assert.equal(refined.title, "平方和计算", modelId);
    assert.equal("temperature" in requestBodies.at(-1)!, false);
    assert.equal(requestBodies.at(-1)?.thinking, undefined);
  }
});

test("Session title refinement retries with the bounded default budget when a gateway ignores thinking control", async () => {
  const requestBodies: Array<Record<string, unknown>> = [];
  const visibleAnswer = "TP53 expression across treatment cohorts";
  const refined = await generateRefinedSessionTitle({
    apiToken: "secret",
    fetchImpl: async (_input, init) => {
      requestBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (requestBodies.length === 1) {
        return new Response(JSON.stringify({
          choices: [{
            finish_reason: "length",
            message: { content: "", reasoning_content: "The model spent the entire output budget reasoning" },
          }],
          usage: {
            completion_tokens: 64,
            completion_tokens_details: { reasoning_tokens: 64 },
            prompt_tokens: 30,
            total_tokens: 94,
          },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        choices: [{
          finish_reason: "stop",
          message: {
            content: visibleAnswer,
            reasoning_content: "This must not become the Session title",
          },
        }],
        usage: { completion_tokens: 120, prompt_tokens: 30, total_tokens: 150 },
      }), { status: 200 });
    },
    firstMessage: "Analyze TP53 expression across all treatment cohorts",
    model: { ...model, model: "deepseek-v4-flash" },
  });

  assert.equal(requestBodies.length, 2);
  assert.equal(requestBodies[0]?.max_tokens, 64);
  assert.deepEqual(requestBodies[0]?.thinking, { type: "disabled" });
  assert.equal(requestBodies[1]?.max_tokens, 65_536);
  assert.equal(requestBodies[1]?.thinking, undefined);
  assert.equal(refined.title, visibleAnswer);
  assert.ok(Array.from(refined.title).length > 24);
  assert.deepEqual(refined.usage, {
    cacheReadTokens: null,
    cacheWriteTokens: null,
    inputTokens: 60,
    outputTokens: 184,
    reasoningTokens: null,
    totalTokens: 244,
    usageStatus: "reported",
  });
});

test("Session title refinement resummarizes a provider-truncated title", async () => {
  let calls = 0;
  const refined = await generateRefinedSessionTitle({
    apiToken: "secret",
    fetchImpl: async () => new Response(JSON.stringify({
      choices: [{
        finish_reason: ++calls === 1 ? "length" : "stop",
        message: { content: calls === 1 ? "An incomplete title about" : "TP53 cohort analysis" },
      }],
      usage: { completion_tokens: 64, prompt_tokens: 30, total_tokens: 94 },
    }), { status: 200 }),
    firstMessage: "Analyze a large multi-cohort study",
    model,
  });

  assert.equal(refined.title, "TP53 cohort analysis");
  assert.equal(calls, 2);
});

test("Session title refinement summarizes long Chinese and English responses instead of slicing them", async () => {
  for (const scenario of [
    {
      firstMessage: "请比较多个治疗队列中不同细胞状态的TP53表达差异，并调查肿瘤免疫微环境及治疗响应机制",
      longTitle: "多个治疗队列中不同细胞状态的TP53表达差异及肿瘤免疫微环境治疗响应机制研究",
      shortTitle: "TP53表达与治疗响应",
    },
    {
      firstMessage: "Compare TP53 expression across treatment cohorts and cell states, focusing on immune microenvironment changes and treatment response mechanisms",
      longTitle: "A comprehensive comparison of TP53 expression across treatment cohorts and immune cell states",
      shortTitle: "TP53 expression and treatment response",
    },
    { firstMessage: "Compare cohorts", longTitle: "TP53 cohort analysis…", shortTitle: "TP53 cohort analysis" },
    { firstMessage: "Compare cohorts", longTitle: "TP53 cohort analysis...", shortTitle: "TP53 cohort analysis" },
    { firstMessage: "Analyze genes", longTitle: "X".repeat(81), shortTitle: "Gene expression analysis" },
  ]) {
    const requests: Array<{ messages: Array<{ content: string }> }> = [];
    const result = await generateRefinedSessionTitle({
      apiToken: "secret", firstMessage: scenario.firstMessage, model,
      fetchImpl: async (_input, init) => {
        requests.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content: requests.length === 1 ? scenario.longTitle : `<think>secret</think>${scenario.shortTitle}` } }],
          usage: { completion_tokens: 5, prompt_tokens: 10, total_tokens: 15 },
        }), { status: 200 });
      },
    });
    assert.equal(result.title, scenario.shortTitle);
    assert.equal(requests.length, 2);
    assert.match(requests[1]!.messages[1]!.content, /Summarize the original topic again/);
    assert.ok(requests[1]!.messages[1]!.content.includes(scenario.firstMessage));
    assert.deepEqual(result.usage, {
      cacheReadTokens: null, cacheWriteTokens: null, inputTokens: 20, outputTokens: 10, reasoningTokens: null, totalTokens: 30, usageStatus: "reported",
    });
  }
});

test("Session title refinement preserves complete titles at the language budget", async () => {
  for (const [firstMessage, title] of [
    ["研究治疗响应", "中".repeat(24)],
    ["Analyze genes", "X".repeat(80)],
    ["Compare cohorts", "One two three four five six seven eight"],
  ]) {
    let calls = 0;
    const result = await generateRefinedSessionTitle({
      apiToken: "secret", firstMessage: firstMessage!, model,
      fetchImpl: async () => {
        calls += 1;
        return new Response(JSON.stringify({ choices: [{ message: { content: title } }] }));
      },
    });
    assert.equal(result.title, title);
    assert.equal(calls, 1);
  }
});

test("Session title refinement rejects unusable rewrites so the caller retains its safe title", async () => {
  for (const secondTitle of ["one two three four five six seven eight nine", "Still incomplete…", "<think>reasoning only</think>"]) {
    let calls = 0;
    await assert.rejects(generateRefinedSessionTitle({
      apiToken: "secret", firstMessage: "Compare cohorts", model,
      fetchImpl: async () => {
        calls += 1;
        return new Response(JSON.stringify({ choices: [{ message: { content: calls === 1 ? "one two three four five six seven eight nine" : secondTitle } }] }));
      },
    }), /over-budget or incomplete|no usable title/);
    assert.equal(calls, 2);
  }
});

test("Session title refinement rejects a provider-truncated empty title", async () => {
  await assert.rejects(generateRefinedSessionTitle({
    apiToken: "secret",
    fetchImpl: async () => new Response(JSON.stringify({
      choices: [{
        finish_reason: "length",
        message: { content: "", reasoning_content: "The model spent the output budget reasoning" },
      }],
      usage: {
        completion_tokens: 64,
        completion_tokens_details: { reasoning_tokens: 64 },
        prompt_tokens: 30,
        total_tokens: 94,
      },
    }), { status: 200 }),
    firstMessage: "Analyze a large multi-cohort study",
    model,
  }), /truncated its title/);
});
