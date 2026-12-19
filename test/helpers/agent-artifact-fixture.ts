// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import { nativeArtifactFixture } from "../../services/api/src/native-artifact.fixture.js";
import { agentApiFixture } from "./agent-api-fixture.js";

export function agentArtifactFixture(
  context: Parameters<typeof nativeArtifactFixture>[0],
  overrides?: Parameters<typeof nativeArtifactFixture>[1],
  respondToModelRequest?: Parameters<typeof nativeArtifactFixture>[2],
  dependencies?: Parameters<typeof nativeArtifactFixture>[3],
) {
  return nativeArtifactFixture(context, overrides, respondToModelRequest, dependencies, {
    discoverDeferredTools: true,
    makeApi: (test, config, dependencies, model) => agentApiFixture(test, model, config, dependencies),
  });
}
