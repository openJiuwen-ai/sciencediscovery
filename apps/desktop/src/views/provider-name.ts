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

import { TEXT } from "../text.js";

/**
 * The names this app gives the providers it creates itself: the one for a
 * custom gateway, and the one that holds a HUAWEI ID account's credits models.
 *
 * A name is sent once, when the provider is created (`ModelForm`, or the
 * credits sign-in), and then stored by the service — so a gateway configured
 * in Chinese keeps the Chinese name after the interface is switched to
 * English, and the other way round. The literals therefore have to be
 * recognised on the way out. A name the user typed (or renamed a provider
 * to) is returned untouched: only a default this app itself wrote is a
 * translatable string.
 */
const CREDITS_PROVIDER_NAMES = ["华为账号积分", "HUAWEI ID credits"];
const CUSTOM_GATEWAY_NAMES = ["自定义网关", "Custom gateway"];

/** The separator the service joins a provider's name and the model's label
 *  with, e.g. `自定义网关 · DeepSeek-V4.1-Flash`. */
const LABEL_SEPARATOR = " · ";

export function providerName(name: string): string {
  for (const known of CREDITS_PROVIDER_NAMES) {
    if (name === known) return TEXT.wizard.creditsProvider;
    if (name.startsWith(`${known}${LABEL_SEPARATOR}`)) {
      return `${TEXT.wizard.creditsProvider}${name.slice(known.length)}`;
    }
  }
  for (const known of CUSTOM_GATEWAY_NAMES) {
    if (name === known) return TEXT.wizard.custom.name;
    // A profile's name is the provider and the model label joined by the
    // service, so only the provider half is this app's own string.
    if (name.startsWith(`${known}${LABEL_SEPARATOR}`)) {
      return `${TEXT.wizard.custom.name}${name.slice(known.length)}`;
    }
  }
  return name;
}

/**
 * The model half of a profile's name.
 *
 * The service joins a provider's name and the model's label with a " · ", so
 * `月之暗面 · Kimi-K3` splits into the provider half and the model half. A
 * standalone profile — no provider half to drop — is returned untouched.
 *
 * A menu row or a card heading that already shows the provider uses this half
 * on its own; `modelDisplayName` below is the one place that puts the two back
 * together.
 */
export function modelLabel(name: string): string {
  const separator = name.lastIndexOf(LABEL_SEPARATOR);
  return separator === -1 ? name : name.slice(separator + LABEL_SEPARATOR.length);
}

/**
 * The provider record a profile points at, when there still is one.
 *
 * `providerId` is optional on a profile, and the record it names can be gone;
 * both cases answer `undefined`, which is what every caller treats as "no
 * current provider name to show".
 */
export function modelProviderOf<T extends { id: string }>(
  model: { providerId?: string },
  providers: readonly T[] = [],
): T | undefined {
  return model.providerId === undefined
    ? undefined
    : providers.find((candidate) => candidate.id === model.providerId);
}

/**
 * `modelDisplayName` as its two halves, for a place too narrow to hold the
 * whole name: there the model half keeps its width and the provider half is
 * the one that gives way, because the model is what tells two rows of one
 * provider apart. A profile with no current provider record has one half only.
 */
export function modelNameParts(
  model: { name: string; providerId?: string },
  providers: readonly { id: string; name: string }[] = [],
): { provider: string | undefined; model: string } {
  const stored = providerName(model.name);
  const provider = modelProviderOf(model, providers);
  return provider === undefined
    ? { provider: undefined, model: stored }
    : { provider: providerName(provider.name), model: modelLabel(stored) };
}

/**
 * How a model is named wherever the provider has to be visible too: the
 * composer's pill and menu rows, and the settings page.
 *
 * The provider comes from the profile's `providerId` and the current provider
 * record, not from the profile's name string: a provider can be renamed after
 * the profile was written (`PUT /api/providers/:id`), and the name snapshot on
 * the profile would then disagree with the settings card. When `providerId` is
 * absent or its record is gone there is no current name to use instead, so the
 * stored name is returned whole — its provider half is all the app knows about
 * that profile, and dropping it would rename the model on screen.
 */
export function modelDisplayName(
  model: { name: string; providerId?: string },
  providers: readonly { id: string; name: string }[] = [],
): string {
  const { provider, model: label } = modelNameParts(model, providers);
  return provider === undefined ? label : `${provider}${LABEL_SEPARATOR}${label}`;
}
