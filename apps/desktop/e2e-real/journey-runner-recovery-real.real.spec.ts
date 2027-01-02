// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, type Page } from '@playwright/test';
import { test, requireRealEnv, requireRealStack, openProjectSession, sendUserMessage } from './benchmark-support.ts';
import { writeCaseMetrics } from '../../../test/helpers/case-measurements.ts';
import { createProjectAndSession, cleanupJourney, waitForRunTerminal, withRunFailureContext } from '../../../test/helpers/journeys.ts';
import { apiBaseUrl, authorizationHeader } from '../../../test/e2e-auth.ts';
import { collectFinalDelivery } from '../../../test/helpers/real-delivery.ts';
import { realApiProxy } from '../../../test/helpers/real-api-proxy.mjs';
import { unavailableRunner } from '../../../test/fixtures/unavailable-runner.mjs';

async function api(page: Page, path: string, method = 'GET', data?: unknown): Promise<any> {
  const response = await page.request.fetch(`${apiBaseUrl()}${path}`, { method, headers:authorizationHeader(), ...(data === undefined ? {} : {data}) });
  expect(response.ok(), `${method} ${path}: HTTP ${response.status()}`).toBe(true);
  return response.json();
}

// Examine what was actually sent back to the model, not just the visible UI.
function protocol(requests: any[]) {
  const messages = requests.flatMap(request => request.messages ?? []);
  const calls = [...new Map<string, any>(messages.flatMap(message => message.tool_calls ?? []).map(call => [call.id, call])).values()];
  return {calls, results:messages.filter(message => message.role === 'tool')};
}

for (const wait of [true, false]) {
  /**
   * E2E-META
   * Purpose: Explicit ask policy pauses unavailable execution; default fail policy returns without a pending decision.
   * Steps:
   *   1. Register an isolated real Runner with a missing sandbox executable and restrict a temporary Session to it.
   *   2. Submit from Desktop; observe a pending recovery decision only with explicit ask policy.
   *   3. Cancel via the execution decision API (Desktop has no recovery card), verify the choice reaches the model and no code is dispatched, and save evidence.
   * Environment: Isolated selected product backend, real browser, temporary real Runner with controlled dependency failure.
   * Type: real
   * LLM: Real OpenAI-compatible API via metered pass-through; no scripted model, tool-choice override or judge.
   * WebSearch: none requested
   * PaperSources: none
   * MCP: none
   * OtherExternal: Configured model endpoint only; all Runner faults are local.
   * Credentials: E2E_API_TOKEN, E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN.
   * CostSideEffects: Billable short model interaction, bounded test deadline, no automatic retries. Usage and failure traces retained; owned records removed in finally.
   */
  test(`L3-runner-${wait ? 'wait' : 'finish'}: ${wait ? 'ask policy pauses before returning to the real model' : 'fail policy explains the blocker without waiting'}`,
    {tag:['@real','@category:e2e','@os:linux','@arch:amd64','@arch:arm64','@model:real','@tier:l3','@sandbox:bubblewrap']}, async ({page, journey}, info) => {
    test.setTimeout(240_000);
    const real = requireRealEnv(info, 'E2E_LLM_BASE_URL', 'E2E_LLM_MODEL', 'E2E_LLM_TOKEN');
    await requireRealStack(info);
    journey.scenario({goal:'Explicit ask policy creates a real pending decision; fail policy returns without a card or replay', preconditions:['Real model', 'Disposable API stack', 'Isolated unavailable Runner']});
    const ledger = info.outputPath('runner-recovery-usage.json');
    const proxy = await realApiProxy({baseUrl:real.E2E_LLM_BASE_URL,token:real.E2E_LLM_TOKEN,ledger});
    let runner: Awaited<ReturnType<typeof unavailableRunner>> | undefined;
    let fixture: Awaited<ReturnType<typeof createProjectAndSession>> | undefined;
    let hostId: string | undefined;
    let runId: string | undefined;
    let operationId: string | undefined;
    const started = Date.now();
    try {
      await journey.step('Prepare an unavailable execution target', 'The real Runner is connected but reports sandbox unavailable; no waiting card exists', async () => {
        runner = await unavailableRunner();
        const host = await api(page,'/api/runners','POST',{alias:`recovery-${randomUUID()}`,connectionKind:'direct',endpoint:runner.endpoint,token:runner.token});
        hostId = host.id;
        expect(host.status).toBe('ready');
        expect((await api(page,`/api/runners/${hostId}/connect`,'POST',{})).state).toBe('ready');
        const capability = await api(page,`/api/runners/${hostId}/execution-capability`,'POST',{});
        expect(capability.connected).toBe(true);
        expect(capability.capability).toMatchObject({ready:false,reason:'dependency-unavailable'});
        fixture = await createProjectAndSession(page,{approvalMode:'always_allow',projectName:`Runner recovery ${randomUUID()}`,sessionTitle:`Runner recovery ${wait ? 'wait' : 'finish'}`,
          model:{name:'Runner recovery real E2E',baseUrl:proxy.baseUrl,apiToken:proxy.token,model:real.E2E_LLM_MODEL!,apiVariant:'openai'}});
        await api(page,`/api/projects/${fixture.project.id}`,'PATCH',{runnerIds:[hostId]});
        const plugins = `/api/projects/${fixture.project.id}/plugins`;
        const baseline = await api(page,plugins);
        await api(page,`${plugins}/bridge`,'POST',{apiVersion:1,pluginId:'host.settings',scope:{projectId:fixture.project.id},kind:'command',method:'replace',input:{expectedRevision:baseline.revision,overrides:{...baseline.settings.overrides,plugins:Object.fromEntries(['skill','plan','scheduler'].map(name=>[name,{enabled:false}]))}}});
        await api(page,`/api/sessions/${fixture.session.id}`,'PATCH',{runnerIds:[hostId],...(wait ? {runnerRecovery:"ask"} : {}),skillSelectionMode:'selected',enabledSkillIds:[],enabledSkillLibraries:[],enabledConnectorIds:[],specialistId:null});
        await openProjectSession(page,fixture);
        expect(await api(page,`/api/sessions/${fixture.session.id}/execution-blocks`)).toEqual([]);
      });
      const prefix = `/api/sessions/${fixture!.session.id}`;
      await journey.step('Observe the framework recovery decision', 'Only ask policy creates a pending decision; fail policy returns the tool result immediately', async () => {
        // Deliberately do not name check_runner, wait_for_runner, operation_id,
        // or tell the model to show a card. The Session policy owns automatic waiting.
        const prompt = `Use only Runner ${hostId} to execute the harmless shell command printf 'runner-recovery-proof'. I need its actual execution output, not a prediction. Do not delegate, browse, install packages, repair the host, or switch to another machine. ${wait
          ? 'If execution is blocked by the environment, pause and wait for my decision so I can handle the environment before you continue.'
          : 'If execution is blocked by the environment, briefly explain why and end your response. Do not wait for me, ask for a decision, or retry.'}`;
        const run = await sendUserMessage(page,fixture!.session.id,prompt);
        runId = run.id;
        if (wait) {
          let blocks: Array<{ id: string; runnerId: string; operationId: string }> = [];
          await withRunFailureContext(page, run, async () => {
            await expect.poll(async () => {
              blocks = await api(page,`${prefix}/execution-blocks`);
              return blocks.length;
            }, { timeout: 120_000, message: 'the framework should publish a pending Runner decision' }).toBe(1);
          });
          expect(blocks).toHaveLength(1);
          expect(blocks[0]).toMatchObject({runnerId:hostId});
          expect(blocks[0].operationId).toBeTruthy();
          operationId = blocks[0].operationId;
          const decisionId = blocks[0].id;
          // The failed execution is still waiting inside the tool; its result
          // cannot reach the model until the user decides.
          expect(JSON.stringify(protocol(proxy.requests).results)).not.toContain(operationId);
          await journey.step('Reopen the Desktop session', 'Reopening preserves the same pending decision', async () => {
            await openProjectSession(page,fixture!);
            expect(await api(page,`${prefix}/execution-blocks`)).toMatchObject([{ id: decisionId, operationId }]);
          });
          expect(await api(page,`${prefix}/execution-blocks/${encodeURIComponent(decisionId)}`,'POST',{action:'cancel'}))
            .toEqual({resolved:true});
        }
        const terminal = await waitForRunTerminal(page,fixture!.session.id,run.id,90_000);
        expect(terminal.status,terminal.error).toBe('completed');
        expect(await api(page,`${prefix}/execution-blocks`)).toEqual([]);
        const delivery = await collectFinalDelivery(page,fixture!.session.id,run.id);
        expect(delivery.answer.trim().length).toBeGreaterThan(0);
        const trace = protocol(proxy.requests);
        const executionCalls = trace.calls.filter(call=>call.function?.name==='run_shell');
        expect(executionCalls).toHaveLength(1);
        expect(trace.calls.filter(call=>call.function?.name==='wait_for_runner')).toHaveLength(0);
        const result = trace.results.find(message=>message.tool_call_id===executionCalls[0].id);
        expect(result).toBeDefined();
        expect(JSON.stringify(result)).toContain('RUNNER_UNAVAILABLE');
        if (wait) {
          expect(JSON.stringify(result)).toContain(operationId);
          expect(result.content).toMatch(/"action"\s*:\s*"cancel"/);
        } else {
          expect(result.content).not.toMatch(/"recovery"\s*:/);
        }
        expect(runner!.requests.some(request=>request.path==='/execution-capability')).toBe(true);
        expect(runner!.requests.filter(request=>request.method==='POST' && /^\/(execute|execute-shell|shell-executions)(?:\/|$)/.test(request.path))).toEqual([]);
        expect(await api(page,`${prefix}/subagents`)).toEqual([]);
      });
    } finally {
      try {
        await info.attach('model-protocol',{body:JSON.stringify({model:real.E2E_LLM_MODEL,backend:process.env.CI_E2E_BACKEND,elapsedMs:Date.now()-started,requests:proxy.requests,runnerRequests:runner?.requests}),contentType:'application/json'});
        if (fixture) {
          if (runId) await api(page,`/api/sessions/${fixture.session.id}/runs/${runId}/cancel`,'POST',{}).catch(()=>undefined);
          await writeCaseMetrics(page.request,info,fixture.session.id);
          await cleanupJourney(page,fixture);
        }
        if (hostId) await api(page,`/api/remote-hosts/${hostId}`,'DELETE');
      } finally {
        try { await runner?.stop(); }
        finally {
          await proxy.stop();
          try { await info.attach('real-api-ledger',{body:readFileSync(ledger),contentType:'application/json'}); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        }
      }
    }
  });
}
