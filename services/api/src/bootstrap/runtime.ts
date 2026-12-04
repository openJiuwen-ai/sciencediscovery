// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import {
  RuntimeBuilder,
  type AgentLoop,
  type AgentLoopOptions,
  type ContextAssembler,
  type ExternalWaitController,
  type ModelClient,
  type RunEventSink,
  type RuntimeMessage,
  type ToolDispatcher,
  type TurnLifecycle,
} from "@sciencediscovery/runtime-core";

export interface RuntimeComposition<TMessage extends RuntimeMessage, TModelInput, TUsage> {
  contextAssembler: ContextAssembler<TMessage, TModelInput>;
  eventSink: RunEventSink<TUsage>;
  maxModelTurns: number;
  maxParallelToolCalls: number;
  modelClient: ModelClient<TMessage, TModelInput, TUsage>;
  toolDispatcher: ToolDispatcher<TMessage>;
  waitController: ExternalWaitController;
  turnLifecycle?: TurnLifecycle<TMessage, TModelInput, TUsage>;
  outputRecovery?: AgentLoopOptions<TMessage, TModelInput, TUsage>["outputRecovery"];
  preambleRecovery?: AgentLoopOptions<TMessage, TModelInput, TUsage>["preambleRecovery"];
  completionRecovery?: AgentLoopOptions<TMessage, TModelInput, TUsage>["completionRecovery"];
  suspendAfterTurn?: AgentLoopOptions<TMessage, TModelInput, TUsage>["suspendAfterTurn"];
  accumulateUsage?: AgentLoopOptions<TMessage, TModelInput, TUsage>["accumulateUsage"];
}

/** API composition root: adapters are registered here, not looked up by the core. */
export function composeRuntime<TMessage extends RuntimeMessage, TModelInput, TUsage>(
  composition: RuntimeComposition<TMessage, TModelInput, TUsage>,
): AgentLoop<TMessage, TModelInput, TUsage> {
  return new RuntimeBuilder<TMessage, TModelInput, TUsage>()
    .withContextAssembler(composition.contextAssembler)
    .withModelClient(composition.modelClient)
    .withToolDispatcher(composition.toolDispatcher)
    .withEventSink(composition.eventSink)
    .withWaitController(composition.waitController)
    .withTurnLifecycle(composition.turnLifecycle)
    .withOutputRecovery(composition.outputRecovery)
    .withPreambleRecovery(composition.preambleRecovery)
    .withCompletionRecovery(composition.completionRecovery)
    .withSuspendAfterTurn(composition.suspendAfterTurn)
    .withAccumulateUsage(composition.accumulateUsage)
    .withMaxModelTurns(composition.maxModelTurns)
    .withMaxParallelToolCalls(composition.maxParallelToolCalls)
    .build();
}
