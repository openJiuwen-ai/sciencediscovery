// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import { verifySwarmRuntime as verifyRuntime } from "../support/tagged/swarm.mjs";
import { nativeArtifactFixture } from "../../services/api/src/native-artifact.fixture.js";

export function verifySwarmRuntime(): Promise<void> {
  return verifyRuntime();
}

export function swarmArtifactFixture(
  context: Parameters<typeof nativeArtifactFixture>[0],
  overrides?: Parameters<typeof nativeArtifactFixture>[1],
  respondToModelRequest?: Parameters<typeof nativeArtifactFixture>[2],
  dependencies?: Parameters<typeof nativeArtifactFixture>[3],
  { isolateBackgroundWakes = false } = {},
) {
  return nativeArtifactFixture(context, overrides, respondToModelRequest, dependencies, { discoverDeferredTools: true, isolateBackgroundWakes });
}
