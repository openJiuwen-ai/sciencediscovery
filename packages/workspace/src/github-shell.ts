// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { hasGithubCliEvidence, type AgentShellExecutionResult, type LocalShellMode, type RunnerExecutionCapability } from "@sciencediscovery/schema";

/** No secret or command is carried by this snapshot. Refresh before every recognized call. */
export interface GithubShell {
  execution?: LocalShellMode;
  externalSubagent?: boolean;
  status(): { tokenConfigured: boolean; tokenUnreadable?: boolean; apiAllowed: boolean } | undefined;
  operation(command: string): "local" | "read" | "write" | "unknown" | undefined;
  purpose?(command: string): "auth-status" | "checks" | undefined;
  capability(signal?: AbortSignal): Promise<RunnerExecutionCapability | undefined>;
}

export interface GithubTools {
  direct: boolean;
  network: boolean;
}

/** Credential selection depends on the execution environment, including for
 * scripts and pipelines the command preflight cannot classify. */
export function shellUsesHostLogin(capability?: LocalShellMode): boolean {
  return capability?.sandbox === "none" && capability.shellHome === "host";
}

export class GithubSettingsUnavailableError extends Error {
  constructor(message = "The requested GitHub Settings token is missing or unreadable. Check GitHub access in Settings. No command ran.") {
    super(message);
  }
}

const HANDOFF = "If blocked, return the GitHub operation, repository and intended working directory to the parent agent. Ask it to check the original Project folder and request local host consent if needed. Never forward credentials or approval IDs.";
const HOST = "To use the local Runner account's gh login, request_direct_execution with execute_after_approval=true for the exact command and cwd. Do not repeat with run_direct_shell. Respect sandbox-only requests.";
const NETWORK = "Request api.github.com with request_sandbox_network, then pass network_authorization_id to run_shell.";

export function localShellGuidance(mode: LocalShellMode): string {
  const host = mode.sandbox === "none";
  const login = shellUsesHostLogin(mode);
  const home = login ? "host account" : mode.shellHome === "isolated" ? "workspace" : "unknown";
  const network = host && mode.hostNetwork ? "host" : "sandbox policy";
  const credentials = login ? "host account by default" : "Settings token if configured";
  return `Local execution: ${host ? "host (unsandboxed)" : mode.sandbox}. Shell HOME: ${home}. Network: ${network}. GitHub credentials: ${credentials}.`;
}

export function githubGuidance(github: GithubShell, tools: GithubTools): string {
  const mode = github.execution;
  const summary = mode ? " " + localShellGuidance(mode) : "";
  const status = github.status();
  if (!status) return summary;
  const unavailable = "Settings token is unreadable. Replace or remove it in GitHub access settings.";
  if (shellUsesHostLogin(mode)) {
    const api = mode?.hostNetwork ? "" : status.apiAllowed
      ? " Sandbox policy allows api.github.com." : " Sandbox policy restricts api.github.com.";
    return summary + " Use run_shell for gh commands. Host login availability is not verified." + api
      + (status.tokenUnreadable ? " " + unavailable : status.tokenConfigured ? ' For a Settings read, pass github_credentials="settings".' : " No Settings read token.");
  }
  const read = status.tokenUnreadable ? unavailable : status.tokenConfigured
    ? status.apiAllowed ? "Settings read token configured, API network allowed by sandbox policy." : "Settings read token configured, API network restricted by sandbox policy unless host networking is active."
    : "No Settings read token.";
  if (github.externalSubagent) return summary + ` Local gh: ${read} ${HANDOFF}`;
  return summary + ` Local gh: ${read} Use run_shell for available reads. Settings credentials are for reads only.`
    + (tools.direct ? " For writes or missing credentials, prefer request_direct_execution with execute_after_approval=true. Do not repeat with run_direct_shell." : "");
}

export async function planGithubShell(github: GithubShell, tools: GithubTools, code: string,
  networkTicket: boolean, settings: boolean, signal?: AbortSignal) {
  const operation = github.operation(code);
  if (!operation || operation === "local") return;
  const capability = await github.capability(signal);
  signal?.throwIfAborted();
  if (!capability || !(capability.readyFor?.shell ?? capability.ready) || capability.shell?.available === false) return;
  const status = github.status();
  if (!status) return;
  const direct = tools.direct && capability.platform !== "windows" && !github.externalSubagent;
  const host = shellUsesHostLogin(capability) && !settings;
  // Windows gh can also use the inherited user profile independently of HOME.
  if (capability.platform === "windows" && !settings && !status.tokenConfigured) return;
  // Older unsandboxed Runners do not distinguish inherited from isolated HOME.
  if (capability.sandbox === "none" && !capability.shellHome && !settings && !status.tokenConfigured) return;
  const blocked = (reason: string, instruction: string) => ({
    blocked: { code: reason, dispatched: false, operation, instruction },
  });
  if (!host && settings && shellUsesHostLogin(capability) && (operation !== "read" || !status.tokenConfigured || status.tokenUnreadable)) {
    return blocked(operation === "write" ? "GITHUB_WRITE_ACCESS_REQUIRED" : "GITHUB_SETTINGS_UNAVAILABLE",
      "No command ran. If the host account is appropriate, omit github_credentials and use run_shell. Confirm the intended account before writing.");
  }
  if (!host && github.externalSubagent && (operation !== "read" || !status.tokenConfigured || status.tokenUnreadable)) {
    return blocked(operation === "write" ? "GITHUB_WRITE_ACCESS_REQUIRED" : "GITHUB_AUTH_REQUIRED", HANDOFF);
  }
  if (!host && operation === "unknown") {
    return blocked("GITHUB_OPERATION_UNVERIFIED", "Cannot verify a Settings read. Split the command into simple gh calls."
      + (direct ? " " + HOST : " Ask the user to run it on the host if necessary."));
  }
  if (!host && operation === "write") {
    return blocked("GITHUB_WRITE_ACCESS_REQUIRED", "The Settings token is intended for reads only. "
      + (direct ? HOST : "Host execution is unavailable here. Ask the user to perform this write on the host."));
  }
  if (!host && status.tokenUnreadable) {
    return blocked("GITHUB_SETTINGS_UNAVAILABLE", "The Settings token is unreadable. Replace or remove it in GitHub access settings."
      + (direct && !settings ? " " + HOST : ""));
  }
  if (!host && !status.tokenConfigured) {
    return blocked("GITHUB_AUTH_REQUIRED", direct && !settings ? HOST
      : "Configure read-only GitHub access in Settings on the local machine. Never paste a token in chat.");
  }
  const hostNetwork = capability.sandbox === "none" && capability.hostNetwork === true;
  if (!hostNetwork && !networkTicket && !status.apiAllowed) {
    const recovery = tools.network ? NETWORK : github.externalSubagent ? HANDOFF : "Allow api.github.com in the sandbox network settings.";
    return blocked("GITHUB_NETWORK_REQUIRED", recovery + (direct && !settings ? " " + HOST : ""));
  }
}

/** Interpret terminal evidence only. Never turn an uncertain write into an automatic retry. */
export function githubFailure(
  result: Pick<AgentShellExecutionResult, "exitCode" | "stderr" | "networkDeniedHosts" | "networkPermission" | "diagnostic"
    | "githubCredentialSource" | "directAuthorization" | "networkPolicy">,
  command: string | undefined, runnerId: string | undefined, direct: boolean, externalSubagent = false, github?: GithubShell,
) {
  if (!result.exitCode || result.networkDeniedHosts?.length || result.networkPermission) return;
  // A wrapper or script may not start with gh. Accept its distinctive CLI
  // messages, but never infer GitHub authentication from a generic HTTP 401.
  const cliEvidence = result.diagnostic?.code === "GITHUB_AUTH_REQUIRED" || hasGithubCliEvidence(result.stderr ?? "");
  if (!cliEvidence && !result.githubCredentialSource && !/^\s*gh\s/u.test(command ?? "")) return;
  if (result.diagnostic && !result.diagnostic.code.startsWith("GITHUB_")) return;
  const stderr = result.stderr;
  const purpose = command && github?.purpose?.(command);
  if (purpose === "checks" && result.exitCode === 8) {
    return { code: "GITHUB_CHECKS_PENDING", command: "gh",
      instruction: "GitHub checks are still pending. Report the pending checks. If asked to wait, check again later." };
  }
  const diagnostic = (code: string, reason: string) => ({
    code, command: "gh", instruction: reason + " Verify any write's outcome before trying again." + (externalSubagent ? " " + HANDOFF : ""),
  });
  if (/rate limit exceeded|secondary rate limit/iu.test(stderr)) {
    return diagnostic("GITHUB_RATE_LIMITED", "GitHub rate limited the request. Respect the retry or reset time.");
  }
  const permission = /Resource not accessible by (?:personal access token|integration)|insufficient authentication scopes/iu.test(stderr);
  const invalid = /HTTP 401: Bad credentials|Bad credentials \(HTTP 401\)/iu.test(stderr);
  const missing = /To get started with GitHub CLI, please run:\s+gh auth login|not logged into any GitHub hosts/iu.test(stderr);
  if (!permission && !invalid && !missing) {
    if (/The token in (?:GH_TOKEN|GITHUB_TOKEN) is invalid|proxyconnect tcp|dial tcp|x509:|TLS handshake timeout/iu.test(stderr)) {
      return diagnostic("GITHUB_CONNECTION_UNVERIFIED", "Authentication could not be verified. Check network access to api.github.com, proxy and certificate settings before replacing credentials.");
    }
    if (/HTTP 403\b/iu.test(stderr)) {
      return diagnostic("GITHUB_ACCESS_FORBIDDEN", "GitHub returned 403. Check repository permissions, organization policy, SSO and rate limits before changing credentials.");
    }
    return;
  }
  const code = permission ? "GITHUB_TOKEN_PERMISSION_DENIED" : invalid ? "GITHUB_CREDENTIAL_INVALID" : "GITHUB_AUTH_REQUIRED";
  const reason = permission ? "GitHub denied this credential access to the requested resource."
    : invalid ? "GitHub rejected the current credential." : "gh requires authentication.";
  const hostCredential = result.githubCredentialSource === "host" || result.directAuthorization
    || (!result.githubCredentialSource && result.networkPolicy === "host") || (runnerId && runnerId !== "local");
  const local = !runnerId || runnerId === "local";
  const status = local && hostCredential && command && github?.operation(command) === "read" ? github.status() : undefined;
  const settingsRead = purpose !== "auth-status" && status?.tokenConfigured && !status.tokenUnreadable;
  const hostAdvice = purpose === "auth-status"
    ? "The host authentication check failed. Ask the user to run gh auth login in their terminal on this Runner or verify repository access. Never paste credentials in chat."
    : "Check gh auth status and repository access on the same Runner account.";
  const recovery = externalSubagent ? HANDOFF : hostCredential
    ? hostAdvice
      + (settingsRead ? ' For this read, use run_shell with github_credentials="settings" if the Settings account is appropriate.' : "")
    : "Check GitHub access in Settings." + (result.networkPolicy === "host" || shellUsesHostLogin(github?.execution)
      ? " Omit github_credentials to use the Runner account's gh login." : direct ? " " + HOST : "");
  return { code, command: "gh", instruction: `${reason} Verify any write's outcome before trying again. ${recovery}` };
}
