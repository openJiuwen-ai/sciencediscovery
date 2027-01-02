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

const API_TOKEN_VARIABLE = "E2E_API_TOKEN";
const BASE_URL_VARIABLE = "E2E_BASE_URL";
const LEGACY_BASE_URL_VARIABLE = "E2E_API_URL";
const DEFAULT_BASE_URL = "http://127.0.0.1:4410";

export function apiBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
  fallback: string = DEFAULT_BASE_URL,
): string {
  const configured = env[BASE_URL_VARIABLE]?.trim() || env[LEGACY_BASE_URL_VARIABLE]?.trim();
  return (configured || fallback).replace(/\/+$/, "");
}

export function authorizationHeader(env: NodeJS.ProcessEnv = process.env): { authorization: string } {
  return { authorization: `Bearer ${env[API_TOKEN_VARIABLE]?.trim() ?? ""}` };
}
