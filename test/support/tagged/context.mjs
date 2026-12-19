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

import { AsyncLocalStorage } from 'node:async_hooks';
const storage = new AsyncLocalStorage();
export const currentTest = () => storage.getStore();
export function recordAgentBackend(actualBackend) {
  const test = currentTest();
  if (!test?.entry.backend || test.entry.backend !== actualBackend) {
    throw new Error(`BACKEND_MISMATCH: expected ${test?.entry.backend ?? 'none'}, observed ${actualBackend}`);
  }
  test.actualBackend = actualBackend;
}
export function inTest(entry, fn) {
  return storage.run({ entry, judgeCalls: 0, evidence: [] }, fn);
}
