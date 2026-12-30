// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import type { AgentShellExecutionResult, RunnerExecutionCapability } from "@sciencediscovery/schema";

/** No secret or command is carried by this snapshot. Refresh before every recognized call. */
export interface GithubShell {
  status(): { tokenConfigured: boolean; apiAllowed: boolean } | undefined;
  operation(command: string): "local" | "read" | "write" | undefined;
  capability(signal?: AbortSignal): Promise<RunnerExecutionCapability | undefined>;
}

export interface GithubTools {
  direct: boolean;
  network: boolean;
}

/** Credential selection depends on the execution environment, including for
 * scripts and pipelines the command preflight cannot classify. */
export function shellUsesHostLogin(capability?: RunnerExecutionCapability): boolean {
  return capability?.sandbox === "none" && capability.shellHome === "host";
}

export class GithubSettingsUnavailableError extends Error {
  constructor() {
    super("The requested GitHub Settings token is missing or unreadable. Check GitHub access in Settings. No command ran.");
  }
}

const HOST = "To use the local Runner account's gh login, request_direct_execution for the exact command and cwd, then call run_direct_shell only after approval. Respect sandbox-only requests.";
const NETWORK = "Request api.github.com with request_sandbox_network, then pass network_authorization_id to run_shell.";

export function githubGuidance(github: GithubShell, tools: GithubTools): string {
  const status = github.status();
  if (!status) return "";
  const read = status.tokenConfigured
    ? status.apiAllowed ? "Settings read token configured, API network allowed by sandbox policy." : "Settings read token configured, API network restricted by sandbox policy unless host networking is active."
    : "No Settings read token.";
  return ` Local gh: ${read} Local shells with host HOME default to the Runner account for all commands. Use github_credentials="settings" for a Settings read token. Settings credentials are for reads only.`
    + (tools.direct ? " For writes or missing credentials, prefer request_direct_execution then run_direct_shell after approval unless run_shell already uses host credentials." : "");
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
  const direct = tools.direct && capability.platform !== "windows";
  const host = shellUsesHostLogin(capability) && !settings;
  // Windows gh can also use the inherited user profile independently of HOME.
  if (capability.platform === "windows" && !settings && !status.tokenConfigured) return;
  // Older unsandboxed Runners do not distinguish inherited from isolated HOME.
  if (capability.sandbox === "none" && !capability.shellHome && !settings && !status.tokenConfigured) return;
  const blocked = (reason: string, instruction: string) => ({
    blocked: { code: reason, dispatched: false, operation, instruction },
  });
  if (!host && operation === "write") {
    return blocked("GITHUB_WRITE_ACCESS_REQUIRED", "The Settings token is intended for reads only. "
      + (direct ? HOST : "Host execution is unavailable here. Ask the user to perform this write on the host."));
  }
  if (!host && !status.tokenConfigured) {
    return blocked("GITHUB_AUTH_REQUIRED", direct && !settings ? HOST
      : "Configure read-only GitHub access in Settings on the local machine. Never paste a token in chat.");
  }
  const hostNetwork = capability.sandbox === "none" && capability.hostNetwork === true;
  if (!hostNetwork && !networkTicket && !status.apiAllowed) {
    const recovery = tools.network ? NETWORK : "Allow api.github.com in the sandbox network settings.";
    return blocked("GITHUB_NETWORK_REQUIRED", recovery + (direct && !settings ? " " + HOST : ""));
  }
}

/** Interpret terminal evidence only. Never turn an uncertain write into an automatic retry. */
export function githubFailure(
  result: AgentShellExecutionResult, command: string | undefined, runnerId: string | undefined, direct: boolean,
) {
  if (!result.exitCode || result.networkDeniedHosts?.length || result.networkPermission) return;
  if (!result.githubCredentialSource && !/^\s*gh\s/u.test(command ?? "")) return;
  if (result.diagnostic && !result.diagnostic.code.startsWith("GITHUB_")) return;
  const stderr = result.stderr;
  const code = /Resource not accessible by (?:personal access token|integration)|insufficient authentication scopes/iu.test(stderr)
    ? "GITHUB_TOKEN_PERMISSION_DENIED"
    : /(?:HTTP 401: Bad credentials|Bad credentials \(HTTP 401\)|The token in (?:GH_TOKEN|GITHUB_TOKEN) is invalid)/iu.test(stderr)
      ? "GITHUB_CREDENTIAL_INVALID"
      : /To get started with GitHub CLI, please run:\s+gh auth login|not logged into any GitHub hosts/iu.test(stderr)
        ? "GITHUB_AUTH_REQUIRED" : undefined;
  if (!code) return;
  const reason = code === "GITHUB_TOKEN_PERMISSION_DENIED" ? "GitHub denied this credential access to the requested resource."
    : code === "GITHUB_CREDENTIAL_INVALID" ? "GitHub rejected the current credential." : "gh requires authentication.";
  const recovery = result.githubCredentialSource === "host" || result.directAuthorization
    || (!result.githubCredentialSource && result.networkPolicy === "host") || (runnerId && runnerId !== "local")
    ? "Check gh auth status and repository access on the same Runner account."
    : "Check GitHub access in Settings." + (result.networkPolicy === "host"
      ? " Omit github_credentials to use the Runner account's gh login." : direct ? " " + HOST : "");
  return { code, command: "gh", instruction: `${reason} Verify any write's outcome before trying again. ${recovery}` };
}
