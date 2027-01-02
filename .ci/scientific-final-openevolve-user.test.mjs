// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { createTest } from '../test/support/tagged/compat.mjs';
import { registerScientificSourceJourneys } from '../test/api/scientific-source-journey.mjs';
registerScientificSourceJourneys(createTest(import.meta.url, { tags: ['category:st', 'swarm:required', 'tier:l2', 'os:linux', 'arch:amd64', 'arch:arm64', 'model:mock', 'sandbox:bubblewrap', 'status:reviewed'] }), 'finalOpenEvolveUser');