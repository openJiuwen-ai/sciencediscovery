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

import { execFileSync } from "node:child_process";

import { validateProxyUrl } from "@sciencediscovery/network";
import type { ResolvedProxy } from "@sciencediscovery/schema";

const CACHE_TTL_MS = 60_000;

export class SystemProxyUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SystemProxyUnavailableError";
  }
}

type SystemProxyReader = () => ResolvedProxy;

let readerOverride: SystemProxyReader | undefined;
let cache: { at: number; error?: Error; value?: ResolvedProxy } | undefined;

export function setSystemProxyReaderForTest(reader: SystemProxyReader | undefined): void {
  readerOverride = reader;
  cache = undefined;
}

function gsettings(schema: string, key: string): string {
  return execFileSync("gsettings", ["get", schema, key], { encoding: "utf8", timeout: 1_000 }).trim();
}

/** Strip the GVariant string quoting gsettings prints ('like this'). */
function unquote(value: string): string {
  return value.replace(/^'(.*)'$/s, "$1");
}

/**
 * Read the GNOME desktop proxy configuration. Headless servers without it get a
 * diagnosable error instead of a silent direct connection, so operators
 * know to switch the entry to environment or custom_url.
 */
function readGnomeSystemProxy(): ResolvedProxy {
  let mode: string;
  try {
    mode = unquote(gsettings("org.gnome.system.proxy", "mode"));
  } catch (error) {
    throw new SystemProxyUnavailableError(
      "System proxy settings are unavailable on this host (no readable desktop proxy configuration); "
      + `use an environment or custom URL proxy server instead: ${(error as Error).message}`,
    );
  }
  if (mode === "none") return { mode: "direct" };
  if (mode !== "manual") {
    throw new SystemProxyUnavailableError(
      `System proxy mode "${mode}" is not supported; configure a manual system proxy or use a custom URL entry`,
    );
  }
  for (const schema of ["org.gnome.system.proxy.https", "org.gnome.system.proxy.http"]) {
    const host = unquote(gsettings(schema, "host"));
    const port = Number.parseInt(gsettings(schema, "port"), 10);
    if (host && Number.isInteger(port) && port > 0) {
      return { mode: "url", url: `http://${host}:${port}` };
    }
  }
  throw new SystemProxyUnavailableError("The system proxy is set to manual but no proxy host is configured");
}

function readWindowsSystemProxy(): ResolvedProxy {
  const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
  let output: string;
  try {
    output = execFileSync("reg.exe", ["query", key], { encoding: "utf8", timeout: 1_000, windowsHide: true });
  } catch {
    throw new SystemProxyUnavailableError(
      "Cannot read the current Windows user's proxy settings; use an environment or custom URL proxy server instead",
    );
  }

  const values = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\S+)\s+REG_\w+\s+(.*)$/i.exec(line);
    if (match) values.set(match[1]!.toLowerCase(), match[2]!.trim());
  }
  if (Number(values.get("proxyenable") ?? "0") !== 1) {
    if (values.get("autoconfigurl")) {
      throw new SystemProxyUnavailableError(
        "Windows proxy setup scripts (PAC) are not supported; configure a manual system proxy or use a custom URL entry",
      );
    }
    return { mode: "direct" };
  }

  const servers = new Map<string, string>();
  for (const rawEntry of (values.get("proxyserver") ?? "").split(";")) {
    const entry = rawEntry.trim();
    const match = /^([a-z]+)\s*=\s*(.*)$/i.exec(entry);
    if (match?.[2]) servers.set(match[1]!.toLowerCase(), match[2]);
    else if (!match && entry) servers.set("", entry);
  }
  // The shared policy carries one URL. Prefer HTTPS targets as on GNOME.
  const httpAddress = servers.get("https") ?? servers.get("http") ?? servers.get("");
  const address = httpAddress ?? servers.get("socks");
  if (!address) {
    throw new SystemProxyUnavailableError("Windows manual proxy has no HTTP, HTTPS, or SOCKS proxy address");
  }
  const scheme = httpAddress ? "http" : "socks5";
  try {
    const url = validateProxyUrl(/^[a-z][a-z\d+.-]*:\/\//i.test(address) ? address : `${scheme}://${address}`);
    return { mode: "url", url };
  } catch {
    throw new SystemProxyUnavailableError("Windows manual proxy address is invalid; check the Windows proxy settings");
  }
}

/** Resolve the OS-level proxy with a short cache so per-request resolution
 *  does not spawn the settings command repeatedly. Failures are cached too. */
export function resolveSystemProxy(now: number = Date.now()): ResolvedProxy {
  if (readerOverride) return readerOverride();
  if (cache && now - cache.at < CACHE_TTL_MS) {
    if (cache.error) throw cache.error;
    return cache.value!;
  }
  try {
    const value = process.platform === "win32" ? readWindowsSystemProxy() : readGnomeSystemProxy();
    cache = { at: now, value };
    return value;
  } catch (error) {
    cache = { at: now, error: error as Error };
    throw error;
  }
}
