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

/**
 * Sandbox network access: the policy that decides whether `run_python`,
 * `run_r` and `run_shell` may reach the network, and which domains they may
 * reach. This is deliberately NOT the Web/MCP outbound proxy configuration —
 * that one governs the API/Gateway's own outbound calls and lives in
 * `proxy.ts`. Product wording for this capability is "sandbox network access"
 * and "allowed domains"; the outbound environment variables the runner injects
 * inside the sandbox are a client-library compatibility detail, not the
 * product concept.
 *
 * Pure contract + matching logic only: this module is bundled into the browser,
 * so it must stay free of Node built-ins.
 */

import { PROXY_POLICY_INHERIT, type ProxyPolicy } from "./proxy.js";

export const SANDBOX_NETWORK_MODES = ["none", "domain-allowlist", "open"] as const;

/**
 * `none` keeps the sandbox without any network interface (the default).
 * `domain-allowlist` keeps the sandbox network namespace unshared as well and
 * routes outbound traffic through the runner's egress gateway, which allows
 * only the configured domains.
 * `open` routes outbound traffic through the same egress gateway but allows
 * any host: no domain filtering. Private-address filtering still applies
 * unless `allowPrivateNetwork` is on, and the gateway logs every connection,
 * so an open deployment keeps its audit trail.
 */
export type SandboxNetworkMode = typeof SANDBOX_NETWORK_MODES[number];

export function isSandboxNetworkMode(value: unknown): value is SandboxNetworkMode {
  return SANDBOX_NETWORK_MODES.includes(value as SandboxNetworkMode);
}

/** Admin-owned system configuration. */
export interface SandboxNetworkSettings {
  /**
   * Allow the egress gateway to reach loopback, link-local and private
   * addresses. Off by default: with it on, an allowed domain that resolves
   * into the deployment's own network can reach internal services.
   */
  allowPrivateNetwork: boolean;
  /**
   * Allowed domains. Entries are `host`, `*.host` (label-boundary wildcard) or
   * either form with a `:port` suffix restricting the entry to that port.
   */
  allowedDomains: string[];
  /** Optional display notes keyed by normalized domain; never used for matching. */
  domainNotes?: Record<string, string>;
  /**
   * The address as the person wrote it (`https://www.doubao.com/chat`), keyed by
   * the normalized host it resolved to. Display only: enforcement, matching and
   * the permission revision keep using `allowedDomains` (#2426 SL-T1).
   */
  domainAddresses?: Record<string, string>;
  /**
   * How the egress gateway reaches an already-allowed target: the same policy
   * shape every other outbound module uses (`inherit` | `none` | `proxy:<id>`,
   * resolved against the Network proxies registry). It applies strictly *after*
   * the allowlist decision, so a refused domain never reaches a proxy, and it
   * changes nothing inside the sandbox — the workload's outbound variables keep
   * pointing at the internal bridge.
   */
  egressProxyPolicy: ProxyPolicy;
  mode: SandboxNetworkMode;
}

export const DEFAULT_SANDBOX_NETWORK_SETTINGS: SandboxNetworkSettings = {
  allowPrivateNetwork: false,
  allowedDomains: [],
  egressProxyPolicy: PROXY_POLICY_INHERIT,
  mode: "none",
};

/**
 * The immutable policy snapshot carried by a Permission Epoch. `revision` is
 * derived from the normalized policy content, so two epochs with the same
 * revision were granted the same network access.
 */
export interface SandboxNetworkAccess extends SandboxNetworkSettings {
  revision: string;
}

/** Revision of the always-available "no network" policy. */
export const NO_NETWORK_REVISION = "none";

export const NO_SANDBOX_NETWORK_ACCESS: SandboxNetworkAccess = {
  ...DEFAULT_SANDBOX_NETWORK_SETTINGS,
  revision: NO_NETWORK_REVISION,
};

const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export interface AllowedDomainEntry {
  host: string;
  /**
   * `true` for the two loopback literal hosts `127.0.0.1` and `localhost`.
   * Loopback entries are the one place an address that is not a domain name
   * may enter the allowlist: the gateway resolves nothing and matches the
   * target's own string, which is exactly how a local scoring service is
   * reached (issue #2817). Every other IP literal stays rejected.
   */
  loopback?: boolean;
  /** `undefined` allows any port; a number restricts the entry to that port. */
  port?: number;
  /** `true` for `*.example.org`: subdomains only, never the apex itself. */
  wildcard: boolean;
}

export function isIpLiteral(host: string): boolean {
  return IPV4.test(host) || host.includes(":") || host.startsWith("[");
}

/** The two loopback hosts an allowlist entry may carry as literals. */
export const LOOPBACK_HOSTS = ["127.0.0.1", "localhost"] as const;

export function isLoopbackHost(host: string): boolean {
  return (LOOPBACK_HOSTS as readonly string[]).includes(host.trim().toLowerCase());
}

/**
 * Parse one allowed-domain entry. Rejects IP literals (the gateway filters by
 * domain; an IP entry would silently bypass the concept) and anything that is
 * not a plain host, so a mistyped `https://example.org/path` fails loudly at
 * configuration time instead of never matching at runtime. The one exception
 * is the loopback class above: `127.0.0.1` and `localhost`, with an optional
 * `:port`, are accepted as explicit loopback entries.
 */
export function parseAllowedDomain(entry: string): AllowedDomainEntry {
  const trimmed = entry.trim().toLowerCase();
  if (!trimmed) throw new Error("An allowed domain must not be empty");
  if (trimmed.includes("/") || trimmed.includes("@") || /\s/.test(trimmed)) {
    throw new Error(`Allowed domain "${entry}" must be a bare host such as example.org or *.example.org`);
  }
  const separator = trimmed.lastIndexOf(":");
  const hostPart = separator === -1 ? trimmed : trimmed.slice(0, separator);
  const portPart = separator === -1 ? undefined : trimmed.slice(separator + 1);
  let port: number | undefined;
  if (portPart !== undefined) {
    port = Number(portPart);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error(`Allowed domain "${entry}" has an invalid port`);
    }
  }
  if (isLoopbackHost(hostPart)) {
    return { host: hostPart, loopback: true, ...(port === undefined ? {} : { port }), wildcard: false };
  }
  const wildcard = hostPart.startsWith("*.");
  const host = wildcard ? hostPart.slice(2) : hostPart;
  if (isIpLiteral(host)) {
    throw new Error(`Allowed domain "${entry}" must be a domain name, not an IP address`);
  }
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every((label) => DOMAIN_LABEL.test(label))) {
    throw new Error(`Allowed domain "${entry}" is not a valid domain name`);
  }
  return { host, ...(port === undefined ? {} : { port }), wildcard };
}

export function formatAllowedDomain(entry: AllowedDomainEntry): string {
  return `${entry.wildcard ? "*." : ""}${entry.host}${entry.port === undefined ? "" : `:${entry.port}`}`;
}

/** Validate, lower-case, de-duplicate and sort so the revision is stable. */
export function normalizeAllowedDomains(entries: readonly string[]): string[] {
  const normalized = entries
    .map((entry) => formatAllowedDomain(parseAllowedDomain(entry)));
  return [...new Set(normalized)].toSorted();
}

/**
 * Does `host:port` match the allowlist? A wildcard entry matches strictly at a
 * label boundary and never the apex, so `*.example.org` allows
 * `api.example.org` but neither `example.org` nor `evil-example.org`.
 * A loopback entry matches only the same loopback host string: `localhost`
 * never authorizes `127.0.0.1` and vice versa.
 */
export function allowedDomainMatches(allowedDomains: readonly string[], host: string, port: number): boolean {
  const target = host.trim().toLowerCase().replace(/\.$/, "");
  if (!target || (isIpLiteral(target) && !isLoopbackHost(target))) return false;
  return allowedDomains.some((candidate) => {
    let entry: AllowedDomainEntry;
    try {
      entry = parseAllowedDomain(candidate);
    } catch {
      return false;
    }
    if (entry.port !== undefined && entry.port !== port) return false;
    if (entry.loopback || isLoopbackHost(target)) {
      return entry.loopback === true && entry.wildcard === false && target === entry.host;
    }
    return entry.wildcard
      ? target.endsWith(`.${entry.host}`)
      : target === entry.host;
  });
}
