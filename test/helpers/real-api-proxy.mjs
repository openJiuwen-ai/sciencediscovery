// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// Keep usage across worker restarts without imposing a spending limit. Only
// provider-reported tokens count as measured usage; cancelled or unreported
// calls remain visible separately instead of being presented as free.
export function recordRequest(path, body) {
  const used = existsSync(path) ? JSON.parse(readFileSync(path)) : { requests: 0, inputBytes: 0, inputTokens: 0, outputTokens: 0, unreportedCalls: 0 };
  const inputBytes = Buffer.byteLength(JSON.stringify({ messages: body.messages, tools: body.tools }));
  const next = { ...used, requests: used.requests + 1, inputBytes: used.inputBytes + inputBytes,
    unreportedCalls: used.unreportedCalls + 1 };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(next));
}

export function recordUsage(path, usage) {
  const input=usage?.prompt_tokens ?? usage?.input_tokens;
  const output=usage?.completion_tokens ?? usage?.output_tokens;
  if (![input,output].every(v=>Number.isSafeInteger(v)&&v>=0)) return;
  const used=JSON.parse(readFileSync(path));
  used.inputTokens += input;
  used.outputTokens += output;
  used.unreportedCalls--;
  writeFileSync(path,JSON.stringify(used));
}

/** A metered pass-through to the configured real provider, never a model stub. */
export async function realApiProxy({ baseUrl, token, ledger }) {
  const upstream = new URL(`${baseUrl.replace(/\/$/, '')}/chat/completions`);
  if (!['http:', 'https:'].includes(upstream.protocol)) throw new Error('Invalid model endpoint');
  const localToken = randomUUID();
  const requests = [], controllers = new Set();
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions' || request.headers.authorization !== `Bearer ${localToken}`) {
      response.writeHead(403).end(); return;
    }
    const controller = new AbortController(); controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), 120_000);
    response.on('close', () => { if (!response.writableEnded) controller.abort(); });
    let usage, usageRecorded = false;
    const commitUsage = () => { if (!usageRecorded) { usageRecorded = true; recordUsage(ledger, usage); } };
    try {
      let text = '';
      for await (const chunk of request) { text += chunk; if (Buffer.byteLength(text) > 1_000_000) throw new Error('REAL_API_PAYLOAD_TOO_LARGE'); }
      const body = JSON.parse(text);
      recordRequest(ledger, body);
      const captured={ messages: body.messages, tools: body.tools, stream: body.stream, responseChunks: 0, contentDeltas: 0, finishReasons: [] };
      requests.push(captured);
      const result = await fetch(upstream, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: controller.signal, redirect: 'error' });
      response.writeHead(result.status, { 'content-type': result.headers.get('content-type') ?? 'application/json' });
      const decoder=new TextDecoder();let pending='';
      const parse = line => {
        try {
          const value = JSON.parse(line.replace(/^data:\s*/, ''));
          if (value.usage) usage = value.usage;
          // Count actual output, not headers, role-only frames or keepalives.
          for (const choice of value.choices ?? []) {
            if (choice.delta?.content || choice.delta?.reasoning_content) captured.contentDeltas++;
            if (choice.finish_reason) captured.finishReasons.push(choice.finish_reason);
          }
        } catch { /* SSE markers/partial records. */ }
      };
      const isSse = result.headers.get('content-type')?.includes('text/event-stream');
      let streamDone = false;
      for await (const chunk of result.body ?? []) {
        captured.responseChunks++;response.write(chunk);
        pending+=decoder.decode(chunk,{stream:true});
        if (isSse) {
          const lines=pending.split('\n');pending=lines.pop();
          for(const line of lines) {
            if (line.trim() === 'data: [DONE]') streamDone = true;
            parse(line);
          }
          if (streamDone) break;
        }
        if(pending.length>1_000_000) throw new Error('Provider response exceeds transport buffer');
      }
      if (streamDone) await result.body?.cancel?.().catch(() => {});
      else parse(pending+decoder.decode());
      commitUsage();
      response.end();
    } catch {
      commitUsage();
      // Neither a provider response nor its URL/token belongs in diagnostics.
      if (!response.headersSent) response.writeHead(502, { 'content-type': 'application/json' });
      if (!response.writableEnded) response.end(JSON.stringify({ error: { message: 'Real API transport failed; inspect provider availability' } }));
    } finally { clearTimeout(timer); controllers.delete(controller); }
  });
  await new Promise((resolve,reject) => { server.once('error',reject); server.listen(0,'127.0.0.1',resolve); });
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, token: localToken, requests,
    stop: async () => { for (const controller of controllers) controller.abort(); server.closeAllConnections(); await new Promise(resolve=>server.close(resolve)); } };
}
