// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { createTest } from '../test/support/tagged/compat.mjs';
import { registerEvolveProcessJourneys } from '../test/api/evolve-process-registrations.mjs';
registerEvolveProcessJourneys(createTest(import.meta.url, { tags: ['category:st','tier:l2','os:linux','arch:amd64','arch:arm64','model:mock','sandbox:bubblewrap','status:reviewed'] }), 'research');