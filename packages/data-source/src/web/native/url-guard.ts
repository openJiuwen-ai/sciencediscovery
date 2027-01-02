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
 * Public-URL guard for `web_fetch`.
 *
 * `web_fetch` takes a model-supplied URL, so it is the product's SSRF surface:
 * without this check a page could steer the agent at a link-local metadata
 * endpoint or an internal service. The gateway enforced it before the fetch
 * providers moved into Node; the same rule now runs here, including the DNS
 * resolution step — a public hostname that resolves to a private address must
 * be rejected too, which a syntactic check alone cannot catch.
 */

import { isIP } from "node:net";
import { lookup } from "node:dns/promises";

const MAX_URL_LENGTH = 8_192;

export class PublicUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublicUrlError";
  }
}

/** The IPv4 rule that blocks an address, or undefined when it is public. */
function ipv4BlockedRule(address: string): string | undefined {
  const octets = address.split(".").map(Number);
  const [a = 0, b = 0] = octets;
  if (a === 0) return "unspecified 0.0.0.0/8";
  if (a === 10) return "private 10.0.0.0/8";
  if (a === 127) return "loopback 127.0.0.0/8";
  if (a === 169 && b === 254) return "link-local 169.254.0.0/16";
  if (a === 172 && b >= 16 && b <= 31) return "private 172.16.0.0/12";
  if (a === 192 && b === 168) return "private 192.168.0.0/16";
  if (a === 100 && b >= 64 && b <= 127) return "carrier-grade NAT 100.64.0.0/10";
  if (a === 192 && b === 0) return "IETF protocol assignments 192.0.0.0/16";
  if (a === 198 && (b === 18 || b === 19)) return "benchmarking 198.18.0.0/15";
  if (a >= 224) return "multicast/reserved 224.0.0.0/4";
  return undefined;
}

function ipv4Blocked(address: string): boolean {
  return ipv4BlockedRule(address) !== undefined;
}

function normalizeIpv6(address: string): string {
  return address.toLowerCase().replace(/^\[|\]$/g, "");
}

/** Expand an IPv6 literal to eight hextets; undefined when it is not a plain IPv6 address. */
function ipv6Hextets(value: string): number[] | undefined {
  const text = value.split("%")[0] ?? "";                      // drop a zone id, e.g. fe80::1%eth0
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const parse = (part: string): number[] | undefined => {
    if (part === "") return [];
    const hextets: number[] = [];
    for (const group of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/i.test(group)) return undefined;
      hextets.push(Number.parseInt(group, 16));
    }
    return hextets;
  };
  const head = parse(halves[0] ?? "");
  const tail = halves.length === 2 ? parse(halves[1] ?? "") : [];
  if (!head || !tail) return undefined;
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return undefined;
  return [...head, ...Array<number>(missing).fill(0), ...tail];
}

/**
 * Rewrite a trailing dotted quad as two hextets. The dotted and hex spellings are the same address,
 * and each family below reads its embedded IPv4 from its own position, so the rewrite has to happen
 * before that decoding rather than being judged as the tail.
 */
function dottedTailToHextets(value: string): string {
  const match = value.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return value;
  const octets = match.slice(2, 6).map(Number);
  if (octets.some((octet) => octet > 255)) return value;
  const high = (octets[0]! << 8) | octets[1]!;
  const low = (octets[2]! << 8) | octets[3]!;
  return `${match[1]}${high.toString(16)}:${low.toString(16)}`;
}

/** The IPv6 rule that blocks an address, or undefined when it is public. */
function ipv6BlockedRule(address: string): string | undefined {
  // Drop a zone id first: it names an interface on the same address, so it must not hide a
  // trailing dotted quad from the rewrite below (the hex spelling of the same literal already
  // blocks). Link-local, unique-local and multicast zone literals keep rejecting on their prefix.
  const value = normalizeIpv6(address).split("%")[0] ?? "";
  if (value === "::") return "unspecified ::/128";
  if (value === "::1") return "loopback ::1/128";
  if (value.startsWith("fe8") || value.startsWith("fe9")
    || value.startsWith("fea") || value.startsWith("feb")) return "link-local fe80::/10";
  if (value.startsWith("fec") || value.startsWith("fed")
    || value.startsWith("fee") || value.startsWith("fef")) return "site-local fec0::/10";
  if (value.startsWith("fc") || value.startsWith("fd")) return "unique-local fc00::/7";
  if (value.startsWith("ff")) return "multicast ff00::/8";
  // A trailing dotted quad spells the same 32 bits as two hextets. Rewrite it in hex first so a
  // dotted spelling and its hex spelling get the same verdict from the family decoding below,
  // instead of the dotted value being matched at the tail regardless of the family's position.
  const hextets = ipv6Hextets(dottedTailToHextets(value));
  if (!hextets) return undefined;
  const mapped = hextets.slice(0, 5).every((hextet) => hextet === 0) && hextets[5] === 0xffff;
  const compatible = hextets.slice(0, 6).every((hextet) => hextet === 0);
  const high = hextets[6]!; const low = hextets[7]!;
  const embeddedIpv4 = (highHextet: number, lowHextet: number): string =>
    `${highHextet >> 8}.${highHextet & 0xff}.${lowHextet >> 8}.${lowHextet & 0xff}`;
  if (mapped || compatible) return ipv4BlockedRule(embeddedIpv4(high, low));
  // The remaining transitional forms also carry an IPv4 address, in a position the mapped and
  // compatible tests above do not cover. Each is decoded and handed to the same ipv4Blocked table,
  // so a public embedded address stays public and the whole prefix is never banned as a class.
  if (hextets[0] === 0x0064 && hextets[1] === 0xff9b && hextets[2]! <= 1
    && hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0) {
    return ipv4BlockedRule(embeddedIpv4(high, low)); // 64:ff9b::/96, 64:ff9b:1::/96
  }
  // The rest of the local-use 64:ff9b:1::/48 prefix is default-denied. RFC 8215 lets a deployment
  // choose that prefix's length, so the embedded IPv4 of a non-canonical suffix sits at a position
  // this guard cannot know. Guessing hextets 6-7 would read the wrong bits and can report a private
  // address public, so only the canonical /96 layout above is decoded and the remainder is refused.
  if (hextets[0] === 0x0064 && hextets[1] === 0xff9b && hextets[2] === 0x0001) return "local-use NAT64 64:ff9b:1::/48";
  if (hextets[0] === 0x2002) {
    const embedded = ipv4BlockedRule(embeddedIpv4(hextets[1]!, hextets[2]!));
    return embedded ? `6to4 embedded ${embedded}` : undefined; // 6to4 2002::/16
  }
  if (hextets[0] === 0x2001 && hextets[1] === 0) {
    // Teredo 2001:0::/32 obfuscates the client IPv4 by inverting its bits.
    const embedded = ipv4BlockedRule(embeddedIpv4(~high & 0xffff, ~low & 0xffff));
    return embedded ? `Teredo embedded ${embedded}` : undefined;
  }
  if (hextets.slice(0, 4).every((hextet) => hextet === 0) && hextets[4] === 0xffff && hextets[5] === 0) {
    const embedded = ipv4BlockedRule(embeddedIpv4(high, low));
    return embedded ? `IPv4-translated embedded ${embedded}` : undefined; // ::ffff:0:0:0/96
  }
  return undefined;
}

function ipv6Blocked(address: string): boolean {
  return ipv6BlockedRule(address) !== undefined;
}

/** The rule that blocks an address, or undefined when the address is public. */
export function blockedAddressRule(address: string): string | undefined {
  const family = isIP(address);
  if (family === 4) return ipv4BlockedRule(address);
  if (family === 6) return ipv6BlockedRule(address);
  return undefined;
}

/** True when the literal address is not routable public space. */
export function isBlockedAddress(address: string): boolean {
  return blockedAddressRule(address) !== undefined;
}

/**
 * Build the refusal message with the actual evidence: host, address, rule,
 * next step.
 *
 * The shell alternative (`run_shell + curl`) is only offered for the synthetic
 * benchmark/fake-IP answer: there the refused host name is probably public and
 * the DNS reply is what a local proxy made up. Loopback, private and link-local
 * targets are really local, so pointing the model at a shell would just be a
 * way around this guard (review F1); those refusals stay neutral.
 */
function blockedUrlMessage(input: {
  host: string;
  address?: string;
  rule?: string;
  hostnameIsLocalhost?: boolean;
}): string {
  const prefix = "local and private network URLs are not allowed";
  if (input.hostnameIsLocalhost) {
    return `${prefix}: ${input.host} is a loopback host name. Use a public host name instead.`;
  }
  const subject = input.address && input.address !== input.host
    ? `${input.host} resolved to ${input.address}`
    : input.host;
  const rule = input.rule ? ` (blocked by rule: ${input.rule})` : "";
  const syntheticBenchmark = input.rule?.startsWith("benchmarking 198.18.0.0/15") === true;
  if (!syntheticBenchmark) return `${prefix}: ${subject}${rule}.`;
  const fakeIpNote = " 198.18.0.0/15 is the benchmarking range many local proxies (for example Clash fake-IP mode) hand out for public hosts; the DNS answer is synthetic, so the domain itself may be public.";
  const shellRoute = " If this is a public page that the host can reach, use run_shell + curl for this URL instead of retrying web_fetch.";
  return `${prefix}: ${subject}${rule}.${fakeIpNote}${shellRoute}`;
}

/**
 * Validate a model-supplied fetch target. Rejects non-http(s), embedded
 * credentials, and any host that resolves to non-public address space.
 */
export async function assertPublicUrl(
  rawUrl: string,
  resolveHost: (hostname: string) => Promise<string[]> = defaultResolve,
): Promise<string> {
  if (typeof rawUrl !== "string" || rawUrl.length > MAX_URL_LENGTH) {
    throw new PublicUrlError(`url must be a string no longer than ${MAX_URL_LENGTH} characters`);
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new PublicUrlError("url must be a public http(s) URL without embedded credentials");
  }
  if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) {
    throw new PublicUrlError("url must be a public http(s) URL without embedded credentials");
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (hostname.toLowerCase() === "localhost") {
    throw new PublicUrlError(blockedUrlMessage({ host: hostname, hostnameIsLocalhost: true }));
  }
  const literal = isIP(hostname) !== 0;
  const addresses = literal ? [hostname] : await resolveHost(hostname);
  if (!addresses.length) {
    throw new PublicUrlError("host could not be resolved");
  }
  const blocked = addresses
    .map((address) => ({ address, rule: blockedAddressRule(address) }))
    .find((candidate) => candidate.rule !== undefined);
  if (blocked) {
    throw new PublicUrlError(blockedUrlMessage({
      host: hostname,
      address: blocked.address,
      rule: blocked.rule,
      ...(literal ? {} : {}),
    }));
  }
  return rawUrl;
}

async function defaultResolve(hostname: string): Promise<string[]> {
  try {
    const records = await lookup(hostname, { all: true });
    return records.map((record) => record.address);
  } catch {
    // An unresolvable host cannot be proven public, so it is refused rather
    // than handed to the provider.
    return [];
  }
}
