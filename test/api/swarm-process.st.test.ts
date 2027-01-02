// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { createTest } from '../support/tagged/compat.mjs';
import { registerSwarmProcessJourneys } from './swarm-process-registrations.mjs';
registerSwarmProcessJourneys(createTest(import.meta.url, { runtimeCaseTags: true, tags: ['category:st','tier:l2','os:linux','arch:amd64','arch:arm64','model:mock','status:external'] }), 'transport');
