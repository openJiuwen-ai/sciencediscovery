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

export {
  AgentLoop,
  ContextInputBudgetError,
  ExternalWaitController,
  MODEL_TURN_CEILING,
  RuntimeBuilder,
  effectiveModelTurns,
  reduceRunState,
  type AgentLoopOptions,
  type AgentLoopResult,
  type AgentLoopState,
  type AgentLoopPhase,
  type ContextAssembler,
  type ContextAssembly,
  type ContextInputBudgetDetails,
  type ContextRecovery,
  type ExternalWaitHandle,
  type ModelClient,
  type ModelClientObserver,
  type ModelTurn,
  type PreparedToolBatch,
  type RunEvent,
  type RunEventSink,
  type RunTransition,
  type RuntimeMessage,
  type RuntimeToolCall,
  type ToolDispatchResult,
  type ToolDispatcher,
  type TurnLifecycle,
} from "./runtime.js";
export { isPreambleWithoutAnswer } from "./preamble.js";
export {
  DEFAULT_MAX_PARALLEL_TOOL_CALLS,
  resolveMaxParallelToolCalls,
  scheduleToolCalls,
  type ToolExecutionMode,
  type ToolScheduleOptions,
} from "./tool-scheduler.js";
