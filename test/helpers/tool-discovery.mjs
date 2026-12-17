// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";

const prefix = "fixture-discovery-";
const readProgress = /^Hyperbot read progress: \d+ consecutive read receipts added no new evidence \(/;

/** Keep discovery and internal read progress out of the scripted scenario cursor. */
export function scenarioMessages(messages = []) {
  return messages.filter(message => !(message.role === "tool" && message.tool_call_id?.startsWith(prefix))
    && !(message.role === "assistant" && message.tool_calls?.length
      && message.tool_calls.every(call => call.id?.startsWith(prefix)))
    && !(message.role === "user" && typeof message.content === "string" && readProgress.test(message.content)));
}

/** Discover only requested tools the product has advertised for discovery.
 *
 * JiuwenSwarm lists deferred names in `<available-deferred-tools>`. Hyperbot
 * owns discovery itself and omits that tag: deferred host tools (MCP, task,
 * …) arrive with `discover:true` in the host catalog and become visible only
 * after `tool_search`. When the tag is absent, treat every still-missing
 * requested name as catalogued so fixtures can drive Hyperbot the same way.
 * A second attempt after an unsuccessful discovery still throws.
 */
export function discoveryCall(body, names) {
  const offered = new Set((body.tools ?? []).map(tool => tool.function?.name));
  if (!offered.has("tool_search")) return undefined;
  const system = (body.messages ?? []).filter(message => message.role === "system")
    .map(message => String(message.content ?? "")).join("\n");
  const catalog = new Set([...system.matchAll(/<available-deferred-tools>([\s\S]*?)<\/available-deferred-tools>/g)]
    .flatMap(match => match[1].split(/\s+/).filter(Boolean)));
  const advertised = (name) => catalog.size === 0 || catalog.has(name);
  const missing = [...new Set(names)].filter(name => !offered.has(name) && advertised(name));
  if (!missing.length) return undefined;
  const query = `select:${missing.join(",")}`;
  if ((body.messages ?? []).some(message => message.tool_calls?.some(call => call.id?.startsWith(prefix)
    && call.function?.arguments === JSON.stringify({ query })))) {
    throw new Error(`Tool still unavailable after discovery: ${missing.join(", ")}`);
  }
  const id = prefix + createHash("sha256").update(JSON.stringify([body.messages, query])).digest("hex").slice(0, 16);
  return { id, type: "function", function: { name: "tool_search", arguments: JSON.stringify({ query }) } };
}

/** Emit an actual discovery turn without consuming the scripted action. */
export function replyWithDiscovery(body, names, response) {
  const call = discoveryCall(body, names);
  if (!call) return false;
  const chunk = (delta, finish_reason) => ({ id: call.id, object: "chat.completion.chunk", created: 1,
    model: body.model ?? "fixture", choices: [{ index: 0, delta, finish_reason }] });
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(`data: ${JSON.stringify(chunk({ role: "assistant", tool_calls: [{ index: 0, ...call }] }, null))}\n\n`);
  response.write(`data: ${JSON.stringify(chunk({}, "tool_calls"))}\n\n`);
  response.end("data: [DONE]\n\n");
  return true;
}

export function chunkToolNames(chunks) {
  return chunks.flatMap(chunk => (chunk.choices ?? []).flatMap(choice =>
    (choice.delta?.tool_calls ?? []).map(call => call.function?.name).filter(Boolean)));
}
