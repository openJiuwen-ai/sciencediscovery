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

const SENSITIVE_KEY = /(?:authorization|cookie|api[-_]?key|token|password|secret)/i;
const BULK_PAYLOAD_KEY = /^(?:args|arguments|body|content|input|messages?|output|prompt|request|response|stderr|stdout)$/i;
const SENSITIVE_ASSIGNMENT = /\b([\w-]*(?:token|secret|password)|api[-_]?key|authorization|cookie)\b["']?\s*[:=]\s*["']?(?:bearer\s+)?[^\s,;"'}]+/gi;
const BEARER_VALUE = /\bbearer\s+[a-z0-9._~+\/-]+=*/gi;
const URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi;
const SENSITIVE_QUERY_VALUE = /([?&](?:api[-_]?key|access[-_]?token|token|password|secret)=)[^&#\s]+/gi;

// Match complete username segments, including Windows paths escaped in JSON.
const UNIX_HOME = /(\/(?:home|Users)\/)[^/\\\r\n]+/g;
const WINDOWS_HOME = /(\b[a-z]:[\\/]+Users[\\/]+)[^\\/\r\n]+/gi;

export function redactLogText(value: string): string {
  return value
    .replace(UNIX_HOME, "$1[REDACTED]")
    .replace(WINDOWS_HOME, "$1[REDACTED]")
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, "[REDACTED]")
    .replace(/\b(authorization|(?:set-)?cookie)\s*[:=]\s*[^\r\n]+/gi, "$1=[REDACTED]")
    .replace(/(["']?(?:[\w-]*(?:token|secret|password)|api[-_]?key|authorization|(?:set-)?cookie)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi, "$1\"[REDACTED]\"")
    .replace(/\b(?:sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_]{8,}|github_pat_[a-z0-9_]{8,})\b/gi, "[REDACTED]")
    .replace(URL_CREDENTIALS, "$1[REDACTED]@")
    .replace(SENSITIVE_QUERY_VALUE, "$1[REDACTED]")
    .replace(SENSITIVE_ASSIGNMENT, "$1=[REDACTED]")
    .replace(BEARER_VALUE, "Bearer [REDACTED]");
}

const REDACTED_VALUE = "[REDACTED]";

/** Longest-first so a secret that contains another one still matches whole. */
function activeSecrets(secrets: readonly string[]): string[] {
  return [...new Set(secrets.filter((secret) => secret.length > 0))].sort((left, right) => right.length - left.length);
}

/** Replace every complete occurrence of a known secret value with `[REDACTED]`. */
export function redactSecretValues(value: string, secrets: readonly string[]): string {
  const active = activeSecrets(secrets);
  if (active.length === 0 || value.length === 0) return value;
  let output = "";
  let index = 0;
  while (index < value.length) {
    const secret = active.find((candidate) => value.startsWith(candidate, index));
    if (secret) {
      output += REDACTED_VALUE;
      index += secret.length;
    } else {
      output += value[index];
      index += 1;
    }
  }
  return output;
}

export interface SecretValueRedactor {
  /** Redact one text chunk; a trailing partial secret is held until the next chunk or `end()`. */
  write(chunk: string): string;
  /** Release any held text once the stream has ended. */
  end(): string;
}

/**
 * Streaming form of `redactSecretValues`: a secret split across chunks must
 * still be replaced. Text that could be the start of a secret is buffered
 * until it can be decided; at most `longest secret - 1` characters are held.
 */
export function createSecretValueRedactor(secrets: readonly string[]): SecretValueRedactor {
  const active = activeSecrets(secrets);
  if (active.length === 0) {
    return { write: (chunk) => chunk, end: () => "" };
  }
  let pending = "";
  return {
    write(chunk: string): string {
      pending += chunk;
      let output = "";
      let index = 0;
      while (index < pending.length) {
        const rest = pending.slice(index);
        const secret = active.find((candidate) => rest.startsWith(candidate));
        // Wait while a longer secret could still match here: either `rest` is a
        // proper prefix of a longer secret, or a shorter secret matched but a
        // longer one that starts with it may be completed by the next chunk.
        const couldExtend = active.some((candidate) => candidate.length > (secret?.length ?? 0) && candidate.startsWith(rest));
        if (couldExtend) break;
        if (secret) {
          output += REDACTED_VALUE;
          index += secret.length;
          continue;
        }
        // `rest` is not a prefix of any secret (otherwise couldExtend held it).
        output += rest[0];
        index += 1;
      }
      pending = pending.slice(index);
      return output;
    },
    end(): string {
      // Flush with the non-streaming rule: complete secrets held back because a
      // longer one might have followed are still redacted, trailing fragments
      // that never completed are released as ordinary text.
      const rest = redactSecretValues(pending, active);
      pending = "";
      return rest;
    },
  };
}

/** Redact known secret values out of every environment variable value. */
export function redactSecretEnvironment(
  variables: Record<string, string>,
  secrets: readonly string[],
): Record<string, string> {
  if (activeSecrets(secrets).length === 0) return { ...variables };
  return Object.fromEntries(
    Object.entries(variables).map(([name, value]) => [name, redactSecretValues(value, secrets)]),
  );
}

export function shortErrorMessage(error: unknown, maxLength = 500): string {
  const message = error instanceof Error ? error.message : String(error ?? "Unknown error");
  return redactLogText(message).replace(/[\r\n\t]+/g, " ").slice(0, maxLength);
}

export function redactLogValue(value: unknown, key?: string, seen = new WeakSet<object>()): unknown {
  if (key && SENSITIVE_KEY.test(key)) return "[REDACTED]";
  if (key && BULK_PAYLOAD_KEY.test(key)) return "[OMITTED]";
  if (typeof value === "string") return redactLogText(value);
  if (value instanceof Error) {
    return { errorMessage: redactLogText(value.message), errorName: value.name };
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    const redacted = value.map((entry) => redactLogValue(entry, undefined, seen));
    seen.delete(value);
    return redacted;
  }
  if (value && typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    const redacted = Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [entryKey, redactLogValue(entryValue, entryKey, seen)]),
    );
    seen.delete(value);
    return redacted;
  }
  return value;
}
