// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import type { ModelClient, ModelClientObserver, ModelTurn as RuntimeModelTurn, RuntimeMessage } from "@sciencediscovery/runtime-core";

import {
  streamModelTurn,
  isModelInputTooLargeError,
  isEmptyTerminalTurn,
  EmptyModelTurnError,
  type ModelClientPolicy,
  type ModelEndpoint,
  type WireToolSpec,
} from "./client.js";
import { EmptyTurnReplay } from "./empty-turn-recovery.js";
import type { ModelUsage } from "./types.js";

export interface ModelInput<TMessage extends RuntimeMessage = RuntimeMessage> {
  history: TMessage[];
  systemPrompt: string;
  tools: WireToolSpec[];
}

export type ModelTurnTransport = typeof streamModelTurn;

/** Runtime port adapter around the normalized provider transport. */
export class ProviderModelClient<TMessage extends RuntimeMessage = RuntimeMessage>
implements ModelClient<TMessage, ModelInput<TMessage>, ModelUsage> {
  constructor(
    private readonly endpoint: ModelEndpoint,
    private readonly policy: ModelClientPolicy,
    private readonly transport: ModelTurnTransport = streamModelTurn,
    /** The endpoint for the next request; defaults to the constructor's. Read
     *  per invoke so a run follows a credential rotated while it is running. */
    private readonly resolveEndpoint?: () => ModelEndpoint,
  ) {}

  isInputTooLargeError(error: unknown): boolean {
    return isModelInputTooLargeError(error);
  }

  async invoke(
    input: ModelInput<TMessage>,
    signal: AbortSignal,
    observer: ModelClientObserver,
  ): Promise<RuntimeModelTurn<TMessage, ModelUsage>> {
    // The bounded replay of an empty terminal turn is shared with the
    // JiuwenSwarm model gateway, so the executor a deployment uses does not
    // decide whether a transient empty answer ends the run (#1526). It stays
    // inside one model turn: the runtime sees a single response_start.
    const replay = new EmptyTurnReplay(signal);
    for (let attempt = 0; ; attempt += 1) {
      try {
        const endpoint = this.resolveEndpoint?.() ?? this.endpoint;
        const turn = await this.transport(endpoint, input.systemPrompt, input.history, input.tools, this.policy, signal,
          replay.callbacksFor(attempt, {
            ...observer,
            // The rule below is this client's, so the transport must classify the one
            // record it reports; the summary line then names which empty shape failed
            // (`reasoning_only` or `empty_completion`) instead of reading like a served turn.
            rejectEmptyTerminalTurn: true,
          }));
        if (turn.streamDiagnostics?.unparseableSsePayloads) throw new Error("Model stream contained malformed event payloads");
        if (turn.completionObserved === false) throw new Error("Model stream ended without a completion event");
        // A completed turn that says nothing and calls nothing ends the run with no
        // deliverable. It is a failed model request, not a final answer; the
        // diagnostics keep the upstream request ID and framing summary attached.
        if (isEmptyTerminalTurn(turn)) throw new EmptyModelTurnError(turn.wireDiagnostics);
        return { ...turn, assistantMessage: turn.assistantMessage as TMessage };
      } catch (error) {
        // Replays the turn when it ended empty and its budget is not spent yet;
        // once spent it throws the readable failure instead of the raw wire one.
        if (await replay.replay(error)) continue;
        throw error;
      }
    }
  }
}
