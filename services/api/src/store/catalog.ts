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

import type {
  ArtifactAnnotation,
  Environment,
  EnvironmentRevision,
  EnvironmentSourceSettings,
  IdeaTreeSettings,
  McpProxyPolicies,
  MemoryGraphSettings,
  ModelProfile,
  ModelProvider,
  ProxyDefaultPolicy,
  ProxyServer,
  PermissionEpoch,
  PermissionGrant,
  PermissionRequest,
  Project,
  RemoteHostTarget,
  RemoteJob,
  RemoteWorkspaceSyncRecord,
  ReviewerSpecialistLevel,
  RuntimeSettingsOverrides,
  SandboxNetworkSettings,
  ScientificArtifact,
  ScientificArtifactVersion,
  Session,
  Specialist,
  Subagent,
  SystemQuotaSettings,
  SystemTimeoutSettings,
  WebSettings,
  WorkspaceFileRecord,
  WorkspaceFileRevision,
} from "@sciencediscovery/schema";
import {
  DEFAULT_ENABLED_CONNECTOR_IDS,
  DEFAULT_SANDBOX_NETWORK_SETTINGS,
  DEFAULT_SYSTEM_QUOTA_SETTINGS,
  DEFAULT_ENVIRONMENT_SOURCE_SETTINGS,
  DEFAULT_IDEA_TREE_SETTINGS,
  DEFAULT_REVIEWER_SPECIALIST_LEVEL,
  DEFAULT_REVIEWER_SPECIALIST_SETTINGS,
  DEFAULT_SYSTEM_TIMEOUT_SETTINGS,
  DEFAULT_MEMORY_GRAPH_SETTINGS,
  DEFAULT_WEB_SETTINGS,
} from "@sciencediscovery/schema";

import { defaultEnvironmentRevision, defaultShellEnvironmentRevision } from "@sciencediscovery/executor";
import { BUILTIN_SPECIALISTS } from "@sciencediscovery/specialist";

export interface Catalog {
  artifactAnnotations: ArtifactAnnotation[];
  artifactVersions: ScientificArtifactVersion[];
  artifacts: ScientificArtifact[];
  subagents: Subagent[];
  environments: Environment[];
  environmentRevisions: EnvironmentRevision[];
  environmentSourceSettings: EnvironmentSourceSettings;
  /** External environment a session follows when it has no override; absent means managed. */
  defaultExternalEnvironmentId?: string;
  globalSettings: RuntimeSettingsOverrides;
  ideaTreeSettings: IdeaTreeSettings;
  mcpProxyPolicies: McpProxyPolicies;
  memoryGraphSettings: MemoryGraphSettings;
  /** Which NPU cards each Runner may hand to its sandboxes, keyed by Runner id. */
  npuDeviceSelections: Record<string, number[]>;
  models: ModelProfile[];
  permissionEpochs: PermissionEpoch[];
  providers: ModelProvider[];
  proxyDefaultPolicy: ProxyDefaultPolicy;
  proxyNoProxy?: string;
  proxyServers: ProxyServer[];
  permissionGrants: PermissionGrant[];
  permissionRequests: PermissionRequest[];
  projects: Project[];
  quotaSettings: SystemQuotaSettings;
  sandboxNetworkSettings: SandboxNetworkSettings;
  reviewerSpecialistEnabled: boolean;
  reviewerSpecialistFeedbackPolicy: import("@sciencediscovery/schema").ReviewerFeedbackPolicy;
  /** Legacy persisted value retained only while older catalogs are migrated; runtime uses Session settings. */
  reviewerSpecialistLevel: ReviewerSpecialistLevel;
  /**
   * One-time migration flag for the #323/#413 default-on decision. When absent,
   * a persisted `reviewerSpecialistEnabled: false` from the pre-#353 product
   * default is lifted to true once; later user opt-outs set this flag and stay off.
   */
  reviewerSpecialistDefaultOnMigrated?: boolean;
  remoteHosts: RemoteHostTarget[];
  remoteJobs: RemoteJob[];
  remoteWorkspaceSyncs: RemoteWorkspaceSyncRecord[];
  sessions: Session[];
  specialists: Specialist[];
  timeoutSettings: SystemTimeoutSettings;
  webSettings: WebSettings;
  workspaceFileRecords: WorkspaceFileRecord[];
  workspaceFileRevisions: WorkspaceFileRevision[];
  /** One-time migration flag: the file provenance and subagent collections
   *  were moved out of this row into tables of their own. Absent means the
   *  arrays in the saved JSON are still the source and must be seeded. */
  sideTablesSeeded?: boolean;
  /** One-time migration flag: set once the "web" connector id is seeded into
   *  globalSettings.enabledConnectorIds so that the seed never repeats after a
   *  user explicitly removes it. */
  webConnectorMigrated?: boolean;
}

export function emptyCatalog(
  initialTimeoutSettings: SystemTimeoutSettings = DEFAULT_SYSTEM_TIMEOUT_SETTINGS,
  initialQuotaSettings: SystemQuotaSettings = DEFAULT_SYSTEM_QUOTA_SETTINGS,
): Catalog {
  return {
    artifactAnnotations: [],
    artifactVersions: [],
    artifacts: [],
    subagents: [],
    environments: [],
    environmentRevisions: [defaultEnvironmentRevision(), defaultShellEnvironmentRevision()],
    environmentSourceSettings: structuredClone(DEFAULT_ENVIRONMENT_SOURCE_SETTINGS),
    // Skill selection starts at the Project layer, so Global carries no skill fields.
    globalSettings: {
      enabledConnectorIds: [...DEFAULT_ENABLED_CONNECTOR_IDS],
      semanticReviewEnabled: true,
    },
    ideaTreeSettings: structuredClone(DEFAULT_IDEA_TREE_SETTINGS),
    mcpProxyPolicies: {},
    memoryGraphSettings: structuredClone(DEFAULT_MEMORY_GRAPH_SETTINGS),
    npuDeviceSelections: {},
    models: [],
    permissionEpochs: [],
    providers: [],
    proxyDefaultPolicy: `proxy:${ENVIRONMENT_PROXY_SERVER_ID}`,
    proxyServers: [environmentProxyServer()],
    permissionGrants: [],
    permissionRequests: [],
    projects: [],
    quotaSettings: structuredClone(initialQuotaSettings),
    sandboxNetworkSettings: structuredClone(DEFAULT_SANDBOX_NETWORK_SETTINGS),
    reviewerSpecialistEnabled: DEFAULT_REVIEWER_SPECIALIST_SETTINGS.enabled,
    reviewerSpecialistFeedbackPolicy: DEFAULT_REVIEWER_SPECIALIST_SETTINGS.feedbackPolicy,
    reviewerSpecialistLevel: DEFAULT_REVIEWER_SPECIALIST_LEVEL,
    reviewerSpecialistDefaultOnMigrated: true,
    remoteHosts: [],
    remoteJobs: [],
    remoteWorkspaceSyncs: [],
    sessions: [],
    // Built-in specialists are seeded (read-only) and all enabled by default
    // (no `enabled` key means enabled).
    specialists: BUILTIN_SPECIALISTS.map((specialist) => ({ ...structuredClone(specialist) })),
    timeoutSettings: structuredClone(initialTimeoutSettings),
    webSettings: structuredClone(DEFAULT_WEB_SETTINGS),
    workspaceFileRecords: [],
    workspaceFileRevisions: [],
  };
}

/** Seeded registry entry preserving the historical default of trusting the
 *  process proxy environment variables. Editable and deletable like any
 *  other entry once operators take over the registry. */
export const ENVIRONMENT_PROXY_SERVER_ID = "environment";

export function environmentProxyServer(): ProxyServer {
  const now = new Date().toISOString();
  return {
    createdAt: now,
    hasUrl: false,
    id: ENVIRONMENT_PROXY_SERVER_ID,
    kind: "environment",
    name: "Environment variables",
    updatedAt: now,
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasOwn(value: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}
