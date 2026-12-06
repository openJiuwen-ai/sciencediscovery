// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
import { createTest } from '../test/support/tagged/compat.mjs';
import { registerSwarmProcessJourneys } from '../test/api/swarm-process-registrations.mjs';

registerSwarmProcessJourneys(createTest(import.meta.url, {
  tags: ['category:st', 'tier:l2', 'os:linux', 'arch:amd64', 'arch:arm64', 'model:mock', 'swarm:required', 'status:external'],
}), 'mediaMigration');
