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

/** The React half of `build-identity`: load once per mounted surface and keep
 *  the three states apart (`loading` is not "unknown"). */

import { useEffect, useState } from "react";

import type { ApiClient } from "../api/client.js";
import {
  loadBuildIdentity,
  type BuildIdentity,
  type BuildIdentitySource,
} from "./build-identity.js";

export interface BuildIdentityState {
  identity: BuildIdentity | null;
  loading: boolean;
  source: BuildIdentitySource;
}

const LOADING: BuildIdentityState = { identity: null, loading: true, source: "none" };

export function useBuildIdentity(client?: Pick<ApiClient, "request">): BuildIdentityState {
  const [state, setState] = useState<BuildIdentityState>(LOADING);

  useEffect(() => {
    let active = true;
    void loadBuildIdentity(client).then((loaded) => {
      if (active) setState({ ...loaded, loading: false });
    });
    return () => {
      active = false;
    };
  }, [client]);

  return state;
}
