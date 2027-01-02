// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

export const swarmVariables: readonly string[];
export function withoutSwarm(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export function verifySwarmRuntime(env?: NodeJS.ProcessEnv): Promise<void>;
export function startSwarm(options: { root: string; env: NodeJS.ProcessEnv; log: string }): {
  ready: Promise<NodeJS.ProcessEnv>;
  stop(): Promise<number>;
};
