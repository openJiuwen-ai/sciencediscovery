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
  suspendAfterTurn?: AgentLoopOptions<TMessage, TModelInput, TUsage>["suspendAfterTurn"];
  accumulateUsage?: AgentLoopOptions<TMessage, TModelInput, TUsage>["accumulateUsage"];
  /**
   * The turn boundary's pull: messages the reader pressed ↑ on while this run
   * was working, taken in immediately before each context assembly.
   *
   * Declared here and carried below, both. The builder is a closed list of
   * ports, so a composition that names one it does not carry is dropped without
   * a word — and this port is the one whose absence is invisible: the loop runs
   * normally, every boundary simply pulls nothing, and a pressed message that
   * was collected and written never reaches the model.
   */
  pendingUserMessages?: AgentLoopOptions<TMessage, TModelInput, TUsage>["pendingUserMessages"];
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
    .withSuspendAfterTurn(composition.suspendAfterTurn)
    .withAccumulateUsage(composition.accumulateUsage)
    .withPendingUserMessages(composition.pendingUserMessages)
    .withMaxModelTurns(composition.maxModelTurns)
    .withMaxParallelToolCalls(composition.maxParallelToolCalls)
    .build();
}
